import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { piecesOf } from "../pieces.js";

const KiB = 1024;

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
