import { Hono, type MiddlewareHandler } from "hono";
import { describe, expect, it } from "vitest";
import {
	createCors,
	createSecurityHeaders,
	createSiteSecurityHeaders,
} from "../middleware/security.js";

describe("createSecurityHeaders", () => {
	it("adds security headers to responses", async () => {
		const app = new Hono();
		app.use("*", createSecurityHeaders());
		app.get("/test", (c) => c.json({ ok: true }));

		const res = await app.request("/test");
		expect(res.status).toBe(200);
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		expect(res.headers.get("x-frame-options")).toBe("DENY");
		expect(res.headers.get("referrer-policy")).toBe("no-referrer");
		expect(res.headers.get("cross-origin-opener-policy")).toBe("same-origin");
		expect(res.headers.get("cross-origin-resource-policy")).toBe("same-origin");
	});

	it("sets content-security-policy header", async () => {
		const app = new Hono();
		app.use("*", createSecurityHeaders());
		app.get("/test", (c) => c.json({ ok: true }));

		const res = await app.request("/test");
		const csp = res.headers.get("content-security-policy");
		expect(csp).toBeDefined();
		expect(csp).toContain("default-src 'none'");
		expect(csp).toContain("script-src 'self'");
		expect(csp).toContain("frame-ancestors 'none'");
	});

	it("denies every powerful feature, payment and USB included", async () => {
		const app = new Hono();
		app.use("*", createSecurityHeaders());
		app.get("/test", (c) => c.json({ ok: true }));

		const res = await app.request("/test");
		const permissions = res.headers.get("permissions-policy") ?? "";
		for (const feature of [
			"camera",
			"microphone",
			"geolocation",
			"gyroscope",
			"magnetometer",
			"accelerometer",
			"payment",
			"usb",
		]) {
			expect(permissions).toContain(`${feature}=()`);
		}
	});

	it("sends what the web app sends, but its CSP and resource policy", async () => {
		const headersOf = async (middleware: MiddlewareHandler) => {
			const app = new Hono();
			app.use("*", middleware);
			app.get("/test", (c) => c.text("ok"));
			return Object.fromEntries((await app.request("/test")).headers);
		};
		const common = (headers: Record<string, string>) => {
			const rest = { ...headers };
			delete rest["content-security-policy"];
			delete rest["cross-origin-resource-policy"];
			return rest;
		};

		const api = await headersOf(createSecurityHeaders());
		const site = await headersOf(createSiteSecurityHeaders(["'sha256-x'"], "cross-origin"));

		expect(api["content-security-policy"]).not.toBe(site["content-security-policy"]);
		expect(api["cross-origin-resource-policy"]).toBe("same-origin");
		expect(site["cross-origin-resource-policy"]).toBe("cross-origin");
		expect(common(api)).toEqual(common(site));
		expect(Object.keys(common(api))).toEqual(
			expect.arrayContaining([
				"strict-transport-security",
				"cross-origin-opener-policy",
				"referrer-policy",
				"x-content-type-options",
				"x-frame-options",
				"permissions-policy",
			]),
		);
	});
});

describe("createCors", () => {
	it("sets CORS headers for allowed origins", async () => {
		const app = new Hono();
		app.use("*", createCors(["http://localhost:5173"]));
		app.get("/test", (c) => c.json({ ok: true }));

		const res = await app.request("/test", {
			headers: { Origin: "http://localhost:5173" },
		});
		expect(res.status).toBe(200);
		expect(res.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
	});

	it("handles preflight requests with correct methods and headers", async () => {
		const app = new Hono();
		app.use("*", createCors(["http://localhost:5173"]));
		app.get("/test", (c) => c.json({ ok: true }));

		const res = await app.request("/test", {
			method: "OPTIONS",
			headers: {
				Origin: "http://localhost:5173",
				"Access-Control-Request-Method": "POST",
				"Access-Control-Request-Headers": "Content-Type",
			},
		});
		const allowMethods = res.headers.get("access-control-allow-methods");
		expect(allowMethods).toContain("GET");
		expect(allowMethods).toContain("POST");
		expect(allowMethods).toContain("DELETE");
		const allowHeaders = res.headers.get("access-control-allow-headers");
		expect(allowHeaders).toContain("Content-Type");
		expect(allowHeaders).toContain("X-Delete-Token");
	});

	it("sets max-age header", async () => {
		const app = new Hono();
		app.use("*", createCors(["http://example.com"]));
		app.get("/test", (c) => c.json({ ok: true }));

		const res = await app.request("/test", {
			method: "OPTIONS",
			headers: {
				Origin: "http://example.com",
				"Access-Control-Request-Method": "GET",
			},
		});
		expect(res.headers.get("access-control-max-age")).toBe("86400");
	});
});
