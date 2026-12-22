import type { ProgressInfo } from "@largerio/secret-sdk";
import type { Pause } from "#lib/notes/protocol.js";

/** What the progress panel shows: one of three steps, how far it is, and the chunk under way. */
export interface ProgressView {
	/** 0 = encrypting / downloading, 1 = uploading / decrypting, 2 = done. */
	readonly step: 0 | 1 | 2;
	/** Percent of the current step, or null while it cannot be measured. */
	readonly percent: number | null;
	readonly chunk: { readonly current: number; readonly total: number } | null;
	/** Why it stands still, while it waits to try again. */
	readonly paused?: Pause;
}

export const DONE: ProgressView = { step: 2, percent: 100, chunk: null };

function chunkOf(info: ProgressInfo): ProgressView["chunk"] {
	const { currentChunk, totalChunks } = info;
	return currentChunk && totalChunks && totalChunks > 1
		? { current: currentChunk, total: totalChunks }
		: null;
}

const percentOf = (info: ProgressInfo) => Math.round(info.phaseProgress * 100);

/**
 * Creating a note: encryption runs in one go and cannot report progress, the
 * upload can. "processing" is the server finishing up after the last byte.
 *
 * `before` is what the panel shows. A note sent whole that waits its turn still
 * does once it is sent again, until the instance has it: the bar moves with
 * what leaves the browser, and the connection holds megabytes of it before the
 * instance reads any. One in chunks only moves by chunks taken.
 */
export function sendProgress(info: ProgressInfo, before?: ProgressView): ProgressView {
	if (info.phase === "encrypting") return { step: 0, percent: null, chunk: null };
	if (info.phase === "processing") return { step: 1, percent: 100, chunk: null };
	const percent = percentOf(info);
	const chunk = chunkOf(info);
	return before?.paused === "busy" && chunk === null
		? { ...before, percent: Math.max(percent, Number(before.percent)) }
		: { step: 1, percent, chunk };
}

/** The panel where it stood when it had to wait, until its next progress. */
export function paused(view: ProgressView, reason: Pause): ProgressView {
	return { ...view, paused: reason };
}

/** Opening a note: the download reports progress, decryption runs in one go. */
export function readProgress(info: ProgressInfo): ProgressView {
	if (info.phase === "downloading") {
		return { step: 0, percent: percentOf(info), chunk: chunkOf(info) };
	}
	return { step: 1, percent: null, chunk: null };
}
