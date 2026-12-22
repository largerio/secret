import type { MemoryBudget } from "../memory.js";

/**
 * Whether `bytes` could be reserved now, without waiting: for a request's body, or
 * for an answer of `sent` bytes. Leaves the budget as it was.
 */
export async function isFree(budget: MemoryBudget, bytes: number, sent = 0): Promise<boolean> {
	const impatient = new AbortController();
	const asked = budget.acquire(bytes, { signal: impatient.signal, sent }).then(
		(reservation) => {
			reservation.release();
			return true;
		},
		() => false,
	);
	impatient.abort();
	return asked;
}
