import { DEFAULT_CHUNK_SIZE } from "@largerio/secret-shared";
import type { Context, MiddlewareHandler } from "hono";
import type { AppConfig } from "../config.js";
import { type Memory, type MemoryBudget, type Reservation, SMALL_BODY } from "../memory.js";
import { busyToHttp, ProblemException, problem } from "./problem.js";

/**
 * Limit for every request body that is not a note payload: /upload/init, Cap's
 * challenge, redeem and verify. They are all small JSON documents, parsed whole
 * into memory.
 */
export const DEFAULT_BODY_LIMIT = SMALL_BODY;

export interface BodyLimits {
	/** JSON create and multipart upload: a whole encrypted note in one request. */
	readonly note: number;
	/** One secretstream chunk of a chunked upload. */
	readonly chunk: number;
}

/**
 * The limits of an instance's configuration. The SDK sends whole a note of a
 * chunk at most, of its own default size unless told the instance's; a larger
 * one goes in an upload session, a chunk in memory at a time. Two chunks leave
 * room for base64, a third more, when it goes as JSON.
 */
export function bodyLimitsOf(
	config: Pick<AppConfig, "chunkSize" | "maxFileSize" | "maxFilesPerNote">,
): BodyLimits {
	const whole = 2 * Math.max(config.chunkSize, DEFAULT_CHUNK_SIZE);
	return {
		note: Math.min(config.maxFileSize * config.maxFilesPerNote, whole) + 1024 * 1024,
		chunk: config.chunkSize + 1024, // chunk + overhead
	};
}

interface BodyRule {
	readonly maxSize: number;
	readonly tooLarge: () => ProblemException;
	/**
	 * What handling the body takes in memory once it is received, in times its
	 * size: every copy made on the way to the storage, dropped ones included.
	 */
	readonly copies: number;
}

const CHUNK_PATH = /^\/api\/v1\/notes\/upload\/[^/]+\/chunks\/[^/]+$/;

/**
 * One body limit per request, chosen by path: large for the routes that carry a
 * note, small for everything else.
 *
 * Limits used to be opt-in, one exact path at a time, so any route left out had
 * none: an unauthenticated POST to /api/cap/redeem was read into memory whatever
 * its size, and a few gigabytes were enough to take the container down.
 *
 * Nothing is read here: the route reads the body, when it asks for it, and a
 * request refused before that costs its headers. A body larger than SMALL_BODY
 * is then read once `memory` has room for it.
 */
export function createBodyLimits(limits: BodyLimits, memory: Memory): MiddlewareHandler {
	const payloadTooLarge = () =>
		new ProblemException(413, "payload_too_large", { message: "Payload too large" });

	const notes: Readonly<Record<string, BodyRule>> = {
		// The bytes, their text, the string parsed from it, the ciphertext, sealed.
		"/api/v1/notes": { maxSize: limits.note, tooLarge: payloadTooLarge, copies: 5 },
		// The bytes, the file parsed from them, its bytes, sealed.
		"/api/v1/notes/upload": { maxSize: limits.note, tooLarge: payloadTooLarge, copies: 4 },
	};
	const chunk: BodyRule = {
		maxSize: limits.chunk,
		tooLarge: () => new ProblemException(413, "chunk_too_large", { message: "Chunk too large" }),
		// Sealed as it arrives.
		copies: 0,
	};
	const other: BodyRule = { maxSize: DEFAULT_BODY_LIMIT, tooLarge: payloadTooLarge, copies: 0 };

	return async (c, next) => {
		const { method, path } = c.req;
		// Without a body to read, whatever the request declares.
		if (method === "GET" || method === "HEAD") {
			return next();
		}
		const rule = CHUNK_PATH.test(path) ? chunk : (notes[path] ?? other);
		const declared = declaredLength(c);
		if (declared !== undefined) {
			if (declared > rule.maxSize) {
				return refuse(c, rule.tooLarge());
			}
			// Node reads no further than what a request declares.
			if (declared <= SMALL_BODY) {
				return next();
			}
		}

		const source = c.req.raw;
		const body = limitBody(source, rule, declared, memory);
		c.set(REFUSAL, body.refusal);
		const { headers, signal } = source;
		const init = { method, headers, signal, body: body.stream, duplex: "half" };
		c.req.raw = new Request(source.url, init as RequestInit);
		try {
			await next();
		} finally {
			// Once the request is over: until then it refers to what it parsed, and a
			// collection asked for by the next in line would free none of it.
			setImmediate(body.release);
		}
		const refusal = body.refusal();
		if (refusal) {
			// The route could not read its body, and answered so in its own terms: 400
			// to JSON cut short, for one.
			c.res = refuse(c, refusal);
		}
	};
}

/** Where a request keeps why its body was refused, for the middlewares within. */
const REFUSAL = "bodyRefusal";

/**
 * Whether the request's body got no room in time: `server_busy` is its answer,
 * whatever its route made of a body that never came, and nothing of it is kept.
 */
export function gotNoRoom(c: Context): boolean {
	const refusal = c.get(REFUSAL) as (() => ProblemException | undefined) | undefined;
	return refusal?.()?.code === "server_busy";
}

/** The length a request gives for its body, or undefined when it gives none. */
function declaredLength(c: Context): number | undefined {
	const length = Number(c.req.header("content-length") ?? Number.NaN);
	return Number.isSafeInteger(length) && c.req.header("transfer-encoding") === undefined
		? length
		: undefined;
}

function refuse(c: Context, refusal: ProblemException): Response {
	return problem(c, refusal.status, refusal.code, refusal.message);
}

/**
 * A request's body as its route reads it: as it comes, up to its limit, and
 * past SMALL_BODY once there is room for all of it.
 */
function limitBody(
	source: Request,
	rule: BodyRule,
	declared: number | undefined,
	memory: Memory,
): {
	readonly stream: ReadableStream<Uint8Array>;
	/** Why the body was cut short, if it was. */
	readonly refusal: () => ProblemException | undefined;
	/** Gives back the memory the body took, once its request is answered. */
	readonly release: () => void;
} {
	const held: Reservation[] = [];
	let over = false;
	let refusal: ProblemException | undefined;
	let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
	let received = 0;

	function release(): void {
		over = true;
		for (const reservation of held) {
			reservation.release();
		}
	}

	/** Reserves `bytes` until the request is over, which it may be already. */
	async function reserve(budget: MemoryBudget, bytes: number): Promise<void> {
		held.push(await budget.acquire(bytes, { signal: source.signal }));
		if (over) release();
	}

	async function makeRoom(): Promise<void> {
		if (held.length === 0) {
			await reserve(memory.transfers, declared ?? rule.maxSize);
		}
	}

	/** The next bytes, or undefined at the end. */
	async function read(): Promise<Uint8Array | undefined> {
		if (declared !== undefined) {
			await makeRoom();
		}
		reader ??= source.body?.getReader();
		const next = await reader?.read();
		if (next === undefined || next.done) {
			if (received > SMALL_BODY && rule.copies > 0) {
				await reserve(memory.work, received * rule.copies);
			}
			return undefined;
		}
		received += next.value.byteLength;
		if (received > rule.maxSize) {
			throw rule.tooLarge();
		}
		if (received > SMALL_BODY) {
			await makeRoom();
		}
		return next.value;
	}

	const stream = new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				try {
					const bytes = await read();
					if (bytes) {
						controller.enqueue(bytes);
					} else {
						controller.close();
					}
				} catch (err) {
					refusal = refusalOf(err);
					controller.error(refusal ?? err);
				}
			},
			cancel: (reason) => reader?.cancel(reason),
		},
		// Nothing read ahead of the route.
		{ highWaterMark: 0 },
	);

	return { stream, refusal: () => refusal, release };
}

/** The answer to a body cut short here; undefined for one its client cut short. */
function refusalOf(err: unknown): ProblemException | undefined {
	return err instanceof ProblemException ? err : busyToHttp(err);
}
