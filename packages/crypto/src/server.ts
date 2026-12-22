import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;

// Data is encrypted this much at a time into the one buffer made for it. Node
// allocates what each step returns: whole, a file would leave as much memory
// again for the garbage collector to free, which it does late.
const PIECE_LENGTH = 64 * 1024;

/** An encryption whose data comes piece by piece. */
export interface ServerEncryption {
	readonly iv: Buffer;
	/** Encrypts the next bytes. */
	add(data: Uint8Array): void;
	/** Everything added, encrypted, its tag after it. */
	finish(): Buffer;
}

/**
 * Starts encrypting up to `capacity` bytes. Its buffer is only made with the
 * first of them. With `ivInFront`, the IV comes before the result.
 *
 * `aad` (additional authenticated data) is authenticated but not encrypted. We
 * bind each stored blob to its note id so a blob encrypted under the shared
 * server key cannot be relocated to a different note row: decryption with a
 * mismatched id fails the GCM auth tag. Must match between encrypt and decrypt.
 */
export function startServerEncryption(
	serverKey: Buffer,
	options: {
		readonly capacity: number;
		readonly aad?: Uint8Array | undefined;
		readonly ivInFront?: boolean;
	},
): ServerEncryption {
	const { capacity, aad, ivInFront = false } = options;
	const iv = randomBytes(IV_LENGTH);
	const cipher = createCipheriv(ALGORITHM, serverKey, iv);
	if (aad) {
		cipher.setAAD(aad);
	}

	let result: Buffer | undefined;
	let end = 0;
	// Past its end, `set` throws where `copy` would cut the data short.
	const append = (bytes: Buffer): void => {
		if (result === undefined) {
			const start = ivInFront ? iv : Buffer.alloc(0);
			result = Buffer.allocUnsafeSlow(start.length + capacity + AUTH_TAG_LENGTH);
			result.set(start);
			end = start.length;
		}
		result.set(bytes, end);
		end += bytes.length;
	};

	return {
		iv,
		add(data) {
			for (let at = 0; at < data.length; at += PIECE_LENGTH) {
				append(cipher.update(data.subarray(at, at + PIECE_LENGTH)));
			}
		},
		finish() {
			append(cipher.final());
			append(cipher.getAuthTag());
			return (result as Buffer).subarray(0, end);
		},
	};
}

export function serverEncrypt(
	data: Uint8Array,
	serverKey: Buffer,
	aad?: Uint8Array,
): { encrypted: Buffer; iv: Buffer } {
	const encryption = startServerEncryption(serverKey, { capacity: data.length, aad });
	encryption.add(data);
	return { encrypted: encryption.finish(), iv: encryption.iv };
}

export function serverDecrypt(
	encrypted: Buffer,
	iv: Buffer,
	serverKey: Buffer,
	aad?: Uint8Array,
): Buffer {
	if (encrypted.length < AUTH_TAG_LENGTH) {
		throw new Error("Invalid encrypted data: too short for auth tag");
	}
	const authTag = encrypted.subarray(encrypted.length - AUTH_TAG_LENGTH);
	const ciphertext = encrypted.subarray(0, encrypted.length - AUTH_TAG_LENGTH);
	const decipher = createDecipheriv(ALGORITHM, serverKey, iv);
	if (aad) {
		decipher.setAAD(aad);
	}
	decipher.setAuthTag(authTag);
	return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export function parseServerKey(base64Key: string): Buffer {
	const key = Buffer.from(base64Key, "base64");
	if (key.length !== 32) {
		throw new Error("SERVER_ENCRYPTION_KEY must be 32 bytes (256 bits) encoded in base64");
	}
	return key;
}

export function generateServerKey(): string {
	return randomBytes(32).toString("base64");
}
