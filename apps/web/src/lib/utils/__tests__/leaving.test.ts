import { afterEach, describe, expect, it, vi } from "vitest";
import { confirmLeaving, lossOnceOpen, lossWhileOpening } from "../leaving.js";

describe("lossWhileOpening", () => {
	it("may lose a note opened for its last read, which may be spent already", () => {
		expect(lossWhileOpening(1, null)).toBe("possible");
		expect(lossWhileOpening(3, 2)).toBe("possible");
	});

	it("loses nothing of a note that opens again", () => {
		expect(lossWhileOpening(3, 0)).toBe("none");
		expect(lossWhileOpening(0, null)).toBe("none");
	});
});

describe("lossOnceOpen", () => {
	it("loses for good a note gone from the server that was not taken", () => {
		expect(lossOnceOpen({ kind: "gone" }, [false])).toBe("certain");
	});

	it("loses the note until every part of it is taken", () => {
		expect(lossOnceOpen({ kind: "gone" }, [true, false])).toBe("certain");
		expect(lossOnceOpen({ kind: "gone" }, [false, true])).toBe("certain");
		expect(lossOnceOpen({ kind: "gone" }, [true, true])).toBe("none");
	});

	it("may lose the note when the server could not say how many reads are left", () => {
		expect(lossOnceOpen({ kind: "limited" }, [false])).toBe("possible");
		expect(lossOnceOpen({ kind: "limited" }, [true])).toBe("none");
	});

	it("loses nothing while the link opens the note again", () => {
		expect(lossOnceOpen({ kind: "left", count: 1 }, [false])).toBe("none");
		expect(lossOnceOpen({ kind: "unlimited" }, [false])).toBe("none");
	});
});

describe("confirmLeaving", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("leaves the question to the browser when the page itself goes", () => {
		const cancel = vi.fn();
		const confirm = vi.fn();

		confirmLeaving({ type: "leave", cancel }, "Leave?", confirm);

		expect(cancel).toHaveBeenCalledOnce();
		expect(confirm).not.toHaveBeenCalled();
	});

	it.each(["link", "popstate", "goto"])("asks before a %s, and stays unless told to go", (type) => {
		const cancel = vi.fn();
		const confirm = vi.fn(() => false);

		confirmLeaving({ type, cancel }, "Leave?", confirm);

		expect(confirm).toHaveBeenCalledExactlyOnceWith("Leave?");
		expect(cancel).toHaveBeenCalledOnce();
	});

	it("lets the reader go once they said so, with the browser's own dialog", () => {
		const cancel = vi.fn();
		const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);

		confirmLeaving({ type: "link", cancel }, "Leave?");

		expect(confirm).toHaveBeenCalledExactlyOnceWith("Leave?");
		expect(cancel).not.toHaveBeenCalled();
	});
});
