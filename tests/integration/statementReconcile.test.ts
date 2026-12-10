import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../src/data/dexie/db';
import { AccountRepository } from '../../src/data/dexie/accountRepository';
import { TransactionRepository } from '../../src/data/dexie/transactionRepository';
import { TransactionEngine } from '../../src/domain/transactions/transactionEngine';
import { LiabilityRepository } from '../../src/data/dexie/wealthRepository';
import { recordLiabilityPayment } from '../../src/domain/wealth/wealthEngine';
import {
	addMissingRows,
	deleteEntry,
	moveEntryToAccount,
	reconcileStatement
} from '../../src/data/io/statementReconcileService';
import { deriveEncryptionKey, randomSaltBase64 } from '../../src/data/crypto/cryptoService';
import type { ParsedStatement } from '../../src/domain/reconcile/types';

const statement = (rows: ParsedStatement['rows']): ParsedStatement => ({
	kind: 'sbi-card',
	issuer: 'SBI Card',
	lastDigits: '07',
	periodStart: '2026-11-04',
	periodEnd: '2026-12-03',
	rows,
	declared: null,
	warnings: []
});

describe('statement reconciliation (storage)', () => {
	let key: CryptoKey;
	let cardId: string;
	let bankId: string;

	const record = (accountId: string, date: string, amount: number, notes: string) =>
		TransactionEngine.recordTransaction(key, {
			accountId,
			date,
			amount,
			type: amount < 0 ? 'expense' : 'income',
			notes,
			source: 'manual'
		});

	beforeEach(async () => {
		await db.delete();
		await db.open();
		key = await deriveEncryptionKey('8181', randomSaltBase64());
		const base = { openingBalance: 0, creditLimit: null, billingCycleDay: null };
		cardId = (
			await AccountRepository.create(key, { name: 'SBI Card', type: 'credit_card', ...base })
		).id;
		bankId = (await AccountRepository.create(key, { name: 'HDFC', type: 'bank', ...base })).id;
	});

	const parsed = statement([
		{ date: '2026-11-05', time: null, description: 'UPI-Chai point', amount: -125000, refNo: null },
		{ date: '2026-11-08', time: null, description: 'UPI-Flipkart', amount: -15600, refNo: null },
		{ date: '2026-11-09', time: null, description: 'UPI-Blinkit', amount: -438900, refNo: null }
	]);

	it('finds the missing row, the duplicate and the wrong-account entry', async () => {
		await record(cardId, '2026-11-05', -125000, 'Chai');
		const first = await record(cardId, '2026-11-08', -15600, 'Flipkart');
		const second = await record(cardId, '2026-11-08', -15600, 'Flipkart again');
		const wrong = await record(bankId, '2026-11-09', -438900, 'Blinkit');

		const result = await reconcileStatement(key, cardId, parsed);

		expect(result.matched).toHaveLength(2);
		expect(result.missing).toHaveLength(1);
		expect(result.missing[0].elsewhere?.id).toBe(wrong.id);
		expect(result.extra).toHaveLength(1);
		expect([first.id, second.id]).toContain(result.extra[0].entry.id);
		expect(result.extra[0].duplicateOf).not.toBeNull();
	});

	it('moves the wrong-account entry, after which nothing is missing', async () => {
		await record(cardId, '2026-11-05', -125000, 'Chai');
		await record(cardId, '2026-11-08', -15600, 'Flipkart');
		const wrong = await record(bankId, '2026-11-09', -438900, 'Blinkit');

		await moveEntryToAccount(key, wrong.id, cardId);

		const result = await reconcileStatement(key, cardId, parsed);
		expect(result.missing).toEqual([]);
		expect(result.matched).toHaveLength(3);
		const moved = await TransactionRepository.getById(key, wrong.id);
		expect(moved?.accountId).toBe(cardId);
	});

	it('adds only the chosen missing rows, for review, and the check then comes out clean', async () => {
		await record(cardId, '2026-11-05', -125000, 'Chai');

		const before = await reconcileStatement(key, cardId, parsed);
		const result = await addMissingRows(
			key,
			cardId,
			before.missing.map((m) => m.row)
		);
		expect(result.createdCount).toBe(2);

		const after = await reconcileStatement(key, cardId, parsed);
		expect(after.missing).toEqual([]);
		expect(after.extra).toEqual([]);
		const added = await TransactionRepository.search(key, { accountId: cardId });
		expect(added.filter((t) => t.source === 'file_import').map((t) => t.reviewStatus)).toEqual([
			'unreviewed',
			'unreviewed'
		]);
	});

	it('refuses to move or delete half of a transfer', async () => {
		const [out] = await TransactionEngine.recordTransfer(key, {
			fromAccountId: bankId,
			toAccountId: cardId,
			amount: 100000,
			date: '2026-11-05'
		});
		await expect(moveEntryToAccount(key, out.id, cardId)).rejects.toThrow(/transfer/);
		await expect(deleteEntry(key, out.id)).rejects.toThrow(/transfer/);
		expect(await TransactionRepository.getById(key, out.id)).not.toBeNull();
	});

	it('marks an entry tied to a loan payment as locked, so no Move or Delete is offered', async () => {
		const liability = await LiabilityRepository.create(key, {
			name: 'Home Loan',
			type: 'loan',
			outstandingBalance: 1_000_000,
			emiAmount: 100_000,
			emiDueDay: 5
		});
		await recordLiabilityPayment(key, {
			liabilityId: liability.id,
			amount: 50_000,
			date: '2026-11-05',
			accountId: bankId
		});
		const result = await reconcileStatement(
			key,
			cardId,
			statement([
				{ date: '2026-11-05', time: null, description: 'EMI', amount: -50_000, refNo: null }
			])
		);
		expect(result.missing[0].elsewhere?.locked).toBe(true);
	});

	it('deletes a duplicate and brings the account balance back', async () => {
		await record(cardId, '2026-11-08', -15600, 'Flipkart');
		const dup = await record(cardId, '2026-11-08', -15600, 'Flipkart again');
		await deleteEntry(key, dup.id);
		expect(await TransactionRepository.getById(key, dup.id)).toBeNull();
		expect((await AccountRepository.getById(key, cardId))?.currentBalance).toBe(-15600);
	});
});
