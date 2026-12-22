import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	generateServerKey,
	parseServerKey,
	serverDecryptInPlace,
	serverEncrypt,
	startServerEncryption,
} from "../server.js";

describe("serverEncrypt / serverDecryptInPlace", () => {
	const serverKey = randomBytes(32);

	it("roundtrips data", () => {
		const data = new Uint8Array([1, 2, 3, 4, 5]);
		const { encrypted, iv } = serverEncrypt(data, serverKey);
		const decrypted = serverDecryptInPlace(encrypted, iv, serverKey);
		expect(new Uint8Array(decrypted)).toEqual(data);
	});

	it("fails decryption with wrong key", () => {
		const data = new Uint8Array([42]);
		const { encrypted, iv } = serverEncrypt(data, serverKey);
		const wrongKey = randomBytes(32);
		expect(() => serverDecryptInPlace(encrypted, iv, wrongKey)).toThrow();
	});

	it("produces different ciphertexts for the same data", () => {
		const data = new Uint8Array([1, 2, 3]);
		const result1 = serverEncrypt(data, serverKey);
		const result2 = serverEncrypt(data, serverKey);
		expect(result1.encrypted).not.toEqual(result2.encrypted);
		expect(result1.iv).not.toEqual(result2.iv);
	});

	it("handles empty data", () => {
		const data = new Uint8Array(0);
		const { encrypted, iv } = serverEncrypt(data, serverKey);
		const decrypted = serverDecryptInPlace(encrypted, iv, serverKey);
		expect(new Uint8Array(decrypted)).toEqual(data);
	});

	it("handles large data", { timeout: 15_000 }, () => {
		const data = new Uint8Array(1024 * 1024);
		data.fill(42);
		const { encrypted, iv } = serverEncrypt(data, serverKey);
		const decrypted = serverDecryptInPlace(encrypted, iv, serverKey);
		expect(new Uint8Array(decrypted)).toEqual(data);
	});

	it("decrypts where the data is", () => {
		const data = randomBytes(200_000);
		const { encrypted, iv } = serverEncrypt(data, serverKey);
		const decrypted = serverDecryptInPlace(encrypted, iv, serverKey);
		expect(decrypted.equals(data)).toBe(true);
		expect(decrypted.buffer).toBe(encrypted.buffer);
		expect(decrypted.byteOffset).toBe(encrypted.byteOffset);
	});

	it("takes no more memory than the result, the garbage collector's share included", () => {
		const size = 8 * 1024 * 1024;
		const data = Buffer.alloc(size);
		const taken = (work: () => void): number => {
			const before = process.memoryUsage().arrayBuffers;
			work();
			return process.memoryUsage().arrayBuffers - before;
		};

		let sealed = serverEncrypt(Buffer.alloc(1), serverKey);
		expect(taken(() => (sealed = serverEncrypt(data, serverKey)))).toBeLessThan(1.25 * size);
		const open = () => serverDecryptInPlace(sealed.encrypted, sealed.iv, serverKey);
		expect(taken(open)).toBeLessThan(0.25 * size);
	});

	it("throws on data too short for auth tag", () => {
		const iv = randomBytes(12);
		const tooShort = Buffer.from([1, 2, 3]);
		expect(() => serverDecryptInPlace(tooShort, iv, serverKey)).toThrow("too short for auth tag");
	});

	it("roundtrips data bound to matching AAD", () => {
		const data = new Uint8Array([1, 2, 3, 4, 5]);
		const aad = Buffer.from("note-id-123");
		const { encrypted, iv } = serverEncrypt(data, serverKey, aad);
		const decrypted = serverDecryptInPlace(encrypted, iv, serverKey, aad);
		expect(new Uint8Array(decrypted)).toEqual(data);
	});

	it("fails decryption when AAD does not match", () => {
		const data = new Uint8Array([1, 2, 3]);
		const { encrypted, iv } = serverEncrypt(data, serverKey, Buffer.from("note-a"));
		expect(() => serverDecryptInPlace(encrypted, iv, serverKey, Buffer.from("note-b"))).toThrow();
	});

	it("fails decryption when AAD is missing but was used to encrypt", () => {
		const data = new Uint8Array([1, 2, 3]);
		const { encrypted, iv } = serverEncrypt(data, serverKey, Buffer.from("note-a"));
		expect(() => serverDecryptInPlace(encrypted, iv, serverKey)).toThrow();
	});

	it("fails decryption when AAD is supplied but was not used to encrypt", () => {
		const data = new Uint8Array([1, 2, 3]);
		const { encrypted, iv } = serverEncrypt(data, serverKey);
		expect(() => serverDecryptInPlace(encrypted, iv, serverKey, Buffer.from("note-a"))).toThrow();
	});
});

describe("startServerEncryption", () => {
	const serverKey = randomBytes(32);
	const aad = Buffer.from("note-id-123");

	it("gives the same as encrypting the data whole, however it is cut", () => {
		const data = randomBytes(200_000);
		for (const size of [1, 65_536, 70_000, 200_000]) {
			const encryption = startServerEncryption(serverKey, { capacity: data.length, aad });
			// A byte at a time is slow: only the first few go in that way.
			const alone = size === 1 ? 10 : 0;
			for (let at = 0; at < alone; at++) {
				encryption.add(data.subarray(at, at + 1));
			}
			for (let at = alone; at < data.length; at += Math.max(size, 1000)) {
				encryption.add(data.subarray(at, at + Math.max(size, 1000)));
			}
			const encrypted = encryption.finish();

			expect(encrypted).toHaveLength(data.length + 16);
			expect(serverDecryptInPlace(encrypted, encryption.iv, serverKey, aad).equals(data)).toBe(
				true,
			);
		}
	});

	it("puts the IV in front when asked to", () => {
		const encryption = startServerEncryption(serverKey, { capacity: 100, ivInFront: true });
		encryption.add(Buffer.from("less than its capacity"));
		const result = encryption.finish();

		expect(result.subarray(0, 12)).toEqual(encryption.iv);
		expect(serverDecryptInPlace(result.subarray(12), encryption.iv, serverKey).toString()).toBe(
			"less than its capacity",
		);
	});

	it("throws on more data than its capacity, rather than cut it short", () => {
		const encryption = startServerEncryption(serverKey, { capacity: 4 });

		expect(() => encryption.add(randomBytes(100))).toThrow(RangeError);
	});
});

// Each step's memory is given back at once (`free`): shared with another buffer,
// as Node shares its pool between small ones, that one would be emptied too.
describe("the steps of a cipher", () => {
	it.each([
		["encryption", createCipheriv],
		["decryption", createDecipheriv],
	])("each come from Node in memory of their own: %s", (_name, start) => {
		const cipher = start("aes-256-gcm", randomBytes(32), randomBytes(12));
		for (const length of [1, 100, 4096, 64 * 1024]) {
			expect(cipher.update(Buffer.alloc(length)).buffer.byteLength).toBe(length);
		}
	});
});

describe("parseServerKey", () => {
	it("parses a valid 32-byte base64 key", () => {
		const raw = randomBytes(32);
		const base64 = raw.toString("base64");
		const parsed = parseServerKey(base64);
		expect(parsed).toEqual(raw);
	});

	it("throws for a key that is too short", () => {
		const short = randomBytes(16).toString("base64");
		expect(() => parseServerKey(short)).toThrow("must be 32 bytes");
	});

	it("throws for a key that is too long", () => {
		const long = randomBytes(64).toString("base64");
		expect(() => parseServerKey(long)).toThrow("must be 32 bytes");
	});
});

describe("generateServerKey", () => {
	it("generates a valid base64 string", () => {
		const key = generateServerKey();
		expect(typeof key).toBe("string");
		const decoded = Buffer.from(key, "base64");
		expect(decoded.length).toBe(32);
	});

	it("generates unique keys", () => {
		const key1 = generateServerKey();
		const key2 = generateServerKey();
		expect(key1).not.toBe(key2);
	});
});
