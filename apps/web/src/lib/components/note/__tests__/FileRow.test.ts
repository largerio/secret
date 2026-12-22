import { afterEach, describe, expect, it, vi } from "vitest";
import { one, render } from "../../__tests__/render.js";
import FileRow from "../FileRow.svelte";

afterEach(() => {
	vi.restoreAllMocks();
});

describe("a file of a note", () => {
	it("is taken once the reader has asked for it", () => {
		const downloaded: Array<{ href: string; name: string }> = [];
		vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
			this: HTMLAnchorElement,
		) {
			downloaded.push({ href: this.href, name: this.download });
		});
		const ondownload = vi.fn();
		const view = render(FileRow, {
			name: "report.pdf",
			type: "application/pdf",
			size: 3,
			url: "blob:http://localhost/1",
			ondownload,
		});
		expect(ondownload).not.toHaveBeenCalled();

		one(view, "button").click();

		expect(downloaded).toEqual([{ href: "blob:http://localhost/1", name: "report.pdf" }]);
		expect(ondownload).toHaveBeenCalledOnce();
	});
});
