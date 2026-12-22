import type { OpenAPIHono } from "@hono/zod-openapi";
import { problem } from "../../middleware/problem.js";
import type { NotesService } from "../../notes/service.js";
import {
	existsRoute,
	rawNoteRoute,
	readNoteRoute,
	readWithProofsRoute,
	streamNoteRoute,
} from "./openapi-routes.js";
import { jsonResponse, rawResponse, streamResponse } from "./responses.js";

/**
 * What reads a note: its state, its ciphertext in one piece or as a stream in
 * format 0, and its messages in format 1, once its proofs check out.
 */
export function registerReadRoutes(app: OpenAPIHono, notes: NotesService): void {
	// Hono answers a HEAD with the GET route and drops the body: on the reads
	// that spend, it would spend one, and burn a single-read note, without
	// delivering anything. Registered before the routes, so they never run;
	// for GET alone, which HEAD goes through, so that no other request counts
	// it as its route (`/:id` matches `POST /upload`, and logs and metrics
	// name a request by the last route that matches it).
	for (const path of ["/:id", "/:id/raw", "/:id/stream"]) {
		app.get(path, async (c, next) => {
			if (c.req.method === "HEAD") {
				c.header("Allow", "GET");
				return problem(c, 405, "method_not_allowed", "Method not allowed");
			}
			await next();
		});
	}

	app.openapi(existsRoute, (c) => {
		const info = notes.check(c.req.valid("param").id);
		if (info === undefined) {
			return c.json({ exists: false as const }, 200);
		}
		// Field by field: what the service learns about a note is not all public.
		return c.json(
			{
				exists: true as const,
				hasPassword: info.hasPassword,
				fileCount: info.fileCount,
				expiresAt: info.expiresAt.toISOString(),
				maxReads: info.maxReads,
				readCount: info.readCount,
				chunked: info.chunked,
				...(info.envelope ? { envelope: info.envelope.toString("base64") } : {}),
				...(info.passwordAttemptsLeft !== undefined
					? { passwordAttemptsLeft: info.passwordAttemptsLeft }
					: {}),
			},
			200,
		);
	});

	// The reads wait for room in memory: each is given its request's signal, so
	// that a client that has left waits no longer, and spends no read.
	app.openapi(readNoteRoute, async (c) => {
		// Its answer has format 0's fields: format 1 notes are not served here.
		return jsonResponse(await notes.read(c.req.valid("param").id, c.req.raw.signal));
	});

	app.openapi(rawNoteRoute, async (c) => {
		return rawResponse(await notes.read(c.req.valid("param").id, c.req.raw.signal));
	});

	app.openapi(streamNoteRoute, async (c) => {
		return streamResponse(await notes.stream(c.req.valid("param").id, c.req.raw.signal));
	});

	// A POST: it changes the note (a read spent, or a wrong password counted),
	// and its proofs travel in the body, out of the URLs that logs and caches
	// keep. It answers as /stream does, whether the note went up whole or in a
	// session.
	app.openapi(readWithProofsRoute, async (c) => {
		const { id } = c.req.valid("param");
		return streamResponse(await notes.readWithProofs(id, c.req.valid("json"), c.req.raw.signal));
	});
}
