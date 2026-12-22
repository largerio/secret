import { EventEmitter } from "node:events";
import type { RequestListener, Server, ServerResponse } from "node:http";
import { type AddressInfo, connect, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createServerInTurn, limitConnections } from "../connections.js";

// What must happen is waited for as long as a busy machine may need.
const PATIENCE = { timeout: 20_000 };
vi.setConfig({ testTimeout: 25_000 });

let server: Server;

/** A client on a connection of its own, all it received so far, and how that ended. */
function client(): { socket: Socket; received: () => string; ended: Promise<string> } {
	const socket = connect((server.address() as AddressInfo).port, "127.0.0.1");
	let received = "";
	socket.setEncoding("latin1");
	socket.on("data", (text: string) => {
		received += text;
	});
	const ended = new Promise<string>((resolve) => {
		socket.on("error", (err: NodeJS.ErrnoException) => resolve(String(err.code)));
		socket.on("close", () => resolve("closed"));
	});
	return { socket, received: () => received, ended };
}

const get = (path: string): string => `GET ${path} HTTP/1.1\r\nHost: localhost\r\n\r\n`;

describe("createServerInTurn", () => {
	afterEach(async () => {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	});

	/** A server whose answers end when told to, by the path of their requests. */
	async function start(): Promise<Map<string | undefined, ServerResponse>> {
		const answers = new Map<string | undefined, ServerResponse>();
		const listener: RequestListener = (request, response) => {
			answers.set(request.url, response);
			response.setHeader("Content-Length", 2);
			response.write("ok");
		};
		server = createServerInTurn({}, listener);
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		return answers;
	}

	it("serves a request once the answer before it has left", async () => {
		const answers = await start();
		const { socket, received } = client();
		socket.write(get("/a"));
		// All of the first answer is there, though the server is not done with it.
		await vi.waitFor(() => expect(received()).toMatch(/ok$/), PATIENCE);
		const request = vi.fn();
		server.on("request", request);
		socket.write(get("/b"));
		await vi.waitFor(() => expect(request).toHaveBeenCalledOnce(), PATIENCE);
		expect([...answers.keys()]).toEqual(["/a"]);

		answers.get("/a")?.end();
		await vi.waitFor(() => expect(received().match(/ok/g)).toHaveLength(2), PATIENCE);
		expect([...answers.keys()]).toEqual(["/a", "/b"]);

		// And again, on the same connection.
		socket.write(get("/c"));
		await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2), PATIENCE);
		answers.get("/b")?.end();
		await vi.waitFor(() => expect(received().match(/ok/g)).toHaveLength(3), PATIENCE);
	});

	it("cuts off a client with two requests waiting, and serves neither", async () => {
		const answers = await start();
		const { socket, ended } = client();
		socket.write([get("/a"), ...Array.from({ length: 500 }, () => get("/b"))].join(""));

		expect(await ended).toBe("ECONNRESET");
		expect([...answers.keys()]).toEqual(["/a"]);
	});
});

describe("limitConnections", () => {
	/** Connections as they come to a server with room for two. */
	function opened() {
		const connecting = new EventEmitter() as Server;
		limitConnections(connecting, 2 * 96 * 1024 + 1);
		return (remoteAddress: string) => {
			const addresses = { remoteAddress, localAddress: "172.18.0.2" };
			const socket = Object.assign(new EventEmitter(), addresses, { destroy: vi.fn() });
			connecting.emit("connection", socket);
			return socket;
		};
	}

	it("closes the connections past the limit, until one has left", () => {
		const open = opened();
		const [first, second, third] = [open("172.18.0.1"), open("172.18.0.1"), open("172.18.0.1")];
		expect(first?.destroy).not.toHaveBeenCalled();
		expect(second?.destroy).not.toHaveBeenCalled();
		expect(third?.destroy).toHaveBeenCalledOnce();

		// The one closed here had not been counted.
		third?.emit("close");
		expect(open("172.18.0.1").destroy).toHaveBeenCalledOnce();
		first?.emit("close");
		expect(open("172.18.0.1").destroy).not.toHaveBeenCalled();
		expect(open("172.18.0.1").destroy).toHaveBeenCalledOnce();
	});

	it("still takes a few from the machine itself, for its health check", () => {
		const open = opened();
		for (let i = 0; i < 2; i++) open("172.18.0.1");
		expect(open("172.18.0.1").destroy).toHaveBeenCalledOnce();
		for (let i = 0; i < 16; i++) {
			expect(open("172.18.0.2").destroy).not.toHaveBeenCalled();
		}
		expect(open("172.18.0.2").destroy).toHaveBeenCalledOnce();
	});
});
