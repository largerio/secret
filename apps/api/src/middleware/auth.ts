import { verifyApiKeyBuffers } from "@largerio/secret-shared/auth";
import type { Context, MiddlewareHandler } from "hono";
import { cap } from "../routes/cap.js";
import { gotNoRoom } from "./bodyLimit.js";
import { problem } from "./problem.js";

const unauthorized = (c: Context) => problem(c, 401, "unauthorized", "Unauthorized");

/** The proof-of-work tokens of the requests under way. */
const inUse = new Set<string>();

/**
 * Write authentication (PROTOCOL.md): an API key the operator configured, or a
 * single-use proof-of-work token. Attached to the routes that need it
 * (routes/notes/writes.ts), it refuses every request that reaches it without
 * one: which requests those are is the routes' to say, not a path's.
 */
export function createWriteAuth(apiKeys: ReadonlyArray<string>): MiddlewareHandler {
	const apiKeyBuffers: ReadonlyArray<Buffer> = apiKeys.map((k) => Buffer.from(k));

	return async (c, next) => {
		// Use a single generic message for every failure path so a caller cannot
		// probe which auth method (API key vs PoW token) a route expects.
		const authHeader = c.req.header("authorization");
		if (authHeader) {
			const key = authHeader.replace(/^Bearer\s+/i, "");
			if (verifyApiKeyBuffers(key, apiKeyBuffers)) {
				await next();
				return;
			}

			return unauthorized(c);
		}

		const capToken = c.req.header("x-cap-token");
		if (!capToken) {
			return unauthorized(c);
		}

		// Good for one request (replay protection): no other can use it meanwhile.
		if (inUse.has(capToken)) {
			return unauthorized(c);
		}
		inUse.add(capToken);
		try {
			const { success } = await cap.validateToken(capToken, { keepToken: true });
			if (!success) {
				return unauthorized(c);
			}
			await next();
		} finally {
			// Spent, however the request ended. One turned away for want of room keeps
			// its own, for as long as it had left: its client sends it again, and has
			// solved a challenge for it already.
			if (!gotNoRoom(c)) {
				await cap.validateToken(capToken, { keepToken: false });
			}
			// Once spent, never before: it would be good for another request.
			inUse.delete(capToken);
		}
	};
}
