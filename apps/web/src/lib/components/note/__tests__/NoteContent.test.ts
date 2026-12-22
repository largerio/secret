import { flushSync, tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { one, render } from "../../__tests__/render.js";
import NoteContent from "../NoteContent.svelte";

const writeText = vi.fn<(text: string) => Promise<void>>();
const oncopied = vi.fn();

function open(mode: "text" | "markdown" | "secret" = "text"): HTMLElement {
	return render(NoteContent, { text: "the note", mode, html: "<p>the note</p>", oncopied });
}

/** Copies what is selected, as Ctrl+C or the browser's menu does. */
function copyByHand(): void {
	const start = document.getSelection()?.anchorNode ?? document.body;
	start.dispatchEvent(new Event("copy", { bubbles: true }));
}

function select(node: Node): void {
	document.getSelection()?.selectAllChildren(node);
}

beforeEach(() => {
	writeText.mockReset().mockResolvedValue(undefined);
	oncopied.mockReset();
	vi.stubGlobal("navigator", { clipboard: { writeText } });
});

afterEach(() => {
	document.getSelection()?.removeAllRanges();
	vi.unstubAllGlobals();
});

describe("a note's text", () => {
	it.each(["text", "markdown", "secret"] as const)(
		"is taken once the button copied it (%s)",
		async (mode) => {
			const view = open(mode);

			one(view, "button").click();
			await vi.waitFor(() => expect(oncopied).toHaveBeenCalledOnce());

			expect(writeText).toHaveBeenCalledExactlyOnceWith("the note");
		},
	);

	it("is not taken when the browser refused the copy", async () => {
		writeText.mockRejectedValue(new Error("not allowed"));
		const view = open();

		one(view, "button").click();
		await tick();
		await vi.waitFor(() => {
			flushSync();
			one(view, "[role=alert]");
		});

		expect(oncopied).not.toHaveBeenCalled();
	});

	it.each([
		["text", "[data-testid=note-text]"],
		["markdown", "[data-testid=note-markdown] p"],
		["secret", "[data-testid=note-secret]"],
	] as const)("is taken once copied by hand (%s)", (mode, selector) => {
		select(one(open(mode), selector));

		copyByHand();

		expect(oncopied).toHaveBeenCalledOnce();
	});

	it("is taken with the whole page selected, copied from above the note", () => {
		document.body.prepend(document.createElement("h1"));
		open();
		select(document.body);

		copyByHand();

		expect(oncopied).toHaveBeenCalledOnce();
	});

	it("is not taken by a copy of something else, or of nothing", () => {
		const view = open();
		const title = document.body.appendChild(document.createElement("h1"));
		title.textContent = "Here is your note";

		select(title);
		copyByHand();
		document.getSelection()?.removeAllRanges();
		copyByHand();
		// A click in the text puts the caret there, and selects nothing.
		document.getSelection()?.collapse(one(view, "[data-testid=note-text]").firstChild, 3);
		copyByHand();

		expect(oncopied).not.toHaveBeenCalled();
	});
});
