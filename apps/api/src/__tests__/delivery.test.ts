import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { deliver, piecesOf } from "../routes/notes/delivery.js";

const KiB = 1024;

/** A note's chunks, which says how many were asked for, the end included. */
function chunksOf(...chunks: Uint8Array[]) {
	const cancel = vi.fn();
	let asked = 0;
	const stream = new ReadableStream<Uint8Array>(
		{
			pull(controller) {
				const chunk = chunks[asked];
				asked++;
				if (chunk) {
					controller.enqueue(chunk);
				} else {
					controller.close();
				}
			},
			cancel,
		},
		{ highWaterMark: 0 },
	);
	return { stream, asked: () => asked, cancel };
}

/** Lets a stream do all it would do by itself. */
async function settle(): Promise<void> {
	for (let turn = 0; turn < 3; turn++) {
		await new Promise((resolve) => setImmediate(resolve));
	}
}

/** One piece per byte. */
function* bytesOf(chunk: Uint8Array): Generator<Uint8Array> {
	for (const byte of chunk) yield new Uint8Array([byte]);
}

describe("piecesOf", () => {
	it.each([1, 64 * KiB + 1, 256 * KiB, 256 * KiB + 1, 1024 * KiB, 4096 * KiB + 17])(
		"cuts %i bytes evenly, without copying them",
		(size) => {
			const chunk = randomBytes(size);
			const pieces = [...piecesOf(chunk)];

			expect(Buffer.concat(pieces).equals(chunk)).toBe(true);
			expect(pieces).toHaveLength(Math.ceil(size / (256 * KiB)));
			for (const piece of pieces) {
				expect(piece.length).toBeLessThanOrEqual(256 * KiB);
				// None that Node takes without waiting for it to leave.
				expect(piece.length).toBeGreaterThan(Math.min(size - 1, 64 * KiB));
				expect(piece.buffer).toBe(chunk.buffer);
			}
		},
	);

	it("makes nothing of an empty chunk", () => {
		expect([...piecesOf(new Uint8Array())]).toEqual([]);
	});
});

describe("deliver", () => {
	it("makes a piece, or asks for a chunk, once the client has taken the last", async () => {
		const chunks = chunksOf(new Uint8Array([1, 2]), new Uint8Array(), new Uint8Array([3]));
		const cut = vi.fn(bytesOf);
		const client = deliver(chunks.stream, cut).getReader();
		await settle();
		expect(chunks.asked()).toBe(0);

		expect(await client.read()).toEqual({ done: false, value: new Uint8Array([1]) });
		expect(await client.read()).toEqual({ done: false, value: new Uint8Array([2]) });
		await settle();
		expect(chunks.asked()).toBe(1);
		expect(await client.read()).toEqual({ done: false, value: new Uint8Array([3]) });
		expect(chunks.asked()).toBe(3);
		expect(await client.read()).toEqual({ done: true, value: undefined });
		expect(chunks.asked()).toBe(4);
		expect(cut).toHaveBeenCalledTimes(3);
	});

	// node-server would keep what it can read at once until the answer ends.
	it("never has its first piece at once", async () => {
		const client = deliver(chunksOf(new Uint8Array([1])).stream, bytesOf).getReader();
		const taken = vi.fn();
		const first = client.read().then(taken);
		for (let turn = 0; turn < 100; turn++) {
			await Promise.resolve();
		}
		expect(taken).not.toHaveBeenCalled();
		await first;
		expect(taken).toHaveBeenCalledOnce();
	});

	it("leaves the rest once its client leaves", async () => {
		const chunks = chunksOf(new Uint8Array([1, 2]));
		const client = deliver(chunks.stream, bytesOf).getReader();
		await client.read();
		await client.cancel("gone");

		expect(chunks.cancel).toHaveBeenCalledExactlyOnceWith("gone");
	});

	it("fails as its source does", async () => {
		const failing = new ReadableStream<Uint8Array>({
			pull: (controller) => controller.error(new Error("disk")),
		});
		await expect(deliver(failing, bytesOf).getReader().read()).rejects.toThrow("disk");
	});
});
