import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { type AddressInfo, connect, createServer, type Server, type Socket } from "node:net";
import { type ServerType, serve } from "@hono/node-server";
// Extends Zod with `.openapi()` before `@largerio/secret-shared` builds its
// schemas, as the routes expect (the production entry point does the same).
import "@hono/zod-openapi";
import { SecretClient } from "@largerio/secret-sdk";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createDatabase } from "../db/index.js";
import { LocalStorage } from "../storage/local.js";
import { createTestApp } from "./testApp.js";

vi.mock("../routes/cap.js", () => ({
	cap: { validateToken: vi.fn(() => Promise.resolve({ success: false })) },
	createCapRoutes: () => new Hono(),
}));

const TEST_DB_PATH = "./data/interrupted-upload-test.db";
const TEST_FILES_PATH = "./data/interrupted-upload-test-files";
const CHUNK_SIZE = 64 * 1024;
const API_KEY = randomBytes(32).toString("base64url");

let sqlite: ReturnType<typeof createDatabase>["sqlite"];
let server: ServerType;
let network: Network;
let stopApp: () => void;

function removeFiles(): void {
	for (const path of [TEST_DB_PATH, `${TEST_DB_PATH}-wal`, `${TEST_DB_PATH}-shm`]) {
		rmSync(path, { force: true });
	}
	rmSync(TEST_FILES_PATH, { recursive: true, force: true });
}

/**
 * The network between the client and the server, which can lose a connection
 * the way a change of Wi-Fi does: the client knows at once, and the server
 * hears nothing more, not even that the connection is over.
 */
class Network {
	/** The bytes the client may still send before its connection is lost. */
	private left = Number.POSITIVE_INFINITY;
	private readonly lost: Socket[] = [];

	private constructor(private readonly relay: Server) {}

	static async to(port: number): Promise<Network> {
		const relay = createServer((client) => network.join(client, connect(port, "127.0.0.1")));
		const network = new Network(relay);
		await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
		return network;
	}

	get url(): string {
		return `http://127.0.0.1:${String((this.relay.address() as AddressInfo).port)}`;
	}

	/** Loses the connection in use once the client has sent `bytes` more. */
	loseAfter(bytes: number): void {
		this.left = bytes;
	}

	/** Lets the server know of the connections lost, as a proxy's timeout does. */
	reportLost(): void {
		for (const socket of this.lost.splice(0)) socket.destroy();
	}

	close(): void {
		this.reportLost();
		this.relay.close();
	}

	private join(client: Socket, upstream: Socket): void {
		client.on("data", (data: Buffer) => {
			upstream.write(data.subarray(0, this.left));
			this.left -= data.length;
			if (this.left >= 0) return;
			this.left = Number.POSITIVE_INFINITY;
			this.lost.push(upstream);
			client.removeAllListeners("data").resetAndDestroy();
		});
		upstream.on("data", (data) => client.write(data));
		client.on("close", () => {
			if (!this.lost.includes(upstream)) upstream.destroy();
		});
		upstream.on("close", () => client.destroy());
		for (const socket of [client, upstream]) socket.on("error", () => undefined);
	}
}

beforeAll(async () => {
	removeFiles();
	mkdirSync(TEST_FILES_PATH, { recursive: true });
	const database = createDatabase(TEST_DB_PATH);
	sqlite = database.sqlite;
	const { app, stop } = createTestApp({
		db: database.db,
		serverKey: randomBytes(32),
		storage: new LocalStorage(TEST_FILES_PATH),
		env: { CHUNK_SIZE: String(CHUNK_SIZE), API_KEY },
	});
	stopApp = stop;
	const port = await new Promise<number>((resolve) => {
		server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, (info: AddressInfo) =>
			resolve(info.port),
		);
	});
	network = await Network.to(port);
});

afterAll(async () => {
	network.close();
	await new Promise((resolve) => server.close(resolve));
	stopApp();
	sqlite.close();
	removeFiles();
});

describe("an upload whose connection is lost in the middle of a chunk", () => {
	it("goes on once the server has given up on it, and the note is whole", async () => {
		const refusals: unknown[] = [];
		let chunks = 0;
		const client = new SecretClient({
			baseUrl: network.url,
			apiKey: API_KEY,
			maxRetries: 100,
			retryBackoffMs: () => 20,
			fetch: async (input, init) => {
				const isChunk = String(input).includes("/chunks/");
				if (isChunk && ++chunks === 2) network.loseAfter(CHUNK_SIZE / 2);
				const res = await fetch(input, init);
				if (isChunk && !res.ok) {
					refusals.push(((await res.clone().json()) as { code?: unknown }).code);
					// The server only hears of the loss once it has refused the
					// chunk sent again: the client met the refusal for certain.
					network.reportLost();
				}
				return res;
			},
		});
		const data = new Uint8Array(randomBytes(4 * CHUNK_SIZE + 123));

		const { id, keyFragment } = await client.createNote({
			files: [{ name: "f.bin", type: "application/octet-stream", data }],
			chunkSize: CHUNK_SIZE,
			maxReads: 2,
		});

		expect(refusals.length).toBeGreaterThan(0);
		expect(new Set(refusals)).toEqual(new Set(["chunk_in_flight"]));
		const { payload } = await client.readNote(id, keyFragment);
		expect(Buffer.compare(payload.files?.[0]?.data ?? new Uint8Array(), data)).toBe(0);
	});
});
