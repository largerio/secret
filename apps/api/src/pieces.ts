/** The most a connection is handed at a time. */
export const PIECE_LENGTH = 256 * 1024;

/**
 * A chunk in views of the same length, but for the last, a few bytes shorter:
 * never a crumb. Node takes a crumb without waiting for it to leave, and it
 * would keep the whole chunk in memory once the next one is asked for.
 */
export function* piecesOf(chunk: Uint8Array): Generator<Uint8Array> {
	const length = Math.ceil(chunk.length / Math.ceil(chunk.length / PIECE_LENGTH));
	for (let at = 0; at < chunk.length; at += length) {
		yield chunk.subarray(at, at + length);
	}
}
