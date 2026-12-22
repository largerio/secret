import { setImmediate as nextTurn } from "node:timers/promises";

/**
 * A note's chunks as the body of an answer, each cut into the pieces `cut`
 * makes of it: the next piece is made once the client has taken the last, and
 * the next chunk is asked for once it has taken them all.
 */
export function deliver(
	chunks: ReadableStream<Uint8Array>,
	cut: (chunk: Uint8Array) => Iterable<Uint8Array>,
): ReadableStream<Uint8Array> {
	const reader = chunks.getReader();
	let pieces: Iterator<Uint8Array> | undefined;
	let begun = false;

	/** The next piece, or undefined once the client has taken the last. */
	async function next(): Promise<Uint8Array | undefined> {
		for (;;) {
			const piece = pieces?.next();
			if (piece && !piece.done) {
				return piece.value;
			}
			// Dropped before the next is asked for, which may come in its place.
			pieces = undefined;
			const { done, value } = await reader.read();
			if (done) {
				return undefined;
			}
			pieces = cut(value)[Symbol.iterator]();
		}
	}

	return new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				if (!begun) {
					begun = true;
					// Never there at once: node-server keeps what it can read before it
					// writes the headers until the whole answer has left, and the first
					// pieces would keep their chunk.
					await nextTurn();
				}
				const piece = await next();
				if (piece) {
					controller.enqueue(piece);
				} else {
					controller.close();
				}
			},
			async cancel(reason) {
				pieces = undefined;
				await reader.cancel(reason);
			},
		},
		// Nothing made ahead of the client.
		{ highWaterMark: 0 },
	);
}
