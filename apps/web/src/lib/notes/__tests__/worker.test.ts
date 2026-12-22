import { SecretApiError, type SecretClientConfig, SecretNetworkError } from "@largerio/secret-sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Answer, Request } from "../protocol.js";

const sdk = {
	checkNote: vi.fn(),
	deleteNote: vi.fn(),
	createNote: vi.fn(),
	readNoteInto: vi.fn(),
};
/** `SecretClient.create`, which loads the crypto; and each client made with `new`. */
const create = vi.fn();
const constructed = vi.fn<(config?: SecretClientConfig) => void>();
const staging = { openFile: vi.fn(), files: vi.fn() };
const openStaging = vi.fn();

vi.mock("@largerio/secret-sdk", async (importOriginal) => ({
	...(await importOriginal<typeof import("@largerio/secret-sdk")>()),
	SecretClient: class {
		static create = () => create();
		constructor(config?: SecretClientConfig) {
			constructed(config);
			// biome-ignore lint/correctness/noConstructorReturn: the fake client is this object.
			return sdk;
		}
	},
}));
vi.mock("../staging.js", () => ({ openStaging: (readId: string) => openStaging(readId) }));

/** Runs a request in a fresh worker, returning everything it posted. */
async function answersTo(...requests: Request[]): Promise<Answer[]> {
	const { handle } = await import("../worker.js");
	const answers: Answer[] = [];
	for (const request of requests) {
		await handle(request, (answer) => answers.push(answer));
	}
	return answers;
}

beforeEach(() => {
	vi.resetModules();
	for (const mock of [
		...Object.values(sdk),
		create,
		constructed,
		openStaging,
		...Object.values(staging),
	]) {
		mock.mockReset();
	}
	create.mockResolvedValue(sdk);
	openStaging.mockResolvedValue(staging);
});

describe("the worker", () => {
	it("checks a note, without loading the crypto", async () => {
		sdk.checkNote.mockResolvedValue({ exists: false });

		expect(await answersTo({ kind: "check", call: 1, id: "n1" })).toEqual([
			{ kind: "result", call: 1, value: { exists: false } },
		]);
		expect(sdk.checkNote).toHaveBeenCalledWith("n1");
		expect(create).not.toHaveBeenCalled();
	});

	it("deletes a note with its token and its proof of work, without loading the crypto", async () => {
		sdk.deleteNote.mockResolvedValue(undefined);

		await answersTo({ kind: "delete", call: 2, id: "n1", deleteToken: "t", capToken: "c" });

		expect(sdk.deleteNote).toHaveBeenCalledWith("n1", "t", "c");
		expect(create).not.toHaveBeenCalled();
	});

	it("loads the crypto when asked to prepare, and does nothing else", async () => {
		expect(await answersTo({ kind: "prepare", call: 1 })).toEqual([
			{ kind: "result", call: 1, value: undefined },
		]);
		expect(create).toHaveBeenCalledOnce();
		for (const method of Object.values(sdk)) expect(method).not.toHaveBeenCalled();
	});

	it("answers a crypto that did not load with its error", async () => {
		create.mockRejectedValueOnce(new Error("wasm init failed"));

		expect(await answersTo({ kind: "prepare", call: 1 })).toEqual([
			{ kind: "error", call: 1, error: { name: "Error", message: "wasm init failed" } },
		]);
	});

	it("creates a note, reporting its progress", async () => {
		const result = { id: "n1", keyFragment: "1.k", deleteToken: "t", expiresAt: "2099" };
		sdk.createNote.mockImplementation(async (options) => {
			options.onProgress({ phase: "uploading", phaseProgress: 0.5, overallProgress: 0.6 });
			return result;
		});
		const data = new File(["x"], "a.txt");

		const answers = await answersTo({
			kind: "create",
			call: 3,
			options: { text: "hi", files: [{ name: "a.txt", type: "text/plain", data }] },
		});

		expect(sdk.createNote).toHaveBeenCalledWith(
			expect.objectContaining({ text: "hi", files: [{ name: "a.txt", type: "text/plain", data }] }),
		);
		expect(answers).toEqual([
			{
				kind: "progress",
				call: 3,
				info: { phase: "uploading", phaseProgress: 0.5, overallProgress: 0.6 },
			},
			{ kind: "result", call: 3, value: result },
		]);
	});

	/** The waits a call's client asks for as the same failure comes back, up to its last. */
	function waitsAfter(error: SecretApiError | SecretNetworkError): number[] {
		const { maxRetries = 0, retryBackoffMs } = constructed.mock.lastCall?.[0] ?? {};
		const waits: number[] = [];
		for (let attempt = 1; attempt <= maxRetries; attempt++) {
			const wait = retryBackoffMs?.(attempt, error);
			if (wait === undefined) break;
			waits.push(wait);
		}
		return waits;
	}

	const create11: Request = { kind: "create", call: 11, options: { text: "hi" } };
	const read11: Request = {
		kind: "read",
		call: 11,
		id: "n1",
		keyFragment: "1.k",
		readId: "r1",
	};

	it("waits, longer each time, to send a chunk again, and says so", async () => {
		let waits: number[] = [];
		sdk.createNote.mockImplementation(async () => {
			waits = waitsAfter(new SecretNetworkError("Network request failed"));
			return { id: "n1" };
		});

		const answers = await answersTo(create11);

		expect(waits).toEqual([1_000, 4_000, 10_000, 20_000, 30_000]);
		expect(answers).toEqual([
			...waits.map(() => ({ kind: "retry", call: 11, reason: "interrupted" })),
			{ kind: "result", call: 11, value: { id: "n1" } },
		]);
	});

	it("does not wait for an instance whose storage has no room for the note", async () => {
		const full = new SecretApiError("Storage quota exceeded", 507, {
			code: "storage_quota_exceeded",
		});
		sdk.createNote.mockImplementation(async () => {
			expect(waitsAfter(full)).toEqual([]);
			throw full;
		});

		expect(await answersTo(create11)).toEqual([
			{ kind: "error", call: 11, error: expect.objectContaining({ status: 507 }) },
		]);
	});

	it.each([
		["create", create11],
		["read", read11],
	])("waits its turn when the instance is busy, for a %s, and says so", async (_name, request) => {
		let waits: number[] = [];
		const onceServed = async () => {
			const busy = (retryAfter?: number) =>
				new SecretApiError("Server busy", 503, { code: "server_busy", retryAfter });
			waits = [...waitsAfter(busy(7)), ...waitsAfter(busy())];
			return { files: [] };
		};
		sdk.createNote.mockImplementation(onceServed);
		sdk.readNoteInto.mockImplementation(onceServed);
		staging.files.mockResolvedValue([]);

		const answers = await answersTo(request);

		// The wait the instance asks for, or five seconds.
		expect(waits).toEqual([...Array(20).fill(7_000), ...Array(20).fill(5_000)]);
		expect(answers.slice(0, -1)).toEqual(
			waits.map(() => ({ kind: "retry", call: 11, reason: "busy" })),
		);
		expect(answers.at(-1)).toMatchObject({ kind: "result", call: 11 });
	});

	it("counts a chunk's interruptions apart from the turns it waits for", async () => {
		const busy = new SecretApiError("Server busy", 503, { code: "server_busy", retryAfter: 5 });
		const cut = new SecretNetworkError("Network request failed");
		const waits: Array<number | undefined> = [];
		sdk.createNote.mockImplementation(async () => {
			const backoff = constructed.mock.lastCall?.[0]?.retryBackoffMs;
			// Two chunks: the first waits its turn at length, cut now and then.
			for (const failures of [[busy, busy, cut, busy, busy, busy, busy, cut], [cut]]) {
				failures.forEach((error, index) => {
					waits.push(backoff?.(index + 1, error));
				});
			}
			return { id: "n1" };
		});

		await answersTo(create11);

		expect(waits).toEqual([5_000, 5_000, 1_000, 5_000, 5_000, 5_000, 5_000, 4_000, 1_000]);
	});

	it("never waits to read again after any other failure: it could spend two reads", async () => {
		staging.files.mockResolvedValue([]);
		sdk.readNoteInto.mockImplementation(async () => {
			expect(waitsAfter(new SecretNetworkError("Network request failed"))).toEqual([]);
			expect(waitsAfter(new SecretApiError("Bad gateway", 502))).toEqual([]);
			return { files: [] };
		});

		const answers = await answersTo(read11);

		expect(answers).toEqual([{ kind: "result", call: 11, value: { files: [] } }]);
	});

	it("reads a note into its staging, handing its files back as what was staged", async () => {
		const blob = new Blob(["bytes"], { type: "image/png" });
		staging.files.mockResolvedValue([blob]);
		sdk.readNoteInto.mockResolvedValue({
			text: "t",
			contentMode: "markdown",
			files: [{ name: "a.png", type: "image/png", size: 5 }],
			createdAt: "2024",
			expiresAt: "2099",
			fileCount: 1,
		});

		const answers = await answersTo({
			kind: "read",
			call: 4,
			id: "n1",
			keyFragment: "1.k",
			password: "pw",
			chunked: false,
			readId: "r1",
		});

		expect(openStaging).toHaveBeenCalledWith("r1");
		expect(sdk.readNoteInto).toHaveBeenCalledWith("n1", "1.k", {
			password: "pw",
			chunked: false,
			onProgress: expect.any(Function),
			openFile: staging.openFile,
		});
		expect(answers).toEqual([
			{
				kind: "result",
				call: 4,
				value: {
					text: "t",
					contentMode: "markdown",
					files: [{ name: "a.png", type: "image/png", size: 5, data: blob }],
				},
			},
		]);
	});

	it("reads a note without a password or a hint, and without text", async () => {
		staging.files.mockResolvedValue([]);
		sdk.readNoteInto.mockResolvedValue({ files: [] });

		const [answer] = await answersTo({
			kind: "read",
			call: 5,
			id: "n1",
			keyFragment: "1.k",
			readId: "r1",
		});

		expect(sdk.readNoteInto.mock.calls[0]?.[2]).not.toHaveProperty("password");
		expect(sdk.readNoteInto.mock.calls[0]?.[2]).not.toHaveProperty("chunked");
		expect(answer).toEqual({ kind: "result", call: 5, value: { files: [] } });
	});

	it("answers a failure with the error, as it can cross to the page", async () => {
		sdk.checkNote.mockRejectedValue(new SecretApiError("Gone", 404, { code: "note_not_found" }));

		expect(await answersTo({ kind: "check", call: 6, id: "n1" })).toEqual([
			{
				kind: "error",
				call: 6,
				error: { name: "SecretApiError", message: "Gone", status: 404, code: "note_not_found" },
			},
		]);
	});

	it("retries nothing but creates and reads, each with a client of its own", async () => {
		sdk.checkNote.mockResolvedValue({ exists: false });
		sdk.deleteNote.mockResolvedValue(undefined);
		sdk.createNote.mockResolvedValue({ id: "n1" });
		staging.files.mockResolvedValue([]);
		sdk.readNoteInto.mockResolvedValue({ files: [] });

		const answers = await answersTo(
			{ kind: "check", call: 7, id: "n1" },
			{ kind: "prepare", call: 8 },
			{ kind: "delete", call: 10, id: "n1", deleteToken: "t" },
		);

		expect(answers.map((answer) => answer.kind)).toEqual(["result", "result", "result"]);
		expect(constructed.mock.calls).toEqual([[undefined]]);

		await answersTo(create11, read11);
		expect(constructed).toHaveBeenCalledTimes(3);
	});
});
