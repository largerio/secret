import { describe, expect, it } from "vitest";
import { DONE, paused, readProgress, sendProgress } from "../progress.js";

describe("sendProgress", () => {
	it("shows encryption as an unmeasured first step", () => {
		expect(sendProgress({ phase: "encrypting", phaseProgress: 0.5, overallProgress: 0.1 })).toEqual(
			{
				step: 0,
				percent: null,
				chunk: null,
			},
		);
	});

	it("reports the upload's own progress, not the overall one", () => {
		expect(
			sendProgress({ phase: "uploading", phaseProgress: 0.423, overallProgress: 0.6 }),
		).toEqual({
			step: 1,
			percent: 42,
			chunk: null,
		});
	});

	it("names the chunk under way for a chunked upload", () => {
		const view = sendProgress({
			phase: "uploading",
			phaseProgress: 0.3,
			overallProgress: 0.4,
			currentChunk: 3,
			totalChunks: 8,
		});
		expect(view.chunk).toEqual({ current: 3, total: 8 });
	});

	it("leaves the chunk out when there is only one", () => {
		const view = sendProgress({
			phase: "uploading",
			phaseProgress: 1,
			overallProgress: 1,
			currentChunk: 1,
			totalChunks: 1,
		});
		expect(view.chunk).toBeNull();
	});

	it("holds the upload at 100 % while the server finishes", () => {
		expect(sendProgress({ phase: "processing", phaseProgress: 1, overallProgress: 1 })).toEqual({
			step: 1,
			percent: 100,
			chunk: null,
		});
	});
});

describe("paused", () => {
	it("keeps the panel where it stood, and says why, until its next progress", () => {
		const info = {
			phase: "uploading",
			phaseProgress: 0.25,
			overallProgress: 0.4,
			currentChunk: 2,
			totalChunks: 8,
		} as const;
		const view = paused(sendProgress(info), "interrupted");

		expect(view).toEqual({
			step: 1,
			percent: 25,
			chunk: { current: 2, total: 8 },
			paused: "interrupted",
		});
		expect(paused(view, "busy").paused).toBe("busy");
		expect(sendProgress({ ...info, currentChunk: 3 }, view).paused).toBeUndefined();
	});

	it("lasts, for a note sent whole to a busy instance, until the instance has it", () => {
		const at = (phaseProgress: number) =>
			({ phase: "uploading", phaseProgress, overallProgress: phaseProgress }) as const;
		const waiting = paused(sendProgress(at(0.35)), "busy");

		// Sent again, from the start: the bar does not go back.
		expect(sendProgress(at(0.02), waiting)).toEqual(waiting);
		expect(sendProgress(at(0.8), waiting)).toEqual({ ...waiting, percent: 80 });
		expect(
			sendProgress({ phase: "processing", phaseProgress: 1, overallProgress: 1 }, waiting),
		).toEqual({ step: 1, percent: 100, chunk: null });
	});

	it("is over with the first chunk a busy instance takes, or the first progress after a cut", () => {
		const info = { phase: "uploading", phaseProgress: 0.35, overallProgress: 0.5 } as const;
		const chunked = { ...info, currentChunk: 35, totalChunks: 100 };

		expect(
			sendProgress(
				{ ...chunked, currentChunk: 36, phaseProgress: 0.36 },
				paused(sendProgress(chunked), "busy"),
			),
		).toEqual({ step: 1, percent: 36, chunk: { current: 36, total: 100 } });
		expect(
			sendProgress({ ...info, phaseProgress: 0.02 }, paused(sendProgress(info), "interrupted")),
		).toEqual({ step: 1, percent: 2, chunk: null });
	});
});

describe("readProgress", () => {
	it("measures the download", () => {
		expect(
			readProgress({
				phase: "downloading",
				phaseProgress: 0.25,
				overallProgress: 0.2,
				currentChunk: 2,
				totalChunks: 4,
			}),
		).toEqual({ step: 0, percent: 25, chunk: { current: 2, total: 4 } });
	});

	it("shows decryption as an unmeasured second step", () => {
		expect(readProgress({ phase: "decrypting", phaseProgress: 0, overallProgress: 0.9 })).toEqual({
			step: 1,
			percent: null,
			chunk: null,
		});
	});
});

describe("DONE", () => {
	it("is the last step, complete", () => {
		expect(DONE).toEqual({ step: 2, percent: 100, chunk: null });
	});
});
