import { readFileSync } from "node:fs";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

const MiB = 1024 * 1024;

/**
 * A body of this size at most is not counted: a password or a short note never
 * waits behind files.
 */
export const SMALL_BODY = 64 * 1024;

/** How long a request waits for room before it is refused. */
export const MAX_WAIT_MS = 30_000;

/**
 * How often those who wait are looked at again: sockets empty without a word,
 * and one who leaves may have held back those behind.
 */
const POLL_MS = 250;

/**
 * What an answer reserves for the kernel, which holds the bytes its client was
 * sent and has not received yet: as much as a quick client leaves there. A slow
 * one leaves some 3 MB, and 4 at most: past this, they count once they are there.
 */
const SENT_AHEAD = MiB;

/** Bytes reserved for a body, until they are given back. */
export interface Reservation {
	/** Another body, no larger, takes the place of the first, dropped, at once. */
	renew(): void;
	/** Gives the bytes back. Calling it again does nothing. */
	release(): void;
}

/** What a small body gets: it is not counted. */
export const UNCOUNTED: Reservation = { renew() {}, release() {} };

export interface MemoryBudget {
	/**
	 * Reserves `bytes`, first come, first served, so that small reservations
	 * never keep a large one waiting forever. One larger than the budget waits
	 * until nothing else is held, then goes alone. Rejects with ServerBusyError,
	 * nothing reserved: past MAX_WAIT_MS, once `signal` aborts, or at once when
	 * too many wait already, since a waiting request takes memory too.
	 *
	 * An answer gives its whole length in `sent`: room for what the kernel will
	 * hold of it is reserved too.
	 */
	acquire(
		bytes: number,
		options?: { readonly signal?: AbortSignal | undefined; readonly sent?: number },
	): Promise<Reservation>;
	/**
	 * Reserves `bytes` for what can do without: only out of the first half of the
	 * budget, and when nobody waits.
	 */
	tryAcquire(bytes: number): Reservation | undefined;
}

/**
 * The memory large bodies may take, all requests together. Past its limit, a
 * container is killed with every request it serves: a body is only read, or
 * loaded, once its bytes are reserved, and its request waits when there is no
 * room.
 */
export interface Memory {
	/**
	 * What a body takes while it travels, at its client's pace: a request's as it
	 * arrives, an answer's until it has left.
	 */
	readonly transfers: MemoryBudget;
	/**
	 * What handling a body takes on top, at the server's pace. Apart from the
	 * transfers, so that a body received whole always gets its turn: whoever
	 * holds this waits for no client.
	 */
	readonly work: MemoryBudget;
}

/** There was no room in time. Nothing was reserved. */
export class ServerBusyError extends Error {
	override readonly name = "ServerBusyError";

	constructor() {
		super("Server busy, try again shortly");
	}
}

/** What the process takes before any body, about 60 MB once warm (measured). */
const PROCESS_MEMORY = 64 * MiB;
const MIN_TOTAL = 32 * MiB;
const MAX_TOTAL = 512 * MiB;

/**
 * The bytes bodies may take: half of what the process itself leaves of its
 * memory. The other half is for what no reservation counts: the pieces a body
 * comes in, the connections that wait, the heap as it grows.
 */
export function memoryTotal(limits: {
	/** The container's limit (process.constrainedMemory). */
	readonly constrained: number;
	/** The machine's (os.totalmem). */
	readonly physical: number;
}): number {
	const { constrained, physical } = limits;
	// Without a limit, Node reports 0, or more than any machine has.
	const usable = constrained > 0 ? Math.min(constrained, physical) : physical;
	const half = Math.floor((usable - PROCESS_MEMORY) / 2);
	return Math.min(MAX_TOTAL, Math.max(MIN_TOTAL, half));
}

/**
 * V8's full garbage collection, some 10 to 30 ms. Node only offers it to a
 * process started with --expose-gc: asked for here, it is there however the
 * instance is started.
 */
export function fullCollection(): () => void {
	setFlagsFromString("--expose-gc");
	try {
		return runInNewContext("gc") as () => void;
	} finally {
		setFlagsFromString("--no-expose-gc");
	}
}

/**
 * What the kernel holds for the container's connections, and counts in its
 * limit: above all what clients were sent and have not received yet, up to 4 MB
 * each, for minutes if they stop reading, their connection closed or not. Nothing
 * else tells the process. 0 where the kernel gives no such figure, or counts
 * these bytes apart (cgroups v1, a machine without cgroups).
 *
 * @param root where `/proc` and `/sys` are
 */
export function socketMemory(root = ""): number {
	try {
		const cgroups = readFileSync(`${root}/proc/self/cgroup`, "utf8");
		const [, own = ""] = /^0::(.*)$/m.exec(cgroups) ?? [];
		const stat = readFileSync(`${root}/sys/fs/cgroup${own}/memory.stat`, "utf8");
		const [, bytes = 0] = /^sock (\d+)$/m.exec(stat) ?? [];
		return Number(bytes);
	} catch {
		return 0;
	}
}

interface Waiter {
	readonly bytes: number;
	readonly ahead: number;
	readonly grant: (reservation: Reservation) => void;
}

/**
 * A `total` for both budgets, a quarter of it for the work.
 *
 * Bytes given back are not free yet: V8 lets 64 MB of dropped buffers and more
 * pile up before it collects them, whatever the container's limit. They count
 * until a collection, asked for when their room is needed.
 *
 * Nor are bytes sent: they leave the process for the kernel, which holds them
 * until the client has them. That comes out of the transfers: some is reserved
 * with each answer, and what the kernel holds past it counts as well.
 */
export function createMemory(options: {
	readonly total: number;
	readonly maxWaitMs?: number;
	readonly collect?: () => void;
	readonly sockets?: () => number;
}): Memory {
	const {
		total,
		maxWaitMs = MAX_WAIT_MS,
		collect = fullCollection(),
		sockets = socketMemory,
	} = options;
	const maxWaiting = Math.ceil(total / (2 * MiB));
	// Fewer dropped bytes than this are not worth a collection.
	const worthCollecting = total / 8;
	let held = 0;
	let dropped = 0;

	function hold(bytes: number): void {
		if (dropped >= worthCollecting && held + dropped + sockets() + bytes > total) {
			collect();
			dropped = 0;
		}
		held += bytes;
	}

	function drop(bytes: number): void {
		held -= bytes;
		dropped += bytes;
	}

	/** A budget of `capacity`, which `inKernel` takes its part of. */
	function budget(capacity: number, inKernel: () => number): MemoryBudget {
		let reserved = 0;
		// The kernel's part of it, for the answers under way.
		let sending = 0;
		// In order of arrival, which a Set keeps.
		const waiting = new Set<Waiter>();
		let poll: NodeJS.Timeout | undefined;

		/** What is reserved, and what the kernel holds past its part, for the slow and the gone. */
		const taken = (): number => reserved + Math.max(0, inKernel() - sending);

		const fits = (bytes: number): boolean => {
			const now = taken();
			return (reserved === 0 && now <= capacity / 8) || now + bytes <= capacity;
		};

		function reserve(bytes: number, ahead = 0): Reservation {
			hold(bytes);
			reserved += bytes + ahead;
			sending += ahead;
			let released = false;
			return {
				renew() {
					drop(bytes);
					hold(bytes);
				},
				release() {
					if (released) return;
					released = true;
					drop(bytes);
					reserved -= bytes + ahead;
					sending -= ahead;
					admit();
				},
			};
		}

		/** Serves those who wait, in order, up to the first who does not fit yet. */
		function admit(): void {
			for (const waiter of waiting) {
				if (!fits(waiter.bytes + waiter.ahead)) return;
				waiting.delete(waiter);
				waiter.grant(reserve(waiter.bytes, waiter.ahead));
			}
		}

		return {
			tryAcquire(bytes) {
				if (bytes <= SMALL_BODY) return UNCOUNTED;
				const spare = waiting.size === 0 && taken() + bytes <= capacity / 2;
				return spare ? reserve(bytes) : undefined;
			},

			async acquire(bytes, { signal, sent = 0 } = {}) {
				if (bytes <= SMALL_BODY) return UNCOUNTED;
				const ahead = Math.min(sent, SENT_AHEAD);
				if (waiting.size === 0 && fits(bytes + ahead)) return reserve(bytes, ahead);
				if (waiting.size >= maxWaiting || signal?.aborted) {
					throw new ServerBusyError();
				}

				const { promise, resolve, reject } = Promise.withResolvers<Reservation>();
				const waiter: Waiter = { bytes, ahead, grant: resolve };
				waiting.add(waiter);
				const leave = (): void => {
					waiting.delete(waiter);
					reject(new ServerBusyError());
				};
				const timer = setTimeout(leave, maxWaitMs);
				poll ??= setInterval(admit, POLL_MS);
				signal?.addEventListener("abort", leave, { once: true });
				try {
					return await promise;
				} finally {
					clearTimeout(timer);
					signal?.removeEventListener("abort", leave);
					if (waiting.size === 0) {
						clearInterval(poll);
						poll = undefined;
					}
				}
			},
		};
	}

	const work = Math.floor(total / 4);
	return { transfers: budget(total - work, sockets), work: budget(work, () => 0) };
}
