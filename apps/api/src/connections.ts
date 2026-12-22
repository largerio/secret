import { createServer, type RequestListener, type Server, type ServerOptions } from "node:http";
import type { Socket } from "node:net";

/**
 * What a connection takes at most, apart from the bodies counted elsewhere
 * (memory.ts): 15 KB while it is idle, 75 KB once served a page, and 160 KB, the
 * kernel's part included, with a small body its client never ends.
 */
const CONNECTION_MEMORY = 192 * 1024;

/**
 * What is read of a body before its route asks for it: a piece of 64 KB, the
 * most that one read brings. Node's own figure, 64 KB, lets a second one in.
 */
const READ_AHEAD = 16 * 1024;

/**
 * Connections taken past the limit from the machine itself: the health check of
 * its container, which would otherwise be restarted, or taken out of its proxy,
 * for being busy.
 */
const FROM_INSIDE = 16;

/**
 * Bounds how many connections are open at a time: each takes memory, whatever it
 * asks for. Those past the limit are closed as they come.
 *
 * @param total what bodies may take (availableMemory): half of the process's, the
 *   other half being for the rest
 */
export function limitConnections(server: Server, total: number): void {
	const limit = Math.floor(total / CONNECTION_MEMORY);
	let open = 0;
	server.on("connection", (socket: Socket) => {
		const fromInside = socket.remoteAddress === socket.localAddress;
		if (open >= limit + (fromInside ? FROM_INSIDE : 0)) {
			socket.destroy();
			return;
		}
		open++;
		socket.once("close", () => {
			open--;
		});
	});
}

/**
 * node:http's createServer, but the requests of a connection are served in turn,
 * each once the answer before it has left.
 *
 * Node hands over all the requests it has read, whatever answer is still under
 * way: up to 2,500 in one piece of 64 KB, whose answers would pile up in memory.
 * A client that waits for its answers can still be a request ahead: it has all of
 * one before the server knows it has left. So one request waits its turn, and a
 * second cuts the connection.
 */
export const createServerInTurn = ((options: ServerOptions, listener: RequestListener): Server => {
	/** The connections with a request that waits. */
	const waiting = new WeakSet<Socket>();
	return createServer({ ...options, highWaterMark: READ_AHEAD }, (request, response) => {
		if (response.socket) {
			listener(request, response);
			return;
		}
		const { socket } = request;
		if (waiting.has(socket)) {
			// A reset, so that the kernel drops what the client has not taken too.
			socket.resetAndDestroy();
			return;
		}
		waiting.add(socket);
		response.once("socket", () => {
			waiting.delete(socket);
			listener(request, response);
		});
	});
}) as typeof createServer;
