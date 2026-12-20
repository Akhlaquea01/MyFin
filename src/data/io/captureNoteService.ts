// Puts the "What was it for?" notes typed into the Android alert onto the entries they are about.
import { TransactionRepository } from '../dexie/transactionRepository';
import { TransactionEngine } from '../../domain/transactions/transactionEngine';
import { todayLocalISO } from '../../domain/shared/dateMath';
import { findNoteTarget, mergeNote } from '../../domain/capture/captureNote';
import type { CaptureNotePayload } from '../../domain/capture/captureTypes';

const DAY_MS = 24 * 60 * 60 * 1000;
/** A note whose payment is not filed yet (left queued after an error) waits this long for it. */
const NOTE_WAIT_MS = 2 * DAY_MS;

export interface QueuedNote {
	id: string;
	payload: CaptureNotePayload;
}

export interface NoteReport {
	attached: number;
	/** Notes dropped because no entry they could belong to turned up in time. */
	unmatched: number;
	/** Queue ids that are finished with and safe to acknowledge. */
	ackIds: string[];
}

/** Run after the batch's messages are filed, so a note finds the entry made in the same batch. */
export async function attachCaptureNotes(
	key: CryptoKey,
	notes: QueuedNote[],
	now: number = Date.now()
): Promise<NoteReport> {
	const report: NoteReport = { attached: 0, unmatched: 0, ackIds: [] };
	for (const { id, payload } of notes) {
		try {
			// A message's date can be up to a week before it arrived (see resolveCaptureDate).
			const candidates = (
				await TransactionRepository.search(key, {
					dateFrom: todayLocalISO(new Date(payload.forReceivedAt - 8 * DAY_MS)),
					dateTo: todayLocalISO(new Date(payload.forReceivedAt + 2 * DAY_MS))
				})
			).filter((tx) => tx.capture);
			const target = findNoteTarget(payload.forReceivedAt, candidates);
			if (!target) {
				if (now - payload.receivedAt < NOTE_WAIT_MS) continue;
				report.unmatched += 1;
				report.ackIds.push(id);
				continue;
			}
			const notes = mergeNote(target.notes, payload.note);
			if (notes !== target.notes)
				await TransactionEngine.editTransaction(key, target.id, { notes });
			report.attached += 1;
			report.ackIds.push(id);
		} catch {
			// Not logged: the note is private text. Left queued, it is tried again next time.
		}
	}
	return report;
}
