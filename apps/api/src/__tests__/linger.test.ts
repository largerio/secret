import { EventEmitter } from "node:events";
import type { Server } from "node:http";
import type { Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LINGER_MS, lingerOnClose, MAX_LINGERING } from "../linger.js";

// apps/api/src/index.ts applies it to the API's server, which faces the reverse
// proxy: the race it closes needs a proxy still sending, which a unit test
// does not stage.
afterEach(() => {
	vi.useRealTimers();
});

describe("lingerOnClose", () => {
	function lingeringServer(): Server {
		const server = new EventEmitter() as unknown as Server;
		lingerOnClose(server, 50);
		return server;
	}

	/** A socket as destroySoon sees it, driven by hand. */
	function fakeSocket(
		state: { writable: boolean; readableEnded: boolean; writableFinished: boolean },
		server = lingeringServer(),
	) {
		const socket = Object.assign(new EventEmitter(), state, {
			end: vi.fn(),
			destroy: vi.fn(),
			resume: vi.fn(),
		});
		server.emit("connection", socket);
		return socket as typeof socket & Pick<Socket, "destroySoon">;
	}

	it("ends the answer, reads on, and closes once the client has closed its side", () => {
		const socket = fakeSocket({ writable: true, readableEnded: false, writableFinished: true });

		socket.destroySoon();
		expect(socket.end).toHaveBeenCalledOnce();
		expect(socket.resume).toHaveBeenCalledOnce();
		expect(socket.destroy).not.toHaveBeenCalled();

		socket.emit("end");
		expect(socket.destroy).toHaveBeenCalledOnce();
	});

	it("closes after the delay a client that keeps sending", () => {
		vi.useFakeTimers();
		const socket = fakeSocket({ writable: true, readableEnded: false, writableFinished: true });

		socket.destroySoon();
		vi.advanceTimersByTime(49);
		expect(socket.destroy).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(socket.destroy).toHaveBeenCalledOnce();
	});

	it("waits for the answer to be flushed before closing", () => {
		const socket = fakeSocket({ writable: false, readableEnded: true, writableFinished: false });

		socket.destroySoon();
		expect(socket.end).not.toHaveBeenCalled();
		expect(socket.destroy).not.toHaveBeenCalled();

		socket.emit("finish");
		expect(socket.destroy).toHaveBeenCalledOnce();
	});

	it("reads so many at a time, and closes the others at once", () => {
		const server = lingeringServer();
		const sending = { writable: true, readableEnded: false, writableFinished: true };
		const read = Array.from({ length: MAX_LINGERING }, () => fakeSocket(sending, server));
		for (const socket of read) socket.destroySoon();
		expect(read.every((socket) => socket.resume.mock.calls.length === 1)).toBe(true);

		const other = fakeSocket(sending, server);
		other.destroySoon();
		expect(other.end).toHaveBeenCalledOnce();
		expect(other.resume).not.toHaveBeenCalled();
		expect(other.destroy).toHaveBeenCalledOnce();

		// One of them closed leaves its place to the next.
		read[0]?.emit("close");
		const next = fakeSocket(sending, server);
		next.destroySoon();
		expect(next.resume).toHaveBeenCalledOnce();
		expect(next.destroy).not.toHaveBeenCalled();
		for (const socket of [...read, next]) socket.emit("close");
	});

	it("drops its delay once the socket is closed", () => {
		vi.useFakeTimers();
		const socket = fakeSocket({ writable: true, readableEnded: false, writableFinished: true });

		socket.destroySoon();
		socket.emit("close");
		vi.advanceTimersByTime(LINGER_MS);
		expect(socket.destroy).not.toHaveBeenCalled();
	});
});
