import { expect, test } from "@playwright/test";
import { expectNoA11yViolations } from "./helpers";

test("the API's reference is a page on its own: no script, nothing from elsewhere", async ({
	page,
}) => {
	const requested: string[] = [];
	const refused: string[] = [];
	page.on("request", (request) => requested.push(request.url()));
	page.on("console", (message) => refused.push(message.text()));

	await page.goto("/api/v1/docs");
	const address = page.url();
	await expect(page.getByRole("heading", { level: 1 })).toContainText("Secret API");
	await expect(page.locator("script")).toHaveCount(0);

	// The index leads to each endpoint, by the page's own links.
	const endpoint = page.getByRole("heading", { name: "Check if a note exists" });
	await expect(endpoint).not.toBeInViewport();
	await page.getByRole("navigation").getByRole("link", { name: "Check if a note exists" }).click();
	await expect(endpoint).toBeInViewport();

	expect(requested).toEqual([address]);
	expect(refused).toEqual([]);
});

for (const colorScheme of ["light", "dark"] as const) {
	test.describe(`${colorScheme} theme`, () => {
		test.use({ colorScheme });

		test("the API's reference has no a11y violations", async ({ page }) => {
			await page.goto("/api/v1/docs");
			await expectNoA11yViolations(page, `API reference (${colorScheme})`);
		});
	});
}

test("the API's reference fits a phone", async ({ page }) => {
	await page.setViewportSize({ width: 320, height: 640 });
	await page.goto("/api/v1/docs");
	const beyond = await page.evaluate(
		() => document.documentElement.scrollWidth - document.documentElement.clientWidth,
	);
	expect(beyond).toBe(0);
});
