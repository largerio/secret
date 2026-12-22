import { type ProgressInfo, SecretClient } from "@largerio/secret-sdk";
import type { Answer, ReadResult, Request } from "#lib/notes/protocol.js";
import { sentError } from "#lib/notes/protocol.js";
import { openStaging } from "#lib/notes/staging.js";

// The client of every request but a create. A check or a delete runs at once,
// without the crypto: the SDK loads it (libsodium, a chunk of its own) for the
// first create or read, or when a page asks for it ahead, once for the worker,
// and again after a load that failed. It retries nothing: offline, a check
// says so at once, and a read sent twice could spend two.
const sdk = new SecretClient();

/**
 * How long a create waits before each time it sends a chunk again, in ms: over
 * a minute in all. A connection that died without a word (a change of Wi-Fi)
 * leaves the instance waiting for the rest of the chunk, which it won't take
 * again meanwhile, until the proxy in front of it gives up: a minute, by
 * Traefik's default.
 */
const RETRY_WAITS = [1_000, 4_000, 10_000, 20_000, 30_000];

/** A client for one create, which says when it waits to send a chunk again. */
function uploader(onRetry: () => void): SecretClient {
	return new SecretClient({
		maxRetries: RETRY_WAITS.length,
		retryBackoffMs: (attempt) => {
			onRetry();
			return RETRY_WAITS[attempt - 1] as number;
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
	const onRetry = () => post({ kind: "retry", call });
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
	onRetry: () => void,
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
			return uploader(onRetry).createNote({ ...request.options, onProgress });
		case "read":
			return read(request, onProgress);
	}
}

/** Reads a note into its staging, its files handed back as Blobs of what was staged. */
async function read(
	request: Extract<Request, { kind: "read" }>,
	onProgress: (info: ProgressInfo) => void,
): Promise<ReadResult> {
	const staging = await openStaging(request.readId);
	const note = await sdk.readNoteInto(request.id, request.keyFragment, {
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
