import type { Server } from "node:http";

/** How long a client may take nothing of its answer. */
const STALL_MS = 5 * 60_000;

/**
 * Cuts off the clients that take nothing of their answer any more. What each
 * has not taken stays in memory for it: a note's chunk, in a place others may
 * be waiting for (memory.ts), and up to 4 MB in the kernel. Theirs is a reset:
 * after a close, the kernel would keep its part for minutes more.
 *
 * Node looks at an answer every `stallMs`, and leaves it another turn when some
 * of it was taken meanwhile: a client is cut off within two.
 */
export function resetStalled(server: Server, stallMs = STALL_MS): void {
	server.setTimeout(stallMs, (socket) => {
		if (socket.writableLength > 0) {
			socket.resetAndDestroy();
		} else {
			// Idle, between two requests for one: closed, as Node does by itself. The
			// kernel may still have the end of an answer to send.
			socket.destroy();
		}
	});
}
