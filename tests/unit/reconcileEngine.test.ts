import { describe, it, expect } from 'vitest';
import {
	reconcile,
	type LedgerEntry,
	type ReconcileInput
} from '../../src/domain/reconcile/reconcileEngine';
import type { StatementRow } from '../../src/domain/reconcile/types';

let seq = 0;
const row = (over: Partial<StatementRow>): StatementRow => ({
	date: '2026-11-10',
	time: null,
	description: 'row',
	amount: -10000,
	refNo: null,
	...over
});
const entry = (over: Partial<LedgerEntry>): LedgerEntry => ({
	id: `e${++seq}`,
	accountId: 'card',
	date: '2026-11-10',
	amount: -10000,
	label: '',
	refNo: null,
	minuteOfDay: null,
	locked: false,
	...over
});
const run = (over: Partial<ReconcileInput>) =>
	reconcile({
		rows: [],
		entries: [],
		otherEntries: [],
		periodStart: '2026-11-01',
		periodEnd: '2026-11-30',
		...over
	});

describe('reconcile', () => {
	it('pairs rows with entries of the same amount, tolerating a few days of posting delay', () => {
		const result = run({
			rows: [row({ date: '2026-11-12' })],
			entries: [entry({ date: '2026-11-10' })]
		});
		expect(result.matched).toHaveLength(1);
		expect(result.missing).toEqual([]);
		expect(result.extra).toEqual([]);
	});

	it('reports a row with nothing recorded as missing, and does not pair across the window or amounts', () => {
		const result = run({
			rows: [row({ date: '2026-11-20' }), row({ amount: -5000 })],
			entries: [entry({ date: '2026-11-10' })]
		});
		expect(result.matched).toEqual([]);
		expect(result.missing.map((m) => m.rowIndex)).toEqual([0, 1]);
		expect(result.extra).toHaveLength(1);
	});

	it('treats a payment recorded twice as a duplicate of the one that paired', () => {
		const a = entry({ id: 'first' });
		const b = entry({ id: 'second' });
		const result = run({ rows: [row({})], entries: [a, b] });
		expect(result.matched).toHaveLength(1);
		expect(result.extra).toHaveLength(1);
		const [dup] = result.extra;
		expect(dup.duplicateOf?.id).toBe(result.matched[0].entry.id);
		expect([a.id, b.id]).toContain(dup.entry.id);
	});

	it('keeps two real identical payments as two matches', () => {
		const result = run({
			rows: [row({}), row({})],
			entries: [entry({}), entry({})]
		});
		expect(result.matched).toHaveLength(2);
		expect(result.extra).toEqual([]);
		expect(result.missing).toEqual([]);
	});

	it('pairs every row it can, even when the nearest-date pairing would strand one', () => {
		// Row A (Nov 13) is nearest to entry X (Nov 13), but row B (Nov 10) can only reach X.
		// Pairing A with Y (Nov 16) and B with X matches both, instead of a false "missing" and "copy".
		const x = entry({ date: '2026-11-13' });
		const y = entry({ date: '2026-11-16' });
		const result = run({
			rows: [row({ date: '2026-11-13' }), row({ date: '2026-11-10' })],
			entries: [x, y]
		});
		expect(result.missing).toEqual([]);
		expect(result.extra).toEqual([]);
		expect(result.matched.map((m) => m.entry.id)).toEqual([y.id, x.id]);
	});

	it('prefers the entry that shares the bank reference, even when another is nearer in date', () => {
		const near = entry({ id: 'near', date: '2026-11-10', refNo: '111111111111' });
		const sameRef = entry({ id: 'ref', date: '2026-11-12', refNo: '222222222222' });
		const result = run({
			rows: [row({ date: '2026-11-10', refNo: '222222222222' })],
			entries: [near, sameRef]
		});
		expect(result.matched[0].entry.id).toBe('ref');
	});

	it('uses the time of day to choose between identical amounts on the same day', () => {
		const morning = entry({ id: 'am', minuteOfDay: 9 * 60 });
		const evening = entry({ id: 'pm', minuteOfDay: 20 * 60 });
		const result = run({
			rows: [row({ time: '20:18' }), row({ time: '09:05' })],
			entries: [morning, evening]
		});
		const byRow = Object.fromEntries(result.matched.map((m) => [m.rowIndex, m.entry.id]));
		expect(byRow).toEqual({ 0: 'pm', 1: 'am' });
	});

	it('points at the account a missing row was probably filed under', () => {
		const wrong = entry({ id: 'wrong', accountId: 'bank', date: '2026-11-11' });
		const result = run({ rows: [row({})], otherEntries: [wrong] });
		expect(result.missing[0].elsewhere?.id).toBe('wrong');
	});

	it('lets a charge and its reversal cancel out instead of asking for two entries', () => {
		const result = run({
			rows: [row({ amount: -200, date: '2026-12-02' }), row({ amount: 200, date: '2026-12-02' })]
		});
		expect(result.missing.map((m) => m.cancelsWith)).toEqual([1, 0]);
	});

	it('gives no wrong-account hint for a row that cancels out', () => {
		const coincidence = entry({ accountId: 'bank', amount: 200, date: '2026-12-02' });
		const result = run({
			rows: [row({ amount: -200, date: '2026-12-02' }), row({ amount: 200, date: '2026-12-02' })],
			otherEntries: [coincidence]
		});
		expect(result.missing.map((m) => m.elsewhere)).toEqual([null, null]);
	});

	it('does not list entries outside the statement period, and notes ones at its edge', () => {
		const result = run({
			entries: [
				entry({ date: '2026-10-20' }),
				entry({ date: '2026-11-29', amount: -777 }),
				entry({ date: '2026-11-15', amount: -888 })
			]
		});
		const byAmount = Object.fromEntries(result.extra.map((x) => [x.entry.amount, x.nearEdge]));
		expect(byAmount).toEqual({ [-777]: true, [-888]: false });
	});
});
