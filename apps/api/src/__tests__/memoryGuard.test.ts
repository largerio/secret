import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_WAIT_MS, type Memory } from "../memory.js";
import { createErrorHandler } from "../middleware/errorHandler.js";
import { createMemoryGuard } from "../middleware/memoryGuard.js";
import { busyToHttp } from "../middleware/problem.js";
import { problemOf } from "./problems.js";

const TURN_MS = 10;

const full = vi.fn<() => boolean>();
/** The paths served, in their order. */
let served: string[];
let app: Hono;

const get = async (path: string, init?: RequestInit): Promise<Response> => app.request(path, init);

beforeEach(() => {
	vi.useFakeTimers();
	full.mockReset().mockReturnValue(false);
	served = [];
	app = new Hono();
	app.onError(createErrorHandler({ debug: false, toHttpException: busyToHttp }));
	app.use("*", createMemoryGuard({ full } as Partial<Memory> as Memory, ["/health"]));
	app.all("*", (c) => {
		served.push(c.req.path);
		return c.text("ok");
	});
});

afterEach(() => {
	vi.useRealTimers();
});

describe("createMemoryGuard", () => {
	it("lets requests through at once while there is room", async () => {
		expect((await get("/a")).status).toBe(200);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("keeps them waiting while there is none, then serves them", async () => {
		full.mockReturnValue(true);
		const waiting = get("/a");
		await vi.advanceTimersByTimeAsync(MAX_WAIT_MS / 2);
		expect(served).toEqual([]);

		full.mockReturnValue(false);
		await vi.advanceTimersByTimeAsync(TURN_MS);
		expect((await waiting).status).toBe(200);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("serves them one at a time, in their order, as far as there is room", async () => {
		full.mockReturnValue(true);
		const waiting = ["/a", "/b", "/c"].map((path) => get(path));
		await vi.advanceTimersByTimeAsync(TURN_MS);

		// The answer to the first takes the room there was.
		full.mockImplementation(() => served.length > 0);
		await vi.advanceTimersByTimeAsync(10 * TURN_MS);
		expect(served).toEqual(["/a"]);

		full.mockReturnValue(false);
		await vi.advanceTimersByTimeAsync(TURN_MS);
		expect(served).toEqual(["/a", "/b"]);
		await vi.advanceTimersByTimeAsync(TURN_MS);
		expect(served).toEqual(["/a", "/b", "/c"]);
		await Promise.all(waiting);
	});

	it("refuses who waited too long, and those behind in their time", async () => {
		full.mockReturnValue(true);
		const first = get("/a");
		await vi.advanceTimersByTimeAsync(MAX_WAIT_MS / 2);
		const second = get("/b");
		await vi.advanceTimersByTimeAsync(MAX_WAIT_MS / 2);

		const refused = await first;
		expect(refused.status).toBe(503);
		expect(refused.headers.get("retry-after")).toBe("5");
		expect(await refused.json()).toEqual(
			problemOf(503, "server_busy", "Server busy, try again shortly"),
		);
		const over = vi.fn();
		void second.then(over);
		await vi.advanceTimersByTimeAsync(MAX_WAIT_MS / 2 - 2 * TURN_MS);
		expect(over).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(3 * TURN_MS);
		expect((await second).status).toBe(503);
		expect(served).toEqual([]);
	});

	it("forgets who left, and serves the next", async () => {
		full.mockReturnValue(true);
		const client = new AbortController();
		const gone = get("/a", { signal: client.signal });
		const next = get("/b");
		await vi.advanceTimersByTimeAsync(TURN_MS);
		client.abort();
		await vi.advanceTimersByTimeAsync(TURN_MS);
		expect((await gone).status).toBe(503);

		full.mockReturnValue(false);
		await vi.advanceTimersByTimeAsync(2 * TURN_MS);
		expect((await next).status).toBe(200);
		expect(served).toEqual(["/b"]);
	});

	it("never keeps the exempt paths waiting", async () => {
		full.mockReturnValue(true);
		expect((await get("/health")).status).toBe(200);
		expect(vi.getTimerCount()).toBe(0);
	});
});
