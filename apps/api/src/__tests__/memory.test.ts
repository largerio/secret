import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createMemory,
	fullCollection,
	MAX_WAIT_MS,
	type MemoryBudget,
	memoryTotal,
	ServerBusyError,
} from "../memory.js";

const MiB = 1024 * 1024;

/** A memory of 32 MiB: 24 for the transfers, 8 for the work, 16 waiting at most in each. */
function testMemory(collect: () => void = () => {}) {
	return createMemory({ total: 32 * MiB, collect });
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
		await settle();
		// The small one would fit, but nobody passes those who were there before.
		expect(granted).toEqual([]);
		expect(transfers.tryAcquire(1)).toBeUndefined();

		first.release();
		await settle();
		expect(granted).toEqual(["large", "small"]);
		(await large).release();
		(await small).release();
	});

	it("gives bytes back once, however often they are released", async () => {
		const { transfers } = testMemory();
		const one = await transfers.acquire(12 * MiB);
		const other = await transfers.acquire(12 * MiB);
		one.release();
		one.release();

		const again = transfers.tryAcquire(12 * MiB);
		expect(again).toBeDefined();
		// Counted twice, the first release would leave room here.
		expect(transfers.tryAcquire(1)).toBeUndefined();
		other.release();
	});

	it("lets a reservation larger than itself go, alone", async () => {
		const { transfers } = testMemory();
		const small = await transfers.acquire(1);
		const granted: string[] = [];
		const larger = ask(transfers, granted, "larger", 100);
		await settle();
		expect(granted).toEqual([]);

		small.release();
		await settle();
		expect(granted).toEqual(["larger"]);
		expect(transfers.tryAcquire(1)).toBeUndefined();
		(await larger).release();
		expect(transfers.tryAcquire(1)).toBeDefined();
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
		const refused = expect(transfers.acquire(MiB, client.signal)).rejects.toThrow(ServerBusyError);
		client.abort();
		await refused;
		expect(vi.getTimerCount()).toBe(0);

		all.release();
		expect(transfers.tryAcquire(24 * MiB)).toBeDefined();
	});

	it("does not queue who left already", async () => {
		const { transfers } = testMemory();
		await transfers.acquire(24 * MiB);

		await expect(transfers.acquire(1, AbortSignal.abort())).rejects.toThrow(ServerBusyError);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("refuses at once when too many wait already", async () => {
		const { transfers } = testMemory();
		const all = await transfers.acquire(24 * MiB);
		const waiting = Array.from({ length: 16 }, () => transfers.acquire(1));

		await expect(transfers.acquire(1)).rejects.toThrow(ServerBusyError);
		all.release();
		await expect(Promise.all(waiting)).resolves.toHaveLength(16);
	});

	it("keeps room for the work when the transfers hold all of theirs", async () => {
		const { transfers, work } = testMemory();
		await transfers.acquire(24 * MiB);

		expect(transfers.tryAcquire(1)).toBeUndefined();
		expect(work.tryAcquire(8 * MiB)).toBeDefined();
	});
});

describe("bytes given back", () => {
	it("are collected once their room is needed, not before", async () => {
		const collect = vi.fn();
		const { transfers, work } = testMemory(collect);
		// 16 MiB held, 12 given back: 4 more still fit in the 32.
		const held = await transfers.acquire(16 * MiB);
		for (const size of [8, 4]) {
			(await work.acquire(size * MiB)).release();
		}
		const last = await transfers.acquire(4 * MiB);
		expect(collect).not.toHaveBeenCalled();

		// Nothing more does: 20 held, 12 given back.
		(await transfers.acquire(1)).release();
		expect(collect).toHaveBeenCalledOnce();
		// Collected, they no longer count.
		(await transfers.acquire(4 * MiB)).release();
		expect(collect).toHaveBeenCalledOnce();
		held.release();
		last.release();
	});

	it("are left to V8 while they are few", async () => {
		const collect = vi.fn();
		const { transfers, work } = testMemory(collect);
		await transfers.acquire(24 * MiB);
		const held = await work.acquire(5 * MiB);
		// 29 MiB held, and 3 at most given back: not worth a collection.
		(await work.acquire(3 * MiB)).release();
		await work.acquire(3 * MiB);

		expect(collect).not.toHaveBeenCalled();
		held.release();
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
