import { describe, expect, it } from "vitest";
import { pastedFiles } from "../paste.js";

const image = new File(["…"], "image.png", { type: "image/png" });
const report = new File(["…"], "report.pdf", { type: "application/pdf" });

/** What a paste event carries: files, and the clipboard's text, if any. */
function clipboard(files: File[], text = ""): DataTransfer {
	return {
		files,
		getData: (type: string) => (type === "text/plain" ? text : ""),
	} as unknown as DataTransfer;
}

describe("pastedFiles", () => {
	it("leaves a paste without files to the field it goes to", () => {
		expect(pastedFiles(null)).toEqual([]);
		expect(pastedFiles(clipboard([]))).toEqual([]);
		expect(pastedFiles(clipboard([], "a password"))).toEqual([]);
	});

	it("keeps the text copied with its own image, as a spreadsheet's cells are", () => {
		expect(pastedFiles(clipboard([image], "Q1\t1200\nQ2\t1350\n"))).toEqual([]);
	});

	it("attaches files that come without text, or with a blank one", () => {
		expect(pastedFiles(clipboard([image]))).toEqual([image]);
		expect(pastedFiles(clipboard([image, report]))).toEqual([image, report]);
		expect(pastedFiles(clipboard([image], " \r\n"))).toEqual([image]);
	});
});
