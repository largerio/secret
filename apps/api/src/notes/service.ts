import { timingSafeEqual } from "node:crypto";
import { SECRETSTREAM_ABYTES } from "@largerio/secret-crypto/client";
import {
	MAX_INLINE_ENCRYPTED_SIZE,
	MAX_MESSAGE_LENGTH,
	MAX_PASSWORD_ATTEMPTS,
} from "@largerio/secret-shared";
import { eq } from "drizzle-orm";
import type { AppDatabase } from "../db/index.js";
import { notes } from "../db/schema.js";
import type { MemoryBudget, Reservation } from "../memory.js";
import type { AppMetrics, NoteType } from "../metrics.js";
import {
	cancelDeletion,
	enqueueDeletion,
	type PendingDeletion,
	runDeletion,
} from "../pendingDeletions.js";
import { type StorageBackend, StorageNotFoundError } from "../storage/index.js";
import { NoteError } from "./errors.js";
import { assertStorageAvailable, assertWithinLimits, type NotesLimits } from "./limits.js";
import { assertPadded } from "./padding.js";
import {
	chunkedOpeningOf,
	type Format1Reading,
	format1ReadingOf,
	isChunked,
	isFormat1,
	lookUpNote,
	metaOf,
	type NoteRow,
	newDeleteToken,
	newNoteId,
	newNoteRow,
	openingOf,
	type PlacementKind,
	placementOf,
	removeNote,
	servedAtOnce,
	settlePasswordAttempt,
	singleShotPlacement,
	spendRead,
	storedSize,
	takePasswordAttempt,
} from "./rows.js";
import { createServerLayer, SEALED_CHUNK_OVERHEAD } from "./serverLayer.js";
import { chunkStream, oneChunkStream } from "./stream.js";
import type {
	ChunkedFormat0Opening,
	ChunkedOpening,
	CreatedNote,
	Format0Opening,
	Format1Opening,
	NoteInfo,
	NoteOpening,
	NoteRead,
	NoteSettings,
	NoteStream,
	ReadProofs,
} from "./types.js";
import { createUploads, type Uploads } from "./uploads.js";

// How long a file save may run before the cleanup job treats its object as
// abandoned and purges it.
const SAVE_WINDOW_MS = 60 * 60_000;

// How long a stream that burned its note may keep reading chunks before the
// cleanup job purges them: past it, a crash mid-stream no longer strands them.
// A chunked note its wrong passwords deleted keeps its chunks as long, for a
// reader served before them.
const STREAM_WINDOW_MS = 24 * 60 * 60_000;

/** The metrics' word for where a note is stored. */
const METRIC_TYPE: Readonly<Record<PlacementKind, NoteType>> = {
	database: "text",
	file: "file",
	chunks: "chunked",
};

export interface NotesServiceDeps {
	readonly db: AppDatabase;
	readonly serverKey: Buffer;
	readonly storage: StorageBackend;
	readonly metrics: AppMetrics;
	readonly limits: NotesLimits;
	/** The memory ciphertexts take on their way to their readers (memory.ts). */
	readonly transfers: MemoryBudget;
}

/**
 * Notes and upload sessions: the rules (limits, expiry, reads, burning, the
 * proofs of a format 1 read), the server's encryption layer and where each
 * note is stored. It knows nothing of HTTP: it answers values and refuses with
 * NoteError.
 */
export interface NotesService extends Uploads {
	create(ciphertext: Buffer, settings: NoteSettings): Promise<CreatedNote>;
	/** The note's state, or undefined for a note that is gone. Spends no read. */
	check(id: string): NoteInfo | undefined;
	/**
	 * Spends a read on a format 0 single-shot note. A format 1 note is refused
	 * before anything is spent: it is read with its proofs.
	 *
	 * This read and the next two wait for memory to serve the note from, until
	 * `signal` aborts at most. Refused for lack of it (ServerBusyError), they
	 * have loaded and spent nothing; once served, a note never runs out of it.
	 */
	read(id: string, signal?: AbortSignal): Promise<NoteRead<Format0Opening>>;
	/** Spends a read on a format 0 chunked note, once its first chunk is loaded. */
	stream(id: string, signal?: AbortSignal): Promise<NoteStream<ChunkedFormat0Opening>>;
	/**
	 * Spends a read on a format 1 note, once the reader's proofs match its
	 * verifiers (PROTOCOL.md), and serves its messages: a note sent whole as its
	 * one message, one sent in a session chunk by chunk. Nothing is spent nor
	 * loaded before: a wrong password counts a failed attempt instead, and the
	 * last one the note takes deletes it.
	 */
	readWithProofs(
		id: string,
		proofs: ReadProofs,
		signal?: AbortSignal,
	): Promise<NoteStream<Format1Opening>>;
	delete(id: string, deleteToken: string): Promise<void>;
}

export function createNotesService(deps: NotesServiceDeps): NotesService {
	const { db, storage, metrics, limits, transfers } = deps;
	const serverLayer = createServerLayer(deps.serverKey);
	const longestChunk = limits.chunkSize + SECRETSTREAM_ABYTES + SEALED_CHUNK_OVERHEAD;

	/**
	 * Purge in the background: a reader does not wait on the storage, which a
	 * slow S3 could make take minutes. runDeletion never rejects, and a purge
	 * cut short by a restart stays queued for the cleanup job.
	 */
	function purgeLater(purge: PendingDeletion | undefined): void {
		if (purge) {
			void runDeletion(db, storage, purge);
		}
	}

	/** The note a read is about to be served from. Spends nothing. */
	function readableNote(id: string): NoteRow {
		const lookup = lookUpNote(db, id);
		if (lookup.status === "found") {
			return lookup.note;
		}
		if (lookup.status === "expired") {
			// Counted with the ones the cleanup job deletes, and refused like a note
			// that never existed: a read cannot tell them apart.
			metrics.notesExpired(1);
			purgeLater(lookup.purge);
		}
		throw new NoteError("note_not_found");
	}

	/**
	 * The note a format 0 read is about to be served from. A format 1 note is
	 * refused, however it went up, and so is a corrupt one that lost its
	 * envelope: those reads would serve it to anyone who knows its id.
	 */
	function format0Note(id: string): NoteRow {
		const note = readableNote(id);
		if (isFormat1(note)) {
			throw new NoteError("note_format_mismatch");
		}
		return note;
	}

	/**
	 * An object of the storage, refused as a missing note when it is gone. Any
	 * other storage failure propagates, to be logged as the error it is.
	 */
	async function loadStored(load: () => Promise<Buffer>): Promise<Buffer> {
		try {
			return await load();
		} catch (err) {
			if (err instanceof StorageNotFoundError) {
				throw new NoteError("note_not_found");
			}
			throw err;
		}
	}

	/**
	 * Writes a file note's sealed ciphertext before its row exists. Its purge is
	 * queued first, so a crash or a failure anywhere until the row is written
	 * leaves a pending deletion instead of an object no row points to; the
	 * insert takes it back.
	 */
	async function saveFile(
		id: string,
		sealed: Buffer,
	): Promise<{ readonly path: string; readonly pending: PendingDeletion }> {
		const pending = db.transaction((tx) => enqueueDeletion(tx, id, SAVE_WINDOW_MS));
		try {
			return { path: await storage.save(id, sealed), pending };
		} catch (err) {
			// A failed write can still leave a partial file behind.
			await runDeletion(db, storage, pending);
			throw err;
		}
	}

	/**
	 * Checks a format 1 read's proofs against the note's verifiers, before
	 * anything is spent or loaded. A wrong link proof counts nothing, nor does a
	 * missing password proof. A password proof takes an attempt before it is
	 * compared, and a right one gets it back (rows.ts); the last wrong one the
	 * note takes deletes it, as a burn would, and is refused like the others.
	 * A crash between taking the attempt and settling it costs a right password
	 * that attempt: the price of never letting one go uncounted.
	 */
	function checkProofs(note: NoteRow, reading: Format1Reading, proofs: ReadProofs): void {
		const { id } = note;
		const { envelope } = reading.opening;
		const { verifiers } = reading;
		if (!serverLayer.proves(id, envelope, "link", proofs.linkProof, verifiers.link)) {
			metrics.proofRefused("link", false);
			throw new NoteError("wrong_link_proof");
		}
		// A password proof sent for a note without a password is ignored.
		if (verifiers.password === undefined) {
			return;
		}
		if (proofs.passwordProof === undefined) {
			throw new NoteError("password_proof_missing");
		}

		// Deleted by its attempts, a chunked note keeps its chunks for the window
		// a burned stream gets: it may take several reads, and a reader served
		// before may still be streaming them. The cleanup job purges them past
		// it. A single-shot note is purged at once: a reader served before holds
		// its ciphertext already, and one still loading it is refused once the
		// row is gone.
		const chunked = isChunked(note);
		const purgeDelayMs = chunked ? STREAM_WINDOW_MS : undefined;
		const purgeDeleted = (purge: PendingDeletion | undefined): void => {
			if (!chunked) {
				purgeLater(purge);
			}
		};

		const attempt = takePasswordAttempt(db, id, purgeDelayMs);
		if (attempt.status === "exhausted") {
			purgeDeleted(attempt.purge);
		}
		if (attempt.status !== "taken") {
			throw new NoteError("note_not_found");
		}

		const proven = serverLayer.proves(
			id,
			envelope,
			"password",
			proofs.passwordProof,
			verifiers.password,
		);
		const { deleted, purge } = settlePasswordAttempt(db, id, proven, purgeDelayMs);
		if (proven) {
			return;
		}
		purgeDeleted(purge);
		metrics.proofRefused("password", deleted);
		throw new NoteError("wrong_password");
	}

	/**
	 * Serves a note in the memory reserved for it, which is the served stream's
	 * to give back, or given back here if the read is refused.
	 */
	async function inItsPlace<Served>(
		note: NoteRow,
		signal: AbortSignal | undefined,
		serve: (place: Reservation) => Promise<Served>,
	): Promise<Served> {
		const place = await transfers.acquire(servedAtOnce(note, longestChunk), {
			signal,
			sent: storedSize(note),
		});
		try {
			return await serve(place);
		} catch (err) {
			place.release();
			throw err;
		}
	}

	/**
	 * Serves a single-shot note whose row passed every check of its read: its
	 * ciphertext is loaded and opened, and only then is its read spent.
	 */
	async function serveSingleShot<Opening extends NoteOpening>(
		note: NoteRow,
		opening: Opening,
		place: Reservation,
	): Promise<NoteRead<Opening>> {
		const { id, filePath } = note;
		const sealed =
			filePath === null ? note.encryptedData : await loadStored(() => storage.read(filePath));
		let ciphertext: Buffer;
		try {
			ciphertext = serverLayer.openSingleShot(id, sealed, Buffer.from(note.serverNonce, "base64"));
		} catch (err) {
			// The client gets the generic message, never the cause: no oracle.
			throw new NoteError("note_corrupted", { cause: err });
		}

		const { burned, purge } = spendRead(db, id);
		// The ciphertext is in memory already: the answer does not wait for it.
		purgeLater(purge);
		metrics.noteRead(METRIC_TYPE[placementOf(note)], burned);

		return {
			meta: metaOf(note, opening),
			chunks: oneChunkStream(ciphertext, place),
			byteLength: ciphertext.byteLength,
		};
	}

	/**
	 * Serves a chunked note whose row passed every check of its read. The first
	 * chunk is loaded and opened before the read counts, so a missing or corrupt
	 * note is refused and left intact. Once the answer has started, a later
	 * failure can only break the stream.
	 */
	async function serveChunked<Opening extends ChunkedOpening>(
		note: NoteRow & { readonly chunkCount: number },
		opening: Opening,
		place: Reservation,
	): Promise<NoteStream<Opening>> {
		const { id, chunkCount } = note;
		const storedHead = await loadStored(() => storage.readChunk(id, 0));
		let head: Buffer;
		try {
			head = serverLayer.openChunk(id, storedHead);
		} catch (err) {
			throw new NoteError("note_corrupted", { cause: err });
		}

		const { burned, purge } = spendRead(db, id, STREAM_WINDOW_MS);
		metrics.noteRead("chunked", burned);

		return {
			meta: metaOf(note, opening),
			chunkCount,
			chunks: chunkStream({
				count: chunkCount,
				first: head,
				place,
				sparePlace: () => transfers.tryAcquire(servedAtOnce(note, longestChunk)),
				load: async (index) => serverLayer.openChunk(id, await storage.readChunk(id, index)),
				// The read is spent: the purge runs whatever becomes of the stream.
				onEnd: async () => {
					if (purge) {
						await runDeletion(db, storage, purge);
					}
				},
			}),
		};
	}

	return {
		async create(ciphertext, settings) {
			// A format 1 note sent whole is one message, its ciphertext. Its read
			// frames it with a 4-byte length: a longer one would be stored, and
			// spend its read, but never be served.
			if (settings.opening.format === 1) {
				if (ciphertext.byteLength > MAX_MESSAGE_LENGTH) {
					throw new NoteError("note_too_large");
				}
				assertPadded([ciphertext.byteLength]);
			}
			assertWithinLimits(limits, settings);

			const kind = singleShotPlacement(settings.fileCount);
			// A note in the database is read there synchronously, which blocks the
			// event loop: keep it text-sized. Larger notes belong in the storage.
			if (kind === "database" && ciphertext.byteLength > MAX_INLINE_ENCRYPTED_SIZE) {
				throw new NoteError("note_too_large");
			}

			// The id comes first: the server layer binds the sealed bytes, and the
			// sealed verifiers, to it.
			const id = newNoteId();
			const { sealed, iv } = serverLayer.sealSingleShot(id, ciphertext);
			const { opening } = settings;
			const verifiers =
				opening.format === 1 && settings.verifiers
					? serverLayer.sealVerifiers(id, opening.envelope, settings.verifiers)
					: undefined;

			// Checked against the stored size before anything is written, so a full
			// instance refuses cleanly instead of failing half-way.
			assertStorageAvailable(db, limits, sealed.length);

			const deleteToken = newDeleteToken();
			const now = new Date();
			const file = kind === "file" ? await saveFile(id, sealed) : undefined;
			const row = newNoteRow(
				id,
				{ ...settings, verifiers },
				file
					? { kind: "file", path: file.path, iv, size: sealed.length }
					: { kind: "database", sealed, iv },
				deleteToken,
				now,
			);

			try {
				db.transaction((tx) => {
					tx.insert(notes).values(row).run();
					if (file) {
						cancelDeletion(tx, file.pending);
					}
				});
			} catch (err) {
				// Disk full, SQLITE_BUSY, corruption: the file has no row to belong to.
				if (file) {
					await runDeletion(db, storage, file.pending);
				}
				throw err;
			}

			metrics.noteCreated(METRIC_TYPE[kind]);
			return { id, expiresAt: row.expiresAt, deleteToken };
		},

		check(id) {
			const note = db
				.select({
					hasPassword: notes.hasPassword,
					fileCount: notes.fileCount,
					expiresAt: notes.expiresAt,
					maxReads: notes.maxReads,
					readCount: notes.readCount,
					chunkCount: notes.chunkCount,
					envelope: notes.envelope,
					linkVerifier: notes.linkVerifier,
					passwordVerifier: notes.passwordVerifier,
					failedAttempts: notes.failedAttempts,
				})
				.from(notes)
				.where(eq(notes.id, id))
				.get();

			if (note === undefined || note.expiresAt < new Date()) {
				return undefined;
			}

			const maxReads = note.maxReads ?? 0;
			const format1 = isFormat1(note);
			const info = {
				hasPassword: note.hasPassword,
				fileCount: note.fileCount,
				expiresAt: note.expiresAt,
				maxReads,
				// The count only matters against a limit. An unlimited note keeps
				// counting forever, and reporting that would hand anyone holding the
				// link a live view counter, so it stays at 0.
				readCount: maxReads > 0 ? note.readCount : 0,
				// Which format 0 read serves the note. A format 1 note has one read,
				// and whether it went up in a session hints at its size: false,
				// whichever way it did, for the clients that need the field.
				chunked: !format1 && isChunked(note),
			};
			if (!format1) {
				return info;
			}
			const passwordAttemptsLeft = MAX_PASSWORD_ATTEMPTS - note.failedAttempts;
			// A password note without an attempt left, which only a crash leaves, is
			// deleted by the next read whose link proof checks out
			// (takePasswordAttempt): to a reader, it is gone already.
			if (note.hasPassword && passwordAttemptsLeft <= 0) {
				return undefined;
			}
			// What a format 1 reader derives its proofs with, which a corrupt row
			// may have lost, and how many wrong passwords it may still try.
			return {
				...info,
				...(note.envelope !== null ? { envelope: note.envelope } : {}),
				...(note.hasPassword ? { passwordAttemptsLeft } : {}),
			};
		},

		async read(id, signal) {
			const note = format0Note(id);
			if (isChunked(note)) {
				throw new NoteError("note_is_chunked");
			}
			return inItsPlace(note, signal, (place) => serveSingleShot(note, openingOf(note), place));
		},

		async stream(id, signal) {
			const note = format0Note(id);
			if (!isChunked(note)) {
				throw new NoteError("note_is_single_shot");
			}
			// Everything the answer needs is checked before the read is spent: a
			// corrupt row cannot be read.
			const opening = chunkedOpeningOf(note);
			if (opening === undefined) {
				throw new NoteError("note_corrupted");
			}
			return inItsPlace(note, signal, (place) => serveChunked(note, opening, place));
		},

		async readWithProofs(id, proofs, signal) {
			const note = readableNote(id);
			if (!isFormat1(note)) {
				throw new NoteError("note_format_mismatch");
			}
			const reading = format1ReadingOf(note);
			if (reading === undefined) {
				throw new NoteError("note_corrupted");
			}
			checkProofs(note, reading, proofs);

			const { opening } = reading;
			return inItsPlace(note, signal, async (place) => {
				if (isChunked(note)) {
					return serveChunked(note, opening, place);
				}
				// Sent whole, it is one message, served framed as a session's are: a
				// reader reads a note the same way, however it went up.
				return { ...(await serveSingleShot(note, opening, place)), chunkCount: 1 };
			});
		},

		async delete(id, deleteToken) {
			const outcome = db.transaction((tx) => {
				const note = tx
					.select({
						id: notes.id,
						filePath: notes.filePath,
						chunkCount: notes.chunkCount,
						deleteToken: notes.deleteToken,
					})
					.from(notes)
					.where(eq(notes.id, id))
					.get();
				if (note === undefined) {
					return { status: "missing" as const };
				}

				const given = Buffer.from(deleteToken);
				const expected = Buffer.from(note.deleteToken);
				if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
					return { status: "refused" as const };
				}

				return { status: "deleted" as const, purge: removeNote(tx, note) };
			});

			if (outcome.status === "missing") {
				throw new NoteError("note_not_found");
			}
			if (outcome.status === "refused") {
				throw new NoteError("wrong_delete_token");
			}
			// Awaited, unlike a burn's purge: "deleted" means erased.
			if (outcome.purge) {
				await runDeletion(db, storage, outcome.purge);
			}
			metrics.noteDeleted();
		},

		...createUploads({ db, storage, serverLayer, metrics, limits }),
	};
}
