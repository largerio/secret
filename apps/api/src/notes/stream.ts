import { type Reservation, UNCOUNTED } from "../memory.js";

// Chunk loads kept in flight while a stream is served, so that per-chunk
// storage latency (one round-trip per chunk on S3) overlaps with delivery
// instead of adding up.
const PREFETCH_CHUNKS = 4;

// Rejections are captured as values, so an un-awaited prefetch can never
// surface as an unhandled rejection.
type Loaded =
	{ readonly ok: true; readonly chunk: Buffer } | { readonly ok: false; readonly reason: unknown };

/** A chunk loaded, or loading, ahead of the reader, in memory of its own. */
interface Ahead {
	readonly loaded: Promise<Loaded>;
	readonly place: Reservation;
}

/**
 * A chunked note's chunks, in order, from a source that loads and opens each.
 *
 * Backpressure: delivery happens in pull(), which the runtime only invokes
 * once the reader has taken what it was given and asks for more, so a slow
 * client suspends storage reads instead of accumulating the note in memory.
 *
 * The stream keeps one place in memory from its start to its end, for the
 * chunk its reader is at: once begun, it neither waits for room nor fails for
 * lack of it. Only its read-ahead depends on what others leave.
 */
export function chunkStream(source: {
	readonly count: number;
	/** The first chunk, loaded and opened before the read was spent. */
	readonly first: Buffer;
	/** The memory reserved for it: the stream's, to release. */
	readonly place: Reservation;
	/** Memory for a chunk loaded ahead of the reader, if there is any to spare. */
	readonly sparePlace: () => Reservation | undefined;
	/** Loads and opens one chunk after the first. */
	readonly load: (index: number) => Promise<Buffer>;
	/** Runs once, whether the stream completes, fails or is cancelled. */
	readonly onEnd: () => Promise<void>;
}): ReadableStream<Uint8Array> {
	// Taken apart: `source` would keep the first chunk in memory to the end.
	const { count, place, sparePlace, load, onEnd } = source;
	// The first chunk is there already, in the stream's own place.
	const readAhead: Ahead[] = [
		{ loaded: Promise.resolve({ ok: true, chunk: source.first }), place: UNCOUNTED },
	];
	let nextToLoad = 1;
	// The chunk the reader is at. It has taken it once it asks for more.
	let current: Promise<Loaded> | undefined;

	function loadNext(): Promise<Loaded> {
		const index = nextToLoad;
		nextToLoad += 1;
		return load(index).then(
			(chunk) => ({ ok: true, chunk }),
			(reason: unknown) => ({ ok: false, reason }),
		);
	}

	/** The next chunk, in the place of the last; undefined past the end. */
	function advance(): Promise<Loaded> | undefined {
		// The last is dropped first: making room for others may collect it.
		current = undefined;
		const ahead = readAhead.shift();
		if (ahead) {
			ahead.place.release();
			current = ahead.loaded;
		} else if (nextToLoad < count) {
			place.renew();
			current = loadNext();
		}
		while (nextToLoad < count && readAhead.length < PREFETCH_CHUNKS) {
			const spare = sparePlace();
			if (spare === undefined) break;
			readAhead.push({ loaded: loadNext(), place: spare });
		}
		return current;
	}

	// cancel() can race a pull() still awaiting a load, hence the flag.
	let ended = false;
	const endOnce = async (): Promise<void> => {
		if (ended) return;
		ended = true;
		const held = [{ loaded: current, place }, ...readAhead.splice(0)];
		current = undefined;
		for (const { loaded, place: taken } of held) {
			// A load under way takes its memory whether or not anyone waits for it.
			void Promise.resolve(loaded).then(() => taken.release());
		}
		await onEnd();
	};

	return new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				try {
					const loaded = await advance();
					if (loaded === undefined) {
						controller.close();
						await endOnce();
						return;
					}
					if (!loaded.ok) {
						controller.error(loaded.reason);
						await endOnce();
						return;
					}
					controller.enqueue(loaded.chunk);
				} catch (err) {
					// A chunk arriving after a cancel cannot be enqueued, for one.
					controller.error(err);
					await endOnce();
				}
			},
			async cancel() {
				await endOnce();
			},
		},
		// Nothing queued ahead of the reader: the read-ahead window is the bound.
		{ highWaterMark: 0 },
	);
}

/**
 * A stream of one chunk, loaded already: a note sent whole. Its memory is held
 * until the reader has taken it, and asks for more.
 */
export function oneChunkStream(chunk: Buffer, place: Reservation): ReadableStream<Uint8Array> {
	let left: Buffer | undefined = chunk;
	return new ReadableStream<Uint8Array>(
		{
			pull(controller) {
				if (left) {
					controller.enqueue(left);
					left = undefined;
				} else {
					controller.close();
					place.release();
				}
			},
			cancel() {
				left = undefined;
				place.release();
			},
		},
		{ highWaterMark: 0 },
	);
}
