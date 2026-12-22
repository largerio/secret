import { createServer, type Server } from "node:http";
import { type AddressInfo, connect, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetStalled } from "../stall.js";

const STALL_MS = 200;
const KiB = 1024;

// Real connections: what is told apart is what the kernel took.
let server: Server;

/** A server that answers `size` bytes to everything, and a client that has asked. */
async function ask(size: number): Promise<{ client: Socket; answered: ReturnType<typeof vi.fn> }> {
	const answered = vi.fn();
	server = createServer((_, res) => {
		res.on("close", () => answered(res.writableFinished));
		res.end(Buffer.alloc(size));
	});
	resetStalled(server, STALL_MS);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const client = connect((server.address() as AddressInfo).port, "127.0.0.1");
	client.pause();
	client.write("GET / HTTP/1.1\r\nHost: localhost\r\n\r\n");
	return { client, answered };
}

/** Everything a client receives from now on, and how its connection ends. */
function rest(client: Socket): Promise<{ received: number; error: string | undefined }> {
	return new Promise((resolve) => {
		let received = 0;
		let error: string | undefined;
		client.on("data", (bytes: Buffer) => {
			received += bytes.length;
		});
		client.on("error", (err: NodeJS.ErrnoException) => {
			error = err.code;
		});
		client.on("close", () => resolve({ received, error }));
		client.resume();
	});
}

afterEach(async () => {
	server.closeAllConnections();
	await new Promise((resolve) => server.close(resolve));
});

describe("resetStalled", () => {
	it("resets the connection of a client that takes nothing", async () => {
		const size = 32 * KiB * KiB;
		const { client, answered } = await ask(size);
		await vi.waitFor(() => expect(answered).toHaveBeenCalledOnce(), 20 * STALL_MS);
		expect(answered).toHaveBeenCalledWith(false);

		const { received, error } = await rest(client);
		expect(error).toBe("ECONNRESET");
		expect(received).toBeLessThan(size);
	});

	it("leaves one that takes some of it now and then", async () => {
		const size = 32 * KiB * KiB;
		const { client, answered } = await ask(size);
		const started = performance.now();
		let received = 0;
		await new Promise<void>((resolve) => {
			client.on("data", (bytes: Buffer) => {
				received += bytes.length;
				client.pause();
				if (received >= size) resolve();
				else setTimeout(() => client.resume(), 2);
			});
			client.resume();
		});
		expect(performance.now() - started).toBeGreaterThan(2 * STALL_MS);
		await vi.waitFor(() => expect(answered).toHaveBeenCalledWith(true));
		client.destroy();
	});

	it("closes an idle connection, and what its client has not taken still comes", async () => {
		const size = 32 * KiB;
		const { client, answered } = await ask(size);
		server.keepAliveTimeout = STALL_MS;
		const closed = new Promise<void>((resolve) => {
			server.on("connection", (socket) => socket.on("close", () => resolve()));
		});
		await vi.waitFor(() => expect(answered).toHaveBeenCalledWith(true));
		await closed;

		const { received, error } = await rest(client);
		expect(error).toBeUndefined();
		expect(received).toBeGreaterThan(size);
	});
});
