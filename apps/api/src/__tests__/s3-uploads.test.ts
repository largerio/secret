import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingHttpHeaders, OutgoingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { buffer } from "node:stream/consumers";
import { crc32 } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PIECE_LENGTH } from "../pieces.js";
import { S3Storage } from "../storage/s3.js";

// The real SDK client against an endpoint: what goes over the wire, and how.
const SIZE = 5 * PIECE_LENGTH + 17;

let server: Server;
let storage: S3Storage;
/** The statuses of the next answers: 200 once there is none left. */
let statuses: number[];
let received: Array<{ headers: IncomingHttpHeaders; body: Buffer }>;

beforeEach(async () => {
	statuses = [];
	received = [];
	server = createServer(async (request, response) => {
		received.push({ headers: request.headers, body: await buffer(request) });
		response.writeHead(statuses.shift() ?? 200).end();
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	storage = new S3Storage({
		bucket: "test-bucket",
		region: "us-east-1",
		endpoint: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
		accessKeyId: "test-key",
		secretAccessKey: "test-secret",
		forcePathStyle: true,
	});
});

afterEach(async () => {
	vi.restoreAllMocks();
	await storage.close();
	server.closeAllConnections();
	server.close();
});

describe.each([
	["a chunk", (data: Buffer) => storage.saveChunk("note123", 0, data)],
	["a file note", (data: Buffer) => storage.save("note123", data)],
])("%s", (_what, upload) => {
	it("goes piece by piece, as one body", async () => {
		const data = randomBytes(SIZE);
		const write = vi.spyOn(OutgoingMessage.prototype, "write");
		await upload(data);

		const pieces = write.mock.calls.map(([piece]) => (piece as Uint8Array).length);
		expect(pieces).toHaveLength(6);
		expect(Math.max(...pieces)).toBeLessThanOrEqual(PIECE_LENGTH);

		expect(received).toHaveLength(1);
		const [request] = received;
		expect(request?.body.equals(data)).toBe(true);
		// Said beforehand, for the storage to check: not a body of unknown length.
		const checksum = Buffer.alloc(4);
		checksum.writeUInt32BE(crc32(data));
		expect(request?.headers).toMatchObject({
			"content-length": String(SIZE),
			"x-amz-content-sha256": createHash("sha256").update(data).digest("hex"),
			"x-amz-checksum-crc32": checksum.toString("base64"),
		});
		expect(request?.headers).not.toHaveProperty("transfer-encoding");
		expect(request?.headers).not.toHaveProperty("content-encoding");
	});

	it("is sent whole again after a failure", async () => {
		const data = randomBytes(SIZE);
		statuses = [500, 503];
		await upload(data);

		expect(received).toHaveLength(3);
		for (const { body } of received) {
			expect(body.equals(data)).toBe(true);
		}
	});

	it("goes at once when it is no longer than a piece", async () => {
		const write = vi.spyOn(OutgoingMessage.prototype, "write");
		const data = randomBytes(PIECE_LENGTH);
		await upload(data);

		expect(write).not.toHaveBeenCalled();
		expect(received[0]?.body.equals(data)).toBe(true);
	});
});
