// Lines a parsed statement up against what the ledger holds for the same account.
//
// Every statement row is paired with at most one ledger entry (and the other way round), so a
// payment recorded twice leaves one entry with nothing to pair with, which is exactly how a
// duplicate shows itself: two real ₹50 teas are two statement rows and both pair off.
import type { ISODateString } from '../entities';
import type { StatementRow } from './types';

/** Banks post a day or three after the alert, so an entry this close in date still counts. */
export const MATCH_WINDOW_DAYS = 3;
const CANCEL_WINDOW_DAYS = 31;
const DAY_MS = 24 * 60 * 60 * 1000;

/** A ledger entry reduced to what matching needs. */
export interface LedgerEntry {
	id: string;
	accountId: string;
	date: ISODateString;
	/** Signed minor units; negative = money out. */
	amount: number;
	label: string;
	refNo: string | null;
	/** Minutes after midnight the message says the payment happened, when it says. */
	minuteOfDay: number | null;
	/** One half of a transfer, or tied to a loan or liability: not safe to move or delete here. */
	locked: boolean;
}

export interface MatchedRow {
	rowIndex: number;
	row: StatementRow;
	entry: LedgerEntry;
}

export interface MissingRow {
	rowIndex: number;
	row: StatementRow;
	/** The same amount on another account near that date: probably filed on the wrong account. */
	elsewhere: LedgerEntry | null;
	/** Index of an equal and opposite row also missing (a reversed charge); needs no entry. */
	cancelsWith: number | null;
}

export interface ExtraEntry {
	entry: LedgerEntry;
	/** The matched entry this looks like a second copy of. */
	duplicateOf: LedgerEntry | null;
	/** Close to the statement's edge, so it may simply post on the neighbouring statement. */
	nearEdge: boolean;
}

export interface ReconcileResult {
	matched: MatchedRow[];
	missing: MissingRow[];
	extra: ExtraEntry[];
}

export interface ReconcileInput {
	rows: StatementRow[];
	/** Entries on the account being checked, covering the period plus the match window either side. */
	entries: LedgerEntry[];
	/** Entries on every other account over the same span, to spot a wrong-account filing. */
	otherEntries: LedgerEntry[];
	periodStart: ISODateString | null;
	periodEnd: ISODateString | null;
}

function dayNumber(date: ISODateString): number {
	return Math.round(Date.parse(`${date}T00:00:00Z`) / DAY_MS);
}

export function daysBetween(a: ISODateString, b: ISODateString): number {
	return Math.abs(dayNumber(a) - dayNumber(b));
}

export function minuteOfDay(time: string | null): number | null {
	const m = /^(\d{1,2}):(\d{2})$/.exec(time ?? '');
	return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/** Smaller is a better pairing: a shared reference beats everything, then date, then time of day. */
function score(row: StatementRow, entry: LedgerEntry): number {
	if (row.refNo && entry.refNo === row.refNo) return -1;
	const rowMinutes = minuteOfDay(row.time);
	const timeGap =
		rowMinutes !== null && entry.minuteOfDay !== null
			? Math.abs(rowMinutes - entry.minuteOfDay)
			: 720;
	return daysBetween(row.date, entry.date) * 10_000 + timeGap;
}

export function reconcile(input: ReconcileInput): ReconcileResult {
	const { rows, entries, periodStart, periodEnd } = input;

	const entryOfRow = new Map<number, number>();
	const rowOfEntry = new Map<number, number>();
	// Only equal amounts can pair, so each amount is an independent assignment problem.
	const rowsByAmount = groupIndexes(rows.map((r) => r.amount));
	const entriesByAmount = groupIndexes(entries.map((e) => e.amount));
	for (const [amount, rowIndexes] of rowsByAmount) {
		const entryIndexes = entriesByAmount.get(amount);
		if (!entryIndexes) continue;
		const cost = rowIndexes.map((ri) =>
			entryIndexes.map((ei) => {
				const r = rows[ri];
				const e = entries[ei];
				const sameRef = !!r.refNo && e.refNo === r.refNo;
				if (!sameRef && daysBetween(r.date, e.date) > MATCH_WINDOW_DAYS) return null;
				return score(r, e);
			})
		);
		for (const [i, j] of bestPairing(cost)) {
			entryOfRow.set(rowIndexes[i], entryIndexes[j]);
			rowOfEntry.set(entryIndexes[j], rowIndexes[i]);
		}
	}

	const matched: MatchedRow[] = [...entryOfRow.entries()]
		.sort(([a], [b]) => a - b)
		.map(([rowIndex, entryIndex]) => ({
			rowIndex,
			row: rows[rowIndex],
			entry: entries[entryIndex]
		}));

	const missing: MissingRow[] = [];
	rows.forEach((row, rowIndex) => {
		if (entryOfRow.has(rowIndex)) return;
		const elsewhere =
			input.otherEntries
				.filter(
					(e) => e.amount === row.amount && daysBetween(e.date, row.date) <= MATCH_WINDOW_DAYS
				)
				.sort((a, b) => score(row, a) - score(row, b))[0] ?? null;
		missing.push({ rowIndex, row, elsewhere, cancelsWith: null });
	});
	pairOffsettingRows(missing);
	// A row that cancels out needs no home, so a same-amount hint on another account would only mislead.
	for (const m of missing) if (m.cancelsWith !== null) m.elsewhere = null;

	const inPeriod = (date: ISODateString) =>
		(!periodStart || date >= periodStart) && (!periodEnd || date <= periodEnd);
	const nearEdge = (date: ISODateString) =>
		(!!periodStart && daysBetween(date, periodStart) <= MATCH_WINDOW_DAYS) ||
		(!!periodEnd && daysBetween(date, periodEnd) <= MATCH_WINDOW_DAYS);

	const extra: ExtraEntry[] = [];
	entries.forEach((entry, entryIndex) => {
		if (rowOfEntry.has(entryIndex) || !inPeriod(entry.date)) return;
		const twin =
			matched
				.filter(
					(m) =>
						m.entry.amount === entry.amount &&
						(daysBetween(m.entry.date, entry.date) <= MATCH_WINDOW_DAYS ||
							(!!entry.refNo && m.entry.refNo === entry.refNo))
				)
				.sort(
					(a, b) => daysBetween(a.entry.date, entry.date) - daysBetween(b.entry.date, entry.date)
				)[0]?.entry ?? null;
		extra.push({ entry, duplicateOf: twin, nearEdge: !twin && nearEdge(entry.date) });
	});
	extra.sort((a, b) => b.entry.date.localeCompare(a.entry.date));

	return { matched, missing, extra };
}

function groupIndexes(keys: number[]): Map<number, number[]> {
	const groups = new Map<number, number[]>();
	keys.forEach((k, i) => {
		const list = groups.get(k);
		if (list) list.push(i);
		else groups.set(k, [i]);
	});
	return groups;
}

/** Outweighs any score, so the most pairs win first and only then the closest ones. */
const PAIR_BONUS = 1e9;

/**
 * One-to-one pairing of rows to entries: as many pairs as possible, then the lowest total score.
 * `cost[i][j]` is null where row i cannot pair with entry j. A greedy nearest-first pass can
 * strand a row that only one entry reaches, which would show a real entry as a copy to delete.
 * Hungarian algorithm on the square matrix padded with "unpaired" cells.
 */
export function bestPairing(cost: (number | null)[][]): [number, number][] {
	const rowCount = cost.length;
	const colCount = rowCount ? cost[0].length : 0;
	const n = Math.max(rowCount, colCount);
	if (n === 0) return [];
	const at = (i: number, j: number) => {
		const c = i < rowCount && j < colCount ? cost[i][j] : null;
		return c === null ? 0 : c - PAIR_BONUS;
	};
	// 1-based potentials and assignment, per the standard O(n^3) formulation.
	const u = new Array<number>(n + 1).fill(0);
	const v = new Array<number>(n + 1).fill(0);
	const rowOfCol = new Array<number>(n + 1).fill(0);
	const way = new Array<number>(n + 1).fill(0);
	for (let i = 1; i <= n; i++) {
		rowOfCol[0] = i;
		let j0 = 0;
		const minv = new Array<number>(n + 1).fill(Infinity);
		const used = new Array<boolean>(n + 1).fill(false);
		do {
			used[j0] = true;
			const i0 = rowOfCol[j0];
			let delta = Infinity;
			let j1 = 0;
			for (let j = 1; j <= n; j++) {
				if (used[j]) continue;
				const cur = at(i0 - 1, j - 1) - u[i0] - v[j];
				if (cur < minv[j]) {
					minv[j] = cur;
					way[j] = j0;
				}
				if (minv[j] < delta) {
					delta = minv[j];
					j1 = j;
				}
			}
			for (let j = 0; j <= n; j++) {
				if (used[j]) {
					u[rowOfCol[j]] += delta;
					v[j] -= delta;
				} else {
					minv[j] -= delta;
				}
			}
			j0 = j1;
		} while (rowOfCol[j0] !== 0);
		do {
			const j1 = way[j0];
			rowOfCol[j0] = rowOfCol[j1];
			j0 = j1;
		} while (j0);
	}
	const pairs: [number, number][] = [];
	for (let j = 1; j <= n; j++) {
		const i = rowOfCol[j] - 1;
		if (i < rowCount && j - 1 < colCount && cost[i][j - 1] !== null) pairs.push([i, j - 1]);
	}
	return pairs.sort((a, b) => a[0] - b[0]);
}

/** A charge and its reversal both missing from the ledger cancel out: nothing needs recording. */
function pairOffsettingRows(missing: MissingRow[]): void {
	for (const debit of missing) {
		if (debit.row.amount >= 0 || debit.cancelsWith !== null) continue;
		const credit = missing.find(
			(c) =>
				c.cancelsWith === null &&
				c.row.amount === -debit.row.amount &&
				daysBetween(c.row.date, debit.row.date) <= CANCEL_WINDOW_DAYS
		);
		if (!credit) continue;
		debit.cancelsWith = credit.rowIndex;
		credit.cancelsWith = debit.rowIndex;
	}
}
