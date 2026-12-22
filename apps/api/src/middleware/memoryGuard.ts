import type { MiddlewareHandler } from "hono";
import { MAX_WAIT_MS, type Memory, ServerBusyError } from "../memory.js";

/**
 * How long the memory is given to show what the last request let through takes:
 * its answer is in the kernel, and counted, by then.
 */
const TURN_MS = 10;

/**
 * Keeps requests waiting while the answers that clients leave unread fill the
 * memory (Memory.full): any answer, however short, could be the one too many.
 * They go one after the other once there is room, and get a server_busy past
 * MAX_WAIT_MS.
 *
 * Before anything is read or served, but on the `exempt` paths, which say how the
 * instance is: kept waiting, whoever watches it would take it for dead.
 */
export function createMemoryGuard(memory: Memory, exempt: readonly string[]): MiddlewareHandler {
	/** Settles once the last in line has had its turn. */
	let last: Promise<void> = Promise.resolve();

	/** Resolves when there is room, in turn, and rejects when that takes too long. */
	async function room(before: Promise<void>, signal: AbortSignal): Promise<void> {
		const end = performance.now() + MAX_WAIT_MS;
		await before;
		do {
			if (signal.aborted || performance.now() >= end) {
				throw new ServerBusyError();
			}
			await new Promise((resolve) => setTimeout(resolve, TURN_MS));
		} while (memory.full());
	}

	return async (c, next) => {
		if (!exempt.includes(c.req.path) && memory.full()) {
			const turn = room(last, c.req.raw.signal);
			last = turn.catch(() => {});
			await turn;
		}
		await next();
	};
}
