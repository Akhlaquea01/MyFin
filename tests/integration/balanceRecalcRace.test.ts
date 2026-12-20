import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { db } from '../../src/data/dexie/db';
import { AccountRepository } from '../../src/data/dexie/accountRepository';
import { TransactionRepository } from '../../src/data/dexie/transactionRepository';
import { UserProfileRepository } from '../../src/data/dexie/userProfileRepository';
import { TransactionEngine } from '../../src/domain/transactions/transactionEngine';
import {
	deriveEncryptionKey,
	hashPin,
	randomSaltBase64
} from '../../src/data/crypto/cryptoService';

// Auto-capture can file a payment while the user saves an entry on the same account. Each save
// recomputes the balance by reading the ledger and writing the sum; a run that read before the
// other save landed must not be the one that writes last.
describe('balance recalculation under concurrent saves', () => {
	let key: CryptoKey;
	let accountId: string;

	beforeEach(async () => {
		await db.delete();
		await db.open();
		const salt = randomSaltBase64();
		key = await deriveEncryptionKey('2121', salt);
		const pinSalt = randomSaltBase64();
		await UserProfileRepository.create({
			pinVerifierHash: await hashPin('2121', pinSalt),
			pinSalt,
			encryptionSalt: salt,
			biometricEnabled: false,
			autoLockTimeoutMs: 300_000,
			storagePersisted: true
		});
		accountId = (
			await AccountRepository.create(key, {
				name: 'Checking',
				type: 'bank',
				openingBalance: 100_000,
				creditLimit: null,
				billingCycleDay: null
			})
		).id;
		await TransactionEngine.recordTransaction(key, {
			accountId,
			date: '2026-10-02',
			amount: -10_000,
			type: 'expense'
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('ends on the balance that includes both saves', async () => {
		const original = TransactionRepository.search;
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		// The first recalculation reads the ledger, then stalls before writing.
		let stalled = false;
		vi.spyOn(TransactionRepository, 'search').mockImplementation(async (...args) => {
			const rows = await original.apply(TransactionRepository, args);
			const isBalanceRead = JSON.stringify(args[1]) === JSON.stringify({ accountId });
			if (isBalanceRead && !stalled) {
				stalled = true;
				await gate;
			}
			return rows;
		});

		const stale = TransactionEngine.recalculateAccountBalance(key, accountId);
		await vi.waitFor(() => expect(stalled).toBe(true));
		const save = TransactionEngine.recordTransaction(key, {
			accountId,
			date: '2026-10-03',
			amount: -5_000,
			type: 'expense'
		});
		await vi.waitFor(async () =>
			expect(await original.call(TransactionRepository, key, { accountId })).toHaveLength(2)
		);
		release();
		await Promise.all([stale, save]);

		expect((await AccountRepository.getById(key, accountId))!.currentBalance).toBe(85_000);
	});

	it('keeps working on an account after a recalculation fails', async () => {
		vi.spyOn(TransactionRepository, 'search').mockRejectedValueOnce(new Error('boom'));
		await expect(TransactionEngine.recalculateAccountBalance(key, accountId)).rejects.toThrow(
			'boom'
		);
		await TransactionEngine.recalculateAccountBalance(key, accountId);
		expect((await AccountRepository.getById(key, accountId))!.currentBalance).toBe(90_000);
	});
});
