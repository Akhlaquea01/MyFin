import { describe, it, expect } from 'vitest';
import {
	findNoteTarget,
	mergeNote,
	NOTE_NEAREST_WINDOW_MS
} from '../../src/domain/capture/captureNote';
import type { CaptureInfo, Transaction } from '../../src/domain/entities';

const T0 = 1_791_000_000_000;

function captured(id: string, capture: Partial<CaptureInfo> | null, notes: string | null = null) {
	return {
		id,
		notes,
		capture: capture
			? { channel: 'sms', sender: 'VM-HDFCBK', receivedAt: T0, text: 'x', ...capture }
			: undefined
	} as unknown as Transaction;
}

describe('findNoteTarget', () => {
	it('picks the entry made from that exact message', () => {
		const list = [captured('a', { receivedAt: T0 - 1000 }), captured('b', { receivedAt: T0 })];
		expect(findNoteTarget(T0, list)?.id).toBe('b');
	});

	it('finds an entry the message was folded into', () => {
		const list = [
			captured('a', {
				receivedAt: T0 - 5000,
				alsoSeenAs: [{ channel: 'notification', sender: 'GPay', receivedAt: T0 }]
			})
		];
		expect(findNoteTarget(T0, list)?.id).toBe('a');
	});

	it('falls back to the closest captured entry inside the window', () => {
		const list = [
			captured('far', { receivedAt: T0 - 10 * 60_000 }),
			captured('near', { receivedAt: T0 - 60_000 }),
			captured('manual', null)
		];
		expect(findNoteTarget(T0, list)?.id).toBe('near');
	});

	it('finds nothing outside the window', () => {
		const list = [captured('old', { receivedAt: T0 - NOTE_NEAREST_WINDOW_MS - 1 })];
		expect(findNoteTarget(T0, list)).toBeNull();
	});
});

describe('mergeNote', () => {
	it('sets the note on an entry without one', () => {
		expect(mergeNote(null, '  Milk ')).toBe('Milk');
	});

	it('adds to an existing note without repeating it', () => {
		expect(mergeNote('Groceries', 'milk')).toBe('Groceries · milk');
		expect(mergeNote('Milk and bread', 'milk')).toBe('Milk and bread');
	});
});
