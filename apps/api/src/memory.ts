import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

const MiB = 1024 * 1024;

/**
 * A body of this size at most is read, kept and sent without a reservation: a
 * password or a short note never waits behind files.
 */
export const SMALL_BODY = 64 * 1024;

/** How long a request waits for room before it is refused. */
export const MAX_WAIT_MS = 30_000;

/** Bytes reserved for a body, until they are given back. */
export interface Reservation {
	/** Gives the bytes back. Calling it again does nothing. */
	release(): void;
}

export interface MemoryBudget {
	/**
	 * Reserves `bytes`, first come, first served, so that small reservations
	 * never keep a large one waiting forever. One larger than the budget waits
	 * until nothing else is held, then goes alone. Rejects with ServerBusyError,
	 * nothing reserved: past MAX_WAIT_MS, once `signal` aborts, or at once when
	 * too many wait already, since a waiting request takes memory too.
	 */
	acquire(bytes: number, signal?: AbortSignal): Promise<Reservation>;
	/** Reserves `bytes` if they are free and nobody waits for them, or not at all. */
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

interface Waiter {
	readonly bytes: number;
	readonly grant: (reservation: Reservation) => void;
}

/**
 * A `total` for both budgets, a quarter of it for the work.
 *
 * Bytes given back are not free yet: V8 lets 64 MB of dropped buffers and more
 * pile up before it collects them, whatever the container's limit. They count
 * until a collection, asked for when their room is needed.
 */
export function createMemory(options: {
	readonly total: number;
	readonly maxWaitMs?: number;
	readonly collect?: () => void;
}): Memory {
	const { total, maxWaitMs = MAX_WAIT_MS, collect = fullCollection() } = options;
	const maxWaiting = Math.ceil(total / (2 * MiB));
	// Fewer dropped bytes than this are not worth a collection.
	const worthCollecting = total / 8;
	let held = 0;
	let dropped = 0;

	function budget(capacity: number): MemoryBudget {
		let reserved = 0;
		// In order of arrival, which a Set keeps.
		const waiting = new Set<Waiter>();

		const fits = (bytes: number): boolean => reserved === 0 || reserved + bytes <= capacity;

		function reserve(bytes: number): Reservation {
			if (dropped >= worthCollecting && held + dropped + bytes > total) {
				collect();
				dropped = 0;
			}
			held += bytes;
			reserved += bytes;
			let released = false;
			return {
				release() {
					if (released) return;
					released = true;
					held -= bytes;
					reserved -= bytes;
					dropped += bytes;
					admit();
				},
			};
		}

		/** Serves those who wait, in order, up to the first who does not fit yet. */
		function admit(): void {
			for (const waiter of waiting) {
				if (!fits(waiter.bytes)) return;
				waiting.delete(waiter);
				waiter.grant(reserve(waiter.bytes));
			}
		}

		function tryAcquire(bytes: number): Reservation | undefined {
			return waiting.size === 0 && fits(bytes) ? reserve(bytes) : undefined;
		}

		return {
			tryAcquire,

			async acquire(bytes, signal) {
				const free = tryAcquire(bytes);
				if (free) return free;
				if (waiting.size >= maxWaiting || signal?.aborted) {
					throw new ServerBusyError();
				}

				const { promise, resolve, reject } = Promise.withResolvers<Reservation>();
				const waiter: Waiter = { bytes, grant: resolve };
				waiting.add(waiter);
				const leave = (): void => {
					waiting.delete(waiter);
					reject(new ServerBusyError());
					// Those behind may fit where this one did not.
					admit();
				};
				const timer = setTimeout(leave, maxWaitMs);
				signal?.addEventListener("abort", leave, { once: true });
				try {
					return await promise;
				} finally {
					clearTimeout(timer);
					signal?.removeEventListener("abort", leave);
				}
			},
		};
	}

	const work = Math.floor(total / 4);
	return { transfers: budget(total - work), work: budget(work) };
}
