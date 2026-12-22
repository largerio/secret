import { isLastRead, type ReadsAfter } from "#lib/utils/reads.js";

/** Whether leaving a note's page loses the note: for good, perhaps, or not at all. */
export type Loss = "certain" | "possible" | "none";

/**
 * What leaving loses while the note is being opened: the server may have
 * served its last read already, and the page only knows once it is over.
 */
export function lossWhileOpening(maxReads: number, readCount: number | null): Loss {
	return isLastRead(maxReads, readCount) ? "possible" : "none";
}

/**
 * What leaving loses once the note is open: nothing while its link opens it
 * again, nor once the reader has taken all of it.
 *
 * @param taken Whether the reader took each part of the note: its text, by
 *   copying it, and each of its files, by downloading it.
 */
export function lossOnceOpen(after: ReadsAfter, taken: readonly boolean[]): Loss {
	if (taken.every(Boolean)) return "none";
	if (after.kind === "gone") return "certain";
	// "limited": the server could not say how many reads are left.
	return after.kind === "limited" ? "possible" : "none";
}

/** A navigation away from the page, as SvelteKit's `beforeNavigate` gives it. */
interface Leaving {
	readonly type: string;
	readonly cancel: () => void;
}

/**
 * Asks before a navigation that would lose the note. A page on its way out (a
 * reload, a tab closed, another address) can't ask by itself: cancelled, a
 * `leave` has the browser ask, in its own words. Any other navigation, a link
 * to another site included, would be cancelled without a word: the page asks.
 */
export function confirmLeaving(
	navigation: Leaving,
	question: string,
	confirm: (question: string) => boolean = (message) => window.confirm(message),
): void {
	if (navigation.type === "leave" || !confirm(question)) navigation.cancel();
}
