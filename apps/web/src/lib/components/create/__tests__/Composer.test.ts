import { flushSync } from "svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { one, render } from "../../__tests__/render.js";
import Composer from "../Composer.svelte";

const image = () => new File(["…"], "image.png", { type: "image/png" });

function compose(maxFilesPerNote = 10): HTMLElement {
	return render(Composer, {
		text: "",
		files: [],
		formatted: false,
		generated: null,
		secretNote: false,
		maxFileSize: 1024,
		maxFilesPerNote,
	});
}

/** Pastes into an element, and says whether the page took the paste over. */
function paste(into: Element, files: File[], text = ""): boolean {
	const event = new Event("paste", { bubbles: true, cancelable: true });
	Object.assign(event, { clipboardData: { files, getData: () => text } });
	into.dispatchEvent(event);
	flushSync();
	return event.defaultPrevented;
}

const attached = (composer: HTMLElement) =>
	Array.from(composer.querySelectorAll("li .truncate"), (name) => name.textContent);

beforeEach(() => {
	// jsdom has no media queries: a touch screen, for all the composer knows.
	vi.stubGlobal("matchMedia", () => ({ matches: false }));
});

describe("pasting into the composer", () => {
	it("attaches a screenshot, and says so", () => {
		const composer = compose();

		expect(paste(one(composer, "textarea"), [image()])).toBe(true);
		expect(attached(composer)).toEqual(["image.png"]);
		expect(one(composer, "[role=status]").textContent).toBe("1 file attached");
	});

	it("adds to the files attached, wherever the page is pasted into", () => {
		const composer = compose();
		paste(one(composer, "textarea"), [image()]);

		expect(paste(document.body, [image()])).toBe(true);
		expect(attached(composer)).toEqual(["image.png", "image.png"]);
		expect(one(composer, "[role=status]").textContent).toBe("2 files attached");
	});

	it("leaves text to the field, even copied with its image", () => {
		const composer = compose();

		expect(paste(one(composer, "textarea"), [], "hello")).toBe(false);
		expect(paste(one(composer, "textarea"), [image()], "Q1\t1 200")).toBe(false);
		expect(attached(composer)).toEqual([]);
	});

	it("holds pasted files to the instance's limits", () => {
		const composer = compose(1);

		expect(paste(document.body, [image(), image()])).toBe(true);
		expect(attached(composer)).toEqual(["image.png"]);
		expect(one(composer, "[role=alert]").textContent).toContain("1");
	});
});
