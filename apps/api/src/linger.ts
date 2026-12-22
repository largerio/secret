import type { Server } from "node:http";
import type { Socket } from "node:net";

/** How long a connection closing after its answer is still read, at most. */
export const LINGER_MS = 2000;

/** How many are read at a time: what they send, for nothing, takes memory. */
export const MAX_LINGERING = 64;

/**
 * Lingering close (RFC 9112, section 9.6), for the server that answers the
 * API and the web app (index.ts).
 *
 * A server that answers a request before reading all of its body (a refused
 * write, a body too large) closes the connection: Node calls
 * `socket.destroySoon()`, which closes the socket as soon as the answer is
 * sent. The client is still sending, and what it sends to a closed socket
 * draws a reset, which can make its system throw the answer away before the
 * client reads it: the refusal turned into a network error, or a 502 from the
 * reverse proxy in front.
 *
 * On every connection of `server`, closing now ends the answer, keeps reading
 * and discarding what still arrives, and closes once the client has closed its
 * side, or after `lingerMs`. Past MAX_LINGERING of them, it closes at once.
 */
export function lingerOnClose(server: Server, lingerMs = LINGER_MS): void {
	let lingering = 0;
	server.on("connection", (socket: Socket) => {
		socket.destroySoon = function lingeringDestroySoon(this: Socket): void {
			if (this.writable) {
				this.end();
			}
			// Destroyed before the answer is flushed, the socket would drop it.
			const close = () => {
				if (this.writableFinished) {
					this.destroy();
				} else {
					this.once("finish", () => this.destroy());
				}
			};
			if (this.readableEnded || lingering >= MAX_LINGERING) {
				close();
				return;
			}
			lingering++;
			const timer = setTimeout(close, lingerMs);
			timer.unref();
			this.once("close", () => {
				clearTimeout(timer);
				lingering--;
			});
			this.once("end", close);
			this.resume();
		};
	});
}
