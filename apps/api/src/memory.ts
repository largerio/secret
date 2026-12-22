import { readFileSync } from "node:fs";
import { totalmem } from "node:os";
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
	 * hold of it is reserved too. Answers leave at their clients' pace, so they
	 * never take the last of the room (createMemory's `kept`): a request's body
	 * that fits in it goes in, whoever waits before it.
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
	/**
	 * Whether to keep any other request waiting. Most answers reserve nothing: a
	 * page, a file of the site, a short note. Left unread, by the hundred, they
	 * pile up in the kernel all the same.
	 */
	full(): boolean;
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

/** The bytes bodies may take in this process (memoryTotal). */
export function availableMemory(): number {
	return memoryTotal({ constrained: process.constrainedMemory(), physical: totalmem() });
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

/** What a reservation is for: its bytes, and for an answer, the kernel's part. */
interface Need {
	readonly bytes: number;
	readonly ahead: number;
	readonly isAnswer: boolean;
}

interface Waiter extends Need {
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
	/**
	 * What answers leave of the transfers to the requests' bodies: an upload's
	 * chunk, so that slow downloads never keep every upload waiting.
	 */
	readonly kept?: number;
	readonly maxWaitMs?: number;
	readonly collect?: () => void;
	readonly sockets?: () => number;
}): Memory {
	const {
		total,
		kept = 0,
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

	/**
	 * A budget of `capacity`, which `inKernel` takes its part of. Answers leave
	 * its last `kept` bytes to the bodies.
	 */
	function budget(capacity: number, kept: number, inKernel: () => number): MemoryBudget {
		let bodies = 0;
		let answers = 0;
		// What the answers under way reserved for the kernel.
		let sending = 0;
		// In order of arrival, which a Set keeps.
		const waiting = new Set<Waiter>();
		let poll: NodeJS.Timeout | undefined;

		/** What the kernel holds past what was reserved for it: for the slow, and the gone. */
		const unreserved = (): number => Math.max(0, inKernel() - sending);

		/** What the budget comes to with `need`: to an answer, what is kept is taken. */
		const totalWith = ({ bytes, ahead, isAnswer }: Need): number =>
			(isAnswer ? Math.max(bodies, kept) : bodies) + answers + unreserved() + bytes + ahead;

		/** Whether `need` can be served now, `behind` others who wait or not. */
		function fits(need: Need, behind: boolean): boolean {
			if (!need.isAnswer && bodies + need.bytes <= kept) return true;
			if (behind) return false;
			const alone = answers === 0 && bodies <= kept && unreserved() <= capacity / 8;
			return alone || totalWith(need) <= capacity;
		}

		function reserve({ bytes, ahead, isAnswer }: Need): Reservation {
			const count = (sign: 1 | -1): void => {
				if (isAnswer) answers += sign * (bytes + ahead);
				else bodies += sign * bytes;
				sending += sign * ahead;
			};
			hold(bytes);
			count(1);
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
					count(-1);
					admit();
				},
			};
		}

		/** Serves those who wait, in order. Behind one who does not fit yet, only what is kept is left. */
		function admit(): void {
			let behind = false;
			for (const waiter of waiting) {
				if (fits(waiter, behind)) {
					waiting.delete(waiter);
					waiter.grant(reserve(waiter));
				} else {
					behind = true;
				}
			}
		}

		return {
			tryAcquire(bytes) {
				if (bytes <= SMALL_BODY) return UNCOUNTED;
				const need = { bytes, ahead: 0, isAnswer: true };
				const spare = waiting.size === 0 && totalWith(need) <= capacity / 2;
				return spare ? reserve(need) : undefined;
			},

			async acquire(bytes, { signal, sent = 0 } = {}) {
				if (bytes <= SMALL_BODY) return UNCOUNTED;
				const need = { bytes, ahead: Math.min(sent, SENT_AHEAD), isAnswer: sent > 0 };
				if (fits(need, waiting.size > 0)) return reserve(need);
				if (waiting.size >= maxWaiting || signal?.aborted) {
					throw new ServerBusyError();
				}

				const { promise, resolve, reject } = Promise.withResolvers<Reservation>();
				const waiter: Waiter = { ...need, grant: resolve };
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
	const transfers = total - work;
	return {
		transfers: budget(transfers, Math.min(kept, transfers / 2), sockets),
		work: budget(work, 0, () => 0),
		// An eighth past the budgets, which slow clients may take them to. A body
		// larger than its budget, served alone, counts for no more than all of them.
		full: () => Math.min(held, total) + sockets() > total + total / 8,
	};
}
