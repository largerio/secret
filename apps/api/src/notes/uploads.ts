import { createHash } from "node:crypto";
import { SECRETSTREAM_ABYTES } from "@largerio/secret-crypto/client";
import {
	UPLOAD_ID_LENGTH,
	UPLOAD_SESSION_TTL,
	type UploadSessionMetadata,
	uploadSessionAnyMetadataSchema,
	uploadSessionFormat1MetadataSchema,
} from "@largerio/secret-shared";
import { asc, count, eq, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { AppDatabase } from "../db/index.js";
import { notes, uploadChunks, uploads } from "../db/schema.js";
import type { AppMetrics } from "../metrics.js";
import { parseJson } from "../parseJson.js";
import { enqueueDeletion, runDeletion } from "../pendingDeletions.js";
import type { StorageBackend } from "../storage/index.js";
import { NoteError } from "./errors.js";
import { sessionSettingsOf } from "./formats.js";
import {
	assertStorageAvailable,
	assertWithinLimits,
	leastSizeOf,
	MESSAGE_OVERHEAD,
	maxChunksOf,
	type NotesLimits,
} from "./limits.js";
import { assertPadded } from "./padding.js";
import { newDeleteToken, newNoteId, newNoteRow, noteExists, toTheSecond } from "./rows.js";
import { SEALED_CHUNK_OVERHEAD, type ServerLayer } from "./serverLayer.js";
import type {
	CreatedNote,
	IncomingChunk,
	SealedVerifiers,
	UploadSession,
	UploadSettings,
} from "./types.js";

export interface UploadsDeps {
	readonly db: AppDatabase;
	readonly storage: StorageBackend;
	readonly serverLayer: ServerLayer;
	readonly metrics: AppMetrics;
	readonly limits: NotesLimits;
}

/** Upload sessions: a chunked note arrives chunk by chunk, then becomes a note. */
export interface Uploads {
	openUpload(settings: UploadSettings): UploadSession;
	receiveChunk(chunk: IncomingChunk): Promise<void>;
	completeUpload(uploadId: string): CreatedNote;
}

/**
 * A format 1 session's metadata (uploadSessionFormat1MetadataSchema): the
 * envelope, and the verifiers as the server sealed them. One without a link
 * verifier fails its completion, as a note no proof can open.
 */
interface Format1SessionMetadata {
	readonly envelope: string;
	readonly linkVerifier?: string;
	readonly passwordVerifier?: string;
}

/**
 * What a session keeps of its note's settings: read back, and checked again, on
 * completion. Format 1's verifiers are kept sealed with the note's id and its
 * envelope, as its row will keep them.
 */
function sessionMetadata(
	settings: UploadSettings,
	verifiers: SealedVerifiers | undefined,
): UploadSessionMetadata | Format1SessionMetadata {
	const { opening } = settings;
	if (opening.format === 1) {
		// The envelope says the rest, but for the verifiers, which travel beside it.
		return {
			envelope: opening.envelope.toString("base64"),
			...(verifiers ? { linkVerifier: verifiers.link.toString("base64") } : {}),
			...(verifiers?.password ? { passwordVerifier: verifiers.password.toString("base64") } : {}),
		};
	}
	const metadata: UploadSessionMetadata = {
		streamHeader: opening.streamHeader,
		clientNonce: opening.clientNonce,
		hasPassword: settings.hasPassword,
		expiresIn: settings.expiresIn,
		maxReads: settings.maxReads,
		fileCount: settings.fileCount,
		...(opening.salt ? { salt: opening.salt } : {}),
	};
	return metadata;
}

export function createUploads(deps: UploadsDeps): Uploads {
	const { db, storage, serverLayer, metrics, limits } = deps;

	/**
	 * The chunks being written, by session. A chunk's bytes reach the storage
	 * before the row that records its size: a completion between the two
	 * would check the old sizes and keep the new bytes, and two writes of one
	 * chunk could leave the row and the bytes apart. Both are refused while a
	 * write is in flight. One process serves a database
	 * (docs/self-hosting.md), so memory knows every write.
	 */
	const writing = new Map<string, Set<number>>();

	/** Marks a chunk as being written, refused while another write of it is. */
	function startWriting(uploadId: string, index: number): () => void {
		const indexes = writing.get(uploadId) ?? new Set<number>();
		if (indexes.has(index)) {
			throw new NoteError("chunk_in_flight");
		}
		indexes.add(index);
		writing.set(uploadId, indexes);
		return () => {
			indexes.delete(index);
			if (indexes.size === 0) {
				writing.delete(uploadId);
			}
		};
	}

	/**
	 * Seals a chunk as it arrives, and refuses one that is not what its request
	 * announced before anything is stored.
	 */
	async function sealArriving(noteId: string, incoming: IncomingChunk): Promise<Buffer> {
		const longest = limits.chunkSize + SECRETSTREAM_ABYTES;
		const room = Math.min(incoming.length ?? longest, longest);
		const sealing = serverLayer.sealChunk(noteId, room);
		const digest = createHash("sha256");
		let received = 0;
		for await (const bytes of incoming.readBody()) {
			received += bytes.byteLength;
			if (received > room) {
				throw new NoteError("chunk_too_large");
			}
			digest.update(bytes);
			sealing.add(bytes);
		}
		if (received === 0) {
			throw new NoteError("chunk_empty");
		}
		if (digest.digest("hex") !== incoming.hash) {
			throw new NoteError("chunk_hash_mismatch");
		}
		return sealing.finish();
	}

	/** The upload session, refused once it has expired. */
	function findLiveSession(uploadId: string) {
		const session = db.select().from(uploads).where(eq(uploads.id, uploadId)).get();
		if (session === undefined || session.expiresAt < new Date()) {
			throw new NoteError("upload_not_found");
		}
		return session;
	}

	/**
	 * The room a chunk about to be stored needs: its size, less that of the copy
	 * it replaces, or all that its note still lacks, when its size tells. A note
	 * there is no room for is then refused at its first chunk: refused halfway,
	 * what it had sent would hold the room left until its session expires. In
	 * format 0 a chunk tells nothing of the others: the first, and each file's
	 * last, are of any size.
	 */
	function roomToTake(session: typeof uploads.$inferSelect, index: number, size: number): number {
		const sizes = sql`SUM(${uploadChunks.sizeBytes})`;
		const copy = sql`${sizes} FILTER (WHERE ${uploadChunks.chunkIndex} = ${index})`;
		// A scalar SELECT always yields one row.
		const { stored, replaced } = db
			.select({
				stored: sql`COALESCE(${sizes}, 0)`.mapWith(Number),
				replaced: sql`COALESCE(${copy}, 0)`.mapWith(Number),
			})
			.from(uploadChunks)
			.where(eq(uploadChunks.uploadId, session.id))
			.get() as { stored: number; replaced: number };
		const tells =
			index < session.chunkCount - 1 &&
			parseJson(uploadSessionFormat1MetadataSchema, session.metadata) !== undefined;
		const rest = tells ? leastSizeOf(session.chunkCount, size) - stored : 0;
		return Math.max(size - replaced, rest);
	}

	/**
	 * The length of each message a session received, in order: what its chunk
	 * rows record, less what the server's layer added to each.
	 */
	function messageLengthsOf(uploadId: string): number[] {
		return db
			.select({ sizeBytes: uploadChunks.sizeBytes })
			.from(uploadChunks)
			.where(eq(uploadChunks.uploadId, uploadId))
			.orderBy(asc(uploadChunks.chunkIndex))
			.all()
			.map(({ sizeBytes }) => sizeBytes - SEALED_CHUNK_OVERHEAD);
	}

	return {
		openUpload(settings) {
			const maxChunks = maxChunksOf(limits, settings.opening.format, settings.fileCount);
			if (settings.chunkCount > maxChunks) {
				throw new NoteError("too_many_chunks", {
					message: `Maximum ${String(maxChunks)} chunks allowed`,
				});
			}

			assertWithinLimits(limits, settings);

			// Refuse to open a session on a full instance: what the two layers add
			// to its messages is all it says of its size (see roomToTake).
			assertStorageAvailable(db, limits, settings.chunkCount * MESSAGE_OVERHEAD);

			const uploadId = nanoid(UPLOAD_ID_LENGTH);
			// The note's id comes first: its verifiers are sealed with it, and with
			// the envelope, here already as the row will keep it.
			const noteId = newNoteId();
			const { opening } = settings;
			const verifiers =
				opening.format === 1 && settings.verifiers
					? serverLayer.sealVerifiers(noteId, opening.envelope, settings.verifiers)
					: undefined;
			const now = toTheSecond(new Date());
			const expiresAt = new Date(now.getTime() + UPLOAD_SESSION_TTL * 1000);

			db.insert(uploads)
				.values({
					id: uploadId,
					metadata: JSON.stringify(sessionMetadata(settings, verifiers)),
					chunkCount: settings.chunkCount,
					noteId,
					deleteToken: newDeleteToken(),
					createdAt: now,
					expiresAt,
				})
				.run();

			return { uploadId, expiresAt };
		},

		async receiveChunk(incoming) {
			const { uploadId, index } = incoming;
			const session = findLiveSession(uploadId);
			if (index >= session.chunkCount) {
				throw new NoteError("chunk_out_of_range");
			}

			// Taken before the first await: until this write is recorded or
			// refused, the session is not completed, nor the chunk written twice.
			const stopWriting = startWriting(uploadId, index);
			try {
				const stored = await sealArriving(session.noteId, incoming);
				assertStorageAvailable(db, limits, roomToTake(session, index, stored.length));
				await storage.saveChunk(session.noteId, index, stored);

				// The session can end while the chunk is written: expired and swept
				// by the cleanup job, or completed by a second process on the same
				// database, whose writes the guard above cannot see. Checked again
				// where the chunk is recorded, so a late write is never left behind.
				const outcome = db.transaction((tx) => {
					if (tx.select({ id: uploads.id }).from(uploads).where(eq(uploads.id, uploadId)).get()) {
						tx.insert(uploadChunks)
							.values({ uploadId, chunkIndex: index, sizeBytes: stored.length })
							.onConflictDoUpdate({
								target: [uploadChunks.uploadId, uploadChunks.chunkIndex],
								set: { sizeBytes: stored.length },
							})
							.run();
						return { status: "recorded" as const };
					}
					if (noteExists(tx, session.noteId)) {
						return { status: "completed" as const };
					}
					return { status: "orphaned" as const, purge: enqueueDeletion(tx, session.noteId) };
				});

				if (outcome.status === "completed") {
					throw new NoteError("upload_already_completed");
				}
				if (outcome.status === "orphaned") {
					await runDeletion(db, storage, outcome.purge);
					throw new NoteError("upload_not_found");
				}
			} finally {
				stopWriting();
			}
		},

		completeUpload(uploadId) {
			const session = findLiveSession(uploadId);
			// A chunk being written may be in the storage already, its size not
			// yet recorded: the client completes once its writes have answered.
			if (writing.has(uploadId)) {
				throw new NoteError("chunk_in_flight");
			}

			// A scalar SELECT always yields one row.
			const { received } = db
				.select({ received: count() })
				.from(uploadChunks)
				.where(eq(uploadChunks.uploadId, uploadId))
				.get() as { received: number };
			if (received < session.chunkCount) {
				throw new NoteError("upload_incomplete");
			}

			// Checked again rather than trusted: a corrupted row (bad JSON, missing
			// fields, a broken envelope or verifiers that do not match it) must not
			// produce a malformed note.
			const metadata = parseJson(uploadSessionAnyMetadataSchema, session.metadata);
			if (metadata === undefined) {
				throw new NoteError("upload_corrupted");
			}
			const settings = sessionSettingsOf(metadata);
			// Refused, the session is left as an incomplete one is: its chunks stay
			// in the storage until it expires, and the cleanup job deletes it and
			// purges them.
			if (settings.opening.format === 1) {
				assertPadded(messageLengthsOf(uploadId));
			}

			const row = db.transaction((tx) => {
				if (noteExists(tx, session.noteId)) {
					return undefined;
				}

				// The session's chunk rows are about to cascade away with the uploads
				// row; their total moves onto the note so usage accounting follows the
				// bytes wherever they live.
				const { total } = tx
					.select({ total: sql<number>`COALESCE(SUM(${uploadChunks.sizeBytes}), 0)` })
					.from(uploadChunks)
					.where(eq(uploadChunks.uploadId, uploadId))
					.get() as { total: number };

				const newRow = newNoteRow(
					session.noteId,
					settings,
					{ kind: "chunks", chunkCount: session.chunkCount, size: total },
					session.deleteToken,
					new Date(),
				);
				tx.insert(notes).values(newRow).run();
				tx.delete(uploads).where(eq(uploads.id, uploadId)).run();
				return newRow;
			});

			if (row === undefined) {
				throw new NoteError("upload_already_completed");
			}

			metrics.noteCreated("chunked");
			return { id: session.noteId, expiresAt: row.expiresAt, deleteToken: session.deleteToken };
		},
	};
}
