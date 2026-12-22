import { expect, type Page, test } from "@playwright/test";
import { gotoCreate, revealNote, submitNote } from "./helpers";

// Pasting for real: the test fills the clipboard as another application would.
test.use({ permissions: ["clipboard-read", "clipboard-write"] });

/**
 * Copies an image `width` pixels wide, with what an application puts beside
 * it, by type: nothing, for a screenshot.
 */
async function copyImage(
	page: Page,
	width: number,
	beside: Record<string, string> = {},
): Promise<void> {
	await page.evaluate(
		async ([width, beside]) => {
			const canvas = new OffscreenCanvas(width, 1);
			canvas.getContext("2d")?.fillRect(0, 0, width, 1);
			const texts = Object.entries(beside).map(([type, text]) => [
				type,
				new Blob([text], { type }),
			]);
			await navigator.clipboard.write([
				new ClipboardItem({ "image/png": canvas.convertToBlob(), ...Object.fromEntries(texts) }),
			]);
		},
		[width, beside] as const,
	);
}

test("pasted screenshots are attached, and both arrive though they share a name", async ({
	page,
	context,
}) => {
	await gotoCreate(page);
	await copyImage(page, 2);
	await page.locator("#note-text").press("ControlOrMeta+V");
	await expect(page.getByText("image.png")).toHaveCount(1);

	// Outside any field too.
	await copyImage(page, 3);
	await page.getByRole("heading", { level: 1 }).click();
	await page.keyboard.press("ControlOrMeta+V");
	await expect(page.getByText("image.png")).toHaveCount(2);
	await expect(page.locator("#note-text")).toHaveValue("");

	await page.locator("#max-reads").selectOption("3");
	const reader = await context.newPage();
	await revealNote(reader, await submitNote(page));
	const previews = reader.getByRole("img", { name: "image.png" });
	const widths = () =>
		previews.evaluateAll((images) =>
			images.map((image) => (image as HTMLImageElement).naturalWidth),
		);
	await expect.poll(widths).toEqual([2, 3]);
});

test("cells pasted from a spreadsheet stay text, though copied as an image too", async ({
	page,
}) => {
	const cells = "Q1\t1200\nQ2\t1350";
	await gotoCreate(page);
	await copyImage(page, 2, {
		"text/plain": cells,
		"text/html": "<table><tr><td>Q1<td>1200<tr><td>Q2<td>1350</table>",
	});
	const pasted = page.evaluate(
		() =>
			new Promise<readonly string[]>((resolve) => {
				const listen = (event: ClipboardEvent) => resolve(event.clipboardData?.types ?? []);
				addEventListener("paste", listen, { once: true });
			}),
	);
	await page.locator("#note-text").press("ControlOrMeta+V");

	// The image came along: the page left it aside.
	expect(await pasted).toEqual(expect.arrayContaining(["Files", "text/plain"]));
	await expect(page.locator("#note-text")).toHaveValue(cells);
	await expect(page.getByText("image.png")).toHaveCount(0);
});
