import { createHash, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
// Extends Zod with `.openapi()` before `@largerio/secret-shared` builds its
// schemas, as the routes expect (the production entry point does the same).
import "@hono/zod-openapi";
import { SECRETSTREAM_ABYTES } from "@largerio/secret-crypto";
import {
	BODY_FLOOR,
	encodeEnvelope,
	MAX_MESSAGE_LENGTH,
	MAX_PASSWORD_ATTEMPTS,
} from "@largerio/secret-shared";
import { eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AppDatabase, createDatabase } from "../db/index.js";
import { notes as notesTable, pendingDeletions, uploadChunks } from "../db/schema.js";
import {
	createMemory,
	fullCollection,
	type Memory,
	type Reservation,
	ServerBusyError,
} from "../memory.js";
import { NoteError, type NoteErrorCode } from "../notes/errors.js";
import { assertPadded } from "../notes/padding.js";
import {
	inStorage,
	placementOf,
	servedAtOnce,
	settlePasswordAttempt,
	storedSize,
	takePasswordAttempt,
} from "../notes/rows.js";
import { createServerLayer, SEALED_CHUNK_OVERHEAD } from "../notes/serverLayer.js";
import type { NotesService } from "../notes/service.js";
import { chunkStream } from "../notes/stream.js";
import type { ChunkedOpening, NoteSettings } from "../notes/types.js";
import { noteErrorToHttp } from "../routes/notes/errorStatus.js";
import { StorageNotFoundError } from "../storage/index.js";
import { LocalStorage } from "../storage/local.js";
import { isFree } from "./budgets.js";
import { holdFirstChunkWrite } from "./storageDoubles.js";
import { createTestNotesService } from "./testApp.js";

const MiB = 1024 * 1024;

const TEST_DB_PATH = "./data/notes-service-test.db";
const TEST_FILES_PATH = "./data/notes-service-test-files";

const SETTINGS = {
	hasPassword: false,
	expiresIn: 3600,
	maxReads: 1,
	opening: { format: 0, clientNonce: "nonce" },
} as const;

const CHUNKED_SETTINGS = {
	...SETTINGS,
	opening: { format: 0, clientNonce: "nonce", streamHeader: "header" },
} as const;

// A format 1 reader's proofs. Random: the server only ever sees them, and the
// verifiers, as bytes.
const LINK_PROOF = randomBytes(32);
const PASSWORD_PROOF = randomBytes(32);
const PROOFS = { linkProof: LINK_PROOF, passwordProof: PASSWORD_PROOF };
const verifierOf = (proof: Uint8Array): Uint8Array => createHash("sha256").update(proof).digest();

// A format 1 note's one message: the smallest body there is, and its tag.
// Random: the server never opens the client's layer, it only checks lengths.
const MESSAGE = randomBytes(BODY_FLOOR + SECRETSTREAM_ABYTES);

/**
 * A format 1 note's settings: what its envelope says, the envelope, and the
 * verifiers of the proofs above.
 */
function format1Settings(
	fileCount: number,
	options: { readonly password?: boolean; readonly maxReads?: number } = {},
) {
	const declared = { fileCount, maxReads: options.maxReads ?? 1, expiresIn: 3600 };
	const argon2 = options.password
		? { argon2: { salt: new Uint8Array(16).fill(9), iterations: 3, memoryKiB: 262_144 } }
		: {};
	const envelope = Buffer.from(
		encodeEnvelope({ streamHeader: new Uint8Array(24).fill(7), ...declared, ...argon2 }),
	);
	return {
		...declared,
		hasPassword: options.password === true,
		opening: { format: 1, envelope },
		verifiers: {
			link: verifierOf(LINK_PROOF),
			...(options.password ? { password: verifierOf(PASSWORD_PROOF) } : {}),
		},
	} as const;
}

/** A format 1 note of the given messages, through its upload session. */
async function uploadFormat1(
	settings: NoteSettings<ChunkedOpening> = format1Settings(1),
	messages: readonly Buffer[] = [MESSAGE],
) {
	const session = notes.openUpload({ ...settings, chunkCount: messages.length });
	for (const [index, message] of messages.entries()) {
		await notes.receiveChunk({
			uploadId: session.uploadId,
			index,
			hash: sha256(message),
			readBody: asBody(message),
		});
	}
	return { ...notes.completeUpload(session.uploadId), settings };
}

let sqlite: ReturnType<typeof createDatabase>["sqlite"];
let db: AppDatabase;
let storage: LocalStorage;
let notes: NotesService;

function removeFiles(): void {
	for (const path of [TEST_DB_PATH, `${TEST_DB_PATH}-wal`, `${TEST_DB_PATH}-shm`]) {
		rmSync(path, { force: true });
	}
	rmSync(TEST_FILES_PATH, { recursive: true, force: true });
}

beforeEach(() => {
	removeFiles();
	mkdirSync(TEST_FILES_PATH, { recursive: true });
	({ db, sqlite } = createDatabase(TEST_DB_PATH));
	storage = new LocalStorage(TEST_FILES_PATH);
	notes = createTestNotesService({
		db,
		serverKey: randomBytes(32),
		storage,
		env: {
			CHUNK_SIZE: "4096",
			MAX_CHUNKED_FILE_SIZE: "262144",
			MAX_EXPIRY: "86400",
			MAX_FILES_PER_NOTE: "3",
		},
	});
});

afterEach(() => {
	sqlite.close();
	removeFiles();
});

async function refusal(action: () => unknown): Promise<NoteErrorCode> {
	try {
		await action();
	} catch (err) {
		if (err instanceof NoteError) return err.code;
		throw err;
	}
	throw new Error("expected a NoteError");
}

const sha256 = (data: Buffer): string => createHash("sha256").update(data).digest("hex");

/** A chunk as a request body yields it, `size` bytes at a time. */
const asBody = (data: Buffer, size = 64 * 1024) =>
	async function* (): AsyncGenerator<Uint8Array> {
		for (let at = 0; at < data.length; at += size) {
			yield data.subarray(at, at + size);
		}
	};

/** A stream's chunks, read to its end. */
async function chunksOf(chunks: ReadableStream<Uint8Array>): Promise<Buffer[]> {
	const received: Buffer[] = [];
	for await (const chunk of chunks) {
		received.push(Buffer.from(chunk));
	}
	return received;
}

/** How many chunks a note's row holds: null for a note sent whole. */
function chunkCountOf(id: string): number | null | undefined {
	return db.select().from(notesTable).where(eq(notesTable.id, id)).get()?.chunkCount;
}

/** A chunked note of the given chunks, uploaded through a session. */
async function uploadChunked(chunks: Buffer[], fileCount = 1, maxReads = 1) {
	const session = notes.openUpload({
		...CHUNKED_SETTINGS,
		maxReads,
		fileCount,
		chunkCount: chunks.length,
	});
	for (const [index, chunk] of chunks.entries()) {
		await notes.receiveChunk({
			uploadId: session.uploadId,
			index,
			hash: sha256(chunk),
			readBody: asBody(chunk),
		});
	}
	return notes.completeUpload(session.uploadId);
}

// The service is the API without HTTP: these go through it alone.
describe("the notes service", () => {
	it("serves a single-shot note once, then forgets it", async () => {
		const { id } = await notes.create(Buffer.from("ciphertext"), { ...SETTINGS, fileCount: 0 });

		expect(notes.check(id)).toMatchObject({ maxReads: 1, readCount: 0, chunked: false });

		const { chunks, byteLength, meta } = await notes.read(id);
		expect(await chunksOf(chunks)).toEqual([Buffer.from("ciphertext")]);
		expect(byteLength).toBe("ciphertext".length);
		expect(meta.opening.clientNonce).toBe("nonce");

		expect(notes.check(id)).toBeUndefined();
		expect(await refusal(() => notes.read(id))).toBe("note_not_found");
	});

	it("applies the operator's limits", async () => {
		expect(
			await refusal(() =>
				notes.create(Buffer.from("x"), { ...SETTINGS, expiresIn: 86_401, fileCount: 0 }),
			),
		).toBe("expiry_above_limit");
		expect(await refusal(() => notes.create(Buffer.from("x"), { ...SETTINGS, fileCount: 4 }))).toBe(
			"too_many_files",
		);
		// 256 KiB of files take 64 messages of 4 KiB; format 0 adds its head's
		// and a message started per file, format 1 pads 256 KiB and its head's
		// allowance to 768 KiB.
		const open = (settings: Parameters<typeof notes.openUpload>[0]) => () =>
			notes.openUpload(settings);
		expect(open({ ...CHUNKED_SETTINGS, fileCount: 1, chunkCount: 66 })).not.toThrow();
		expect(await refusal(open({ ...CHUNKED_SETTINGS, fileCount: 1, chunkCount: 67 }))).toBe(
			"too_many_chunks",
		);
		expect(open({ ...format1Settings(1), chunkCount: 192 })).not.toThrow();
		expect(await refusal(open({ ...format1Settings(1), chunkCount: 193 }))).toBe("too_many_chunks");
	});

	it("deletes a note only with its token", async () => {
		const { id, deleteToken } = await notes.create(Buffer.from("x"), {
			...SETTINGS,
			fileCount: 1,
		});

		expect(await refusal(() => notes.delete(id, "not-the-token"))).toBe("wrong_delete_token");
		await notes.delete(id, deleteToken);
		expect(await refusal(() => notes.delete(id, deleteToken))).toBe("note_not_found");
	});

	it("turns an upload session into a chunked note, served chunk by chunk", async () => {
		const first = Buffer.from("first chunk");
		const second = Buffer.from("second");
		const session = notes.openUpload({
			...CHUNKED_SETTINGS,
			fileCount: 1,
			chunkCount: 2,
		});
		const send = (index: number, chunk: Buffer) =>
			notes.receiveChunk({
				uploadId: session.uploadId,
				index,
				hash: sha256(chunk),
				readBody: asBody(chunk),
			});

		await send(0, first);
		expect(await refusal(() => notes.completeUpload(session.uploadId))).toBe("upload_incomplete");
		await send(1, second);
		const { id } = notes.completeUpload(session.uploadId);

		expect(notes.check(id)).toMatchObject({ chunked: true });
		expect(await refusal(() => notes.read(id))).toBe("note_is_chunked");

		const stream = await notes.stream(id);
		expect(stream).toMatchObject({ meta: { opening: { streamHeader: "header" } }, chunkCount: 2 });
		const received: Buffer[] = [];
		for await (const chunk of stream.chunks) {
			received.push(Buffer.from(chunk));
		}
		expect(received).toEqual([first, second]);

		// Burned by its read: gone, and its chunks purged once the stream ended.
		expect(notes.check(id)).toBeUndefined();
		await vi.waitFor(() => expect(storage.readChunk(id, 0)).rejects.toThrow(StorageNotFoundError));
	});

	it("refuses a chunk before reading it when the session or the index is wrong", async () => {
		const session = notes.openUpload({
			...CHUNKED_SETTINGS,
			fileCount: 1,
			chunkCount: 1,
		});
		const readBody = vi.fn(asBody(Buffer.from("chunk")));

		expect(
			await refusal(() =>
				notes.receiveChunk({ uploadId: session.uploadId, index: 1, hash: "", readBody }),
			),
		).toBe("chunk_out_of_range");
		expect(
			await refusal(() =>
				notes.receiveChunk({ uploadId: "no-such-session", index: 0, hash: "", readBody }),
			),
		).toBe("upload_not_found");
		expect(readBody).not.toHaveBeenCalled();
	});

	it("seals a chunk as it arrives, whatever pieces it comes in", async () => {
		const chunk = randomBytes(4096);
		const settings = { ...CHUNKED_SETTINGS, maxReads: 2, fileCount: 1, chunkCount: 1 };
		const { uploadId } = notes.openUpload(settings);
		await notes.receiveChunk({
			uploadId,
			index: 0,
			hash: sha256(chunk),
			length: chunk.length,
			readBody: asBody(chunk, 1000),
		});

		const { id } = notes.completeUpload(uploadId);
		expect(await chunksOf((await notes.stream(id)).chunks)).toEqual([chunk]);
	});

	it("stops reading a chunk once it is longer than allowed, or than announced", async () => {
		const session = notes.openUpload({ ...CHUNKED_SETTINGS, fileCount: 1, chunkCount: 1 });
		const endless = vi.fn(() => randomBytes(1024));
		const receive = (length?: number) =>
			notes.receiveChunk({
				uploadId: session.uploadId,
				index: 0,
				hash: "",
				length,
				readBody: function* () {
					while (true) yield endless();
				},
			});

		// The instance takes 4 KiB and a tag.
		expect(await refusal(() => receive())).toBe("chunk_too_large");
		expect(endless).toHaveBeenCalledTimes(5);
		expect(await refusal(() => receive(2048))).toBe("chunk_too_large");
		expect(endless).toHaveBeenCalledTimes(5 + 3);
		expect(await Array.fromAsync(storage.list())).toEqual([]);
	});

	it("refuses a second write of a chunk being written, before reading it", async () => {
		const held = holdFirstChunkWrite(storage);
		const racing = createTestNotesService({
			db,
			serverKey: randomBytes(32),
			storage: held.storage,
		});
		const session = racing.openUpload({ ...CHUNKED_SETTINGS, fileCount: 1, chunkCount: 1 });
		const chunk = Buffer.from("chunk");
		const writing = racing.receiveChunk({
			uploadId: session.uploadId,
			index: 0,
			hash: sha256(chunk),
			readBody: asBody(chunk),
		});
		await held.written;
		const readBody = vi.fn(asBody(chunk));

		expect(
			await refusal(() =>
				racing.receiveChunk({ uploadId: session.uploadId, index: 0, hash: "", readBody }),
			),
		).toBe("chunk_in_flight");
		expect(readBody).not.toHaveBeenCalled();
		expect(await refusal(() => racing.completeUpload(session.uploadId))).toBe("chunk_in_flight");
		held.release();
		await writing;
		expect(chunkCountOf(racing.completeUpload(session.uploadId).id)).toBe(1);
	});

	it("frees a chunk once its write is refused", async () => {
		const settings = { ...CHUNKED_SETTINGS, maxReads: 2, fileCount: 1, chunkCount: 1 };
		const session = notes.openUpload(settings);
		const chunk = Buffer.from("chunk");
		const send = (hash: string) =>
			notes.receiveChunk({ uploadId: session.uploadId, index: 0, hash, readBody: asBody(chunk) });

		expect(await refusal(() => send("0".repeat(64)))).toBe("chunk_hash_mismatch");
		await send(sha256(chunk));
		const { id } = notes.completeUpload(session.uploadId);
		expect(await chunksOf((await notes.stream(id)).chunks)).toEqual([chunk]);
	});

	it("refuses a chunked row it cannot serve before spending its read", async () => {
		const { id } = await uploadChunked([Buffer.from("head")], 0);
		// A corrupt row: chunked, without the stream header a reader needs.
		db.update(notesTable).set({ streamHeader: null }).where(eq(notesTable.id, id)).run();

		expect(await refusal(() => notes.stream(id))).toBe("note_corrupted");
		expect(notes.check(id)).toMatchObject({ readCount: 0 });
	});

	it("refuses a format 1 row whose envelope does not parse, before spending its read", async () => {
		const { id: whole } = await notes.create(MESSAGE, format1Settings(0));
		const { id: inSession } = await uploadFormat1();

		for (const id of [whole, inSession]) {
			db.update(notesTable)
				.set({ envelope: Buffer.from("garbage") })
				.where(eq(notesTable.id, id))
				.run();

			expect(await refusal(() => notes.readWithProofs(id, PROOFS))).toBe("note_corrupted");
			expect(notes.check(id)).toMatchObject({ readCount: 0 });
		}
	});

	it("refuses a note in another format than the read's, before spending its read", async () => {
		const settings = format1Settings(0);
		const { id } = await notes.create(MESSAGE, settings);
		const format0 = await notes.create(Buffer.from("old"), { ...SETTINGS, fileCount: 0 });
		const { id: chunked } = await uploadFormat1();

		expect(await refusal(() => notes.read(id))).toBe("note_format_mismatch");
		expect(await refusal(() => notes.read(chunked))).toBe("note_format_mismatch");
		expect(await refusal(() => notes.stream(chunked))).toBe("note_format_mismatch");
		expect(await refusal(() => notes.stream(id))).toBe("note_format_mismatch");
		expect(await refusal(() => notes.readWithProofs(format0.id, PROOFS))).toBe(
			"note_format_mismatch",
		);
		for (const note of [id, format0.id, chunked]) {
			expect(notes.check(note)).toMatchObject({ readCount: 0 });
		}

		const read = await notes.readWithProofs(id, PROOFS);
		expect(read.meta.opening.envelope).toEqual(settings.opening.envelope);
		expect(await chunksOf(read.chunks)).toEqual([MESSAGE]);
		expect(notes.check(id)).toBeUndefined();
	});

	// A reader reads a format 1 note the same way, however it went up.
	it("serves a format 1 note sent whole as its one message, as a session's are served", async () => {
		const settings = format1Settings(1);
		const { id: whole } = await notes.create(MESSAGE, settings);
		const { id: inSession } = await uploadFormat1(settings);

		for (const id of [whole, inSession]) {
			const read = await notes.readWithProofs(id, PROOFS);

			expect(read).toMatchObject({ chunkCount: 1, meta: { opening: settings.opening } });
			expect(await chunksOf(read.chunks)).toEqual([MESSAGE]);
			expect(notes.check(id)).toBeUndefined();
		}
		// Both burned: their purges run in the background.
		await vi.waitFor(() => expect(db.select().from(pendingDeletions).all()).toEqual([]));
		expect(await Array.fromAsync(storage.list())).toEqual([]);
	});
});

describe("format 1 message lengths", () => {
	const message = (bodyBytes: number): Buffer => randomBytes(bodyBytes + SECRETSTREAM_ABYTES);

	it("takes a note sent whole whose body is a size class, and refuses any other", async () => {
		for (const body of [BODY_FLOOR, 4352, 8192]) {
			const { id } = await notes.create(message(body), format1Settings(1));
			expect(notes.check(id)).toMatchObject({ chunked: false });
		}

		for (const body of [0, 1, BODY_FLOOR - 1, BODY_FLOOR + 1, 4353, 8193]) {
			expect(
				await refusal(() => notes.create(message(body), format1Settings(1))),
				String(body),
			).toBe("note_not_padded");
		}
		// Refused before anything is stored.
		expect(db.select().from(notesTable).all()).toHaveLength(3);
		expect(await Array.fromAsync(storage.list())).toHaveLength(3);
	});

	// A read frames the message with a 4-byte length. One that long is too
	// large to build here: a buffer that says it is.
	it("refuses a note sent whole whose message a read could not frame, before storing it", async () => {
		const claiming = (byteLength: number): Buffer =>
			Object.defineProperty(Buffer.from(MESSAGE), "byteLength", { value: byteLength });

		expect(
			await refusal(() => notes.create(claiming(MAX_MESSAGE_LENGTH + 1), format1Settings(1))),
		).toBe("note_too_large");
		// At the bound, its length is checked as any other's: no size class.
		expect(
			await refusal(() => notes.create(claiming(MAX_MESSAGE_LENGTH), format1Settings(1))),
		).toBe("note_not_padded");
		expect(db.select().from(notesTable).all()).toEqual([]);
		expect(await Array.fromAsync(storage.list())).toEqual([]);
	});

	it("leaves format 0 alone, whatever its length", async () => {
		const { id } = await notes.create(Buffer.from("x"), { ...SETTINGS, fileCount: 0 });

		expect(notes.check(id)).toMatchObject({ chunked: false });
	});

	it("takes a session of messages cut evenly, its last no longer, its body a size class", async () => {
		const cuts = [
			[BODY_FLOOR],
			[2048, 2048],
			[4096, 256],
			[1024, 1024, 1024, 1024],
			[3000, 3000, 2192],
		];
		for (const cut of cuts) {
			const { id } = await uploadFormat1(format1Settings(1), cut.map(message));

			expect(chunkCountOf(id), cut.join()).toBe(cut.length);
		}
	});

	it("refuses a session whose messages break the body's rules, and creates no note", async () => {
		const refused = [
			// A short message before the last.
			[2048, 1024, 1024],
			// A last message longer than the first.
			[1024, 3072],
			// A body that is not a size class.
			[2048, 2047],
			[BODY_FLOOR - 1],
			[4096, 1],
		];
		for (const cut of refused) {
			expect(
				await refusal(() => uploadFormat1(format1Settings(1), cut.map(message))),
				cut.join(),
			).toBe("note_not_padded");
		}
		expect(db.select().from(notesTable).all()).toEqual([]);
	});

	it("leaves a refused session as it was, its chunks in the storage, to complete or expire", async () => {
		const settings = format1Settings(1);
		const session = notes.openUpload({ ...settings, chunkCount: 2 });
		const send = (index: number, chunk: Buffer) =>
			notes.receiveChunk({
				uploadId: session.uploadId,
				index,
				hash: sha256(chunk),
				readBody: asBody(chunk),
			});
		await send(0, message(2048));
		await send(1, message(2047));

		expect(await refusal(() => notes.completeUpload(session.uploadId))).toBe("note_not_padded");
		expect(await refusal(() => notes.completeUpload(session.uploadId))).toBe("note_not_padded");
		expect(await Array.fromAsync(storage.list())).toHaveLength(1);

		// Sent again, under the same index, at the right length, it completes.
		await send(1, message(2048));
		const { id } = notes.completeUpload(session.uploadId);
		expect(chunkCountOf(id)).toBe(2);
	});

	// The rows record each message as the server sealed it, longer by its
	// layer, and the rules apply to the message: taken as stored, a message
	// that much short of the floor would hold it exactly, and one that holds
	// it would not.
	it("reads the messages' lengths from their sealed sizes", async () => {
		const layer = createServerLayer(randomBytes(32));
		const sealing = layer.sealChunk("aBcDeFgHiJkL", MESSAGE.length);
		sealing.add(MESSAGE);
		expect(sealing.finish()).toHaveLength(MESSAGE.length + SEALED_CHUNK_OVERHEAD);
		const settings = format1Settings(1);
		const session = notes.openUpload({ ...settings, chunkCount: 1 });
		const short = message(BODY_FLOOR - SEALED_CHUNK_OVERHEAD);
		await notes.receiveChunk({
			uploadId: session.uploadId,
			index: 0,
			hash: sha256(short),
			readBody: asBody(short),
		});

		expect(db.select().from(uploadChunks).all()).toMatchObject([
			{ sizeBytes: BODY_FLOOR + SECRETSTREAM_ABYTES },
		]);
		expect(await refusal(() => notes.completeUpload(session.uploadId))).toBe("note_not_padded");
		const { id } = await uploadFormat1(settings, [message(BODY_FLOOR)]);
		expect(chunkCountOf(id)).toBe(1);
	});

	it("refuses an empty last message, and a note of no message", () => {
		const padded = BODY_FLOOR + SECRETSTREAM_ABYTES;

		expect(() => assertPadded([padded])).not.toThrow();
		// The body adds up, but its last message holds nothing, or less than a tag.
		expect(() => assertPadded([padded, SECRETSTREAM_ABYTES])).toThrow(NoteError);
		expect(() => assertPadded([padded + 1, SECRETSTREAM_ABYTES - 1])).toThrow(NoteError);
		expect(() => assertPadded([])).toThrow(NoteError);
	});
});

describe("format 1 proofs, in the service", () => {
	it("tells what a reader needs to prove anything, and spends nothing for it", async () => {
		const plain = await notes.create(MESSAGE, format1Settings(0));
		const withPassword = await notes.create(MESSAGE, format1Settings(0, { password: true }));
		const format0 = await notes.create(Buffer.from("x"), { ...SETTINGS, fileCount: 0 });

		expect(notes.check(plain.id)).toEqual(
			expect.objectContaining({
				envelope: format1Settings(0).opening.envelope,
			}),
		);
		expect(notes.check(plain.id)).not.toHaveProperty("passwordAttemptsLeft");
		expect(notes.check(withPassword.id)).toMatchObject({
			hasPassword: true,
			passwordAttemptsLeft: MAX_PASSWORD_ATTEMPTS,
		});
		expect(notes.check(format0.id)).not.toHaveProperty("envelope");
		expect(notes.check(format0.id)).not.toHaveProperty("passwordAttemptsLeft");
	});

	it("refuses a wrong link proof without counting anything, whatever the password proof", async () => {
		const { id } = await notes.create(MESSAGE, format1Settings(0, { password: true }));

		expect(
			await refusal(() =>
				notes.readWithProofs(id, { linkProof: PASSWORD_PROOF, passwordProof: PASSWORD_PROOF }),
			),
		).toBe("wrong_link_proof");
		expect(notes.check(id)).toMatchObject({
			readCount: 0,
			passwordAttemptsLeft: MAX_PASSWORD_ATTEMPTS,
		});
	});

	it("counts wrong passwords over the note's life, and deletes it on the last", async () => {
		const { id } = await notes.create(MESSAGE, format1Settings(1, { password: true, maxReads: 0 }));
		const wrong = { linkProof: LINK_PROOF, passwordProof: LINK_PROOF };

		expect(await refusal(() => notes.readWithProofs(id, { linkProof: LINK_PROOF }))).toBe(
			"password_proof_missing",
		);
		expect(await refusal(() => notes.readWithProofs(id, wrong))).toBe("wrong_password");
		// A read that succeeds does not reset the count.
		expect((await notes.readWithProofs(id, PROOFS)).chunkCount).toBe(1);
		expect(notes.check(id)).toMatchObject({ passwordAttemptsLeft: MAX_PASSWORD_ATTEMPTS - 1 });

		for (let left = MAX_PASSWORD_ATTEMPTS - 2; left > 0; left -= 1) {
			expect(await refusal(() => notes.readWithProofs(id, wrong))).toBe("wrong_password");
			expect(notes.check(id)).toMatchObject({ passwordAttemptsLeft: left });
		}
		// The last one it takes: refused like the others, and the note is gone.
		expect(await refusal(() => notes.readWithProofs(id, wrong))).toBe("wrong_password");

		expect(notes.check(id)).toBeUndefined();
		expect(await refusal(() => notes.readWithProofs(id, PROOFS))).toBe("note_not_found");
		// Its file is purged, as a burn's would be.
		await vi.waitFor(() => expect(db.select().from(pendingDeletions).all()).toEqual([]));
		expect(await Array.fromAsync(storage.list())).toEqual([]);
	});

	it("takes no attempt on a note that is gone, and settles none", () => {
		expect(takePasswordAttempt(db, "no-such-note")).toEqual({ status: "missing" });
		for (const proven of [true, false]) {
			expect(() => settlePasswordAttempt(db, "no-such-note", proven)).toThrow(
				expect.objectContaining({ code: "note_not_found" }),
			);
		}
	});

	it("ignores a password proof sent for a note without a password", async () => {
		const { id } = await notes.create(MESSAGE, format1Settings(0));

		const read = await notes.readWithProofs(id, {
			linkProof: LINK_PROOF,
			passwordProof: LINK_PROOF,
		});

		expect(await chunksOf(read.chunks)).toEqual([MESSAGE]);
	});

	// The routes always give a format 1 write its verifiers (the request schemas
	// require them). A write that came without would make a note no proof opens:
	// refused as the corrupt note it is, never served.
	it("never serves a format 1 note written without verifiers", async () => {
		const { verifiers: _, ...settings } = format1Settings(1);
		const { id } = await notes.create(MESSAGE, settings);

		expect(await refusal(() => notes.readWithProofs(id, PROOFS))).toBe("note_corrupted");
		expect(await refusal(() => uploadFormat1(settings))).toBe("upload_corrupted");
	});
});

describe("the server layer's verifiers", () => {
	const serverKey = randomBytes(32);
	const layer = createServerLayer(serverKey);
	const id = "aBcDeFgHiJkL";
	const verifier = verifierOf(LINK_PROOF);
	const passwordVerifier = verifierOf(PASSWORD_PROOF);
	const envelope = format1Settings(0, { password: true }).opening.envelope;
	const withoutPassword = format1Settings(0).opening.envelope;

	it("seals a verifier as PROTOCOL.md says: HMAC-SHA256 of its role, the id, the envelope's hash and the verifier, under an HKDF key", () => {
		const key = Buffer.from(
			hkdfSync("sha256", serverKey, new Uint8Array(32), "secret/server verifier", 32),
		);
		const expected = (role: string, writers: Uint8Array) =>
			createHmac("sha256", key)
				.update(
					Buffer.concat([
						Buffer.from(role, "ascii"),
						Buffer.from([0]),
						Buffer.from(id, "ascii"),
						createHash("sha256").update(envelope).digest(),
						writers,
					]),
				)
				.digest();

		const sealed = layer.sealVerifiers(id, envelope, {
			link: verifier,
			password: passwordVerifier,
		});

		expect(sealed).toEqual({
			link: expected("link", verifier),
			password: expected("password", passwordVerifier),
		});
		expect(sealed.link.equals(Buffer.from(verifier))).toBe(false);
	});

	it("binds a sealed verifier to its role, its note and its envelope", () => {
		const { link } = layer.sealVerifiers(id, envelope, { link: verifier });

		// The same verifier, sealed as the password's, for another note, or with
		// another envelope: none is the link's.
		const asPassword = layer.sealVerifiers(id, envelope, {
			link: passwordVerifier,
			password: verifier,
		}).password;
		const elsewhere = layer.sealVerifiers("zYxWvUtSrQpO", envelope, { link: verifier }).link;
		const otherEnvelope = layer.sealVerifiers(id, withoutPassword, { link: verifier }).link;
		for (const sealed of [asPassword, elsewhere, otherEnvelope]) {
			expect(sealed).toHaveLength(32);
			expect(sealed?.equals(link)).toBe(false);
		}
	});

	it("checks a proof against the verifier sealed for its role, its note and its envelope", () => {
		const { link, password } = layer.sealVerifiers(id, envelope, {
			link: verifier,
			password: passwordVerifier,
		});

		expect(layer.proves(id, envelope, "link", LINK_PROOF, link)).toBe(true);
		expect(password && layer.proves(id, envelope, "password", PASSWORD_PROOF, password)).toBe(true);
		expect(layer.proves(id, envelope, "link", PASSWORD_PROOF, link)).toBe(false);
		// The link's verifier taken for the password's: the link's proof does not
		// open it as the password's.
		expect(layer.proves(id, envelope, "password", LINK_PROOF, link)).toBe(false);
		// With its envelope rewritten, or moved to another note, a verifier proves
		// nothing; nor does the verifier sent as a proof.
		expect(layer.proves(id, withoutPassword, "link", LINK_PROOF, link)).toBe(false);
		expect(layer.proves("zYxWvUtSrQpO", envelope, "link", LINK_PROOF, link)).toBe(false);
		expect(layer.proves(id, envelope, "link", verifier, link)).toBe(false);
		// Under another instance key, nothing matches either.
		expect(createServerLayer(randomBytes(32)).proves(id, envelope, "link", LINK_PROOF, link)).toBe(
			false,
		);
	});
});

describe("where a note is stored", () => {
	it("tells the database, a file and chunks apart", () => {
		expect(placementOf({ filePath: null, chunkCount: null })).toBe("database");
		expect(placementOf({ filePath: null, chunkCount: 0 })).toBe("database");
		expect(placementOf({ filePath: "x", chunkCount: null })).toBe("file");
		expect(placementOf({ filePath: null, chunkCount: 3 })).toBe("chunks");
	});

	it("leaves something to purge only for a file or chunks", () => {
		expect(inStorage({ filePath: null, chunkCount: null })).toBe(false);
		expect(inStorage({ filePath: "x", chunkCount: null })).toBe(true);
		expect(inStorage({ filePath: null, chunkCount: 3 })).toBe(true);
	});
});

describe("the memory a read takes", () => {
	const KiB = 1024;
	const CHUNK = 128 * KiB;
	/** What the transfers may take, of 4 MiB in all. */
	const TRANSFERS = 3 * KiB * KiB;
	let memory: Memory;

	beforeEach(() => {
		memory = createMemory({
			total: 4 * KiB * KiB,
			maxWaitMs: 50,
			collect: () => {},
			sockets: () => 0,
		});
		notes = createTestNotesService({
			db,
			serverKey: randomBytes(32),
			storage,
			memory,
			env: { CHUNK_SIZE: String(CHUNK) },
		});
	});

	// Read more than once: a burned note would be purged on the way.
	const settings = (fileCount: number) => ({ ...SETTINGS, maxReads: 3, fileCount });
	/** A format 1 note's one message, of the size class `bytes`. */
	const message = (bytes: number): Buffer => randomBytes(bytes + SECRETSTREAM_ABYTES);
	const whole = async (content: Buffer, settings: NoteSettings) => ({
		id: (await notes.create(content, settings)).id,
		content: [content],
	});

	/** The five ways a note is stored and read, each of a note that takes its turn. */
	const reads: readonly {
		readonly note: string;
		/** Its length, a power of 2 that is a size class. */
		readonly create: (
			length: number,
		) => Promise<{ readonly id: string; readonly content: readonly Buffer[] }>;
		readonly read: (
			id: string,
			signal?: AbortSignal,
		) => Promise<{ readonly chunks: ReadableStream<Uint8Array> }>;
	}[] = [
		{
			note: "a format 0 note without files",
			create: (length) => whole(randomBytes(length), settings(0)),
			read: (id, signal) => notes.read(id, signal),
		},
		{
			note: "a format 0 note with files",
			create: (length) => whole(randomBytes(length), settings(1)),
			read: (id, signal) => notes.read(id, signal),
		},
		{
			note: "a format 0 note sent in a session",
			create: async (length) => {
				const content = [length, length, 100].map((size) => randomBytes(size));
				return { id: (await uploadChunked(content, 1, 3)).id, content };
			},
			read: (id, signal) => notes.stream(id, signal),
		},
		{
			note: "a format 1 note sent whole",
			create: (length) => whole(message(length), format1Settings(1, { maxReads: 3 })),
			read: (id, signal) => notes.readWithProofs(id, PROOFS, signal),
		},
		{
			note: "a format 1 note sent in a session",
			create: async (length) => {
				const content = [message(length / 2), message(length / 2)];
				return {
					id: (await uploadFormat1(format1Settings(1, { maxReads: 3 }), content)).id,
					content,
				};
			},
			read: (id, signal) => notes.readWithProofs(id, PROOFS, signal),
		},
	];
	const LARGE = CHUNK;

	describe.each(reads)("for $note", ({ create, read }) => {
		it("is waited for before anything is loaded or spent", async () => {
			const { id, content } = await create(LARGE);
			const loads = [vi.spyOn(storage, "read"), vi.spyOn(storage, "readChunk")];
			const all = await memory.transfers.acquire(TRANSFERS);
			const reading = read(id);
			await new Promise((resolve) => setImmediate(resolve));
			for (const load of loads) {
				expect(load).not.toHaveBeenCalled();
			}
			expect(notes.check(id)).toMatchObject({ readCount: 0 });

			all.release();
			expect(await chunksOf((await reading).chunks)).toEqual(content);
			expect(notes.check(id)).toMatchObject({ readCount: 1 });
			expect(await isFree(memory.transfers, TRANSFERS)).toBe(true);
		});

		it("costs no read when there is none in time, nor once the reader leaves", async () => {
			const { id, content } = await create(LARGE);
			const all = await memory.transfers.acquire(TRANSFERS);
			await expect(read(id)).rejects.toThrow(ServerBusyError);

			const reader = new AbortController();
			const reading = expect(read(id, reader.signal)).rejects.toThrow(ServerBusyError);
			reader.abort();
			await reading;

			all.release();
			expect(notes.check(id)).toMatchObject({ readCount: 0 });
			expect(await chunksOf((await read(id)).chunks)).toEqual(content);
		});

		it("stays taken until the reader has had it all", async () => {
			const { id, content } = await create(LARGE);
			const reader = (await read(id)).chunks.getReader();
			for (const chunk of content) {
				expect(Buffer.from((await reader.read()).value ?? []).equals(chunk)).toBe(true);
				expect(await isFree(memory.transfers, TRANSFERS)).toBe(false);
			}

			expect((await reader.read()).done).toBe(true);
			await vi.waitFor(async () => expect(await isFree(memory.transfers, TRANSFERS)).toBe(true));
		});

		it("is given back by a reader that leaves", async () => {
			const { id } = await create(LARGE);
			const { chunks } = await read(id);
			expect(await isFree(memory.transfers, TRANSFERS)).toBe(false);
			await chunks.cancel();
			await vi.waitFor(async () => expect(await isFree(memory.transfers, TRANSFERS)).toBe(true));
		});

		it("is given back when the note expired while it was waited for", async () => {
			const { id } = await create(LARGE);
			const all = await memory.transfers.acquire(TRANSFERS);
			const reading = refusal(() => read(id));
			const past = new Date(Date.now() - 1000);
			db.update(notesTable).set({ expiresAt: past }).where(eq(notesTable.id, id)).run();
			all.release();

			expect(await reading).toBe("note_not_found");
			expect(await isFree(memory.transfers, TRANSFERS)).toBe(true);
			const row = db.select().from(notesTable).where(eq(notesTable.id, id)).get();
			expect(row?.readCount).toBe(0);
		});

		it("is not waited for by a small note", async () => {
			const { id, content } = await create(16 * KiB);
			await memory.transfers.acquire(TRANSFERS);
			expect(await chunksOf((await read(id)).chunks)).toEqual(content);
		});
	});

	it("is never short for a chunked note once its read has begun", async () => {
		const content = Array.from({ length: 6 }, () => randomBytes(CHUNK));
		const { id } = await uploadChunked(content, 1, 3);
		const all = await memory.transfers.acquire(TRANSFERS - MiB);
		const load = vi.spyOn(storage, "readChunk");
		const reader = (await notes.stream(id)).chunks.getReader();
		const waiting = memory.transfers.acquire(MiB);

		// Its one place, chunk after chunk: loaded when the last has been taken.
		for (const [index, chunk] of content.entries()) {
			expect(Buffer.from((await reader.read()).value ?? []).equals(chunk)).toBe(true);
			expect(load).toHaveBeenCalledTimes(index + 1);
		}
		expect((await reader.read()).done).toBe(true);
		all.release();
		(await waiting).release();
		expect(await isFree(memory.transfers, TRANSFERS)).toBe(true);
	});

	it("is what the note has stored, or its longest chunk", () => {
		const row = { encryptedData: Buffer.alloc(0), filePath: null, chunkCount: null, sizeBytes: 0 };
		const longest = 4 * KiB;
		expect(servedAtOnce({ ...row, encryptedData: Buffer.alloc(100) }, longest)).toBe(100);
		expect(storedSize({ ...row, encryptedData: Buffer.alloc(100) })).toBe(100);
		expect(servedAtOnce({ ...row, filePath: "x", sizeBytes: 9 * KiB }, longest)).toBe(9 * KiB);

		const chunked = (chunkCount: number, sizeBytes: number) =>
			servedAtOnce({ ...row, chunkCount, sizeBytes }, longest);
		expect(chunked(1, KiB)).toBe(KiB);
		expect(chunked(5, 17 * KiB)).toBe(longest);
		expect(storedSize({ ...row, chunkCount: 5, sizeBytes: 17 * KiB })).toBe(17 * KiB);
		// Written when the instance took longer chunks.
		expect(chunked(2, 15 * KiB)).toBe(7.5 * KiB);
	});

	it("is taken for the most there was when the row does not say", () => {
		const row = { encryptedData: Buffer.alloc(0), sizeBytes: 0 };
		expect(servedAtOnce({ ...row, filePath: "x", chunkCount: null }, 4 * KiB)).toBe(128 * MiB);
		expect(servedAtOnce({ ...row, filePath: null, chunkCount: 1000 }, 4 * MiB)).toBe(4 * MiB);
	});
});

describe("chunkStream", () => {
	/** A place in memory, and whether it is still held. */
	function place() {
		const release = vi.fn();
		const renew = vi.fn();
		return { release, renew, held: () => release.mock.calls.length === 0 };
	}

	/** A stream of `count` chunks, each load settled by hand. */
	function heldStream(count: number, sparePlace: () => Reservation | undefined = () => undefined) {
		const loads: PromiseWithResolvers<Buffer>[] = [];
		const first = place();
		const onEnd = vi.fn(async () => {});
		const chunks = chunkStream({
			count,
			first: Buffer.from("first"),
			place: first,
			sparePlace,
			load: () => {
				const load = Promise.withResolvers<Buffer>();
				loads.push(load);
				return load.promise;
			},
			onEnd,
		});
		return { reader: chunks.getReader(), loads, first, onEnd };
	}

	const settle = () => new Promise((resolve) => setImmediate(resolve));

	it("loads nothing before the reader asks", async () => {
		const { loads } = heldStream(3, place);
		await settle();
		expect(loads).toHaveLength(0);
	});

	it("loads each chunk in the place of the last when there is none to spare", async () => {
		const { reader, loads, first, onEnd } = heldStream(3);
		await reader.read();
		expect(loads).toHaveLength(0);

		for (const text of ["second", "third"]) {
			const reading = reader.read();
			await settle();
			loads.at(-1)?.resolve(Buffer.from(text));
			expect(Buffer.from((await reading).value ?? []).toString()).toBe(text);
		}
		expect(loads).toHaveLength(2);
		expect(first.renew).toHaveBeenCalledTimes(2);
		expect(first.held()).toBe(true);
		expect(onEnd).not.toHaveBeenCalled();

		expect((await reader.read()).done).toBe(true);
		await settle();
		expect(first.held()).toBe(false);
		expect(onEnd).toHaveBeenCalledOnce();
	});

	it("has let go of a chunk by the time another takes its place", async () => {
		const collect = fullCollection();
		const kept: boolean[] = [];
		let last: WeakRef<Buffer> | undefined;
		const chunkOf = (): Buffer => {
			const chunk = Buffer.allocUnsafeSlow(MiB);
			last = new WeakRef(chunk);
			return chunk;
		};
		const renew = (): void => {
			collect();
			kept.push(last?.deref() !== undefined);
		};
		const chunks = chunkStream({
			count: 4,
			first: chunkOf(),
			place: { renew, release: () => {} },
			sparePlace: () => undefined,
			load: async () => chunkOf(),
			onEnd: async () => {},
		});
		const reader = chunks.getReader();
		for (let read = 0; read < 4; read++) {
			await reader.read();
			await settle();
		}
		expect(kept).toEqual([false, false, false]);
	});

	it("loads four chunks ahead of the reader while there is room", async () => {
		const spares: ReturnType<typeof place>[] = [];
		const { reader, loads, first } = heldStream(7, () => {
			const spare = place();
			spares.push(spare);
			return spare;
		});
		await reader.read();
		expect(loads).toHaveLength(4);

		// The next chunk takes the place of the last, and leaves its own to others.
		loads[0]?.resolve(Buffer.from("second"));
		await reader.read();
		expect(first.held()).toBe(true);
		expect(first.renew).not.toHaveBeenCalled();
		expect(loads).toHaveLength(5);
		expect(spares.map((spare) => spare.held())).toEqual([false, true, true, true, true]);
	});

	it("gives every place back once a load fails, when no load needs it any more", async () => {
		const spares = [place(), place()];
		const unused = [...spares];
		const { reader, loads, first, onEnd } = heldStream(4, () => unused.shift());
		await reader.read();
		loads[0]?.reject(new Error("disk"));
		await expect(reader.read()).rejects.toThrow("disk");
		await settle();

		expect(onEnd).toHaveBeenCalledOnce();
		expect([first, ...spares].map((each) => each.held())).toEqual([false, false, true]);
		loads[1]?.resolve(Buffer.from("late"));
		await settle();
		expect(spares[1]?.held()).toBe(false);
	});

	it("ends once when a cancel races a chunk still loading, which keeps its place", async () => {
		const { reader, loads, first, onEnd } = heldStream(2);
		expect(Buffer.from((await reader.read()).value ?? [])).toEqual(Buffer.from("first"));
		// Let the pull for the second chunk start and wait on its load.
		const waiting = reader.read();
		await settle();
		await reader.cancel();
		expect(await waiting).toEqual({ done: true, value: undefined });
		expect(onEnd).toHaveBeenCalledOnce();
		expect(first.held()).toBe(true);

		// The chunk lands after the cancel: it cannot be enqueued, and must not
		// end the stream a second time.
		loads[0]?.resolve(Buffer.from("late"));
		await settle();
		expect(first.held()).toBe(false);
		expect(onEnd).toHaveBeenCalledOnce();
	});
});

describe("noteErrorToHttp", () => {
	it("answers a refusal with its status and message, and keeps its cause", () => {
		const cause = new Error("tag mismatch");
		const http = noteErrorToHttp(new NoteError("note_corrupted", { cause }));

		expect(http).toBeInstanceOf(HTTPException);
		expect(http?.status).toBe(500);
		expect(http?.message).toBe("Failed to decrypt note");
		expect(http?.cause).toBe(cause);
		expect(noteErrorToHttp(new NoteError("note_not_found"))?.status).toBe(404);
	});

	it("leaves any other error alone", () => {
		expect(noteErrorToHttp(new Error("not ours"))).toBeUndefined();
	});
});
