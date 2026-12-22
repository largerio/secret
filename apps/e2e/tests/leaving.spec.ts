import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Dialog, expect, type Page, test } from "@playwright/test";
import { createNote, createTextNote, revealNote } from "./helpers";

// Copying needs the clipboard, which a page only writes to with permission here.
test.use({ permissions: ["clipboard-read", "clipboard-write"] });

const GONE = "This note can't be opened again. Leave without saving it?";
const UNSURE = "This note may not open again. Leave without saving it?";

let fixtureDir: string;

test.beforeAll(() => {
	fixtureDir = mkdtempSync(path.join(tmpdir(), "secret-e2e-leaving-"));
});

test.afterAll(() => {
	rmSync(fixtureDir, { recursive: true, force: true });
});

/** Answers every dialog the page opens as the reader would, and lists what each one was. */
function answerDialogs(page: Page): { opened: string[]; leave: boolean } {
	const reader = { opened: [] as string[], leave: false };
	page.on("dialog", (dialog: Dialog) => {
		// The browser words its own question, which differs from one to the next.
		reader.opened.push(dialog.type() === "beforeunload" ? "beforeunload" : dialog.message());
		void (reader.leave ? dialog.accept() : dialog.dismiss());
	});
	return reader;
}

const newNoteLink = (page: Page) => page.getByRole("link", { name: "Create my own note" });

/** Reloads from the page itself, which goes on once the reader chose to stay. */
const reload = (page: Page) => page.evaluate(() => location.reload()).catch(() => undefined);

test("the only copy of a note is not left without asking", async ({ page, context }) => {
	const secret = `only copy ${Date.now()}`;
	const shareUrl = await createTextNote(page, secret);
	const reader = await context.newPage();
	const dialogs = answerDialogs(reader);
	await revealNote(reader, shareUrl);
	const text = reader.getByTestId("note-text");
	await expect(text).toHaveText(secret, { timeout: 15_000 });

	await reload(reader);
	await expect.poll(() => dialogs.opened).toEqual(["beforeunload"]);
	await expect(text).toHaveText(secret);

	await newNoteLink(reader).click();
	await expect.poll(() => dialogs.opened).toEqual(["beforeunload", GONE]);
	await expect(text).toHaveText(secret);
	expect(reader.url()).toBe(shareUrl);

	dialogs.leave = true;
	await newNoteLink(reader).click();
	await expect(reader.locator("#note-text")).toBeEditable();
	expect(dialogs.opened).toEqual(["beforeunload", GONE, GONE]);
});

test("a link in the note asks once, in the page's words, before it leaves the app", async ({
	page,
	context,
}) => {
	const shareUrl = await createNote(page, { markdown: "Read it on [the site](/)" });
	const reader = await context.newPage();
	const dialogs = answerDialogs(reader);
	await revealNote(reader, shareUrl);
	const link = reader.getByRole("link", { name: "the site" });

	await link.click({ timeout: 15_000 });
	await expect.poll(() => dialogs.opened).toEqual([GONE]);
	await expect(link).toBeVisible();

	dialogs.leave = true;
	await link.click();
	await expect(reader.locator("#note-text")).toBeEditable();
	expect(dialogs.opened).toEqual([GONE, GONE]);
});

test("Back asks before it leaves the only copy, whose address stays", async ({ page, context }) => {
	const secret = `back ${Date.now()}`;
	const shareUrl = await createTextNote(page, secret);
	const reader = await context.newPage();
	const dialogs = answerDialogs(reader);
	// From the home page to the note's without a page load, as the app's own links go.
	await reader.goto("/");
	await reader.locator("#note-text").waitFor();
	await reader.evaluate((href) => {
		document.body.append(Object.assign(document.createElement("a"), { href, id: "to-note" }));
		document.getElementById("to-note")?.click();
	}, shareUrl);
	await reader.getByRole("button", { name: "Show the note" }).click();
	await expect(reader.getByTestId("note-text")).toHaveText(secret, { timeout: 15_000 });

	await reader.evaluate(() => history.back());
	await expect.poll(() => dialogs.opened).toEqual([GONE]);
	await expect(reader).toHaveURL(shareUrl);
	await expect(reader.getByTestId("note-text")).toHaveText(secret);
});

test("a last read under way asks too: it may be spent already", async ({ page, context }) => {
	const secret = `opening ${Date.now()}`;
	const shareUrl = await createTextNote(page, secret);
	const reader = await context.newPage();
	const dialogs = answerDialogs(reader);
	// Held, the read lasts as long as the test looks at it.
	let release: () => void = () => undefined;
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	await context.route("**/api/v1/notes/*/reads", async (route) => {
		await released;
		await route.continue();
	});
	await revealNote(reader, shareUrl);
	await expect(reader.getByRole("progressbar")).toBeVisible();

	await reader.getByRole("link", { name: /, home$/ }).click();
	await expect.poll(() => dialogs.opened).toEqual([UNSURE]);

	release();
	await expect(reader.getByTestId("note-text")).toHaveText(secret, { timeout: 15_000 });
});

for (const [how, copy] of [
	[
		"with the button",
		async (reader: Page) => {
			await reader.getByRole("button", { name: "Copy the text" }).click();
			await expect(reader.getByRole("button", { name: "Copied" })).toBeVisible();
		},
	],
	[
		"by hand",
		async (reader: Page) => {
			await reader.getByTestId("note-text").selectText();
			await reader.keyboard.press("ControlOrMeta+c");
		},
	],
] as const) {
	test(`a note copied ${how} is left without a question`, async ({ page, context }) => {
		const secret = `copied ${Date.now()}`;
		const shareUrl = await createTextNote(page, secret);
		const reader = await context.newPage();
		const dialogs = answerDialogs(reader);
		await revealNote(reader, shareUrl);
		await expect(reader.getByTestId("note-text")).toHaveText(secret, { timeout: 15_000 });

		await copy(reader);
		await newNoteLink(reader).click();

		await expect(reader.locator("#note-text")).toBeEditable();
		expect(dialogs.opened).toEqual([]);
	});
}

test("a note's files must all be downloaded, and its text copied, to leave without a question", async ({
	page,
	context,
}) => {
	const files = ["one.txt", "two.txt"].map((name) => path.join(fixtureDir, name));
	for (const file of files) writeFileSync(file, file);
	const shareUrl = await createNote(page, { text: "and a text", files });
	const reader = await context.newPage();
	const dialogs = answerDialogs(reader);
	await revealNote(reader, shareUrl);

	for (const name of ["one.txt", "two.txt"]) {
		const download = reader.waitForEvent("download");
		await reader.getByRole("button", { name: new RegExp(`Download\\s+${name}`) }).click();
		await (await download).path();
		await newNoteLink(reader).click();
		await expect.poll(() => dialogs.opened.splice(0)).toEqual([GONE]);
	}

	await reader.getByRole("button", { name: "Copy the text" }).click();
	await expect(reader.getByRole("button", { name: "Copied" })).toBeVisible();
	await newNoteLink(reader).click();
	await expect(reader.locator("#note-text")).toBeEditable();
	expect(dialogs.opened).toEqual([]);
});

test("a note its link opens again is left without a question", async ({ page, context }) => {
	const secret = `two reads left ${Date.now()}`;
	const shareUrl = await createNote(page, { text: secret, maxReads: 3 });
	const reader = await context.newPage();
	const dialogs = answerDialogs(reader);
	await revealNote(reader, shareUrl);
	await expect(reader.getByTestId("note-text")).toHaveText(secret, { timeout: 15_000 });

	await reader.reload();
	await expect(reader.getByRole("button", { name: "Show the note" })).toBeVisible();
	expect(dialogs.opened).toEqual([]);
});
