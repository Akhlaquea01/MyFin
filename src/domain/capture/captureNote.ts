import type { EpochMillis, Transaction } from '../entities';

/** A note whose payment was not seen exactly may still belong to one captured this close to it:
 *  the alert offers the reply for the latest message, which can be a bank alert that turned out
 *  not to be a payment, arriving just after the real one. */
export const NOTE_NEAREST_WINDOW_MS = 15 * 60 * 1000;

function sightingsOf(tx: Transaction): EpochMillis[] {
	if (!tx.capture) return [];
	return [tx.capture.receivedAt, ...(tx.capture.alsoSeenAs ?? []).map((s) => s.receivedAt)];
}

/** The captured entry a note is about: the one made from (or folded with) that exact message,
 *  else the closest captured entry within {@link NOTE_NEAREST_WINDOW_MS}. */
export function findNoteTarget(
	forReceivedAt: EpochMillis,
	candidates: Transaction[]
): Transaction | null {
	const exact = candidates.find((tx) => sightingsOf(tx).includes(forReceivedAt));
	if (exact) return exact;
	let best: Transaction | null = null;
	let bestGap = Infinity;
	for (const tx of candidates) {
		for (const at of sightingsOf(tx)) {
			const gap = Math.abs(at - forReceivedAt);
			if (gap <= NOTE_NEAREST_WINDOW_MS && gap < bestGap) {
				best = tx;
				bestGap = gap;
			}
		}
	}
	return best;
}

/** Adds a note to what the entry already says, without repeating it. */
export function mergeNote(existing: string | null, note: string): string {
	const added = note.trim();
	const before = existing?.trim() ?? '';
	if (!before) return added;
	if (!added || before.toLowerCase().includes(added.toLowerCase())) return before;
	return `${before} · ${added}`;
}
