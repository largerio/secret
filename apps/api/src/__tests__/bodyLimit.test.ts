import { randomBytes } from "node:crypto";
import { type Context, Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemory, MAX_WAIT_MS, type Memory, SMALL_BODY } from "../memory.js";
import { type BodyLimits, bodyLimitsOf, createBodyLimits } from "../middleware/bodyLimit.js";
import { createErrorHandler } from "../middleware/errorHandler.js";
import { countedBody, streamed } from "./bodies.js";
import { isFree } from "./budgets.js";
import { problemOf } from "./problems.js";

const KiB = 1024;
const MiB = 1024 * KiB;

const LIMITS: BodyLimits = { note: MiB, chunk: 512 * KiB };
/** 3 MiB for the transfers, 1 for the work. */
const TOTAL = 4 * MiB;
const TRANSFERS = 3 * MiB;
const WORK = MiB;

const NOTES = "/api/v1/notes";
const UPLOAD = "/api/v1/notes/upload";
const CHUNK = "/api/v1/notes/upload/session/chunks/0";

const BUSY = problemOf(503, "server_busy", "Server busy, try again shortly");

let memory: Memory;

/** The limits before a route that handles its request with `handle`. */
function appOf(handle: (c: Context) => Response | Promise<Response>) {
	const app = new Hono();
	app.onError(createErrorHandler({ debug: false }));
	app.use("*", createBodyLimits(LIMITS, memory));
	app.all("*", handle);
	return app;
}

/** Answers with the length of the body it read whole. */
const lengthOf = async (c: Context): Promise<Response> =>
	c.text(String((await c.req.arrayBuffer()).byteLength));

/** Whether every byte is free again, once the request is over. */
async function expectAllFree(): Promise<void> {
	await new Promise((resolve) => setImmediate(resolve));
	expect(await isFree(memory.transfers, TRANSFERS)).toBe(true);
	expect(await isFree(memory.work, WORK)).toBe(true);
}

beforeEach(() => {
	memory = createMemory({ total: TOTAL, collect: () => {}, sockets: () => 0 });
});

afterEach(() => {
	vi.useRealTimers();
});

describe("bodyLimitsOf", () => {
	const config = { maxFileSize: 10 * MiB, maxFilesPerNote: 10, chunkSize: 4 * MiB };

	it("takes two chunks in one request, and a chunk with its tag in a session", () => {
		expect(bodyLimitsOf(config)).toEqual({ note: 9 * MiB, chunk: 4 * MiB + KiB });
	});

	it("follows a larger chunk, never a smaller one than the SDK's own", () => {
		expect(bodyLimitsOf({ ...config, chunkSize: 16 * MiB }).note).toBe(33 * MiB);
		expect(bodyLimitsOf({ ...config, chunkSize: MiB }).note).toBe(9 * MiB);
	});

	it("takes no more than the files the instance allows", () => {
		expect(bodyLimitsOf({ ...config, maxFileSize: MiB, maxFilesPerNote: 2 }).note).toBe(3 * MiB);
	});
});

describe("a declared body", () => {
	const declared = (path: string, size: number, body = countedBody(randomBytes(size))) => ({
		body,
		request: [
			path,
			streamed(body.stream, { method: "POST", headers: { "Content-Length": String(size) } }),
		] as const,
	});

	it.each([
		[NOTES, MiB, "payload_too_large", "Payload too large"],
		[UPLOAD, MiB, "payload_too_large", "Payload too large"],
		[CHUNK, 512 * KiB, "chunk_too_large", "Chunk too large"],
		["/api/cap/redeem", SMALL_BODY, "payload_too_large", "Payload too large"],
	])("above the limit of %s is refused unread", async (path, limit, code, detail) => {
		const app = appOf(lengthOf);
		const over = declared(path, limit + 1);
		const refused = await app.request(...over.request);

		expect(refused.status).toBe(413);
		expect(await refused.json()).toEqual(problemOf(413, code, detail));
		expect(over.body.reads()).toBe(0);

		const at = await app.request(...declared(path, limit).request);
		expect(await at.text()).toBe(String(limit));
		await expectAllFree();
	});

	it("is not read when its route answers without it", async () => {
		const { body, request } = declared(NOTES, MiB);
		const res = await appOf((c) => c.text("no", 401)).request(...request);

		expect(res.status).toBe(401);
		expect(body.reads()).toBe(0);
		await expectAllFree();
	});

	it("takes its own length, from its first read until its request is over", async () => {
		const acquire = vi.spyOn(memory.transfers, "acquire");
		const res = await appOf(async (c) => {
			expect(acquire).not.toHaveBeenCalled();
			await c.req.arrayBuffer();
			expect(acquire).toHaveBeenCalledExactlyOnceWith(100 * KiB, {
				signal: expect.any(AbortSignal),
			});
			expect(await isFree(memory.transfers, TRANSFERS - 100 * KiB + 1)).toBe(false);
			return c.text("ok");
		}).request(...declared(CHUNK, 100 * KiB).request);

		expect(res.status).toBe(200);
		await expectAllFree();
	});

	it("goes through untouched when small, with no room left at all", async () => {
		await memory.transfers.acquire(TRANSFERS);
		await memory.work.acquire(WORK);

		const res = await appOf(lengthOf).request(...declared(NOTES, SMALL_BODY).request);
		expect(await res.text()).toBe(String(SMALL_BODY));
	});

	it("waits for room before its first byte is read, then goes", async () => {
		const all = await memory.transfers.acquire(TRANSFERS);
		const { body, request } = declared(CHUNK, 100 * KiB);
		const answered = appOf(lengthOf).request(...request);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(body.reads()).toBe(0);

		all.release();
		expect(await (await answered).text()).toBe(String(100 * KiB));
		await expectAllFree();
	});

	it("is refused unread after too long a wait, and holds nothing", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const all = await memory.transfers.acquire(TRANSFERS);
		const { body, request } = declared(NOTES, 100 * KiB);
		const answered = appOf(lengthOf).request(...request);
		await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
		vi.advanceTimersByTime(MAX_WAIT_MS);

		const refused = await answered;
		expect(refused.status).toBe(503);
		expect(refused.headers.get("retry-after")).toBe("5");
		expect(await refused.json()).toEqual(BUSY);
		expect(body.reads()).toBe(0);
		all.release();
		await expectAllFree();
	});

	it("leaves the queue with its client", async () => {
		const all = await memory.transfers.acquire(TRANSFERS);
		const client = new AbortController();
		const body = countedBody(randomBytes(100 * KiB));
		const waiting = vi.spyOn(memory.transfers, "acquire");
		const answered = appOf(lengthOf).request(
			new Request(`http://localhost${CHUNK}`, {
				...streamed(body.stream, {
					method: "PUT",
					headers: { "Content-Length": String(100 * KiB) },
				}),
				signal: client.signal,
			}),
		);
		await vi.waitFor(() => expect(waiting).toHaveBeenCalled());
		client.abort();

		expect((await answered).status).toBe(503);
		expect(body.reads()).toBe(0);
		all.release();
		await expectAllFree();
	});
});

describe("a body of undeclared length", () => {
	const undeclared = (path: string, body: ReadableStream<Uint8Array>, headers = {}) =>
		[path, streamed(body, { method: "POST", headers })] as const;

	it.each([
		[NOTES, MiB, "payload_too_large", "Payload too large"],
		[UPLOAD, MiB, "payload_too_large", "Payload too large"],
		[CHUNK, 512 * KiB, "chunk_too_large", "Chunk too large"],
		["/api/cap/redeem", SMALL_BODY, "payload_too_large", "Payload too large"],
	])("is cut at the limit of %s", async (path, limit, code, detail) => {
		// Four times the limit: what follows the cut is never asked for.
		const body = countedBody(new Uint8Array(4 * limit), 32 * KiB);
		const refused = await appOf(lengthOf).request(...undeclared(path, body.stream));

		expect(refused.status).toBe(413);
		expect(await refused.json()).toEqual(problemOf(413, code, detail));
		expect(body.reads()).toBe(limit / (32 * KiB) + 1);

		const at = countedBody(new Uint8Array(limit));
		expect(await (await appOf(lengthOf).request(...undeclared(path, at.stream))).text()).toBe(
			String(limit),
		);
		await expectAllFree();
	});

	it("is refused as too large whatever its route made of the cut", async () => {
		const body = countedBody(new Uint8Array(2 * MiB));
		const app = appOf(async (c) => {
			c.header("X-Seen", "yes");
			return c.req.json().then(
				() => c.text("ok"),
				() => c.text("Malformed JSON", 400),
			);
		});
		const refused = await app.request(...undeclared(NOTES, body.stream));

		expect(refused.status).toBe(413);
		expect(refused.headers.get("content-type")).toBe("application/problem+json");
		expect(refused.headers.get("x-seen")).toBe("yes");
		expect(await refused.json()).toEqual(problemOf(413, "payload_too_large", "Payload too large"));
	});

	it("is not read when its route answers without it", async () => {
		const body = countedBody(new Uint8Array(MiB));
		const res = await appOf((c) => c.text("no", 404)).request(...undeclared(CHUNK, body.stream));

		expect(res.status).toBe(404);
		expect(body.reads()).toBe(0);
	});

	it("takes nothing while small, then its limit", async () => {
		const acquire = vi.spyOn(memory.transfers, "acquire");
		const small = countedBody(new Uint8Array(SMALL_BODY));
		await appOf(lengthOf).request(...undeclared(NOTES, small.stream));
		expect(acquire).not.toHaveBeenCalled();

		const large = countedBody(new Uint8Array(SMALL_BODY + 1));
		await appOf(lengthOf).request(...undeclared(NOTES, large.stream));
		expect(acquire).toHaveBeenCalledExactlyOnceWith(LIMITS.note, {
			signal: expect.any(AbortSignal),
		});
		await expectAllFree();
	});

	it("is what a request with a transfer encoding has, or a length that is none", async () => {
		const acquire = vi.spyOn(memory.transfers, "acquire");
		for (const headers of [
			{ "Content-Length": "100000", "Transfer-Encoding": "chunked" },
			{ "Content-Length": "a lot" },
		]) {
			const body = countedBody(new Uint8Array(100_000));
			await appOf(lengthOf).request(...undeclared(NOTES, body.stream, headers));
			expect(acquire).toHaveBeenLastCalledWith(LIMITS.note, { signal: expect.any(AbortSignal) });
		}
		expect(acquire).toHaveBeenCalledTimes(2);
	});

	it("may be missing", async () => {
		const res = await appOf(lengthOf).request(NOTES, { method: "POST" });
		expect(await res.text()).toBe("0");
	});
});

describe("the work on a body", () => {
	it.each([
		[NOTES, 5],
		[UPLOAD, 4],
	])("on %s takes %i times its size, once it is whole", async (path, copies) => {
		const acquire = vi.spyOn(memory.work, "acquire");
		const size = 100 * KiB;
		const body = countedBody(new Uint8Array(size));
		await appOf(async (c) => {
			const parsed = await c.req.arrayBuffer();
			expect(acquire).toHaveBeenCalledExactlyOnceWith(copies * size, {
				signal: expect.any(AbortSignal),
			});
			return c.text(String(parsed.byteLength));
		}).request(path, streamed(body.stream, { method: "POST" }));

		expect(acquire).toHaveBeenCalledOnce();
		await expectAllFree();
	});

	it("takes nothing for a chunk, sealed as it arrives", async () => {
		const acquire = vi.spyOn(memory.work, "acquire");
		const body = countedBody(new Uint8Array(100 * KiB));
		await appOf(lengthOf).request(CHUNK, streamed(body.stream, { method: "PUT" }));

		expect(acquire).not.toHaveBeenCalled();
	});

	it("waits its turn before the route has the end of the body, or is refused", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const all = await memory.work.acquire(WORK);
		const read = vi.fn();
		const body = countedBody(new Uint8Array(100 * KiB));
		const answered = appOf(async (c) => {
			await c.req.arrayBuffer();
			read();
			return c.text("ok");
		}).request(NOTES, streamed(body.stream, { method: "POST" }));
		await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
		expect(read).not.toHaveBeenCalled();
		vi.advanceTimersByTime(MAX_WAIT_MS);

		const refused = await answered;
		expect(refused.status).toBe(503);
		expect(await refused.json()).toEqual(BUSY);
		expect(read).not.toHaveBeenCalled();
		all.release();
		await expectAllFree();
	});
});

describe("a body cut short", () => {
	it("by its client fails in its route's terms, and gives its bytes back", async () => {
		const cut = new ReadableStream<Uint8Array>({
			start: (controller) => controller.enqueue(new Uint8Array(100 * KiB)),
			pull: (controller) => controller.error(new Error("aborted")),
		});
		const res = await appOf((c) =>
			c.req.text().then(
				() => c.text("ok"),
				(err: Error) => c.text(err.message, 400),
			),
		).request(NOTES, streamed(cut, { method: "POST" }));

		expect(res.status).toBe(400);
		expect(await res.text()).toBe("aborted");
		await expectAllFree();
	});

	it("by its route is not read further", async () => {
		const body = countedBody(new Uint8Array(MiB));
		const res = await appOf(async (c) => {
			for await (const piece of c.req.raw.body ?? []) {
				return c.text(String(piece.byteLength));
			}
			return c.text("empty");
		}).request(NOTES, streamed(body.stream, { method: "POST" }));

		expect(await res.text()).toBe(String(64 * KiB));
		expect(body.reads()).toBe(1);
		expect(body.cancelled()).toBe(true);
		await expectAllFree();
	});

	it("before its first byte leaves it unread", async () => {
		const body = countedBody(new Uint8Array(MiB));
		await appOf(async (c) => {
			await c.req.raw.body?.cancel();
			return c.text("ok");
		}).request(NOTES, streamed(body.stream, { method: "POST" }));

		expect(body.reads()).toBe(0);
	});

	it("by a route that did not wait for its turn gives it back once it comes", async () => {
		const all = await memory.transfers.acquire(TRANSFERS);
		const body = countedBody(new Uint8Array(100 * KiB));
		const waiting = vi.spyOn(memory.transfers, "acquire");
		const res = await appOf((c) => {
			void c.req.raw.body?.getReader().read();
			return c.text("ok");
		}).request(
			CHUNK,
			streamed(body.stream, { method: "PUT", headers: { "Content-Length": String(100 * KiB) } }),
		);
		expect(res.status).toBe(200);
		await vi.waitFor(() => expect(waiting).toHaveBeenCalled());
		await new Promise((resolve) => setImmediate(resolve));

		all.release();
		await expectAllFree();
	});

	it("by a route that throws gives its bytes back", async () => {
		const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
		const body = countedBody(new Uint8Array(100 * KiB));
		const res = await appOf(async (c) => {
			await c.req.arrayBuffer();
			throw new Error("unexpected");
		}).request(NOTES, streamed(body.stream, { method: "POST" }));

		expect(res.status).toBe(500);
		quiet.mockRestore();
		await expectAllFree();
	});
});

describe("a request that reads no body", () => {
	it.each(["GET", "HEAD"])("goes through untouched on %s, whatever it declares", async (method) => {
		const res = await appOf((c) => c.text("ok")).request(NOTES, {
			method,
			headers: { "Content-Length": String(100 * MiB) },
		});
		expect(res.status).toBe(200);
	});
});
