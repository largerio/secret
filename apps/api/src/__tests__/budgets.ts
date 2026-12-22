import type { MemoryBudget } from "../memory.js";

/** Whether `bytes` could be reserved now, without waiting. Leaves the budget as it was. */
export async function isFree(budget: MemoryBudget, bytes: number): Promise<boolean> {
	const impatient = new AbortController();
	const asked = budget.acquire(bytes, { signal: impatient.signal }).then(
		(reservation) => {
			reservation.release();
			return true;
		},
		() => false,
	);
	impatient.abort();
	return asked;
}
