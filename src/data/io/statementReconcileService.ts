import { TransactionRepository } from '../dexie/transactionRepository';
import { MerchantRepository } from '../dexie/merchantRepository';
import { TransactionEngine } from '../../domain/transactions/transactionEngine';
import { linkedTransactionNotice } from '../../domain/transactions/linkedTransactionNotice';
import { extractRefNo } from '../../domain/capture/captureParser';
import {
	MATCH_WINDOW_DAYS,
	reconcile,
	type LedgerEntry,
	type ReconcileResult
} from '../../domain/reconcile/reconcileEngine';
import { formatMinorUnits } from '../../domain/shared/money';
import type { ISODateString, Transaction } from '../../domain/entities';
import type { ParsedStatement, StatementRow } from '../../domain/reconcile/types';
import { importRows, type ImportResult } from './importService';

function shiftDays(date: ISODateString, days: number): ISODateString {
	const d = new Date(`${date}T00:00:00Z`);
	d.setUTCDate(d.getUTCDate() + days);
	return d.toISOString().slice(0, 10);
}

function minuteOfDayFrom(txnAt: number | null | undefined): number | null {
	if (typeof txnAt !== 'number') return null;
	const d = new Date(txnAt);
	return d.getHours() * 60 + d.getMinutes();
}

function toLedgerEntry(
	tx: Transaction,
	merchantNames: Map<string, string>,
	linkedIds: Set<string>
): LedgerEntry {
	const merchant = tx.merchantId ? merchantNames.get(tx.merchantId) : undefined;
	return {
		id: tx.id,
		accountId: tx.accountId,
		date: tx.date,
		amount: tx.amount,
		label: merchant ?? tx.notes ?? tx.capture?.text.slice(0, 60) ?? '',
		refNo: tx.capture?.refNo ?? extractRefNo(tx.notes ?? ''),
		minuteOfDay: minuteOfDayFrom(tx.capture?.txnAt),
		// Linked to a loan, bill payment or trade: offered as "Open", not a fix that would then be refused.
		locked: tx.type === 'transfer' || tx.transferPairId !== null || linkedIds.has(tx.id)
	};
}

/** Checks `parsed` against what is recorded on `accountId`. */
export async function reconcileStatement(
	key: CryptoKey,
	accountId: string,
	parsed: ParsedStatement
): Promise<ReconcileResult> {
	const rowDates = parsed.rows.map((r) => r.date).sort();
	const first = [parsed.periodStart, rowDates[0]].filter((d): d is string => !!d).sort()[0];
	const last = [parsed.periodEnd, rowDates[rowDates.length - 1]]
		.filter((d): d is string => !!d)
		.sort()
		.reverse()[0];
	if (!first || !last) return { matched: [], missing: [], extra: [] };

	const [all, merchants, linkKinds] = await Promise.all([
		TransactionRepository.search(key, {
			dateFrom: shiftDays(first, -MATCH_WINDOW_DAYS),
			dateTo: shiftDays(last, MATCH_WINDOW_DAYS)
		}),
		MerchantRepository.list(key),
		TransactionRepository.linkKindsByTransaction(key)
	]);
	const merchantNames = new Map(merchants.map((m) => [m.id, m.name]));
	const linkedIds = new Set(linkKinds.keys());
	// Opening-balance corrections are not statement lines, so they are never "extra".
	const usable = all.filter((tx) => tx.source !== 'balance_adjustment');
	const entries = usable
		.filter((tx) => tx.accountId === accountId)
		.map((tx) => toLedgerEntry(tx, merchantNames, linkedIds));
	const otherEntries = usable
		.filter((tx) => tx.accountId !== accountId)
		.map((tx) => toLedgerEntry(tx, merchantNames, linkedIds));

	return reconcile({
		rows: parsed.rows,
		entries,
		otherEntries,
		periodStart: parsed.periodStart,
		periodEnd: parsed.periodEnd
	});
}

/**
 * Records statement rows through the normal import path, so they are categorised, flagged for review
 * and balance-corrected exactly like any other imported row. No accounts are passed: the destination
 * is always `accountId`, never re-routed by a card number in the description.
 */
export function addMissingRows(
	key: CryptoKey,
	accountId: string,
	rows: StatementRow[]
): Promise<ImportResult> {
	return importRows(
		key,
		rows.map((r) => ({
			Date: r.date,
			Description: r.description,
			Amount: formatMinorUnits(r.amount)
		})),
		{
			dateColumn: 'Date',
			amountColumn: 'Amount',
			descriptionColumn: 'Description',
			accountId,
			dateFormat: 'YYYY-MM-DD',
			amountSignConvention: 'negative-is-expense'
		}
	);
}

/** Files an entry under the account the statement shows it on. */
export async function moveEntryToAccount(
	key: CryptoKey,
	entryId: string,
	accountId: string
): Promise<void> {
	const tx = await TransactionRepository.getById(key, entryId);
	if (!tx) throw new Error('This entry no longer exists.');
	// Moving one leg would leave the other account's side of the transfer behind.
	if (tx.type === 'transfer') throw new Error('Part of a transfer: change it from Transactions.');
	const link = await TransactionRepository.getLoanLink(key, entryId);
	if (link) throw new Error(linkedTransactionNotice(link).message);
	await TransactionEngine.editTransaction(key, entryId, { accountId });
}

/** Deletes a duplicate. The engine refuses entries tied to a loan, bill payment or investment trade. */
export async function deleteEntry(key: CryptoKey, entryId: string): Promise<void> {
	const tx = await TransactionRepository.getById(key, entryId);
	// Deleting a transfer leg deletes the other account's leg too; that is not a duplicate clean-up.
	if (tx?.type === 'transfer') throw new Error('Part of a transfer: change it from Transactions.');
	await TransactionEngine.deleteTransaction(key, entryId);
}
