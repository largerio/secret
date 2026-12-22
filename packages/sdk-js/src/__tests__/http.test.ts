import { afterEach, describe, expect, test, vi } from "vitest";
import { SecretApiError, SecretNetworkError } from "../errors.js";

async function catchApiError(promise: Promise<unknown>): Promise<SecretApiError> {
	try {
		await promise;
		throw new Error("Expected promise to reject");
	} catch (err) {
		if (err instanceof SecretApiError) return err;
		throw err;
	}
}

import type { HttpClientConfig } from "../http.js";
import {
	checkNote,
	completeChunkedUpload,
	deleteNote,
	getJson,
	getNote,
	getNoteRaw,
	getNoteStream,
	initChunkedUpload,
	postFormData,
	postJson,
	postNoteRead,
	postNoteReadStream,
	uploadChunk,
} from "../http.js";

function createConfig(fetchMock: typeof fetch, apiKey?: string): HttpClientConfig {
	return {
		baseUrl: "https://api.example.com",
		fetch: fetchMock,
		...(apiKey ? { apiKey } : {}),
	};
}

function okResponse(body: unknown, headers?: Record<string, string>): Response {
	return new Response(JSON.stringify(body), {
		status: 200,
		headers: { "Content-Type": "application/json", ...headers },
	});
}

function errorResponse(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

describe("postJson", () => {
	test("sends POST with JSON body and returns parsed response", async () => {
		const responseBody = { id: "abc123", expiresAt: "2099-01-01", deleteToken: "tok" };
		const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(okResponse(responseBody)));
		const config = createConfig(fetchMock);

		const result = await postJson(config, "/notes", { data: "test" });

		expect(result).toEqual(responseBody);
		expect(fetchMock).toHaveBeenCalledOnce();

		const [url, init] = fetchMock.mock.calls[0] ?? [];
		expect(url).toBe("https://api.example.com/notes");
		expect((init as RequestInit).method).toBe("POST");
		expect((init as RequestInit).headers).toEqual(
			expect.objectContaining({ "Content-Type": "application/json" }),
		);
		expect((init as RequestInit).body).toBe(JSON.stringify({ data: "test" }));
	});

	test("includes Authorization header when apiKey is set", async () => {
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(okResponse({ id: "x", expiresAt: "", deleteToken: "" })),
		);
		const config = createConfig(fetchMock, "my-api-key");

		await postJson(config, "/notes", {});

		const [, init] = fetchMock.mock.calls[0] ?? [];
		const headers = (init as RequestInit).headers as Record<string, string>;
		expect(headers["Authorization"]).toBe("Bearer my-api-key");
	});

	test("includes X-Cap-Token header when capToken is provided", async () => {
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(okResponse({ id: "x", expiresAt: "", deleteToken: "" })),
		);
		const config = createConfig(fetchMock);

		await postJson(config, "/notes", {}, "my-cap-token");

		const [, init] = fetchMock.mock.calls[0] ?? [];
		const headers = (init as RequestInit).headers as Record<string, string>;
		expect(headers["X-Cap-Token"]).toBe("my-cap-token");
	});

	test("throws SecretApiError with error message from response body", async () => {
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(errorResponse(422, { error: "Validation failed" })),
		);
		const config = createConfig(fetchMock);

		await expect(postJson(config, "/notes", {})).rejects.toThrow(SecretApiError);
		await expect(postJson(config, "/notes", {})).rejects.toThrow("Validation failed");
	});

	test("carries the instance's code, and a 429's Retry-After, from its problem details", async () => {
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(
				new Response(
					JSON.stringify({
						type: "about:blank",
						title: "Too Many Requests",
						status: 429,
						code: "rate_limited",
						detail: "Too many requests",
						error: "Too many requests",
					}),
					{
						status: 429,
						headers: { "Content-Type": "application/problem+json", "Retry-After": "30" },
					},
				),
			),
		);
		const config = createConfig(fetchMock);

		const err = await catchApiError(postJson(config, "/notes", {}));
		expect(err).toMatchObject({
			message: "Too many requests",
			status: 429,
			code: "rate_limited",
			retryAfter: 30,
		});
	});

	test("reads no Retry-After that is not a number of seconds", async () => {
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(
				new Response(JSON.stringify({ error: "Too many requests" }), {
					status: 429,
					headers: { "Retry-After": "Wed, 21 Oct 2026 07:28:00 GMT" },
				}),
			),
		);
		const config = createConfig(fetchMock);

		const err = await catchApiError(postJson(config, "/notes", {}));
		expect(err.retryAfter).toBeUndefined();
		expect(err.code).toBeUndefined();
	});

	test("throws SecretApiError with HTTP status fallback when no error field", async () => {
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(errorResponse(500, { message: "unexpected" })),
		);
		const config = createConfig(fetchMock);

		const err = await catchApiError(postJson(config, "/notes", {}));
		expect(err.message).toBe("HTTP 500");
		expect(err.status).toBe(500);
	});

	test("throws SecretApiError with HTTP status fallback when error field is not a string", async () => {
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(errorResponse(422, { error: 12345 })),
		);
		const config = createConfig(fetchMock);

		const err = await catchApiError(postJson(config, "/notes", {}));
		expect(err.message).toBe("HTTP 422");
		expect(err.status).toBe(422);
	});

	test("throws SecretApiError with fallback when response is not JSON", async () => {
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(new Response("not json", { status: 502 })),
		);
		const config = createConfig(fetchMock);

		const err = await catchApiError(postJson(config, "/notes", {}));
		expect(err.message).toMatch(/^HTTP \d+$/);
		expect(err.status).toBe(502);
	});
});

describe("postFormData", () => {
	test("sends FormData via fetch when no onProgress or no XMLHttpRequest", async () => {
		const responseBody = { id: "form1", expiresAt: "2099-01-01", deleteToken: "tok" };
		const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(okResponse(responseBody)));
		const config = createConfig(fetchMock);

		const formData = new FormData();
		formData.append("metadata", "{}");

		const result = await postFormData(config, "/notes/upload", formData);

		expect(result).toEqual(responseBody);
		expect(fetchMock).toHaveBeenCalledOnce();

		const [url, init] = fetchMock.mock.calls[0] ?? [];
		expect(url).toBe("https://api.example.com/notes/upload");
		expect((init as RequestInit).method).toBe("POST");
	});

	test("falls back to fetch even with onProgress when XMLHttpRequest is undefined", async () => {
		const responseBody = { id: "form2", expiresAt: "2099-01-01", deleteToken: "tok" };
		const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(okResponse(responseBody)));
		const config = createConfig(fetchMock);

		const formData = new FormData();
		const onProgress = vi.fn();

		const result = await postFormData(config, "/notes/upload", formData, onProgress);

		expect(result).toEqual(responseBody);
		expect(fetchMock).toHaveBeenCalledOnce();
		expect(onProgress).not.toHaveBeenCalled();
	});

	test("includes Authorization header when apiKey is set", async () => {
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(okResponse({ id: "x", expiresAt: "", deleteToken: "" })),
		);
		const config = createConfig(fetchMock, "form-key");

		const formData = new FormData();
		await postFormData(config, "/notes/upload", formData);

		const [, init] = fetchMock.mock.calls[0] ?? [];
		const headers = (init as RequestInit).headers as Record<string, string>;
		expect(headers["Authorization"]).toBe("Bearer form-key");
	});

	test("throws SecretApiError on non-ok response", async () => {
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(errorResponse(413, { error: "File too large" })),
		);
		const config = createConfig(fetchMock);

		const formData = new FormData();
		await expect(postFormData(config, "/notes/upload", formData)).rejects.toThrow("File too large");
	});

	test("delegates to XHR module when onProgress provided and XHR available", async () => {
		const xhrModule = await import("../xhr.js");
		const isAvailableSpy = vi.spyOn(xhrModule, "isXhrAvailable").mockReturnValue(true);
		const xhrSpy = vi
			.spyOn(xhrModule, "postFormDataXhr")
			.mockResolvedValue({ id: "xhr1", expiresAt: "2099-01-01", deleteToken: "tok" });

		const fetchMock = vi.fn<typeof fetch>();
		const config = createConfig(fetchMock);
		const formData = new FormData();
		const onProgress = vi.fn();

		const result = await postFormData(config, "/notes/upload", formData, onProgress);

		expect(result.id).toBe("xhr1");
		expect(xhrSpy).toHaveBeenCalled();
		expect(fetchMock).not.toHaveBeenCalled();

		isAvailableSpy.mockRestore();
		xhrSpy.mockRestore();
	});
});

describe("getJson", () => {
	test("returns parsed JSON on success", async () => {
		const body = { data: "value" };
		const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(okResponse(body)));
		const config = createConfig(fetchMock);

		const result = await getJson<{ data: string }>(config, "/data");

		expect(result).toEqual(body);
	});

	test("includes Authorization header when apiKey is set", async () => {
		const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(okResponse({ ok: true })));
		const config = createConfig(fetchMock, "get-key");

		await getJson(config, "/data");

		const [, init] = fetchMock.mock.calls[0] ?? [];
		const headers = (init as RequestInit).headers as Record<string, string>;
		expect(headers["Authorization"]).toBe("Bearer get-key");
	});

	test("throws SecretApiError on non-ok response with error message", async () => {
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(errorResponse(404, { error: "Not found" })),
		);
		const config = createConfig(fetchMock);

		const err = await catchApiError(getJson(config, "/missing"));
		expect(err.message).toBe("Not found");
		expect(err.status).toBe(404);
	});

	test("throws SecretApiError with HTTP status fallback when no error field", async () => {
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(errorResponse(403, { detail: "forbidden" })),
		);
		const config = createConfig(fetchMock);

		const err = await catchApiError(getJson(config, "/forbidden"));
		expect(err.message).toBe("HTTP 403");
	});

	test("throws SecretApiError with fallback when error response is not JSON", async () => {
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(new Response("bad gateway", { status: 502 })),
		);
		const config = createConfig(fetchMock);

		const err = await catchApiError(getJson(config, "/bad"));
		expect(err.message).toMatch(/^HTTP \d+$/);
		expect(err.status).toBe(502);
	});

	test("streams response with progress when onProgress and content-length are present", async () => {
		const body = { streamed: true };
		const bodyStr = JSON.stringify(body);
		const bodyBytes = new TextEncoder().encode(bodyStr);

		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(bodyBytes);
				controller.close();
			},
		});

		const response = new Response(stream, {
			status: 200,
			headers: {
				"Content-Type": "application/json",
				"Content-Length": String(bodyBytes.length),
			},
		});

		const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(response));
		const config = createConfig(fetchMock);
		const onProgress = vi.fn();

		const result = await getJson<{ streamed: boolean }>(config, "/stream", onProgress);

		expect(result).toEqual(body);
		expect(onProgress).toHaveBeenCalledWith(1);
	});

	test("streams response with multiple chunks and reports progress", async () => {
		const body = { multi: "chunk" };
		const bodyStr = JSON.stringify(body);
		const bodyBytes = new TextEncoder().encode(bodyStr);
		const mid = Math.floor(bodyBytes.length / 2);
		const chunk1 = bodyBytes.slice(0, mid);
		const chunk2 = bodyBytes.slice(mid);

		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(chunk1);
				controller.enqueue(chunk2);
				controller.close();
			},
		});

		const response = new Response(stream, {
			status: 200,
			headers: {
				"Content-Type": "application/json",
				"Content-Length": String(bodyBytes.length),
			},
		});

		const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(response));
		const config = createConfig(fetchMock);
		const onProgress = vi.fn();

		const result = await getJson<{ multi: string }>(config, "/stream", onProgress);

		expect(result).toEqual(body);
		expect(onProgress).toHaveBeenCalledTimes(2);
	});

	test("falls back to res.json() when onProgress is given but content-length is 0", async () => {
		const body = { fallback: true };
		const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(okResponse(body)));
		const config = createConfig(fetchMock);
		const onProgress = vi.fn();

		const result = await getJson<{ fallback: boolean }>(config, "/no-length", onProgress);

		expect(result).toEqual(body);
		expect(onProgress).not.toHaveBeenCalled();
	});

	test("falls back to res.json() when onProgress is given but no content-length header", async () => {
		const body = { noHeader: true };
		const response = new Response(JSON.stringify(body), {
			status: 200,
			headers: { "Content-Type": "application/json" },
		});

		const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(response));
		const config = createConfig(fetchMock);
		const onProgress = vi.fn();

		const result = await getJson<{ noHeader: boolean }>(config, "/no-cl", onProgress);

		expect(result).toEqual(body);
		expect(onProgress).not.toHaveBeenCalled();
	});
});

describe("getNote", () => {
	test("fetches note by id", async () => {
		const noteData = {
			encryptedData: "enc",
			clientNonce: "nonce",
			hasPassword: false,
			fileCount: 0,
			createdAt: "2024-01-01",
			expiresAt: "2099-01-01",
		};
		const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(okResponse(noteData)));
		const config = createConfig(fetchMock);

		const result = await getNote(config, "testId123456");

		expect(result).toEqual(noteData);
		const [url] = fetchMock.mock.calls[0] ?? [];
		expect(url).toBe("https://api.example.com/notes/testId123456");
	});

	test("passes onProgress to getJson", async () => {
		const noteData = {
			encryptedData: "enc",
			clientNonce: "nonce",
			hasPassword: false,
			fileCount: 0,
			createdAt: "2024-01-01",
			expiresAt: "2099-01-01",
		};
		const bodyStr = JSON.stringify(noteData);
		const bodyBytes = new TextEncoder().encode(bodyStr);

		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(bodyBytes);
				controller.close();
			},
		});

		const response = new Response(stream, {
			status: 200,
			headers: {
				"Content-Type": "application/json",
				"Content-Length": String(bodyBytes.length),
			},
		});

		const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(response));
		const config = createConfig(fetchMock);
		const onProgress = vi.fn();

		await getNote(config, "testId123456", onProgress);

		expect(onProgress).toHaveBeenCalled();
	});
});

describe("checkNote", () => {
	test("returns note info on 200", async () => {
		const info = {
			exists: true,
			hasPassword: false,
			fileCount: 0,
			expiresAt: "2099-01-01",
			maxReads: 1,
			chunked: false,
		};
		const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(okResponse(info)));
		const config = createConfig(fetchMock);

		const result = await checkNote(config, "noteId123456");

		expect(result).toEqual(info);
		const [url] = fetchMock.mock.calls[0] ?? [];
		expect(url).toBe("https://api.example.com/notes/noteId123456/exists");
	});

	test("returns {exists:false} for a missing note, which the API sends as a 200", async () => {
		const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(okResponse({ exists: false })));
		const config = createConfig(fetchMock);

		expect(await checkNote(config, "missing12345")).toEqual({ exists: false });
	});

	test("rejects a body that does not match the documented shape", async () => {
		// The old code cast the body straight to NoteInfo, so a truncated or
		// unexpected response reached the caller with required fields undefined
		// while the type claimed otherwise.
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(okResponse({ exists: true, hasPassword: false })),
		);
		const config = createConfig(fetchMock);

		const err = await catchApiError(checkNote(config, "noteId123456"));
		expect(err.message).toBe("Malformed response from /exists");
	});

	test("returns readCount when the API sends it", async () => {
		const info = {
			exists: true,
			hasPassword: true,
			fileCount: 0,
			expiresAt: "2099-01-01",
			maxReads: 3,
			readCount: 1,
			chunked: false,
		};
		const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(okResponse(info)));
		const config = createConfig(fetchMock);

		expect(await checkNote(config, "noteId123456")).toEqual(info);
	});

	test("returns a format 1 note's envelope and the password attempts it has left", async () => {
		const info = {
			exists: true,
			hasPassword: true,
			fileCount: 0,
			expiresAt: "2099-01-01",
			maxReads: 1,
			readCount: 0,
			chunked: false,
			envelope: "AQAAAA==",
			passwordAttemptsLeft: 4,
		};
		const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(okResponse(info)));

		expect(await checkNote(createConfig(fetchMock), "noteId123456")).toEqual(info);
	});

	test.each([
		[{ envelope: 1 }],
		[{ envelope: null }],
		[{ passwordAttemptsLeft: -1 }],
		[{ passwordAttemptsLeft: "4" }],
	])("rejects a mistyped format 1 field: %o", async (field) => {
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(
				okResponse({
					exists: true,
					hasPassword: true,
					fileCount: 0,
					expiresAt: "2099-01-01",
					maxReads: 1,
					chunked: false,
					...field,
				}),
			),
		);

		const err = await catchApiError(checkNote(createConfig(fetchMock), "noteId123456"));
		expect(err.message).toBe("Malformed response from /exists");
	});

	test("accepts a response without readCount, as an older API sends it", async () => {
		// The SDK is published and may talk to instances that predate the field.
		const info = {
			exists: true,
			hasPassword: false,
			fileCount: 0,
			expiresAt: "2099-01-01",
			maxReads: 3,
			chunked: false,
		};
		const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(okResponse(info)));
		const config = createConfig(fetchMock);

		const result = await checkNote(config, "noteId123456");
		expect(result).toEqual(info);
		expect(result.exists && result.readCount).toBeUndefined();
	});

	test.each([[-1], [1.5], ["1"], [null]])(
		"rejects a readCount that is not a non-negative integer: %s",
		async (readCount) => {
			const fetchMock = vi.fn<typeof fetch>(() =>
				Promise.resolve(
					okResponse({
						exists: true,
						hasPassword: false,
						fileCount: 0,
						expiresAt: "2099-01-01",
						maxReads: 3,
						readCount,
						chunked: false,
					}),
				),
			);
			const config = createConfig(fetchMock);

			const err = await catchApiError(checkNote(config, "noteId123456"));
			expect(err.message).toBe("Malformed response from /exists");
		},
	);

	test.each([[null], ["a string"], [42], [{ exists: "maybe" }]])(
		"rejects a non-object or mistyped body: %s",
		async (body) => {
			const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(okResponse(body)));
			const config = createConfig(fetchMock);

			const err = await catchApiError(checkNote(config, "noteId123456"));
			expect(err.message).toBe("Malformed response from /exists");
		},
	);

	test("surfaces a 404 as an error instead of a silent empty result", async () => {
		// The API answers 200 {exists:false}; a 404 here means something else is
		// wrong (a proxy, a wrong base URL) and must not look like "no such note".
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(errorResponse(404, { error: "Not found" })),
		);
		const config = createConfig(fetchMock);

		const err = await catchApiError(checkNote(config, "missing12345"));
		expect(err.status).toBe(404);
	});

	test("throws on server error (non-404)", async () => {
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(errorResponse(500, { error: "Internal error" })),
		);
		const config = createConfig(fetchMock);

		const err = await catchApiError(checkNote(config, "noteId123456"));
		expect(err.status).toBe(500);
		expect(err.message).toBe("Internal error");
	});

	test("throws with HTTP fallback when error response is not JSON", async () => {
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(new Response("not json", { status: 502 })),
		);
		const config = createConfig(fetchMock);

		const err = await catchApiError(checkNote(config, "noteId123456"));
		expect(err.status).toBe(502);
		expect(err.message).toBe("HTTP 502");
	});

	test("includes Authorization header when apiKey is set", async () => {
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(
				okResponse({
					exists: true,
					hasPassword: false,
					fileCount: 0,
					expiresAt: "",
					maxReads: 1,
					chunked: false,
				}),
			),
		);
		const config = createConfig(fetchMock, "check-key");

		await checkNote(config, "noteId123456");

		const [, init] = fetchMock.mock.calls[0] ?? [];
		const headers = (init as RequestInit).headers as Record<string, string>;
		expect(headers["Authorization"]).toBe("Bearer check-key");
	});
});

describe("getNoteRaw", () => {
	function rawResponse(body: Uint8Array, headers: Record<string, string>): Response {
		return new Response(body as BodyInit, {
			status: 200,
			headers,
		});
	}

	const nonce = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
	const nonceBase64 = btoa(String.fromCharCode(...nonce));

	const defaultHeaders: Record<string, string> = {
		"X-Client-Nonce": nonceBase64,
		"X-Has-Password": "false",
		"X-File-Count": "2",
		"X-Created-At": "2024-01-01T00:00:00Z",
		"X-Expires-At": "2099-01-01T00:00:00Z",
	};

	test("returns encryptedBytes, the nonce, and parsed headers on success", async () => {
		const bodyBytes = new Uint8Array([10, 20, 30, 40]);
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(rawResponse(bodyBytes, defaultHeaders)),
		);
		const config = createConfig(fetchMock);

		const result = await getNoteRaw(config, "noteId123456");

		expect(result.encryptedBytes).toEqual(bodyBytes);
		expect(result.nonceBytes).toEqual(nonce);
		expect(result.hasPassword).toBe(false);
		expect(result.fileCount).toBe(2);
		expect(result.createdAt).toBe("2024-01-01T00:00:00Z");
		expect(result.expiresAt).toBe("2099-01-01T00:00:00Z");
		expect(result.salt).toBeUndefined();

		const [url] = fetchMock.mock.calls[0] ?? [];
		expect(url).toBe("https://api.example.com/notes/noteId123456/raw");
	});

	test("includes salt header when present", async () => {
		const bodyBytes = new Uint8Array([1]);
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(rawResponse(bodyBytes, { ...defaultHeaders, "X-Salt": "mySalt123" })),
		);
		const config = createConfig(fetchMock);

		const result = await getNoteRaw(config, "noteId123456");

		expect(result.salt).toBe("mySalt123");
	});

	test("defaults to 0 when X-File-Count header is negative", async () => {
		const bodyBytes = new Uint8Array([10]);
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(rawResponse(bodyBytes, { ...defaultHeaders, "X-File-Count": "-5" })),
		);
		const config = createConfig(fetchMock);

		const result = await getNoteRaw(config, "noteId123456");
		expect(result.fileCount).toBe(0);
	});

	test("throws SecretApiError on invalid base64 nonce", async () => {
		const bodyBytes = new Uint8Array([10]);
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(
				rawResponse(bodyBytes, { ...defaultHeaders, "X-Client-Nonce": "!!!invalid!!!" }),
			),
		);
		const config = createConfig(fetchMock);

		const err = await catchApiError(getNoteRaw(config, "noteId123456"));
		expect(err.message).toBe("Invalid base64 encoding in response");
		expect(err.status).toBe(502);
	});

	test("throws SecretApiError on error response", async () => {
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(errorResponse(404, { error: "Note not found" })),
		);
		const config = createConfig(fetchMock);

		const err = await catchApiError(getNoteRaw(config, "missing12345"));
		expect(err.message).toBe("Note not found");
		expect(err.status).toBe(404);
	});

	test("throws SecretApiError with HTTP status fallback when no error field", async () => {
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(errorResponse(403, { detail: "forbidden" })),
		);
		const config = createConfig(fetchMock);

		const err = await catchApiError(getNoteRaw(config, "noteId123456"));
		expect(err.message).toBe("HTTP 403");
		expect(err.status).toBe(403);
	});

	test("throws SecretApiError with fallback when error response is not JSON", async () => {
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(new Response("bad", { status: 500 })),
		);
		const config = createConfig(fetchMock);

		const err = await catchApiError(getNoteRaw(config, "noteId123456"));
		expect(err.message).toMatch(/^HTTP \d+$/);
		expect(err.status).toBe(500);
	});

	test("throws when required response headers are missing", async () => {
		const bodyBytes = new Uint8Array([42]);
		const response = new Response(bodyBytes, {
			status: 200,
			headers: {},
		});
		const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(response));
		const config = createConfig(fetchMock);

		const err = await catchApiError(getNoteRaw(config, "noteId123456"));
		expect(err.message).toContain("Missing required header");
	});

	test("streams response with progress callback when Content-Length is present", async () => {
		const bodyBytes = new Uint8Array([10, 20, 30, 40, 50]);
		const mid = 2;
		const chunk1 = bodyBytes.slice(0, mid);
		const chunk2 = bodyBytes.slice(mid);

		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(chunk1);
				controller.enqueue(chunk2);
				controller.close();
			},
		});

		const response = new Response(stream, {
			status: 200,
			headers: {
				...defaultHeaders,
				"Content-Length": String(bodyBytes.length),
			},
		});

		const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(response));
		const config = createConfig(fetchMock);
		const onProgress = vi.fn();

		const result = await getNoteRaw(config, "noteId123456", onProgress);

		expect(result.encryptedBytes).toEqual(bodyBytes);
		expect(onProgress).toHaveBeenCalledTimes(2);
		expect(onProgress).toHaveBeenCalledWith(mid / bodyBytes.length);
		expect(onProgress).toHaveBeenCalledWith(1);
	});

	test("falls back to arrayBuffer when onProgress given but Content-Length is 0", async () => {
		const bodyBytes = new Uint8Array([1, 2, 3]);
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(rawResponse(bodyBytes, defaultHeaders)),
		);
		const config = createConfig(fetchMock);
		const onProgress = vi.fn();

		const result = await getNoteRaw(config, "noteId123456", onProgress);

		expect(result.encryptedBytes).toEqual(bodyBytes);
		expect(onProgress).not.toHaveBeenCalled();
	});

	test("throws SecretApiError when X-Client-Nonce contains invalid base64", async () => {
		const bodyBytes = new Uint8Array([1, 2, 3]);
		const headersWithBadNonce: Record<string, string> = {
			...defaultHeaders,
			"X-Client-Nonce": "!!!invalid-base64!!!",
		};
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(rawResponse(bodyBytes, headersWithBadNonce)),
		);
		const config = createConfig(fetchMock);

		const err = await catchApiError(getNoteRaw(config, "noteId123456"));
		expect(err.message).toBe("Invalid base64 encoding in response");
		expect(err.status).toBe(502);
	});
});

describe("deleteNote", () => {
	test("resolves on successful delete", async () => {
		const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(okResponse({ deleted: true })));
		const config = createConfig(fetchMock);

		await expect(deleteNote(config, "noteId123456", "del-token")).resolves.toBeUndefined();

		const [url, init] = fetchMock.mock.calls[0] ?? [];
		expect(url).toBe("https://api.example.com/notes/noteId123456");
		expect((init as RequestInit).method).toBe("DELETE");
		const headers = (init as RequestInit).headers as Record<string, string>;
		expect(headers["X-Delete-Token"]).toBe("del-token");
	});

	test("includes Authorization header when apiKey is set", async () => {
		const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(okResponse({ deleted: true })));
		const config = createConfig(fetchMock, "del-key");

		await deleteNote(config, "noteId123456", "del-token");

		const [, init] = fetchMock.mock.calls[0] ?? [];
		const headers = (init as RequestInit).headers as Record<string, string>;
		expect(headers["Authorization"]).toBe("Bearer del-key");
	});

	test("throws SecretApiError on failure with error message", async () => {
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(errorResponse(403, { error: "Invalid delete token" })),
		);
		const config = createConfig(fetchMock);

		const err = await catchApiError(deleteNote(config, "noteId123456", "bad"));
		expect(err.message).toBe("Invalid delete token");
		expect(err.status).toBe(403);
	});

	test("throws SecretApiError with HTTP status fallback when no error field", async () => {
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(errorResponse(500, { detail: "internal" })),
		);
		const config = createConfig(fetchMock);

		const err = await catchApiError(deleteNote(config, "noteId123456", "tok"));
		expect(err.message).toBe("HTTP 500");
	});

	test("throws SecretApiError with fallback when error response is not JSON", async () => {
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(new Response("server error", { status: 500 })),
		);
		const config = createConfig(fetchMock);

		const err = await catchApiError(deleteNote(config, "noteId123456", "tok"));
		expect(err.message).toMatch(/^HTTP \d+$/);
	});
});

describe("initChunkedUpload", () => {
	test("sends POST with metadata and returns uploadId", async () => {
		const responseBody = { uploadId: "upload-123", expiresAt: "2099-01-01T00:00:00Z" };
		const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(okResponse(responseBody)));
		const config = createConfig(fetchMock);

		const result = await initChunkedUpload(config, {
			streamHeader: "header-b64",
			chunkCount: 3,
			hasPassword: false,
			expiresIn: 86400,
			maxReads: 1,
			fileCount: 0,
		});

		expect(result).toEqual(responseBody);
		const [url, init] = fetchMock.mock.calls[0] ?? [];
		expect(url).toBe("https://api.example.com/notes/upload/init");
		expect((init as RequestInit).method).toBe("POST");
		const headers = (init as RequestInit).headers as Record<string, string>;
		expect(headers["Content-Type"]).toBe("application/json");
	});

	test("includes auth headers when apiKey and capToken are provided", async () => {
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(okResponse({ uploadId: "u1", expiresAt: "" })),
		);
		const config = createConfig(fetchMock, "init-key");

		await initChunkedUpload(config, { chunkCount: 1 }, "cap-tok-123");

		const [, init] = fetchMock.mock.calls[0] ?? [];
		const headers = (init as RequestInit).headers as Record<string, string>;
		expect(headers["Authorization"]).toBe("Bearer init-key");
		expect(headers["X-Cap-Token"]).toBe("cap-tok-123");
	});

	test("throws SecretApiError on error response", async () => {
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(errorResponse(400, { error: "Invalid metadata" })),
		);
		const config = createConfig(fetchMock);

		const err = await catchApiError(initChunkedUpload(config, {}));
		expect(err.message).toBe("Invalid metadata");
		expect(err.status).toBe(400);
	});
});

describe("uploadChunk", () => {
	test("sends PUT with binary data and chunk hash", async () => {
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(new Response(null, { status: 204 })),
		);
		const config = createConfig(fetchMock);
		const data = new Uint8Array([1, 2, 3, 4]);

		await uploadChunk(config, "upload-123", 0, data, "abc123hash");

		const [url, init] = fetchMock.mock.calls[0] ?? [];
		expect(url).toBe("https://api.example.com/notes/upload/upload-123/chunks/0");
		expect((init as RequestInit).method).toBe("PUT");
		const headers = (init as RequestInit).headers as Record<string, string>;
		expect(headers["Content-Type"]).toBe("application/octet-stream");
		expect(headers["X-Chunk-Hash"]).toBe("abc123hash");
	});

	test("includes Authorization header when apiKey is set", async () => {
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(new Response(null, { status: 204 })),
		);
		const config = createConfig(fetchMock, "chunk-key");

		await uploadChunk(config, "u1", 2, new Uint8Array([5]), "hash");

		const [, init] = fetchMock.mock.calls[0] ?? [];
		const headers = (init as RequestInit).headers as Record<string, string>;
		expect(headers["Authorization"]).toBe("Bearer chunk-key");
	});

	test("throws SecretApiError on error response", async () => {
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(errorResponse(400, { error: "Hash mismatch" })),
		);
		const config = createConfig(fetchMock);

		const err = await catchApiError(uploadChunk(config, "u1", 0, new Uint8Array([1]), "bad-hash"));
		expect(err.message).toBe("Hash mismatch");
		expect(err.status).toBe(400);
	});

	test("throws SecretApiError with fallback when error response is not JSON", async () => {
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(new Response("server error", { status: 500 })),
		);
		const config = createConfig(fetchMock);

		const err = await catchApiError(uploadChunk(config, "u1", 0, new Uint8Array([1]), "hash"));
		expect(err.message).toMatch(/^HTTP \d+$/);
		expect(err.status).toBe(500);
	});

	test("throws SecretApiError with HTTP status fallback when no error field", async () => {
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(errorResponse(500, { detail: "internal" })),
		);
		const config = createConfig(fetchMock);

		const err = await catchApiError(uploadChunk(config, "u1", 0, new Uint8Array([1]), "hash"));
		expect(err.message).toBe("HTTP 500");
		expect(err.status).toBe(500);
	});
});

describe("completeChunkedUpload", () => {
	test("sends POST to complete endpoint and returns response", async () => {
		const responseBody = {
			id: "note-abc",
			expiresAt: "2099-01-01T00:00:00Z",
			deleteToken: "del-tok",
		};
		const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(okResponse(responseBody)));
		const config = createConfig(fetchMock);

		const result = await completeChunkedUpload(config, "upload-123");

		expect(result).toEqual(responseBody);
		const [url, init] = fetchMock.mock.calls[0] ?? [];
		expect(url).toBe("https://api.example.com/notes/upload/upload-123/complete");
		expect((init as RequestInit).method).toBe("POST");
	});

	test("includes auth headers when apiKey and capToken are provided", async () => {
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(okResponse({ id: "x", expiresAt: "", deleteToken: "" })),
		);
		const config = createConfig(fetchMock, "complete-key");

		await completeChunkedUpload(config, "u1", "cap-complete");

		const [, init] = fetchMock.mock.calls[0] ?? [];
		const headers = (init as RequestInit).headers as Record<string, string>;
		expect(headers["Authorization"]).toBe("Bearer complete-key");
		expect(headers["X-Cap-Token"]).toBe("cap-complete");
	});

	test("throws SecretApiError on error response", async () => {
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(errorResponse(404, { error: "Upload not found" })),
		);
		const config = createConfig(fetchMock);

		const err = await catchApiError(completeChunkedUpload(config, "bad-id"));
		expect(err.message).toBe("Upload not found");
		expect(err.status).toBe(404);
	});
});

describe("getNoteStream", () => {
	function buildLengthPrefixedBody(chunks: Uint8Array[]): ArrayBuffer {
		let totalSize = 0;
		for (const chunk of chunks) {
			totalSize += 4 + chunk.length;
		}
		const buffer = new ArrayBuffer(totalSize);
		const view = new DataView(buffer);
		const bytes = new Uint8Array(buffer);
		let offset = 0;
		for (const chunk of chunks) {
			view.setUint32(offset, chunk.length);
			offset += 4;
			bytes.set(chunk, offset);
			offset += chunk.length;
		}
		return buffer;
	}

	const streamHeaders: Record<string, string> = {
		"X-Stream-Header": "c3RyZWFtLWhlYWRlcg==",
		"X-Chunk-Count": "2",
		"X-Has-Password": "false",
		"X-File-Count": "1",
		"X-Created-At": "2024-01-01T00:00:00Z",
		"X-Expires-At": "2099-01-01T00:00:00Z",
	};

	test("parses length-prefixed chunks from response body", async () => {
		const chunk1 = new Uint8Array([10, 20, 30]);
		const chunk2 = new Uint8Array([40, 50]);
		const body = buildLengthPrefixedBody([chunk1, chunk2]);

		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(new Response(body, { status: 200, headers: streamHeaders })),
		);
		const config = createConfig(fetchMock);

		const result = await getNoteStream(config, "noteId123456");

		expect(result.streamHeader).toBe("c3RyZWFtLWhlYWRlcg==");
		expect(result.chunkCount).toBe(2);
		expect(result.hasPassword).toBe(false);
		expect(result.fileCount).toBe(1);
		expect(result.createdAt).toBe("2024-01-01T00:00:00Z");
		expect(result.expiresAt).toBe("2099-01-01T00:00:00Z");
		expect(result.chunks).toHaveLength(2);
		expect(result.chunks[0]).toEqual(chunk1);
		expect(result.chunks[1]).toEqual(chunk2);
		expect(result.salt).toBeUndefined();

		const [url] = fetchMock.mock.calls[0] ?? [];
		expect(url).toBe("https://api.example.com/notes/noteId123456/stream");
	});

	test("includes salt when X-Salt header is present", async () => {
		const body = buildLengthPrefixedBody([new Uint8Array([1])]);
		const headersWithSalt = { ...streamHeaders, "X-Chunk-Count": "1", "X-Salt": "mySalt" };

		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(new Response(body, { status: 200, headers: headersWithSalt })),
		);
		const config = createConfig(fetchMock);

		const result = await getNoteStream(config, "noteId123456");

		expect(result.salt).toBe("mySalt");
	});

	test("includes hasPassword when X-Has-Password is true", async () => {
		const body = buildLengthPrefixedBody([new Uint8Array([1])]);
		const headersWithPw = {
			...streamHeaders,
			"X-Chunk-Count": "1",
			"X-Has-Password": "true",
		};

		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(new Response(body, { status: 200, headers: headersWithPw })),
		);
		const config = createConfig(fetchMock);

		const result = await getNoteStream(config, "noteId123456");

		expect(result.hasPassword).toBe(true);
	});

	test("calls onProgress for each chunk parsed", async () => {
		const chunk1 = new Uint8Array([1, 2]);
		const chunk2 = new Uint8Array([3, 4]);
		const chunk3 = new Uint8Array([5]);
		const body = buildLengthPrefixedBody([chunk1, chunk2, chunk3]);
		const headers3 = { ...streamHeaders, "X-Chunk-Count": "3" };

		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(new Response(body, { status: 200, headers: headers3 })),
		);
		const config = createConfig(fetchMock);
		const onProgress = vi.fn();

		await getNoteStream(config, "noteId123456", onProgress);

		expect(onProgress).toHaveBeenCalledTimes(3);
		expect(onProgress).toHaveBeenNthCalledWith(1, 1 / 3);
		expect(onProgress).toHaveBeenNthCalledWith(2, 2 / 3);
		expect(onProgress).toHaveBeenNthCalledWith(3, 1);
	});

	test("throws SecretApiError on error response", async () => {
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(errorResponse(400, { error: "Not a chunked note" })),
		);
		const config = createConfig(fetchMock);

		const err = await catchApiError(getNoteStream(config, "noteId123456"));
		expect(err.message).toBe("Not a chunked note");
		expect(err.status).toBe(400);
	});

	test("throws SecretApiError with fallback when error response is not JSON", async () => {
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(new Response("bad", { status: 500 })),
		);
		const config = createConfig(fetchMock);

		const err = await catchApiError(getNoteStream(config, "noteId123456"));
		expect(err.message).toMatch(/^HTTP \d+$/);
		expect(err.status).toBe(500);
	});

	test("handles empty body with 0 chunk count", async () => {
		const body = new ArrayBuffer(0);
		const emptyHeaders = { ...streamHeaders, "X-Chunk-Count": "0" };

		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(new Response(body, { status: 200, headers: emptyHeaders })),
		);
		const config = createConfig(fetchMock);

		const result = await getNoteStream(config, "noteId123456");

		expect(result.chunks).toHaveLength(0);
		expect(result.chunkCount).toBe(0);
	});

	test("throws when required response headers are missing", async () => {
		const body = new ArrayBuffer(0);

		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(new Response(body, { status: 200, headers: {} })),
		);
		const config = createConfig(fetchMock);

		const err = await catchApiError(getNoteStream(config, "noteId123456"));
		expect(err.message).toContain("Missing required header");
	});

	test("includes Authorization header when apiKey is set", async () => {
		const body = new ArrayBuffer(0);

		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(
				new Response(body, {
					status: 200,
					headers: {
						"X-Stream-Header": "hdr",
						"X-Chunk-Count": "0",
						"X-Created-At": "2024-01-01T00:00:00Z",
						"X-Expires-At": "2024-01-02T00:00:00Z",
					},
				}),
			),
		);
		const config = createConfig(fetchMock, "stream-key");

		await getNoteStream(config, "noteId123456");

		const [, init] = fetchMock.mock.calls[0] ?? [];
		const headers = (init as RequestInit).headers as Record<string, string>;
		expect(headers["Authorization"]).toBe("Bearer stream-key");
	});

	test("throws SecretApiError with HTTP status fallback when no error field", async () => {
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(errorResponse(403, { detail: "forbidden" })),
		);
		const config = createConfig(fetchMock);

		const err = await catchApiError(getNoteStream(config, "noteId123456"));
		expect(err.message).toBe("HTTP 403");
		expect(err.status).toBe(403);
	});

	test("throws on truncated body where length prefix exceeds buffer", async () => {
		const body = new ArrayBuffer(2);
		const truncatedHeaders = { ...streamHeaders, "X-Chunk-Count": "2" };

		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(new Response(body, { status: 200, headers: truncatedHeaders })),
		);
		const config = createConfig(fetchMock);

		const err = await catchApiError(getNoteStream(config, "noteId123456"));
		expect(err.status).toBe(502);
		expect(err.message).toContain("Expected 2 chunks");
	});

	test("throws on truncated body where chunk data exceeds buffer", async () => {
		const buffer = new ArrayBuffer(14); // 4 bytes length + 10 bytes data
		const view = new DataView(buffer);
		view.setUint32(0, 100); // claims chunk is 100 bytes
		const truncatedHeaders = { ...streamHeaders, "X-Chunk-Count": "2" };

		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(new Response(buffer, { status: 200, headers: truncatedHeaders })),
		);
		const config = createConfig(fetchMock);

		const err = await catchApiError(getNoteStream(config, "noteId123456"));
		expect(err.status).toBe(502);
		expect(err.message).toContain("Expected 2 chunks");
	});

	test("throws when X-Chunk-Count exceeds maximum", async () => {
		const hugeHeaders = { ...streamHeaders, "X-Chunk-Count": "10001" };
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(new Response(new ArrayBuffer(0), { status: 200, headers: hugeHeaders })),
		);
		const config = createConfig(fetchMock);

		const err = await catchApiError(getNoteStream(config, "noteId123456"));
		expect(err.status).toBe(502);
		expect(err.message).toContain("exceeds maximum");
	});
});

describe("postNoteRead", () => {
	const proofs = { linkProof: "bGluaw==", passwordProof: "cGFzc3dvcmQ=" };
	const readHeaders: Record<string, string> = {
		"X-Has-Password": "true",
		"X-File-Count": "1",
		"X-Created-At": "2024-01-01T00:00:00Z",
		"X-Expires-At": "2099-01-01T00:00:00Z",
	};

	function framed(chunks: Uint8Array[]): Uint8Array {
		const body = new Uint8Array(chunks.reduce((n, c) => n + 4 + c.length, 0));
		const view = new DataView(body.buffer);
		let offset = 0;
		for (const chunk of chunks) {
			view.setUint32(offset, chunk.length);
			body.set(chunk, offset + 4);
			offset += 4 + chunk.length;
		}
		return body;
	}

	test("posts the proofs and answers the note's messages, one by one", async () => {
		const chunks = [new Uint8Array([1, 2]), new Uint8Array([3])];
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(
				new Response(framed(chunks) as BodyInit, {
					status: 200,
					headers: { ...readHeaders, "X-Chunk-Count": "2" },
				}),
			),
		);
		const onProgress = vi.fn();

		const result = await postNoteRead(
			createConfig(fetchMock, "read-key"),
			"noteId123456",
			proofs,
			onProgress,
		);

		expect(result).toEqual({
			chunks,
			hasPassword: true,
			fileCount: 1,
			createdAt: "2024-01-01T00:00:00Z",
			expiresAt: "2099-01-01T00:00:00Z",
		});
		expect(onProgress).toHaveBeenLastCalledWith(1);
		const [url, init] = fetchMock.mock.calls[0] ?? [];
		expect(url).toBe("https://api.example.com/notes/noteId123456/reads");
		expect((init as RequestInit).method).toBe("POST");
		expect(JSON.parse((init as RequestInit).body as string)).toEqual(proofs);
		const headers = (init as RequestInit).headers as Record<string, string>;
		expect(headers["Content-Type"]).toBe("application/json");
		expect(headers["Authorization"]).toBe("Bearer read-key");
	});

	test("reports a note sent whole by its bytes, against its Content-Length", async () => {
		const message = new Uint8Array(1000).fill(7);
		const body = framed([message]);
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(
				new Response(body as BodyInit, {
					status: 200,
					headers: {
						...readHeaders,
						"X-Chunk-Count": "1",
						"Content-Length": String(body.length),
					},
				}),
			),
		);
		const onProgress = vi.fn();

		const result = await postNoteRead(createConfig(fetchMock), "noteId123456", proofs, onProgress);

		expect(result.chunks).toEqual([message]);
		expect(onProgress).toHaveBeenLastCalledWith(1);
		for (const [progress] of onProgress.mock.calls) {
			expect(progress).toBeGreaterThan(0);
		}
	});

	test("answers a note sent whole as its one message", async () => {
		const message = new Uint8Array([7, 8, 9]);
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(
				new Response(framed([message]) as BodyInit, {
					status: 200,
					headers: { ...readHeaders, "X-Chunk-Count": "1" },
				}),
			),
		);

		const result = await postNoteRead(createConfig(fetchMock), "noteId123456", {
			linkProof: proofs.linkProof,
		});

		expect(result.chunks).toEqual([message]);
		const [, init] = fetchMock.mock.calls[0] ?? [];
		expect(JSON.parse((init as RequestInit).body as string)).toEqual({
			linkProof: proofs.linkProof,
		});
	});

	test("surfaces a refused proof with its status", async () => {
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(errorResponse(403, { error: "Wrong password" })),
		);

		const err = await catchApiError(postNoteRead(createConfig(fetchMock), "noteId123456", proofs));

		expect(err.status).toBe(403);
		expect(err.message).toBe("Wrong password");
	});
});

describe("postNoteReadStream", () => {
	const proofs = { linkProof: "bGluaw==" };
	const readHeaders: Record<string, string> = {
		"X-Has-Password": "false",
		"X-File-Count": "0",
		"X-Created-At": "2024-01-01T00:00:00Z",
		"X-Expires-At": "2099-01-01T00:00:00Z",
	};

	function framed(chunks: Uint8Array[]): Uint8Array {
		const body = new Uint8Array(chunks.reduce((n, c) => n + 4 + c.length, 0));
		const view = new DataView(body.buffer);
		let offset = 0;
		for (const chunk of chunks) {
			view.setUint32(offset, chunk.length);
			body.set(chunk, offset + 4);
			offset += 4 + chunk.length;
		}
		return body;
	}

	/** A body that arrives in pieces of `size` bytes, its cancellation recorded. */
	function piecewise(bytes: Uint8Array, size: number) {
		const cancel = vi.fn();
		let offset = 0;
		const body = new ReadableStream<Uint8Array>({
			pull: (controller) => {
				if (offset >= bytes.length) {
					controller.close();
					return;
				}
				controller.enqueue(bytes.slice(offset, offset + size));
				offset += size;
			},
			cancel,
		});
		return { body, cancel, sent: () => offset };
	}

	const respond = (body: BodyInit | null, headers: Record<string, string>) =>
		vi.fn<typeof fetch>(() =>
			Promise.resolve(new Response(body, { status: 200, headers: { ...readHeaders, ...headers } })),
		);

	async function pulled(messages: AsyncIterable<Uint8Array>): Promise<Uint8Array[]> {
		const all: Uint8Array[] = [];
		for await (const message of messages) all.push(message);
		return all;
	}

	test("posts the proofs, then hands the messages out as they arrive, in whatever pieces", async () => {
		const chunks = [new Uint8Array([1, 2, 3, 4, 5]), new Uint8Array([6]), new Uint8Array(0)];
		const { body } = piecewise(framed(chunks), 3);
		const fetchMock = respond(body, { "X-Chunk-Count": "3" });
		const onProgress = vi.fn();

		const result = await postNoteReadStream(
			createConfig(fetchMock, "read-key"),
			"noteId123456",
			proofs,
			onProgress,
		);

		expect(result).toMatchObject({ hasPassword: false, createdAt: "2024-01-01T00:00:00Z" });
		expect(await pulled(result.messages)).toEqual(chunks);
		expect(onProgress.mock.calls).toEqual([[1 / 3], [2 / 3], [1]]);
		const [url, init] = fetchMock.mock.calls[0] ?? [];
		expect(url).toBe("https://api.example.com/notes/noteId123456/reads");
		expect(JSON.parse((init as RequestInit).body as string)).toEqual(proofs);
	});

	test("reports a note sent whole by its bytes, as they arrive", async () => {
		const bytes = framed([new Uint8Array(8).fill(1)]);
		const { body } = piecewise(bytes, 6);
		const fetchMock = respond(body, {
			"X-Chunk-Count": "1",
			"Content-Length": String(bytes.length),
		});
		const onProgress = vi.fn();

		const result = await postNoteReadStream(
			createConfig(fetchMock),
			"noteId123456",
			proofs,
			onProgress,
		);
		await pulled(result.messages);

		expect(onProgress.mock.calls).toEqual([[0.5], [1]]);
	});

	test("stops the download once its messages are no longer pulled", async () => {
		const chunks = Array.from({ length: 10 }, () => new Uint8Array(100));
		const piece = piecewise(framed(chunks), 104);
		const fetchMock = respond(piece.body, { "X-Chunk-Count": "10" });

		const result = await postNoteReadStream(createConfig(fetchMock), "noteId123456", proofs);
		for await (const _message of result.messages) {
			break;
		}

		expect(piece.cancel).toHaveBeenCalledOnce();
		expect(piece.sent()).toBeLessThan(10 * 104);
	});

	test("answers a body cut short as a bad gateway, once its messages run out", async () => {
		const bytes = framed([new Uint8Array([1]), new Uint8Array([2, 3])]);
		const fetchMock = respond(bytes.slice(0, -1) as BodyInit, { "X-Chunk-Count": "2" });

		const result = await postNoteReadStream(createConfig(fetchMock), "noteId123456", proofs);
		const messages: Uint8Array[] = [];
		const err = await (async () => {
			for await (const message of result.messages) messages.push(message);
		})().catch((e: unknown) => e);

		expect(messages).toEqual([new Uint8Array([1])]);
		expect(err).toBeInstanceOf(SecretApiError);
		expect((err as SecretApiError).status).toBe(502);
		expect((err as SecretApiError).message).toBe("Expected 2 chunks but received 1");
	});

	test("answers an answer without a body as a bad gateway", async () => {
		const fetchMock = respond(null, { "X-Chunk-Count": "1" });

		const result = await postNoteReadStream(createConfig(fetchMock), "noteId123456", proofs);

		await expect(pulled(result.messages)).rejects.toThrow("Expected 1 chunks but received 0");
	});

	test("refuses a count of messages past reason before reading any", async () => {
		const fetchMock = respond(new Uint8Array(0) as BodyInit, { "X-Chunk-Count": "10001" });

		const err = await catchApiError(
			postNoteReadStream(createConfig(fetchMock), "noteId123456", proofs),
		);

		expect(err.status).toBe(502);
		expect(err.message).toContain("exceeds maximum");
	});

	test("surfaces a refused proof with its status", async () => {
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(errorResponse(403, { error: "Wrong password" })),
		);

		const err = await catchApiError(
			postNoteReadStream(createConfig(fetchMock), "noteId123456", proofs),
		);

		expect(err.status).toBe(403);
	});
});

describe("a call's signal", () => {
	const config = (
		fetchMock: typeof fetch,
		extra: Partial<HttpClientConfig> = {},
	): HttpClientConfig => ({
		baseUrl: "https://api.example.com",
		fetch: fetchMock,
		...extra,
	});

	/** A fetch that answers only when its request is aborted, as fetch does. */
	const hangingFetch = () =>
		vi.fn<typeof fetch>(
			(_url, init) =>
				new Promise((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
				}),
		);

	test("rejects at once with its reason when already aborted, and sends nothing", async () => {
		const fetchMock = vi.fn<typeof fetch>();
		const reason = new Error("left the page");

		await expect(
			checkNote(config(fetchMock, { signal: AbortSignal.abort(reason) }), "id"),
		).rejects.toBe(reason);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	test("aborts the request in flight, timeout or not, and retries nothing", async () => {
		for (const extra of [{}, { timeoutMs: 60_000 }]) {
			const fetchMock = hangingFetch();
			const controller = new AbortController();
			const call = checkNote(
				config(fetchMock, { ...extra, signal: controller.signal, maxRetries: 3 }),
				"id",
			);

			controller.abort();

			const err = await call.catch((e: unknown) => e);
			expect(err).toBe(controller.signal.reason);
			expect((err as DOMException).name).toBe("AbortError");
			expect(fetchMock).toHaveBeenCalledOnce();
		}
	});

	test("cuts short the wait before a retry", async () => {
		const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(errorResponse(503, {})));
		const backoff = vi.fn(() => 60_000);
		const controller = new AbortController();
		const call = checkNote(
			config(fetchMock, { signal: controller.signal, maxRetries: 3, retryBackoffMs: backoff }),
			"id",
		);
		await vi.waitFor(() => expect(backoff).toHaveBeenCalledOnce());

		controller.abort();

		await expect(call).rejects.toBe(controller.signal.reason);
		expect(fetchMock).toHaveBeenCalledOnce();
	});

	test("is heard while a chunk's refusal is read, before any wait", async () => {
		const reason = new Error("left the page");
		const controller = new AbortController();
		const fetchMock = vi.fn<typeof fetch>(() => {
			const res = errorResponse(409, { code: "chunk_in_flight" });
			const read = res.clone();
			vi.spyOn(res, "clone").mockImplementation(() => {
				controller.abort(reason);
				return read;
			});
			return Promise.resolve(res);
		});

		await expect(
			uploadChunk(
				config(fetchMock, {
					signal: controller.signal,
					maxRetries: 3,
					retryBackoffMs: () => 60_000,
				}),
				"upload1",
				0,
				new Uint8Array([1]),
				"hash",
			),
		).rejects.toBe(reason);
		expect(fetchMock).toHaveBeenCalledOnce();
	});

	test("waits out a retry it was not asked to cut short", async () => {
		const fetchMock = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(errorResponse(503, {}))
			.mockResolvedValueOnce(okResponse({ exists: false }));
		const controller = new AbortController();

		const info = await checkNote(
			config(fetchMock, { signal: controller.signal, maxRetries: 1, retryBackoffMs: () => 1 }),
			"id",
		);

		expect(info).toEqual({ exists: false });
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	test("rejects with its reason, not a lost connection, once aborted mid-download", async () => {
		const controller = new AbortController();
		const body = new ReadableStream<Uint8Array>({
			start(stream) {
				stream.enqueue(new Uint8Array([1]));
				controller.signal.addEventListener("abort", () => stream.error(controller.signal.reason));
			},
		});
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(new Response(body, { status: 200, headers: { "Content-Length": "9" } })),
		);
		const call = getJson(config(fetchMock, { signal: controller.signal }), "/notes/x", vi.fn());
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());

		controller.abort();

		await expect(call).rejects.toBe(controller.signal.reason);
	});

	test("does not send a multipart upload through XMLHttpRequest around the caller's fetch", async () => {
		const xhr = vi.fn();
		(globalThis as Record<string, unknown>)["XMLHttpRequest"] = xhr;
		try {
			const fetchMock = vi.fn<typeof fetch>(() =>
				Promise.resolve(okResponse({ id: "x", expiresAt: "", deleteToken: "" })),
			);

			await postFormData(
				config(fetchMock, { xhrUploads: false }),
				"/notes/upload",
				new FormData(),
				vi.fn(),
			);

			expect(fetchMock).toHaveBeenCalledOnce();
			expect(xhr).not.toHaveBeenCalled();
		} finally {
			delete (globalThis as Record<string, unknown>)["XMLHttpRequest"];
		}
	});
});

describe("request policy (timeout + retry)", () => {
	function policyConfig(
		fetchMock: typeof fetch,
		extra: Partial<HttpClientConfig>,
	): HttpClientConfig {
		return { baseUrl: "https://api.example.com", fetch: fetchMock, ...extra };
	}

	test("retries idempotent GET on 5xx then succeeds", async () => {
		const fetchMock = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(errorResponse(503, { error: "down" }))
			.mockResolvedValueOnce(errorResponse(500, { error: "down" }))
			.mockResolvedValueOnce(okResponse({ ok: true }));
		const config = policyConfig(fetchMock, { maxRetries: 3, retryBackoffMs: () => 0 });

		const result = await getJson<{ ok: boolean }>(config, "/notes/x");

		expect(result).toEqual({ ok: true });
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});

	test("retries idempotent GET on network error then succeeds", async () => {
		const fetchMock = vi
			.fn<typeof fetch>()
			.mockRejectedValueOnce(new TypeError("network down"))
			.mockResolvedValueOnce(okResponse({ ok: true }));
		const config = policyConfig(fetchMock, { maxRetries: 2, retryBackoffMs: () => 0 });

		const result = await getJson<{ ok: boolean }>(config, "/notes/x");

		expect(result).toEqual({ ok: true });
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	test("returns the final 5xx response after exhausting retries", async () => {
		const fetchMock = vi
			.fn<typeof fetch>()
			.mockResolvedValue(errorResponse(500, { error: "still down" }));
		const config = policyConfig(fetchMock, { maxRetries: 2, retryBackoffMs: () => 0 });

		const err = await catchApiError(getJson(config, "/notes/x"));
		expect(err.status).toBe(500);
		expect(err.message).toBe("still down");
		// maxRetries: 2 → 3 attempts total (initial + 2 retries).
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});

	test("retries idempotent chunk PUT on 5xx", async () => {
		const fetchMock = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(errorResponse(502, { error: "bad gateway" }))
			.mockResolvedValueOnce(okResponse({}));
		const config = policyConfig(fetchMock, { maxRetries: 2, retryBackoffMs: () => 0 });

		await uploadChunk(config, "upload1", 0, new Uint8Array([1, 2, 3]), "hash");
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	// What an instance answers while it still waits for the rest of an upload of
	// the chunk, whose connection died without its knowing.
	const chunkInFlight = () =>
		errorResponse(409, { error: "Chunk is still being uploaded", code: "chunk_in_flight" });

	test("sends a chunk again until the instance has given up on an earlier upload of it", async () => {
		const fetchMock = vi
			.fn<typeof fetch>()
			.mockRejectedValueOnce(new TypeError("network down"))
			.mockResolvedValueOnce(chunkInFlight())
			.mockResolvedValueOnce(chunkInFlight())
			.mockResolvedValueOnce(okResponse({ received: true }));
		const backoff = vi.fn<NonNullable<HttpClientConfig["retryBackoffMs"]>>(() => 0);
		const config = policyConfig(fetchMock, { maxRetries: 3, retryBackoffMs: backoff });

		await uploadChunk(config, "upload1", 0, new Uint8Array([1, 2, 3]), "hash");

		expect(fetchMock).toHaveBeenCalledTimes(4);
		expect(backoff.mock.calls).toEqual([
			[1, expect.any(SecretNetworkError)],
			[2, expect.objectContaining({ status: 409, code: "chunk_in_flight" })],
			[3, expect.objectContaining({ status: 409, code: "chunk_in_flight" })],
		]);
	});

	test("gives up as soon as the backoff says so, with what failed last", async () => {
		const fetchMock = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(errorResponse(502, { error: "bad gateway" }))
			.mockRejectedValueOnce(new TypeError("network down"));
		const giveUpAt = (last: number) =>
			policyConfig(fetchMock, {
				maxRetries: 5,
				retryBackoffMs: (attempt) => (attempt < last ? 0 : undefined),
			});

		await expect(checkNote(giveUpAt(2), "id")).rejects.toBeInstanceOf(SecretNetworkError);
		expect(fetchMock).toHaveBeenCalledTimes(2);

		fetchMock.mockResolvedValueOnce(errorResponse(502, { error: "bad gateway" }));
		expect((await catchApiError(checkNote(giveUpAt(1), "id"))).message).toBe("bad gateway");
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});

	test("throws the chunk's refusal once the retries are spent, or without any", async () => {
		const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(chunkInFlight()));

		for (const [maxRetries, attempts] of [
			[2, 3],
			[0, 1],
		] as const) {
			fetchMock.mockClear();
			const config = policyConfig(fetchMock, { maxRetries, retryBackoffMs: () => 0 });
			const err = await catchApiError(uploadChunk(config, "u", 0, new Uint8Array([1]), "hash"));
			expect(err).toMatchObject({
				status: 409,
				code: "chunk_in_flight",
				message: "Chunk is still being uploaded",
			});
			expect(fetchMock).toHaveBeenCalledTimes(attempts);
		}
	});

	test.each([
		["another conflict", 409, { error: "done", code: "upload_already_completed" }],
		["a conflict without a code", 409, { error: "conflict" }],
		["a refusal under the same code with another status", 400, { code: "chunk_in_flight" }],
		["a chunk that does not match its hash", 400, { code: "chunk_hash_mismatch" }],
		["a rate limit", 429, { code: "rate_limited" }],
	])("does not retry a chunk on %s", async (_name, status, body) => {
		const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(errorResponse(status, body)));
		const config = policyConfig(fetchMock, { maxRetries: 5, retryBackoffMs: () => 0 });

		const err = await catchApiError(uploadChunk(config, "u", 0, new Uint8Array([1]), "hash"));

		expect(err.status).toBe(status);
		expect(fetchMock).toHaveBeenCalledOnce();
	});

	test("does not retry another request on chunk_in_flight", async () => {
		const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(chunkInFlight()));
		const config = policyConfig(fetchMock, { maxRetries: 5, retryBackoffMs: () => 0 });

		expect((await catchApiError(completeChunkedUpload(config, "u"))).code).toBe("chunk_in_flight");
		expect(fetchMock).toHaveBeenCalledOnce();
		expect((await catchApiError(getJson(config, "/notes/x"))).code).toBe("chunk_in_flight");
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	test("does not retry non-idempotent POST on 5xx", async () => {
		const fetchMock = vi
			.fn<typeof fetch>()
			.mockResolvedValue(errorResponse(503, { error: "down" }));
		const config = policyConfig(fetchMock, { maxRetries: 5, retryBackoffMs: () => 0 });

		const err = await catchApiError(postJson(config, "/notes", { data: "x" }));
		expect(err.status).toBe(503);
		expect(fetchMock).toHaveBeenCalledOnce();
	});

	test("does not retry non-idempotent POST on network error", async () => {
		const fetchMock = vi.fn<typeof fetch>().mockRejectedValue(new TypeError("network down"));
		const config = policyConfig(fetchMock, { maxRetries: 5, retryBackoffMs: () => 0 });

		// A transport failure now arrives as a typed SecretNetworkError carrying
		// the original as `cause`, instead of a bare TypeError callers could not
		// classify.
		const err = await postJson(config, "/notes", { data: "x" }).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(SecretNetworkError);
		expect((err as SecretNetworkError).message).toBe("Network request failed");
		expect((err as SecretNetworkError).cause).toBeInstanceOf(TypeError);
		expect(((err as SecretNetworkError).cause as Error).message).toBe("network down");
		expect(fetchMock).toHaveBeenCalledOnce();
	});

	test("aborts the request after timeoutMs", async () => {
		const fetchMock = vi.fn<typeof fetch>(
			(_url, init) =>
				new Promise((_resolve, reject) => {
					const signal = (init as RequestInit).signal as AbortSignal;
					signal.addEventListener("abort", () => reject(new Error("aborted")));
				}),
		);
		const config = policyConfig(fetchMock, { timeoutMs: 10 });

		// A timeout surfaces as a typed SecretApiError, not the raw AbortError.
		const err = await catchApiError(getJson(config, "/notes/x"));
		expect(err).toBeInstanceOf(SecretApiError);
		expect(err.message).toBe("Request timed out");
	});

	test("uses the default backoff when none is configured", async () => {
		vi.useFakeTimers();
		try {
			const fetchMock = vi
				.fn<typeof fetch>()
				.mockResolvedValueOnce(errorResponse(500, { error: "down" }))
				.mockResolvedValueOnce(okResponse({ ok: true }));
			const config = policyConfig(fetchMock, { maxRetries: 2 });

			const promise = getJson<{ ok: boolean }>(config, "/notes/x");
			// Default backoff for attempt 1 is 2**1 * 250 = 500ms.
			await vi.advanceTimersByTimeAsync(500);
			const result = await promise;

			expect(result).toEqual({ ok: true });
			expect(fetchMock).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("reads that consume the note", () => {
	const policy = (fetchMock: typeof fetch): HttpClientConfig => ({
		baseUrl: "https://api.example.com",
		fetch: fetchMock,
		maxRetries: 3,
		retryBackoffMs: () => 0,
	});

	test.each([
		["getNote", (config: HttpClientConfig) => getNote(config, "noteId123456")],
		["getNoteRaw", (config: HttpClientConfig) => getNoteRaw(config, "noteId123456")],
		["getNoteStream", (config: HttpClientConfig) => getNoteStream(config, "noteId123456")],
		[
			"postNoteRead",
			(config: HttpClientConfig) => postNoteRead(config, "noteId123456", { linkProof: "bGluaw==" }),
		],
	])("%s is not retried after a failure, even with maxRetries", async (_name, read) => {
		const fetchMock = vi.fn<typeof fetch>(() =>
			Promise.resolve(errorResponse(503, { error: "down" })),
		);

		const err = await catchApiError(read(policy(fetchMock)));

		// A retry could spend a second read, or answer 404 in place of the real error.
		expect(err.status).toBe(503);
		expect(fetchMock).toHaveBeenCalledOnce();
	});

	test("checkNote, which reads nothing, is still retried", async () => {
		const fetchMock = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(errorResponse(503, { error: "down" }))
			.mockResolvedValueOnce(okResponse({ exists: false }));

		await checkNote(policy(fetchMock), "noteId123456");

		expect(fetchMock).toHaveBeenCalledTimes(2);
	});
});

describe("an instance too busy for a request", () => {
	/** What it answers once the request has waited for room, for nothing. */
	const busy = (headers: Record<string, string> = { "Retry-After": "5" }) =>
		new Response(JSON.stringify({ error: "Server busy", code: "server_busy" }), {
			status: 503,
			headers,
		});
	const gone = () => errorResponse(404, { error: "Gone", code: "note_not_found" });
	const policy = (
		fetchMock: typeof fetch,
		extra: Partial<HttpClientConfig> = {},
	): HttpClientConfig => ({
		baseUrl: "https://api.example.com",
		fetch: fetchMock,
		maxRetries: 2,
		retryBackoffMs: () => 0,
		...extra,
	});

	const proofs = { linkProof: "bGluaw==" };
	const requests: ReadonlyArray<[string, (config: HttpClientConfig) => Promise<unknown>]> = [
		["a check", (config) => checkNote(config, "noteId123456")],
		["a read", (config) => postNoteRead(config, "noteId123456", proofs)],
		["a streamed read", (config) => postNoteReadStream(config, "noteId123456", proofs)],
		["a format 0 read", (config) => getNote(config, "noteId123456")],
		["a format 0 raw read", (config) => getNoteRaw(config, "noteId123456")],
		["a format 0 chunked read", (config) => getNoteStream(config, "noteId123456")],
		["a note without files", (config) => postJson(config, "/notes", { a: 1 }, "token")],
		["a note", (config) => postFormData(config, "/notes/upload", new FormData(), vi.fn(), "token")],
		["an upload's opening", (config) => initChunkedUpload(config, { a: 1 }, "token")],
		["a chunk", (config) => uploadChunk(config, "u", 0, new Uint8Array([1]), "hash")],
		["an upload's end", (config) => completeChunkedUpload(config, "u", "token")],
		["a deletion", (config) => deleteNote(config, "noteId123456", "tok", "token")],
	];

	test.each(requests)("is sent %s again, as it was", async (_name, send) => {
		const fetchMock = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(busy())
			.mockResolvedValueOnce(busy())
			.mockResolvedValueOnce(gone());

		expect((await catchApiError(send(policy(fetchMock)))).code).toBe("note_not_found");

		expect(fetchMock).toHaveBeenCalledTimes(3);
		expect(fetchMock.mock.calls[1]).toEqual(fetchMock.mock.calls[0]);
	});

	test.each(requests)(
		"is not sent %s again without retries, or once they are spent",
		async (_name, send) => {
			for (const maxRetries of [0, 2]) {
				const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(busy()));

				const err = await catchApiError(send(policy(fetchMock, { maxRetries })));

				expect(err).toMatchObject({ status: 503, code: "server_busy", retryAfter: 5 });
				expect(fetchMock).toHaveBeenCalledTimes(maxRetries + 1);
			}
		},
	);

	test.each([
		["for as long as it asks", { "Retry-After": "5" }, 5_000],
		["for the usual backoff when it does not say", {}, 500],
	])("is waited for %s", async (_name, headers, wait) => {
		vi.useFakeTimers();
		try {
			const fetchMock = vi
				.fn<typeof fetch>()
				.mockResolvedValueOnce(busy(headers))
				.mockResolvedValueOnce(okResponse({ exists: false }));
			const { retryBackoffMs: _backoff, ...config } = policy(fetchMock);

			const check = checkNote(config, "noteId123456");
			await vi.advanceTimersByTimeAsync(wait - 1);
			expect(fetchMock).toHaveBeenCalledOnce();
			await vi.advanceTimersByTimeAsync(1);

			await expect(check).resolves.toEqual({ exists: false });
		} finally {
			vi.useRealTimers();
		}
	});

	describe("for an upload that reports its progress", () => {
		const created = { id: "xhr1", expiresAt: "2099-01-01", deleteToken: "tok" };
		const refusal = () =>
			new SecretApiError("Server busy", 503, { code: "server_busy", retryAfter: 5 });

		async function upload(
			config: Partial<HttpClientConfig>,
			...answers: ReadonlyArray<typeof created | Error>
		) {
			const xhr = await import("../xhr.js");
			vi.spyOn(xhr, "isXhrAvailable").mockReturnValue(true);
			const send = vi.spyOn(xhr, "postFormDataXhr");
			for (const answer of answers) {
				if (answer instanceof Error) send.mockRejectedValueOnce(answer);
				else send.mockResolvedValueOnce(answer);
			}
			const note = new FormData();
			const result = postFormData(
				policy(vi.fn(), config),
				"/notes/upload",
				note,
				vi.fn(),
				"token",
			).catch((err: unknown) => err);
			return { send, result };
		}

		afterEach(() => {
			vi.restoreAllMocks();
		});

		test("gets it again, as it was", async () => {
			const { send, result } = await upload({}, refusal(), refusal(), created);

			await expect(result).resolves.toEqual(created);
			expect(send).toHaveBeenCalledTimes(3);
			expect(send.mock.calls[2]).toEqual(send.mock.calls[0]);
		});

		test("does not once the retries are spent, or after another failure", async () => {
			const spent = await upload({ maxRetries: 1 }, refusal(), refusal());
			await expect(spent.result).resolves.toMatchObject({ code: "server_busy" });
			expect(spent.send).toHaveBeenCalledTimes(2);
			spent.send.mockReset();

			const failed = await upload({}, new SecretNetworkError("Network request failed"));
			await expect(failed.result).resolves.toBeInstanceOf(SecretNetworkError);
			expect(failed.send).toHaveBeenCalledOnce();
		});

		test("does not once the call is cancelled", async () => {
			const controller = new AbortController();
			const retryBackoffMs = vi.fn(() => 60_000);
			const { send, result } = await upload(
				{ signal: controller.signal, retryBackoffMs },
				refusal(),
			);
			await vi.waitFor(() => expect(retryBackoffMs).toHaveBeenCalledOnce());

			controller.abort();

			await expect(result).resolves.toBe(controller.signal.reason);
			expect(send).toHaveBeenCalledOnce();
		});
	});
});

describe("a connection lost mid-download", () => {
	const brokenBody = (headers: Record<string, string>): Response => {
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array([1, 2]));
				controller.error(new TypeError("terminated"));
			},
		});
		return new Response(body, { status: 200, headers });
	};

	const rawHeaders = {
		"X-Client-Nonce": btoa("nonce"),
		"X-Has-Password": "false",
		"X-File-Count": "0",
		"X-Created-At": "2024-01-01T00:00:00Z",
		"X-Expires-At": "2099-01-01T00:00:00Z",
	};

	test("surfaces as a SecretNetworkError on the raw read, with or without progress", async () => {
		for (const onProgress of [undefined, vi.fn()]) {
			const headers = { ...rawHeaders, "Content-Length": "10" };
			const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(brokenBody(headers)));

			const err = await getNoteRaw(createConfig(fetchMock), "noteId123456", onProgress).catch(
				(e: unknown) => e,
			);

			expect(err).toBeInstanceOf(SecretNetworkError);
			expect((err as SecretNetworkError).cause).toBeInstanceOf(TypeError);
		}
	});

	test("surfaces as a SecretNetworkError on the stream read", async () => {
		const headers = { ...rawHeaders, "X-Stream-Header": "aGVhZGVy", "X-Chunk-Count": "1" };
		const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(brokenBody(headers)));

		const err = await getNoteStream(createConfig(fetchMock), "noteId123456").catch(
			(e: unknown) => e,
		);

		expect(err).toBeInstanceOf(SecretNetworkError);
	});
});

describe("the ids in a path", () => {
	test("are encoded, so that a `/`, `?` or `#` stays in the id's segment", async () => {
		const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(errorResponse(404, {})));
		const config = createConfig(fetchMock);
		const id = "a/b?c#d";
		const encoded = "a%2Fb%3Fc%23d";
		const proofs = { linkProof: "lp" };

		const calls = [
			() => checkNote(config, id),
			() => getNote(config, id),
			() => getNoteRaw(config, id),
			() => getNoteStream(config, id),
			() => postNoteRead(config, id, proofs),
			() => postNoteReadStream(config, id, proofs),
			() => deleteNote(config, id, "token"),
			() => uploadChunk(config, id, 0, new Uint8Array([1]), "hash"),
			() => completeChunkedUpload(config, id),
		];
		for (const call of calls) {
			await expect(call()).rejects.toBeInstanceOf(SecretApiError);
		}

		expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
			`https://api.example.com/notes/${encoded}/exists`,
			`https://api.example.com/notes/${encoded}`,
			`https://api.example.com/notes/${encoded}/raw`,
			`https://api.example.com/notes/${encoded}/stream`,
			`https://api.example.com/notes/${encoded}/reads`,
			`https://api.example.com/notes/${encoded}/reads`,
			`https://api.example.com/notes/${encoded}`,
			`https://api.example.com/notes/upload/${encoded}/chunks/0`,
			`https://api.example.com/notes/upload/${encoded}/complete`,
		]);
	});
});
