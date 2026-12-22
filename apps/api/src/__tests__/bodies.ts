/** A request body that says how often it was read. */
export interface CountedBody {
	readonly stream: ReadableStream<Uint8Array>;
	readonly reads: () => number;
	/** Whether what reads it gave up on the rest. */
	readonly cancelled: () => boolean;
}

/** `bytes` as a request body, `piece` bytes a read, which nothing reads ahead. */
export function countedBody(bytes: Uint8Array, piece = 64 * 1024): CountedBody {
	let at = 0;
	let reads = 0;
	let cancelled = false;
	const stream = new ReadableStream<Uint8Array>(
		{
			pull(controller) {
				reads++;
				if (at >= bytes.length) {
					controller.close();
					return;
				}
				controller.enqueue(bytes.slice(at, at + piece));
				at += piece;
			},
			cancel() {
				cancelled = true;
			},
		},
		{ highWaterMark: 0 },
	);
	return { stream, reads: () => reads, cancelled: () => cancelled };
}

/** A request with a body that comes as it is read: `duplex` is not in the DOM's types. */
export function streamed(
	body: ReadableStream<Uint8Array>,
	init: Omit<RequestInit, "body">,
): RequestInit {
	return { ...init, body, duplex: "half" } as RequestInit;
}
