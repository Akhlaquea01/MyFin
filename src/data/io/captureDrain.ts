// Moves captured messages from the Android app's sealed queue into Review. Called after unlock
// (the data key is needed both to open the messages and to write the entries), when the app
// returns to the foreground, and when native says something new arrived.
import {
	TransactionCapture,
	isTransactionCaptureAvailable
} from '../../lib/native/transactionCapture';
import { UserProfileRepository } from '../dexie/userProfileRepository';
import { UnreadableCaptureRepository } from '../dexie/unreadableCaptureRepository';
import { loadSealingPrivateKey, openSealedItem } from '../crypto/sealedBox';
import {
	emptyIngestReport,
	ingestCapturedMessages,
	type IngestMessage,
	type IngestReport
} from './captureIngestService';
import { attachCaptureNotes, type QueuedNote } from './captureNoteService';
import type { CaptureNotePayload, CapturePayload } from '../../domain/capture/captureTypes';
import type { CaptureSettings } from '../../domain/entities';

/** Fired on `window` when entries were added to Review behind the page's back. */
export const REVIEW_CHANGED_EVENT = 'myfin:review-changed';

const BATCH_SIZE = 200;
/** A bound on one run; whatever is left stays queued for the next. */
const MAX_ROUNDS = 10;

export interface DrainResult {
	report: IngestReport;
	/** Items that could not be opened (sealed to an old key, or damaged) and were discarded. */
	undecryptable: number;
	/** Messages still queued when the run stopped. */
	remaining: number;
	/** "What was it for?" notes from the Android alert put on their entries. */
	notesAttached: number;
	/** Notes whose entry never turned up, listed in Alerts instead. */
	notesUnmatched: number;
}

function isCapturePayload(value: unknown): value is CapturePayload {
	if (typeof value !== 'object' || value === null) return false;
	const v = value as Record<string, unknown>;
	return (
		(v.channel === 'sms' || v.channel === 'notification') &&
		typeof v.sender === 'string' &&
		typeof v.body === 'string' &&
		typeof v.receivedAt === 'number' &&
		(v.title === undefined || v.title === null || typeof v.title === 'string')
	);
}

function isCaptureNotePayload(value: unknown): value is CaptureNotePayload {
	if (typeof value !== 'object' || value === null) return false;
	const v = value as Record<string, unknown>;
	return (
		v.kind === 'note' &&
		typeof v.note === 'string' &&
		typeof v.forReceivedAt === 'number' &&
		typeof v.receivedAt === 'number'
	);
}

/** Makes native match the profile — the profile is the source of truth, and a restored backup or
 *  a reinstall can leave native with a different key or switches. */
export async function syncCaptureToNative(settings: CaptureSettings): Promise<void> {
	if (!settings.sealing) return;
	await TransactionCapture.setSealingKey(settings.sealing.publicKey, settings.sealing.keyId);
	await TransactionCapture.setEnabled({
		sms: settings.enabled && settings.sms,
		notifications: settings.enabled && settings.notifications
	});
}

/**
 * Files the messages that were kept earlier because there was no account to put them in, now that
 * there may be one. Anything still unfileable stays where it is (and is counted again in
 * `noAccount`, so the user keeps being told); one that turns out to be unreadable or not a
 * transaction moves to its proper place or is dropped, like any other message.
 */
async function refileKept(key: CryptoKey, settings: CaptureSettings): Promise<IngestReport> {
	const waiting = (await UnreadableCaptureRepository.list(key)).filter(
		(item) => item.reason === 'no-account'
	);
	if (waiting.length === 0) return emptyIngestReport();
	const report = await ingestCapturedMessages(
		key,
		waiting.map((item) => ({
			id: item.id,
			payload: {
				channel: item.channel,
				sender: item.sender,
				body: item.text,
				receivedAt: item.receivedAt
			}
		})),
		{ defaultAccountId: settings.defaultAccountId }
	);
	for (const id of report.ackIds) await UnreadableCaptureRepository.remove(id);
	return report;
}

let inFlight: Promise<DrainResult | null> | null = null;

/**
 * One drain at a time: the three triggers (unlock, return to foreground, native event) can fire
 * together, and two concurrent drains would hand the same queue items to two ingests.
 * Resolves `null` when capture is not available or not switched on.
 */
export function drainCapturedTransactions(key: CryptoKey): Promise<DrainResult | null> {
	if (!inFlight) {
		inFlight = run(key).finally(() => {
			inFlight = null;
		});
	}
	return inFlight;
}

async function run(key: CryptoKey): Promise<DrainResult | null> {
	if (!isTransactionCaptureAvailable()) return null;
	const profile = await UserProfileRepository.get();
	const settings = profile?.capture;
	if (!settings?.enabled || !settings.sealing) return null;

	await syncCaptureToNative(settings);
	const privateKey = await loadSealingPrivateKey(key, settings.sealing.wrappedPrivateKey);

	const total = emptyIngestReport();
	merge(total, await refileKept(key, settings));
	let undecryptable = 0;
	let remaining = 0;
	let dropped = 0;
	let notesAttached = 0;
	let notesUnmatched = 0;
	// Notes still waiting for their entry stay queued, so the native count includes them.
	let notesWaiting = 0;

	for (let round = 0; round < MAX_ROUNDS; round++) {
		const drained = await TransactionCapture.drainQueue(BATCH_SIZE);
		remaining = drained.remaining;
		dropped += drained.dropped;
		if (drained.items.length === 0) break;

		const opened: IngestMessage[] = [];
		const notes: QueuedNote[] = [];
		const finished: string[] = [];
		for (const item of drained.items) {
			try {
				if (item.kid !== settings.sealing.keyId) throw new Error('sealed to another key');
				const payload = await openSealedItem(privateKey, item);
				if (isCaptureNotePayload(payload)) notes.push({ id: item.id, payload });
				else if (isCapturePayload(payload)) opened.push({ id: item.id, payload });
				else throw new Error('unexpected shape');
			} catch {
				// Nothing can ever open it, so keeping it only blocks the queue.
				undecryptable += 1;
				finished.push(item.id);
			}
		}

		const report = await ingestCapturedMessages(key, opened, {
			defaultAccountId: settings.defaultAccountId,
			stashUnfiled: true
		});
		merge(total, report);
		finished.push(...report.ackIds);
		// After the messages, so a note finds the entry its payment made in this same batch.
		const noted = await attachCaptureNotes(key, notes);
		notesAttached += noted.attached;
		notesUnmatched += noted.unmatched;
		notesWaiting = noted.waiting;
		finished.push(...noted.ackIds);

		if (finished.length === 0) {
			// Nothing moved: do not spin on the same items. None of this batch was acknowledged, so
			// they are all still queued, on top of whatever lay beyond the batch.
			remaining = drained.items.length + drained.remaining;
			break;
		}
		const acked = await TransactionCapture.ack(finished);
		remaining = acked.remaining;
		if (remaining === 0) break;
	}

	// A waiting note is not something to review, so it must not hold the "to review" alert open.
	if (remaining - notesWaiting <= 0) await TransactionCapture.cancelAlert().catch(() => {});

	// Re-read: the settings page may have saved something while this was running.
	const latest = (await UserProfileRepository.get())?.capture;
	if (latest) {
		const ignoredCounts = { ...latest.ignoredCounts };
		for (const [reason, count] of Object.entries(total.ignored)) {
			ignoredCounts[reason] = (ignoredCounts[reason] ?? 0) + (count ?? 0);
		}
		await UserProfileRepository.update({
			capture: {
				...latest,
				unreadableCount: (latest.unreadableCount ?? 0) + total.unreadable + undecryptable,
				droppedCount: (latest.droppedCount ?? 0) + dropped,
				ignoredCounts,
				lastDrainAt: Date.now()
			}
		});
	}
	return { report: total, undecryptable, remaining, notesAttached, notesUnmatched };
}

function merge(into: IngestReport, from: IngestReport): void {
	into.created += from.created;
	into.paired += from.paired;
	into.duplicatesFlagged += from.duplicatesFlagged;
	into.alreadyProcessed += from.alreadyProcessed;
	into.unreadable += from.unreadable;
	into.needsAccountCheck += from.needsAccountCheck;
	into.noAccount += from.noAccount;
	into.failed += from.failed;
	into.ackIds.push(...from.ackIds);
	for (const [reason, count] of Object.entries(from.ignored)) {
		const r = reason as keyof IngestReport['ignored'];
		into.ignored[r] = (into.ignored[r] ?? 0) + (count ?? 0);
	}
}
