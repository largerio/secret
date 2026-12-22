import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { Agent, request, type Server } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { type ServerType, serve } from "@hono/node-server";
// Extends Zod with `.openapi()` before `@largerio/secret-shared` builds its
// schemas, as the routes expect (the production entry point does the same).
import "@hono/zod-openapi";
import { SECRETSTREAM_ABYTES } from "@largerio/secret-crypto";
import { encodeEnvelope } from "@largerio/secret-shared";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type AppDatabase, createDatabase } from "../db/index.js";
import { notes as notesTable } from "../db/schema.js";
import { createMemory, fullCollection, ServerBusyError } from "../memory.js";
import type { NotesService } from "../notes/service.js";
import { resetStalled } from "../stall.js";
import { LocalStorage } from "../storage/local.js";
import { isFree } from "./budgets.js";
import { problemOf } from "./problems.js";
import { createTestApp, createTestNotesService } from "./testApp.js";

vi.mock("../routes/cap.js", () => ({
	cap: { validateToken: vi.fn(() => Promise.resolve({ success: false })) },
	createCapRoutes: () => new Hono(),
}));

const TEST_DB_PATH = "./data/connection-test.db";
const TEST_FILES_PATH = "./data/connection-test-files";
const CHUNK_SIZE = 64 * 1024;
const API_KEY = randomBytes(32).toString("base64url");
/** What the bodies in transfer may take, of 4 MiB in all. */
const TRANSFERS = 3 * 1024 * 1024;
const MAX_WAIT_MS = 500;
const memory = createMemory({
	total: 4 * 1024 * 1024,
	maxWaitMs: MAX_WAIT_MS,
	sockets: () => 0,
});

let sqlite: ReturnType<typeof createDatabase>["sqlite"];
let db: AppDatabase;
let storage: LocalStorage;
/** Writes notes straight into what the server serves. */
let notes: NotesService;
let server: ServerType;
let baseUrl: string;
let stopApp: () => void;
let appFetch: Hono["fetch"];

function removeFiles(): void {
	for (const path of [TEST_DB_PATH, `${TEST_DB_PATH}-wal`, `${TEST_DB_PATH}-shm`]) {
		rmSync(path, { force: true });
	}
	rmSync(TEST_FILES_PATH, { recursive: true, force: true });
}

beforeAll(async () => {
	removeFiles();
	mkdirSync(TEST_FILES_PATH, { recursive: true });
	({ db, sqlite } = createDatabase(TEST_DB_PATH));
	storage = new LocalStorage(TEST_FILES_PATH);
	const instance = {
		db,
		serverKey: randomBytes(32),
		storage,
		env: { CHUNK_SIZE: String(CHUNK_SIZE), API_KEY },
	};
	notes = createTestNotesService(instance);
	const { app, stop } = createTestApp({ ...instance, memory });
	stopApp = stop;
	appFetch = app.fetch;
	server = await listen(appFetch);
	baseUrl = `http://127.0.0.1:${String(portOf(server))}`;
});

afterEach(() => {
	vi.restoreAllMocks();
});

afterAll(async () => {
	await new Promise((resolve) => server.close(resolve));
	stopApp();
	sqlite.close();
	removeFiles();
});

// A client that sends a request right after an early error must not lose it.
// The API used to keep such a connection alive, then drop it within 500 ms
// while draining the unread body: undici reused it, and the next request
// failed with "other side closed".
describe("a connection after an error answered before the body was read", () => {
	async function refusedChunk(): Promise<Response> {
		const refused = await fetch(`${baseUrl}/api/v1/notes/upload/abcdefghijklmnopqrstuv/chunks/0`, {
			method: "PUT",
			headers: { "Content-Type": "application/octet-stream" },
			body: new Uint8Array(4 * CHUNK_SIZE),
		});
		await refused.text();
		return refused;
	}

	it.each([0, 100, 300, 450])("serves the next request %i ms later", async (delay) => {
		expect((await refusedChunk()).status).toBe(413);
		await new Promise((resolve) => setTimeout(resolve, delay));

		const next = await fetch(`${baseUrl}/api/health/live`);
		expect(next.status).toBe(200);
	});

	it("serves the next request after a refused write", async () => {
		const refused = await fetch(`${baseUrl}/api/v1/notes`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ encryptedData: "x".repeat(512 * 1024) }),
		});
		expect(refused.status).toBe(401);
		await refused.text();

		const next = await fetch(`${baseUrl}/api/health/live`);
		expect(next.status).toBe(200);
	});
});

describe("a request whose body waits for room", () => {
	const headers = { "Content-Type": "application/json", Authorization: `Bearer ${API_KEY}` };

	it("tells its client when there was none in time, and serves the next one", async () => {
		const held = await memory.transfers.acquire(TRANSFERS);
		const refused = await fetch(`${baseUrl}/api/v1/notes`, {
			method: "POST",
			headers,
			body: JSON.stringify({ encryptedData: "x".repeat(512 * 1024) }),
		});
		held.release();

		expect(refused.status).toBe(503);
		expect(refused.headers.get("retry-after")).toBe("5");
		expect(await refused.json()).toEqual(
			problemOf(503, "server_busy", "Server busy, try again shortly"),
		);
		expect((await fetch(`${baseUrl}/api/health/live`)).status).toBe(200);
	});

	it("gives its room back when its client leaves halfway through it", async () => {
		const acquire = vi.spyOn(memory.transfers, "acquire");
		const client = request(`${baseUrl}/api/v1/notes`, {
			method: "POST",
			headers: { ...headers, "Content-Length": 512 * 1024 },
			agent: false,
		});
		client.on("error", () => {});
		client.write("x".repeat(100 * 1024));
		await vi.waitFor(() => expect(acquire).toHaveBeenCalledOnce());
		await acquire.mock.results[0]?.value;
		expect(await isFree(memory.transfers, TRANSFERS)).toBe(false);
		client.destroy();

		const all = await memory.transfers.acquire(TRANSFERS);
		all.release();
	});

	it("leaves the queue when its client leaves", async () => {
		const held = await memory.transfers.acquire(TRANSFERS);
		const acquire = vi.spyOn(memory.transfers, "acquire");
		const client = request(`${baseUrl}/api/v1/notes`, {
			method: "POST",
			headers: { ...headers, "Content-Length": 512 * 1024 },
			agent: false,
		});
		client.on("error", () => {});
		client.write("{");
		await vi.waitFor(() => expect(acquire).toHaveBeenCalledOnce());
		const started = performance.now();
		client.destroy();

		await expect(acquire.mock.results[0]?.value).rejects.toThrow(ServerBusyError);
		// Not at the end of its wait: as soon as it left.
		expect(performance.now() - started).toBeLessThan(MAX_WAIT_MS - 100);
		held.release();
		expect(await isFree(memory.transfers, TRANSFERS)).toBe(true);
	});
});

describe("a read", () => {
	const SIZE = 128 * 1024;
	const linkProof = randomBytes(32);
	const declared = { hasPassword: false, expiresIn: 3600, maxReads: 0, fileCount: 1 };
	const format0 = { ...declared, opening: { format: 0, clientNonce: "nonce" } } as const;

	/** A format 0 note of `count` chunks, of the instance's length. */
	async function createChunked(count: number): Promise<string> {
		const chunk = randomBytes(CHUNK_SIZE);
		const { uploadId } = notes.openUpload({
			...format0,
			opening: { ...format0.opening, streamHeader: "header" },
			chunkCount: count,
		});
		const hash = createHash("sha256").update(chunk).digest("hex");
		for (let index = 0; index < count; index++) {
			await notes.receiveChunk({ uploadId, index, hash, readBody: () => [chunk] });
		}
		return notes.completeUpload(uploadId).id;
	}

	async function createFormat1(): Promise<string> {
		const envelope = encodeEnvelope({ ...declared, streamHeader: new Uint8Array(24) });
		const { id } = await notes.create(randomBytes(SIZE + SECRETSTREAM_ABYTES), {
			...declared,
			opening: { format: 1, envelope: Buffer.from(envelope) },
			verifiers: { link: createHash("sha256").update(linkProof).digest() },
		});
		return id;
	}

	const createWhole = async (size = SIZE) => (await notes.create(randomBytes(size), format0)).id;
	const get = { method: "GET", headers: {}, body: null };
	const post = {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ linkProof: linkProof.toString("base64") }),
	};
	const reads = [
		{ path: "", create: createWhole, init: get },
		{ path: "/raw", create: createWhole, init: get },
		{ path: "/stream", create: () => createChunked(2), init: get },
		{ path: "/reads", create: createFormat1, init: post },
	];
	const readCountOf = (id: string) =>
		db.select().from(notesTable).where(eq(notesTable.id, id)).get()?.readCount;

	it.each(reads)("of /:id$path waits for room, and costs nothing without", async (read) => {
		const id = await read.create();
		const url = `${baseUrl}/api/v1/notes/${id}${read.path}`;
		const held = await memory.transfers.acquire(TRANSFERS);
		const refused = await fetch(url, read.init);

		expect(refused.status).toBe(503);
		expect(refused.headers.get("retry-after")).toBe("5");
		expect(await refused.json()).toEqual(
			problemOf(503, "server_busy", "Server busy, try again shortly"),
		);
		expect(readCountOf(id)).toBe(0);

		held.release();
		const served = await fetch(url, read.init);
		expect(served.status).toBe(200);
		expect((await served.arrayBuffer()).byteLength).toBeGreaterThanOrEqual(SIZE);
		expect(readCountOf(id)).toBe(1);
		await vi.waitFor(async () => expect(await isFree(memory.transfers, TRANSFERS)).toBe(true));
	});

	it.each(reads)("of /:id$path leaves the queue when its client leaves", async (read) => {
		const id = await read.create();
		const held = await memory.transfers.acquire(TRANSFERS);
		const acquire = vi.spyOn(memory.transfers, "acquire");
		const client = request(`${baseUrl}/api/v1/notes/${id}${read.path}`, {
			method: read.init.method,
			headers: read.init.headers,
			agent: false,
		});
		client.on("error", () => {});
		client.end(read.init.body);
		await vi.waitFor(() => expect(acquire).toHaveBeenCalledOnce());
		const started = performance.now();
		client.destroy();

		await expect(acquire.mock.results[0]?.value).rejects.toThrow(ServerBusyError);
		expect(performance.now() - started).toBeLessThan(MAX_WAIT_MS - 100);
		held.release();
		expect(readCountOf(id)).toBe(0);
	});

	it("loads no more than its client takes, and gives its room back once it leaves", async () => {
		const count = 256;
		const id = await createChunked(count);
		const load = vi.spyOn(storage, "readChunk");
		const client = connect(portOf(server), "127.0.0.1");
		client.on("error", () => {});
		client.write(`GET /api/v1/notes/${id}/stream HTTP/1.1\r\nHost: localhost\r\n\r\n`);

		// Until the connection is full, its client having read nothing.
		let before = -1;
		await vi.waitFor(
			() => {
				const loaded = load.mock.calls.length;
				const still = loaded > 0 && loaded === before;
				before = loaded;
				expect(still).toBe(true);
			},
			{ interval: 200, timeout: 10_000 },
		);
		expect(load.mock.calls.length).toBeLessThan(count);
		expect(await isFree(memory.transfers, TRANSFERS)).toBe(false);

		client.destroy();
		await vi.waitFor(async () => expect(await isFree(memory.transfers, TRANSFERS)).toBe(true));
		expect(load.mock.calls.length).toBeLessThan(count);
	});

	// Each stands for the memory of one chunk: the instance has room for a few.
	it("keeps none of the chunks its client has taken", async () => {
		const id = await createChunked(64);
		const collect = fullCollection();
		const chunks: WeakRef<ArrayBufferLike>[] = [];
		const load = storage.readChunk.bind(storage);
		// Not a spy, which would keep what it answered.
		const watched = Object.assign(storage, {
			readChunk: async (noteId: string, index: number) => {
				const chunk = await load(noteId, index);
				chunks.push(new WeakRef(chunk.buffer));
				return chunk;
			},
		});
		const client = request(`${baseUrl}/api/v1/notes/${id}/stream`, { agent: false });
		client.on("error", () => {});
		client.end();
		let received = 0;
		const half = Promise.withResolvers<void>();
		client.on("response", (res) => {
			res.on("data", (bytes: Buffer) => {
				received += bytes.length;
				if (received > 32 * CHUNK_SIZE) {
					res.pause();
					half.resolve();
				}
			});
		});
		await half.promise;

		await vi.waitFor(() => {
			collect();
			// Those loaded ahead of the client, and the one it is at.
			const kept = chunks.slice(0, -5).filter((chunk) => chunk.deref() !== undefined);
			expect(kept).toEqual([]);
		});
		client.destroy();
		watched.readChunk = load;
		await vi.waitFor(async () => expect(await isFree(memory.transfers, TRANSFERS)).toBe(true));
	});

	it.each(["identity", "gzip"])(
		"of JSON as %s gives its room back once its client leaves",
		async (encoding) => {
			const id = await createWhole(9 * 1024 * 1024);
			const client = request(`${baseUrl}/api/v1/notes/${id}`, {
				headers: { "Accept-Encoding": encoding },
				agent: false,
			});
			client.on("error", () => {});
			client.end();
			await new Promise((resolve) => client.on("response", resolve));
			expect(await isFree(memory.transfers, TRANSFERS)).toBe(false);

			client.destroy();
			await vi.waitFor(async () => expect(await isFree(memory.transfers, TRANSFERS)).toBe(true));
		},
	);

	it("gives its room back once its client takes nothing for too long", async () => {
		const id = await createChunked(256);
		const own = await listen(appFetch);
		resetStalled(own as Server, 200);
		const client = connect(portOf(own), "127.0.0.1");
		client.on("error", () => {});
		client.write(`GET /api/v1/notes/${id}/stream HTTP/1.1\r\nHost: localhost\r\n\r\n`);
		await vi.waitFor(async () => expect(await isFree(memory.transfers, TRANSFERS)).toBe(false));

		await vi.waitFor(async () => expect(await isFree(memory.transfers, TRANSFERS)).toBe(true), {
			timeout: 5_000,
		});
		expect(readCountOf(id)).toBe(1);
		client.destroy();
		await new Promise((resolve) => own.close(resolve));
	});
});

describe("createCloseAfterError", () => {
	it("closes after an error to a request with a body", async () => {
		const res = await rawRequest({
			method: "PUT",
			path: "/api/v1/notes/upload/x/chunks/0",
			body: "x",
		});
		expect(res.status).toBe(400);
		expect(res.connection).toBe("close");
	});

	it("keeps the connection after an error to a request without a body", async () => {
		const res = await rawRequest({ method: "GET", path: "/api/v1/nothing-here" });
		expect(res.status).toBe(404);
		expect(res.connection).toBe("keep-alive");
	});

	it("keeps the connection after a success", async () => {
		const res = await rawRequest({
			method: "POST",
			path: "/api/v1/notes",
			headers: { "Content-Type": "application/json", Authorization: `Bearer ${API_KEY}` },
			body: JSON.stringify({
				encryptedData: randomBytes(64).toString("base64"),
				clientNonce: randomBytes(24).toString("base64"),
				hasPassword: false,
				expiresIn: 3600,
				maxReads: 1,
				fileCount: 0,
			}),
		});
		expect(res.status).toBe(201);
		expect(res.connection).toBe("keep-alive");
	});
});

/** A server of its own on a free port, as the instance starts one. */
function listen(fetch: (request: Request) => Response | Promise<Response>): Promise<ServerType> {
	return new Promise((resolve) => {
		const started = serve({ fetch, hostname: "127.0.0.1", port: 0 }, () => resolve(started));
	});
}

const portOf = (listening: ServerType): number => (listening.address() as AddressInfo).port;

/** node:http, which shows the Connection header fetch keeps to itself. */
function rawRequest(options: {
	method: string;
	path: string;
	headers?: Record<string, string>;
	body?: string;
}): Promise<{ status: number; connection: string | undefined }> {
	return new Promise((resolve, reject) => {
		const req = request(
			`${baseUrl}${options.path}`,
			{ method: options.method, headers: options.headers, agent: new Agent({ keepAlive: true }) },
			(res) => {
				res.resume();
				res.on("end", () =>
					resolve({ status: res.statusCode as number, connection: res.headers.connection }),
				);
			},
		);
		req.on("error", reject);
		req.end(options.body);
	});
}
