import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { createDescription } from "../routes/description.js";

const DOCUMENT = {
	openapi: "3.1.0",
	paths: Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`/path/${i}`, { get: {} }])),
};

describe("createDescription", () => {
	it("writes the document once, compressed for those who accept it", async () => {
		const describeApi = vi.fn(() => DOCUMENT);
		const app = new Hono();
		app.use("*", async (c, next) => {
			c.header("Vary", "Origin");
			await next();
		});
		app.get(
			"/openapi.json",
			createDescription("application/json", () => JSON.stringify(describeApi())),
		);
		expect(describeApi).not.toHaveBeenCalled();

		for (const [accepted, encoding, read] of [
			[undefined, null, (body: Buffer) => body],
			["gzip, br", "br", brotliDecompressSync],
			["gzip", "gzip", gunzipSync],
			["deflate", null, (body: Buffer) => body],
		] as const) {
			const res = await app.request("/openapi.json", {
				headers: accepted === undefined ? {} : { "Accept-Encoding": accepted },
			});
			expect(res.status).toBe(200);
			expect(res.headers.get("content-type")).toBe("application/json");
			expect(res.headers.get("content-encoding")).toBe(encoding);
			expect(res.headers.get("vary")).toBe("Origin, Accept-Encoding");
			const body = read(Buffer.from(await res.arrayBuffer()));
			expect(JSON.parse(body.toString())).toEqual(DOCUMENT);
		}
		expect(describeApi).toHaveBeenCalledOnce();
	});
});
