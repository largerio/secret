import { type Context, Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemory } from "../memory.js";
import { createWriteAuth } from "../middleware/auth.js";
import { createBodyLimits } from "../middleware/bodyLimit.js";
import { createErrorHandler } from "../middleware/errorHandler.js";
import { cap } from "../routes/cap.js";
import { countedBody, streamed } from "./bodies.js";

vi.mock("../routes/cap.js", () => ({
	cap: {
		validateToken: vi.fn((token: string) =>
			Promise.resolve({ success: token === "valid-cap-token" }),
		),
	},
}));

/** A route guarded by write auth, as the notes routes attach it. */
function guarded(apiKeys: string[] = []): Hono {
	const app = new Hono();
	app.post("/test", createWriteAuth(apiKeys), (c) => c.json({ ok: true }));
	return app;
}

describe("createWriteAuth", () => {
	it("leaves alone a route it is not attached to", async () => {
		const app = guarded();
		app.post("/open", (c) => c.json({ ok: true }));

		const res = await app.request("/open", { method: "POST" });
		expect(res.status).toBe(200);
	});

	it("refuses any request that reaches it unauthenticated, whatever its method", async () => {
		const app = new Hono();
		const auth = createWriteAuth([]);
		app.get("/test", auth, (c) => c.json({ ok: true }));
		app.delete("/test", auth, (c) => c.json({ ok: true }));

		expect((await app.request("/test")).status).toBe(401);
		expect((await app.request("/test", { method: "DELETE" })).status).toBe(401);
	});

	it("rejects POST without Cap token or API key", async () => {
		const res = await guarded().request("/test", { method: "POST" });
		expect(res.status).toBe(401);
		const json = await res.json();
		expect(json.error).toBe("Unauthorized");
	});

	it("accepts valid API key", async () => {
		const res = await guarded(["my-key"]).request("/test", {
			method: "POST",
			headers: { Authorization: "Bearer my-key" },
		});
		expect(res.status).toBe(200);
	});

	it("rejects invalid API key", async () => {
		const res = await guarded(["my-key"]).request("/test", {
			method: "POST",
			headers: { Authorization: "Bearer wrong-key" },
		});
		expect(res.status).toBe(401);
		const json = await res.json();
		expect(json.error).toBe("Unauthorized");
	});

	it("accepts valid Cap token", async () => {
		const res = await guarded().request("/test", {
			method: "POST",
			headers: { "X-Cap-Token": "valid-cap-token" },
		});
		expect(res.status).toBe(200);
	});

	it("rejects invalid Cap token", async () => {
		const res = await guarded().request("/test", {
			method: "POST",
			headers: { "X-Cap-Token": "invalid-token" },
		});
		expect(res.status).toBe(401);
		const json = await res.json();
		expect(json.error).toBe("Unauthorized");
	});

	it("accepts an API key with a lowercase bearer scheme", async () => {
		const res = await guarded(["my-key"]).request("/test", {
			method: "POST",
			headers: { Authorization: "bearer my-key" },
		});
		expect(res.status).toBe(200);
	});

	it("prefers API key over Cap token", async () => {
		const res = await guarded(["my-key"]).request("/test", {
			method: "POST",
			headers: { Authorization: "Bearer my-key", "X-Cap-Token": "invalid-token" },
		});
		expect(res.status).toBe(200);
	});
});

// `{ keepToken: false }` is the ONLY thing preventing a solved Proof-of-Work
// token from being replayed forever. Every mock in the suite ignored the second
// argument, so dropping that option left all tests green while turning the PoW
// gate into "pay once, write forever".
describe("a proof-of-work token", () => {
	const KiB = 1024;
	/** Tokens as cap.js keeps them: there until it is asked not to keep one. */
	const issued = new Set<string>();
	const post = (app: Hono, token = "issued") =>
		app.request("/api/v1/notes", {
			method: "POST",
			headers: { "X-Cap-Token": token, "Content-Length": String(100 * KiB) },
			body: new Uint8Array(100 * KiB),
		});

	/** A route behind write auth and the body limits, as the app has them. */
	function app(handle: (c: Context) => Response | Promise<Response>, memory = roomFor(1)): Hono {
		const created = new Hono();
		created.onError(createErrorHandler({ debug: false }));
		created.use("*", createBodyLimits({ note: 1024 * KiB, chunk: 1024 * KiB }, memory));
		created.post("/api/v1/notes", createWriteAuth([]), handle);
		return created;
	}

	/** A memory with room for `count` bodies of 1 MiB, and no patience. */
	const roomFor = (count: number) =>
		createMemory({ total: count * 4096 * KiB, maxWaitMs: 1, collect: () => {}, sockets: () => 0 });

	beforeEach(() => {
		issued.clear();
		issued.add("issued");
		vi.mocked(cap.validateToken).mockImplementation((token, conf) => {
			const success = issued.has(token);
			if (conf?.keepToken !== true) issued.delete(token);
			return Promise.resolve({ success });
		});
	});

	it("is good for one request", async () => {
		const once = app((c) => c.text("ok"));
		expect((await post(once)).status).toBe(200);
		expect(issued).toEqual(new Set());
		expect((await post(once)).status).toBe(401);
	});

	it("is spent by a request its route refuses, or fails", async () => {
		const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
		const refusing = app((c) => c.text("no", 400));
		expect((await post(refusing)).status).toBe(400);
		expect((await post(refusing)).status).toBe(401);

		issued.add("issued");
		const failing = app(() => {
			throw new Error("unexpected");
		});
		expect((await post(failing)).status).toBe(500);
		expect((await post(failing)).status).toBe(401);
		quiet.mockRestore();
	});

	it("is refused to another request while the first is under way", async () => {
		const reached = Promise.withResolvers<void>();
		const over = Promise.withResolvers<void>();
		const slow = app(async (c) => {
			reached.resolve();
			await over.promise;
			return c.text("ok");
		});
		const first = post(slow);
		await reached.promise;
		expect((await post(slow)).status).toBe(401);

		over.resolve();
		expect((await first).status).toBe(200);
		expect((await post(slow)).status).toBe(401);
	});

	it("is refused while it is being spent", async () => {
		const spending = Promise.withResolvers<void>();
		const spent = Promise.withResolvers<void>();
		vi.mocked(cap.validateToken).mockImplementation(async (token, conf) => {
			if (conf?.keepToken !== true) {
				spending.resolve();
				await spent.promise;
				issued.delete(token);
			}
			return { success: issued.has(token) };
		});
		const once = app((c) => c.text("ok"));
		const first = post(once);
		await spending.promise;
		expect((await post(once)).status).toBe(401);

		spent.resolve();
		expect((await first).status).toBe(200);
		expect((await post(once)).status).toBe(401);
	});

	it("is refused to all but one of the requests that come at once", async () => {
		const once = app((c) => c.text("ok"));
		const answers = await Promise.all(Array.from({ length: 10 }, () => post(once)));
		expect(answers.map(({ status }) => status).sort()).toEqual([200, ...Array(9).fill(401)]);
	});

	it.each(["transfers", "work"] as const)(
		"is given back when there was no room for the body in the %s, for one request",
		async (budget) => {
			const memory = roomFor(1);
			const reading = app(async (c) => {
				await c.req.arrayBuffer();
				return c.text("ok");
			}, memory);
			const all = await memory[budget].acquire(4096 * KiB);
			for (let i = 0; i < 2; i++) {
				const busy = await post(reading);
				expect(busy.status).toBe(503);
				expect(await busy.json()).toMatchObject({ code: "server_busy" });
			}

			all.release();
			expect((await post(reading)).status).toBe(200);
			expect((await post(reading)).status).toBe(401);
		},
	);

	it("is not given back for a body refused as too large", async () => {
		const reading = app(async (c) => c.text(await c.req.text()));
		const refused = await reading.request("/api/v1/notes", {
			...streamed(countedBody(new Uint8Array(2048 * KiB)).stream, {
				method: "POST",
				headers: { "X-Cap-Token": "issued" },
			}),
		});
		expect(refused.status).toBe(413);
		expect((await post(reading)).status).toBe(401);
	});

	it("may come once it is issued, though it was refused before", async () => {
		const once = app((c) => c.text("ok"));
		expect((await post(once, "later")).status).toBe(401);
		issued.add("later");
		expect((await post(once, "later")).status).toBe(200);
	});
});
