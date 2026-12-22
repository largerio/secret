import type { Handler } from "hono";
import { compressedCopies, type EncodedBody, negotiate } from "../site/encodings.js";

interface Description extends Pick<EncodedBody, "body"> {
	readonly encodings: ReadonlyArray<EncodedBody>;
}

/**
 * Serves the API's description (OpenAPI), written and compressed once, for the
 * first request that asks for it. Nothing here is compressed per request: each
 * compression holds 256 KB until its client has read the answer.
 */
export function createDescription(describe: () => object): Handler {
	let written: Description | undefined;
	const write = (): Description => {
		const body = new TextEncoder().encode(JSON.stringify(describe()));
		return { body, encodings: compressedCopies(body, "application/json") };
	};
	return (c) => {
		written ??= write();
		const copy = negotiate(c.req.header("accept-encoding"), written.encodings);
		c.header("Vary", "Accept-Encoding", { append: true });
		if (copy) {
			c.header("Content-Encoding", copy.encoding);
		}
		return c.body(copy?.body ?? written.body, 200, { "Content-Type": "application/json" });
	};
}
