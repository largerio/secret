import { type ProgressInfo, SecretApiError, SecretClient } from "@largerio/secret-sdk";
import type { Answer, Pause, ReadResult, Request } from "#lib/notes/protocol.js";
import { sentError } from "#lib/notes/protocol.js";
import { openStaging } from "#lib/notes/staging.js";

// The client of the checks and the deletes. They run at once, without the
// crypto: the SDK loads it (libsodium, a chunk of its own) for the first create
// or read, or when a page asks for it ahead, once for the worker, and again
// after a load that failed. It retries nothing: offline, a check says so at
// once.
const sdk = new SecretClient();

/**
 * How long a create waits before each time it sends a chunk again, in ms: over
 * a minute in all. A connection that died without a word (a change of Wi-Fi)
 * leaves the instance waiting for the rest of the chunk, which it won't take
 * again meanwhile, until the proxy in front of it gives up: a minute, by
 * Traefik's default.
 */
const RETRY_WAITS = [1_000, 4_000, 10_000, 20_000, 30_000];

/**
 * How many times a create or a read asks a busy instance again. It is made to
 * wait its turn half a minute each time, then for the few seconds the instance
 * asks for: over ten minutes in all.
 */
const BUSY_RETRIES = 20;

/**
 * A client for one create or one read, which says when it waits to send a
 * request again, and why. A busy instance did nothing of the request, whatever
 * it was. After any other failure, it is sent again after each of `waits`: a
 * read has none, since it could spend two. An instance whose storage has no
 * room for the note won't find it meanwhile: the page says so at once.
 */
function patientClient(
	waits: ReadonlyArray<number>,
	onRetry: (reason: Pause) => void,
): SecretClient {
	// The interruptions of the request under way: a turn waited for is not one.
	let interruptions = 0;
	return new SecretClient({
		maxRetries: BUSY_RETRIES,
		retryBackoffMs: (attempt, error) => {
			if (attempt === 1) {
				interruptions = 0;
			}
			if (error instanceof SecretApiError && error.code === "storage_quota_exceeded") {
				return undefined;
			}
			const busy = error instanceof SecretApiError && error.code === "server_busy";
			const wait = busy ? (error.retryAfter ?? 5) * 1000 : waits[interruptions++];
			if (wait !== undefined) {
				onRetry(busy ? "busy" : "interrupted");
			}
			return wait;
		},
	});
}

/**
 * Answers a page's request, in the worker that encrypts and decrypts notes,
 * off the page's thread: with its result or its error, every time.
 */
export async function handle(request: Request, post: (answer: Answer) => void): Promise<void> {
	const { call } = request;
	const onProgress = (info: ProgressInfo) => post({ kind: "progress", call, info });
	const onRetry = (reason: Pause) => post({ kind: "retry", call, reason });
	try {
		const value = await run(request, onProgress, onRetry);
		post({ kind: "result", call, value });
	} catch (err) {
		post({ kind: "error", call, error: sentError(err) });
	}
}

async function run(
	request: Request,
	onProgress: (info: ProgressInfo) => void,
	onRetry: (reason: Pause) => void,
): Promise<unknown> {
	switch (request.kind) {
		case "prepare":
			// `create` loads the crypto before it returns a client, of no use here.
			await SecretClient.create();
			return undefined;
		case "check":
			return sdk.checkNote(request.id);
		case "delete":
			return sdk.deleteNote(request.id, request.deleteToken, request.capToken);
		case "create":
			return patientClient(RETRY_WAITS, onRetry).createNote({ ...request.options, onProgress });
		case "read":
			return read(patientClient([], onRetry), request, onProgress);
	}
}

/** Reads a note into its staging, its files handed back as Blobs of what was staged. */
async function read(
	client: SecretClient,
	request: Extract<Request, { kind: "read" }>,
	onProgress: (info: ProgressInfo) => void,
): Promise<ReadResult> {
	const staging = await openStaging(request.readId);
	const note = await client.readNoteInto(request.id, request.keyFragment, {
		...(request.password ? { password: request.password } : {}),
		...(request.chunked !== undefined ? { chunked: request.chunked } : {}),
		onProgress,
		openFile: staging.openFile,
	});
	const blobs = await staging.files();
	return {
		...(note.text !== undefined ? { text: note.text } : {}),
		...(note.contentMode ? { contentMode: note.contentMode } : {}),
		files: note.files.map((file, index) => ({ ...file, data: blobs[index] as Blob })),
	};
}
