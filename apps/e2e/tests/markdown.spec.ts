import { expect, test } from "@playwright/test";
import { createNote, gotoCreate, revealNote } from "./helpers";

test("the Markdown editor renders a live preview while composing", async ({ page }) => {
	await gotoCreate(page);
	await page.getByRole("button", { name: "Formatting" }).click();
	await page.locator("#note-text").fill("# Hello preview\n\n**bold here**");

	// Switching to the Preview tab renders sanitized HTML (debounced ~150ms).
	await page.getByRole("button", { name: /^Preview$/i }).click();

	const preview = page.locator(".prose");
	await expect(preview.locator("h1")).toHaveText("Hello preview");
	await expect(preview.locator("strong")).toHaveText("bold here");
});

test("a Markdown note is rendered as HTML on read, not shown as raw source", async ({
	page,
	context,
}) => {
	const heading = `Rendered ${Date.now()}`;
	const shareUrl = await createNote(page, {
		markdown: `# ${heading}\n\n**emphasis** and text`,
		maxReads: 3,
	});

	const reader = await context.newPage();
	await revealNote(reader, shareUrl);

	const rendered = reader.locator(".prose");
	await expect(rendered.locator("h1")).toHaveText(heading, { timeout: 15_000 });
	await expect(rendered.locator("strong")).toHaveText("emphasis");
	// The raw Markdown markers must not leak through as literal text.
	await expect(rendered).not.toContainText("**emphasis**");
});

test("a Markdown note shows an image as a link to it, however long its address", async ({
	page,
	context,
}) => {
	const address = `https://example.com/${"directory/".repeat(20)}image.png`;
	const shareUrl = await createNote(page, { markdown: `![](${address})`, maxReads: 3 });

	const reader = await context.newPage();
	const refused: string[] = [];
	reader.on("console", (message) => refused.push(message.text()));
	await revealNote(reader, shareUrl);

	const rendered = reader.getByTestId("note-markdown");
	await expect(rendered.getByRole("link", { name: address })).toBeVisible({ timeout: 15_000 });
	expect(await rendered.evaluate((note) => note.scrollWidth - note.clientWidth)).toBe(0);
	// An image would be refused by the page's policy, which says so there.
	expect(refused).toEqual([]);
});

test("a table wider than the card scrolls in it, to its last column", async ({ page, context }) => {
	const address = `https://example.com/${"directory/".repeat(20)}`;
	const shareUrl = await createNote(page, {
		markdown: `| Address | Password |\n| --- | --- |\n| ${address} | hunter2 |`,
		maxReads: 3,
	});

	const reader = await context.newPage();
	await revealNote(reader, shareUrl);

	const password = reader.getByRole("cell", { name: "hunter2" });
	await password.scrollIntoViewIfNeeded({ timeout: 15_000 });
	await expect(password).toBeInViewport({ ratio: 1 });
	const beyond = await reader.evaluate(
		() => document.documentElement.scrollWidth - document.documentElement.clientWidth,
	);
	expect(beyond).toBe(0);
});
