import type { ReadNoteResponse } from "@largerio/secret-shared";
import type { TypedResponse } from "hono";
import type {
	ChunkedOpening,
	CreatedNote,
	Format0Opening,
	NoteMeta,
	NoteRead,
	NoteStream,
} from "../../notes/types.js";
import { piecesOf } from "../../pieces.js";
import { deliver } from "./delivery.js";

/** The body of a 201 to a note created, single-shot or chunked. */
export function createdBody(created: CreatedNote) {
	return {
		id: created.id,
		expiresAt: created.expiresAt.toISOString(),
		deleteToken: created.deleteToken,
	};
}

/**
 * A format 0 single-shot note's ciphertext as a binary body, its metadata in
 * headers: the answer of `GET /notes/{id}/raw`.
 */
export function rawResponse({ meta, chunks, byteLength }: NoteRead<Format0Opening>): Response {
	return new Response(deliver(chunks, piecesOf), {
		status: 200,
		headers: rawHeaders(meta, byteLength),
	});
}

/**
 * A format 0 single-shot note as JSON, its ciphertext in base64: the answer of
 * `GET /notes/{id}`. It is written as it is sent: whole, it would take five
 * times the note's size in memory.
 */
export function jsonResponse({
	meta,
	chunks,
	byteLength,
}: NoteRead<Format0Opening>): Response & TypedResponse<ReadNoteResponse, 200, "json"> {
	const { clientNonce, salt } = meta.opening;
	const fields: Omit<ReadNoteResponse, "encryptedData"> = {
		clientNonce,
		hasPassword: meta.hasPassword,
		...(salt ? { salt } : {}),
		fileCount: meta.fileCount,
		createdAt: meta.createdAt.toISOString(),
		expiresAt: meta.expiresAt.toISOString(),
	};
	const before = Buffer.from('{"encryptedData":"');
	const after = Buffer.from(`",${JSON.stringify(fields).slice(1)}`);

	function* json(ciphertext: Uint8Array): Generator<Uint8Array> {
		yield before;
		yield* base64Of(ciphertext);
		yield after;
	}

	const length = before.length + Math.ceil(byteLength / 3) * 4 + after.length;
	return new Response(deliver(chunks, json), {
		status: 200,
		headers: { "Content-Type": "application/json", "Content-Length": String(length) },
	}) as Response & TypedResponse<ReadNoteResponse, 200, "json">;
}

/**
 * A note's messages, length-prefixed, its metadata in headers: the answer of
 * `GET /notes/{id}/stream`, and of every format 1 read.
 */
export function streamResponse({ meta, chunkCount, chunks, byteLength }: NoteStream): Response {
	const headers = streamHeaders(meta, chunkCount);
	// Known for a note sent whole, so a reader can show its progress: the
	// messages, each with the 4 bytes of its length.
	if (byteLength !== undefined) {
		headers["Content-Length"] = String(byteLength + 4 * chunkCount);
	}
	return new Response(deliver(chunks, lengthPrefixed), { status: 200, headers });
}

/** Strip CRLF and null bytes to prevent HTTP header injection */
function sanitizeHeaderValue(value: string): string {
	return value.replace(/[\r\n\0]/g, "");
}

/** The headers of a format 0 single-shot note's ciphertext, `length` bytes. */
function rawHeaders(meta: NoteMeta<Format0Opening>, length: number): Record<string, string> {
	const headers = buildNoteHeaders(meta);
	headers["Content-Length"] = String(length);
	headers["X-Client-Nonce"] = sanitizeHeaderValue(meta.opening.clientNonce);
	return headers;
}

/**
 * The headers of a note's messages: their count, and for format 0 the stream
 * header, which format 1 holds in its envelope.
 */
function streamHeaders(meta: NoteMeta<ChunkedOpening>, chunkCount: number): Record<string, string> {
	const headers = buildNoteHeaders(meta);
	headers["X-Chunk-Count"] = String(chunkCount);
	if (meta.opening.format === 0) {
		headers["X-Stream-Header"] = sanitizeHeaderValue(meta.opening.streamHeader);
	}
	return headers;
}

/**
 * Response headers shared by the encrypted-blob downloads: the note's metadata,
 * and for format 0 the salt, but not the nonce or stream header, which each
 * endpoint adds. A format 1 reader has everything else in the envelope it was
 * served before it proved anything (`/exists`). User-controlled values are
 * sanitized to prevent HTTP header injection.
 */
function buildNoteHeaders(meta: NoteMeta): Record<string, string> {
	const headers: Record<string, string> = {
		"Content-Type": "application/octet-stream",
		// Force a download and forbid MIME sniffing so the still-encrypted blob
		// is never interpreted/executed in a browser context (defense in depth;
		// the global security middleware also sets nosniff).
		"Content-Disposition": "attachment",
		"X-Content-Type-Options": "nosniff",
		// A 200 without cache directives is heuristically cacheable (RFC 9111
		// §4.2.2), so a CDN or the browser cache could replay a burn-after-read
		// note after the row is gone. The global no-store middleware covers this
		// too; repeated here because these headers bypass c.json().
		"Cache-Control": "no-store",
		"X-Has-Password": String(meta.hasPassword),
		"X-File-Count": String(meta.fileCount),
		"X-Created-At": meta.createdAt.toISOString(),
		"X-Expires-At": meta.expiresAt.toISOString(),
	};
	const { opening } = meta;
	if (opening.format === 0 && opening.salt) {
		headers["X-Salt"] = sanitizeHeaderValue(opening.salt);
	}
	return headers;
}

/**
 * The framing of a note's messages: each preceded by its length, 4 bytes
 * big-endian (PROTOCOL.md).
 */
function* lengthPrefixed(message: Uint8Array): Generator<Uint8Array> {
	const length = Buffer.alloc(4);
	length.writeUInt32BE(message.length);
	yield length;
	yield* piecesOf(message);
}

/** Bytes in base64, a multiple of 3 at a time: padded at the end alone. */
function* base64Of(bytes: Uint8Array): Generator<Uint8Array> {
	const source = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const step = 3 * 64 * 1024;
	for (let at = 0; at < source.length; at += step) {
		yield Buffer.from(source.toString("base64", at, at + step));
	}
}
