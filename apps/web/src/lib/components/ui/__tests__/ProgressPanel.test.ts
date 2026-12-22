import { describe, expect, it } from "vitest";
import type { ProgressView } from "#lib/utils/progress.js";
import { one, render } from "../../__tests__/render.js";
import ProgressPanel from "../ProgressPanel.svelte";

const steps: [string, string, string] = ["Encryption", "Upload", "Link"];

function show(view: ProgressView, detail: string): HTMLElement {
	return render(ProgressPanel, { view, label: "Sending… 25%", detail, steps });
}

/** What a screen reader announces. */
const announced = (panel: HTMLElement) => one(panel, "[role=status]").textContent;

describe("the progress panel", () => {
	const uploading: ProgressView = { step: 1, percent: 25, chunk: { current: 2, total: 8 } };

	it("announces the step under way, and shows its detail without reading it out", () => {
		const panel = show(uploading, "Part 2 of 8");

		expect(panel.textContent).toContain("Part 2 of 8");
		expect(announced(panel)).toBe("Upload");
	});

	it("says and announces why it stands still, where it stood", () => {
		const panel = show(
			{ ...uploading, paused: "interrupted" },
			"Upload interrupted. Trying again…",
		);

		expect(announced(panel)).toBe("Upload interrupted. Trying again…");
		expect(one(panel, "[role=progressbar]").getAttribute("aria-valuenow")).toBe("25");
	});
});
