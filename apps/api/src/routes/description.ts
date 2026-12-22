import type { Handler } from "hono";
import { compressedCopies, type EncodedBody, negotiate } from "../site/encodings.js";

interface Description extends Pick<EncodedBody, "body"> {
	readonly encodings: ReadonlyArray<EncodedBody>;
}

/**
 * Serves the API's description, as OpenAPI or as a page, written and compressed
 * once, for the first request that asks for it. Nothing here is compressed per
 * request: each compression holds 256 KB until its client has read the answer.
 */
export function createDescription(contentType: string, describe: () => string): Handler {
	let written: Description | undefined;
	const write = (): Description => {
		const body = new TextEncoder().encode(describe());
		return { body, encodings: compressedCopies(body, contentType) };
	};
	return (c) => {
		written ??= write();
		const copy = negotiate(c.req.header("accept-encoding"), written.encodings);
		c.header("Vary", "Accept-Encoding", { append: true });
		if (copy) {
			c.header("Content-Encoding", copy.encoding);
		}
		return c.body(copy?.body ?? written.body, 200, { "Content-Type": contentType });
	};
}
