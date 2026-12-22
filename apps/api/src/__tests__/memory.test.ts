import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createMemory,
	fullCollection,
	MAX_WAIT_MS,
	type MemoryBudget,
	memoryTotal,
	ServerBusyError,
	SMALL_BODY,
	socketMemory,
} from "../memory.js";
import { isFree } from "./budgets.js";

const MiB = 1024 * 1024;

/** A memory of 32 MiB: 24 for the transfers, 8 for the work, 16 waiting at most in each. */
function testMemory(options: { kept?: number; collect?: () => void; sockets?: () => number } = {}) {
	return createMemory({ total: 32 * MiB, collect: () => {}, sockets: () => 0, ...options });
}

/** Asks for `size` MiB, and notes `name` in `granted` once they are there. */
function ask(budget: MemoryBudget, granted: string[], name: string, size: number) {
	return budget.acquire(size * MiB).then((reservation) => {
		granted.push(name);
		return reservation;
	});
}

/** Lets what was granted reach those who wait. */
const settle = async (): Promise<void> => {
	for (let i = 0; i < 5; i++) await Promise.resolve();
};

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

describe("a memory budget", () => {
	it("serves those who wait in their order, a large one before the small ones behind it", async () => {
		const { transfers } = testMemory();
		const first = await transfers.acquire(12 * MiB);
		const second = await transfers.acquire(12 * MiB);
		const granted: string[] = [];
		const large = ask(transfers, granted, "large", 16);
		const small = ask(transfers, granted, "small", 1);
		second.release();
		const late = ask(transfers, granted, "late", 1);
		await settle();
		// The small ones would fit, but nobody passes those who were there before.
		expect(granted).toEqual([]);

		first.release();
		await settle();
		expect(granted).toEqual(["large", "small", "late"]);
		for (const reservation of await Promise.all([large, small, late])) {
			reservation.release();
		}
	});

	it("gives bytes back once, however often they are released", async () => {
		const { transfers } = testMemory();
		const one = await transfers.acquire(12 * MiB);
		const other = await transfers.acquire(12 * MiB);
		one.release();
		one.release();

		const again = await transfers.acquire(12 * MiB);
		// Counted twice, the first release would leave room here.
		expect(await isFree(transfers, MiB)).toBe(false);
		other.release();
		again.release();
	});

	it("lets a reservation larger than itself go, alone", async () => {
		const { transfers } = testMemory();
		const small = await transfers.acquire(MiB);
		const granted: string[] = [];
		const larger = ask(transfers, granted, "larger", 100);
		await settle();
		expect(granted).toEqual([]);

		small.release();
		await settle();
		expect(granted).toEqual(["larger"]);
		expect(await isFree(transfers, MiB)).toBe(false);
		(await larger).release();
		expect(await isFree(transfers, MiB)).toBe(true);
	});

	it("refuses who waited too long, and serves those it held back", async () => {
		const { transfers } = testMemory();
		await transfers.acquire(20 * MiB);
		const granted: string[] = [];
		const refused = expect(transfers.acquire(16 * MiB)).rejects.toThrow(ServerBusyError);
		await vi.advanceTimersByTimeAsync(MAX_WAIT_MS - 1);
		await Promise.all([ask(transfers, granted, "behind", 4), vi.advanceTimersByTimeAsync(1)]);

		await refused;
		expect(granted).toEqual(["behind"]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("forgets who leaves while waiting", async () => {
		const { transfers } = testMemory();
		const all = await transfers.acquire(24 * MiB);
		const client = new AbortController();
		const refused = transfers.acquire(MiB, { signal: client.signal });
		client.abort();
		await expect(refused).rejects.toThrow(ServerBusyError);
		expect(vi.getTimerCount()).toBe(0);

		all.release();
		expect(await isFree(transfers, 24 * MiB)).toBe(true);
	});

	it("does not queue who left already", async () => {
		const { transfers } = testMemory();
		await transfers.acquire(24 * MiB);

		const refused = transfers.acquire(MiB, { signal: AbortSignal.abort() });
		await expect(refused).rejects.toThrow(ServerBusyError);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("refuses at once when too many wait already", async () => {
		const { transfers } = testMemory();
		const all = await transfers.acquire(24 * MiB);
		const waiting = Array.from({ length: 16 }, () => transfers.acquire(MiB));

		await expect(transfers.acquire(MiB)).rejects.toThrow(ServerBusyError);
		all.release();
		await expect(Promise.all(waiting)).resolves.toHaveLength(16);
	});

	it("keeps room for the work when the transfers hold all of theirs", async () => {
		const { transfers, work } = testMemory();
		await transfers.acquire(24 * MiB);

		expect(await isFree(transfers, MiB)).toBe(false);
		expect(await isFree(work, 8 * MiB)).toBe(true);
	});

	it("spares its first half only, and nothing once somebody waits", async () => {
		const { transfers } = testMemory();
		const spared = transfers.tryAcquire(12 * MiB);
		expect(spared).toBeDefined();
		expect(transfers.tryAcquire(MiB)).toBeUndefined();
		spared?.release();

		const held = await transfers.acquire(8 * MiB);
		const waiting = transfers.acquire(20 * MiB);
		expect(transfers.tryAcquire(MiB)).toBeUndefined();
		held.release();
		(await waiting).release();
		expect(transfers.tryAcquire(MiB)).toBeDefined();
	});

	it("does not count a small body, which never waits", async () => {
		const { transfers } = testMemory();
		const all = await transfers.acquire(24 * MiB);

		for (const small of [await transfers.acquire(SMALL_BODY), transfers.tryAcquire(SMALL_BODY)]) {
			small?.renew();
			small?.release();
		}
		expect(await isFree(transfers, SMALL_BODY + 1)).toBe(false);
		all.release();
		expect(await isFree(transfers, 24 * MiB)).toBe(true);
	});
});

describe("the room kept for bodies", () => {
	/** An answer of a 4 MiB chunk at a time: 5 MiB, with the kernel's part. */
	const answer = (transfers: MemoryBudget) => transfers.acquire(4 * MiB, { sent: 100 * MiB });

	it("is never an answer's", async () => {
		const { transfers } = testMemory({ kept: 4 * MiB });
		await Promise.all([answer(transfers), answer(transfers), answer(transfers)]);
		// 15 MiB of the 24 are taken, and 4 kept.
		expect(await isFree(transfers, 4 * MiB, 100 * MiB)).toBe(true);
		expect(await isFree(transfers, 4 * MiB + 1, 100 * MiB)).toBe(false);
		expect(await isFree(transfers, 9 * MiB)).toBe(true);
	});

	it("goes to a body whoever waits before it, one after the other", async () => {
		const { transfers } = testMemory({ kept: 4 * MiB });
		const answers = await Promise.all(Array.from({ length: 4 }, () => answer(transfers)));
		const granted: string[] = [];
		const slow = answer(transfers).then(() => granted.push("answer"));
		const first = await transfers.acquire(4 * MiB);
		const second = ask(transfers, granted, "second", 3);
		const third = ask(transfers, granted, "third", 1);
		await settle();
		expect(granted).toEqual([]);

		first.release();
		await settle();
		expect(granted).toEqual(["second", "third"]);
		answers[0]?.release();
		await Promise.all([slow, second, third]);
		expect(granted).toEqual(["second", "third", "answer"]);
	});

	it("is all that a body may take before who waits", async () => {
		const { transfers } = testMemory({ kept: 4 * MiB });
		const answers = await Promise.all(Array.from({ length: 3 }, () => answer(transfers)));
		const granted: string[] = [];
		const large = transfers.acquire(9 * MiB, { sent: 100 * MiB }).then(() => granted.push("large"));
		await transfers.acquire(4 * MiB);
		// 5 MiB are free, which the large answer waits for more of.
		const behind = ask(transfers, granted, "behind", 1);
		await settle();
		expect(granted).toEqual([]);

		answers[0]?.release();
		answers[1]?.release();
		await Promise.all([large, behind]);
		expect(granted).toEqual(["large", "behind"]);
	});

	it("does not hold back a reservation larger than the budget", async () => {
		const { transfers } = testMemory({ kept: 4 * MiB });
		const body = await transfers.acquire(4 * MiB);
		expect(await isFree(transfers, 100 * MiB)).toBe(true);
		expect(await isFree(transfers, 100 * MiB, 100 * MiB)).toBe(true);
		body.release();

		await transfers.acquire(4 * MiB + 1);
		expect(await isFree(transfers, 100 * MiB)).toBe(false);
	});

	it("is not spared either", () => {
		const { transfers } = testMemory({ kept: 4 * MiB });
		expect(transfers.tryAcquire(8 * MiB + 1)).toBeUndefined();
		expect(transfers.tryAcquire(8 * MiB)).toBeDefined();
	});

	it("is half of the transfers at most", async () => {
		const { transfers } = testMemory({ kept: 100 * MiB });
		await transfers.acquire(6 * MiB, { sent: 100 * MiB });
		expect(await isFree(transfers, 4 * MiB, 100 * MiB)).toBe(true);
		expect(await isFree(transfers, 4 * MiB + 1, 100 * MiB)).toBe(false);
	});
});

describe("what the kernel holds for connections", () => {
	it("is taken from the transfers, not from the work", async () => {
		const { transfers, work } = testMemory({ sockets: () => 10 * MiB });
		await transfers.acquire(4 * MiB);

		expect(await isFree(transfers, 10 * MiB)).toBe(true);
		expect(await isFree(transfers, 11 * MiB)).toBe(false);
		expect(await isFree(work, 8 * MiB)).toBe(true);
	});

	it("is reserved with an answer, 1 MiB of it at most", async () => {
		const { transfers } = testMemory();
		const short = await transfers.acquire(MiB / 2, { sent: MiB / 2 });
		const long = await transfers.acquire(4 * MiB, { sent: 100 * MiB });
		expect(await isFree(transfers, 18 * MiB)).toBe(true);
		expect(await isFree(transfers, 18 * MiB + 1)).toBe(false);

		const waiting = transfers.acquire(18 * MiB, { sent: MiB });
		short.release();
		(await waiting).release();
		long.release();
		expect(await isFree(transfers, 24 * MiB)).toBe(true);
	});

	it("counts past that part alone while the answer is under way, then for all it is", async () => {
		let sockets = 0;
		const { transfers } = testMemory({ sockets: () => sockets });
		const answer = await transfers.acquire(4 * MiB, { sent: 100 * MiB });
		const free = async (size: number) => [
			await isFree(transfers, size * MiB),
			await isFree(transfers, size * MiB + 1),
		];
		sockets = MiB;
		expect(await free(19)).toEqual([true, false]);
		sockets = 4 * MiB;
		expect(await free(16)).toEqual([true, false]);

		answer.release();
		expect(await free(20)).toEqual([true, false]);
	});

	it("leaves nothing to spare past the first half", () => {
		let sockets = 11 * MiB;
		const { transfers } = testMemory({ sockets: () => sockets });
		expect(transfers.tryAcquire(MiB)).toBeDefined();
		sockets = 12 * MiB;
		expect(transfers.tryAcquire(MiB)).toBeUndefined();
	});

	it("is waited for, though no reservation gives it back", async () => {
		let sockets = 24 * MiB;
		const { transfers } = testMemory({ sockets: () => sockets });
		const granted: string[] = [];
		const waiting = [ask(transfers, granted, "first", 4), ask(transfers, granted, "second", 4)];
		await vi.advanceTimersByTimeAsync(1000);
		expect(granted).toEqual([]);

		sockets = 20 * MiB;
		await vi.advanceTimersByTimeAsync(250);
		expect(granted).toEqual(["first"]);
		sockets = 0;
		await vi.advanceTimersByTimeAsync(250);
		expect(granted).toEqual(["first", "second"]);
		await Promise.all(waiting);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("must be little for a body larger than the budget to go", async () => {
		let sockets = 3 * MiB + 1;
		const { transfers } = testMemory({ sockets: () => sockets });
		expect(await isFree(transfers, 100 * MiB)).toBe(false);
		sockets = 3 * MiB;
		expect(await isFree(transfers, 100 * MiB)).toBe(true);
	});
});

describe("bytes given back", () => {
	it("are collected once their room is needed, not before", async () => {
		const collect = vi.fn();
		const { transfers, work } = testMemory({ collect });
		// 16 MiB held, 12 given back: 4 more still fit in the 32.
		const held = await transfers.acquire(16 * MiB);
		for (const size of [8, 4]) {
			(await work.acquire(size * MiB)).release();
		}
		const last = await transfers.acquire(4 * MiB);
		expect(collect).not.toHaveBeenCalled();

		// Nothing more does: 20 held, 12 given back.
		(await transfers.acquire(MiB)).release();
		expect(collect).toHaveBeenCalledOnce();
		// Collected, they no longer count.
		(await transfers.acquire(4 * MiB)).release();
		expect(collect).toHaveBeenCalledOnce();
		held.release();
		last.release();
	});

	it("make room for what the kernel holds too", async () => {
		const collect = vi.fn();
		let sockets = 8 * MiB;
		const { transfers, work } = testMemory({ collect, sockets: () => sockets });
		// 12 MiB held and 8 given back, 8 in the kernel: 4 more still fit.
		await transfers.acquire(12 * MiB);
		(await work.acquire(8 * MiB)).release();
		await work.acquire(4 * MiB);
		expect(collect).not.toHaveBeenCalled();

		sockets += 1;
		await work.acquire(MiB);
		expect(collect).toHaveBeenCalledOnce();
	});

	it("include those of a body another took the place of", async () => {
		const collect = vi.fn();
		const { transfers } = testMemory({ collect });
		const all = await transfers.acquire(24 * MiB);
		// 24 MiB held, 24 dropped: the third body would make it 72.
		all.renew();
		expect(collect).toHaveBeenCalledOnce();

		// Never given back in between, even for a moment.
		const waiting = transfers.acquire(MiB);
		all.renew();
		await settle();
		expect(vi.getTimerCount()).toBeGreaterThan(0);
		all.release();
		(await waiting).release();
		expect(await isFree(transfers, 24 * MiB)).toBe(true);
	});

	it("are left to V8 while they are few", async () => {
		const collect = vi.fn();
		const { transfers, work } = testMemory({ collect });
		await transfers.acquire(24 * MiB);
		const held = await work.acquire(5 * MiB);
		// 29 MiB held, and 3 at most given back: not worth a collection.
		(await work.acquire(3 * MiB)).release();
		await work.acquire(3 * MiB);

		expect(collect).not.toHaveBeenCalled();
		held.release();
	});
});

describe("a memory", () => {
	it("is full once what is held and what the kernel holds pass it by an eighth", async () => {
		let sockets = 36 * MiB;
		const { full, transfers } = testMemory({ sockets: () => sockets });
		expect(full()).toBe(false);
		sockets += 1;
		expect(full()).toBe(true);

		sockets = 0;
		const held = await transfers.acquire(24 * MiB);
		sockets = 12 * MiB;
		expect(full()).toBe(false);
		sockets += 1;
		expect(full()).toBe(true);
		held.release();
		expect(full()).toBe(false);
	});

	it("is not filled by one body, however large", async () => {
		let sockets = 0;
		const { full, transfers } = testMemory({ sockets: () => sockets });
		await transfers.acquire(100 * MiB);
		sockets = 4 * MiB;
		expect(full()).toBe(false);
		sockets += 1;
		expect(full()).toBe(true);
	});
});

describe("memoryTotal", () => {
	const GiB = 1024 * MiB;

	it.each([
		// Half of what the process leaves of its container.
		{ constrained: 256 * MiB, physical: 16 * GiB, total: 96 },
		{ constrained: 512 * MiB, physical: 16 * GiB, total: 224 },
		{ constrained: 8 * GiB, physical: 16 * GiB, total: 512 },
		// No container, or one without a limit: the machine's.
		{ constrained: 0, physical: GiB, total: 480 },
		{ constrained: 2 ** 64, physical: 512 * MiB, total: 224 },
		{ constrained: 64 * MiB, physical: 16 * GiB, total: 32 },
	])("gives $total MiB of $constrained bytes, $physical in the machine", (limits) => {
		expect(memoryTotal(limits)).toBe(limits.total * MiB);
	});
});

describe("socketMemory", () => {
	const root = mkdtempSync(join(tmpdir(), "secret-cgroup-"));
	const write = (path: string, content: string): void => {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), content);
	};

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("reads the figure of the process's own cgroup", () => {
		write("proc/self/cgroup", "0::/docker/abc\n");
		write("sys/fs/cgroup/docker/abc/memory.stat", "anon 100\nsock 4096\nshmem 7\n");
		write("sys/fs/cgroup/memory.stat", "sock 1\n");

		expect(socketMemory(root)).toBe(4096);
	});

	it("is 0 without cgroups v2, or without the figure", () => {
		expect(socketMemory(root)).toBe(0);
		write("proc/self/cgroup", "12:memory:/docker/abc\n");
		expect(socketMemory(root)).toBe(0);
		write("sys/fs/cgroup/memory.stat", "anon 100\n");
		expect(socketMemory(root)).toBe(0);
	});

	it("reads this machine's, whatever it is", () => {
		expect(socketMemory()).toBeGreaterThanOrEqual(0);
	});
});

describe("fullCollection", () => {
	it("collects what nothing refers to any more, and leaves gc out of reach", async () => {
		const collect = fullCollection();
		const dropped = new WeakRef({});
		// A WeakRef keeps its target until the current turn is over.
		vi.useRealTimers();
		await new Promise((resolve) => setImmediate(resolve));

		collect();
		expect(dropped.deref()).toBeUndefined();
		expect(globalThis).not.toHaveProperty("gc");
	});
});
