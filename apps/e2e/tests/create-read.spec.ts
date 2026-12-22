import { expect, type Page, test } from "@playwright/test";
import {
	createNote,
	createTextNote,
	expectNoA11yViolations,
	gotoCreate,
	holdNoteChecks,
	revealNote,
	submitNote,
	turnAwayOnce,
} from "./helpers";

test("create a note, share it, and decrypt the plaintext in a fresh tab", async ({
	page,
	context,
}) => {
	const secret = `e2e secret ${Date.now()} — zero knowledge`;

	const shareUrl = await createTextNote(page, secret);
	// The link names the note's format: the web app writes format 1.
	expect(shareUrl).toMatch(/#1\.[A-Za-z0-9_-]{43}$/);

	// Open the link in a brand-new page (no shared in-memory state) to prove the
	// key travels only in the URL fragment and decryption happens client-side.
	const reader = await context.newPage();
	await revealNote(reader, shareUrl);

	await expect(reader.getByTestId("note-text")).toHaveText(secret, { timeout: 15_000 });
});

test("a wrong key (tampered fragment) fails, and spends no read", async ({ page, context }) => {
	const secret = `another secret ${Date.now()}`;
	const shareUrl = await createTextNote(page, secret);

	// A well-formed key, but not this note's: the server refuses its proof of
	// the link. (A malformed one never gets that far: it is an incomplete link.)
	const tampered = `${shareUrl.split("#")[0]}#1.${"A".repeat(43)}`;

	const reader = await context.newPage();
	await revealNote(reader, tampered);

	await expect(reader.getByText(/Decryption failed/i)).toBeVisible({ timeout: 15_000 });

	// Nothing was served, so the single read is still there for the real link.
	const second = await context.newPage();
	await revealNote(second, shareUrl);
	await expect(second.getByTestId("note-text")).toHaveText(secret, { timeout: 15_000 });
});

test("a link truncated before the # is reported as incomplete, and does not burn the note", async ({
	page,
	context,
}) => {
	// The most common real-world failure: mail clients, chat apps and SMS
	// linkifiers routinely drop the fragment. Reporting "Note not found" sent
	// people looking for the wrong problem — and, worse, suggested their secret
	// had already been destroyed.
	const secret = `truncated link ${Date.now()}`;
	const shareUrl = await createTextNote(page, secret);

	const reader = await context.newPage();
	await reader.goto(shareUrl.split("#")[0] as string);

	// Told once the page has checked the note is there; replacing "Checking the
	// link…", its title takes the focus, so that the answer is announced.
	const incomplete = reader.getByRole("heading", { name: /Incomplete link/i });
	await expect(incomplete).toBeVisible({ timeout: 15_000 });
	await expect(incomplete).toBeFocused();

	// The read must not have been consumed: the full link still works.
	const second = await context.newPage();
	await revealNote(second, shareUrl);
	await expect(second.getByTestId("note-text")).toHaveText(secret, { timeout: 15_000 });
});

test("the page says it is checking the link, claiming nothing, until the instance answers", async ({
	page,
	context,
}) => {
	const shareUrl = await createTextNote(page, `checking ${Date.now()}`);
	const check = await holdNoteChecks(context);

	const reader = await context.newPage();
	await reader.goto(shareUrl.split("#")[0] as string);
	await check.asked;
	await expect(reader.getByRole("status")).toHaveText("Checking the link…");
	await expect(reader.getByRole("heading")).toHaveCount(0);

	check.release();
	const incomplete = reader.getByRole("heading", { name: /Incomplete link/i });
	await expect(incomplete).toBeFocused({ timeout: 15_000 });
	await expect(reader.getByRole("status")).toHaveCount(0);
});

test("on a busy instance, a note waits its turn to be sent, then to be opened", async ({
	page,
	context,
}) => {
	const secret = `worth the wait ${Date.now()}`;
	const expectWaiting = async (waiting: Page) => {
		const message = "The server is busy. Waiting for your turn…";
		await expect(waiting.getByRole("paragraph").filter({ hasText: message })).toBeVisible();
		await expect(waiting.getByRole("status").filter({ hasText: message })).toHaveCount(1);
		await expectNoA11yViolations(waiting, "waiting its turn");
	};

	const creation = await turnAwayOnce(context, "**/api/v1/notes");
	await gotoCreate(page);
	await page.locator("#note-text").fill(secret);
	const created = submitNote(page);
	await expectWaiting(page);
	creation.release();
	const shareUrl = await created;
	expect(creation.sent()).toBe(2);

	// Turned away, the only read of the note is not spent.
	const read = await turnAwayOnce(context, "**/api/v1/notes/*/reads");
	const reader = await context.newPage();
	await revealNote(reader, shareUrl);
	await expectWaiting(reader);
	read.release();
	await expect(reader.getByTestId("note-text")).toHaveText(secret, { timeout: 15_000 });
	expect(read.sent()).toBe(2);
});

test("the skip link keeps the key in the address, and the note opens after it", async ({
	page,
	context,
}) => {
	const secret = `skip link ${Date.now()}`;
	const shareUrl = await createNote(page, { text: secret, maxReads: 3 });

	const reader = await context.newPage();
	await reader.goto(shareUrl);
	const open = reader.getByRole("button", { name: /Show the note/i });
	await expect(open).toBeEnabled({ timeout: 30_000 });

	// Followed as an anchor, it put #main-content where the key was: the page
	// then read the note with that, and failed to decrypt it.
	await reader.getByRole("link", { name: "Skip to content" }).focus();
	await reader.keyboard.press("Enter");
	await expect(reader.locator("#main-content")).toBeFocused();
	expect(reader.url()).toBe(shareUrl);

	await open.click();
	await expect(reader.getByTestId("note-text")).toHaveText(secret, { timeout: 15_000 });
});
