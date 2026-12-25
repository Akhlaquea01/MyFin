import { describe, it, expect } from 'vitest';
import { db } from '../../src/data/dexie/db';
import { AccountRepository } from '../../src/data/dexie/accountRepository';
import { TransactionRepository } from '../../src/data/dexie/transactionRepository';
import { UserProfileRepository } from '../../src/data/dexie/userProfileRepository';
import {
	InvestmentHoldingRepository,
	InvestmentValuationRepository,
	LiabilityRepository
} from '../../src/data/dexie/wealthRepository';
import {
	GoalContributionRepository,
	SavingsGoalRepository
} from '../../src/data/dexie/savingsGoalRepository';
import { TransactionEngine } from '../../src/domain/transactions/transactionEngine';
import {
	recordLiabilityPayment,
	recordPurchase,
	recordSale,
	undoLatestTrade,
	undoLiabilityPayment
} from '../../src/domain/wealth/wealthEngine';
import { buildDataTemplate, importDataTemplate } from '../../src/data/io/templateService';
import type { DataTemplate } from '../../src/data/io/templateTypes';
import {
	deriveEncryptionKey,
	hashPin,
	randomSaltBase64
} from '../../src/data/crypto/cryptoService';

// Balances and units in the file already include every payment and trade, so the import must restore
// the links and nothing else.
describe('data template round trip: debt, goal and trade links', () => {
	let key: CryptoKey;

	async function freshInstall(pin: string): Promise<CryptoKey> {
		await db.delete();
		await db.open();
		const salt = randomSaltBase64();
		const pinSalt = randomSaltBase64();
		await UserProfileRepository.create({
			pinVerifierHash: await hashPin(pin, pinSalt),
			pinSalt,
			encryptionSalt: salt,
			biometricEnabled: false,
			autoLockTimeoutMs: 300_000,
			storagePersisted: true
		});
		return deriveEncryptionKey(pin, salt);
	}

	const spend = (
		accountId: string,
		amount: number,
		notes: string,
		purpose: { kind: 'debt' | 'savings'; targetId: string },
		reviewStatus: 'confirmed' | 'unreviewed' = 'confirmed'
	) =>
		TransactionEngine.recordTransaction(key, {
			accountId,
			date: '2026-03-10',
			amount: -amount,
			type: 'expense',
			notes,
			reviewStatus,
			purpose
		});

	async function seed(): Promise<DataTemplate> {
		key = await freshInstall('2020');
		const bank = await AccountRepository.create(key, {
			name: 'Bank',
			type: 'bank',
			openingBalance: 1_000_000,
			creditLimit: null,
			billingCycleDay: null
		});
		const loan = await LiabilityRepository.create(key, {
			name: 'Car loan',
			type: 'loan',
			outstandingBalance: 500_000,
			emiAmount: 20_000,
			emiDueDay: 5
		});
		const goal = await SavingsGoalRepository.create(key, {
			name: 'Trip',
			targetAmount: 100_000,
			targetDate: null
		});
		await recordLiabilityPayment(key, {
			liabilityId: loan.id,
			amount: 20_000,
			date: '2026-03-05',
			accountId: bank.id
		});
		await spend(bank.id, 30_000, 'EMI', { kind: 'debt', targetId: loan.id });
		// The same amount on the same day: flagged as a possible repeat, yet both are real.
		await spend(bank.id, 5_000, 'Saved', { kind: 'savings', targetId: goal.id });
		await spend(bank.id, 5_000, 'Saved again', { kind: 'savings', targetId: goal.id });
		await spend(bank.id, 7_000, 'To review', { kind: 'debt', targetId: loan.id }, 'unreviewed');
		await GoalContributionRepository.create(key, {
			goalId: goal.id,
			amount: 1_000,
			date: '2026-03-01'
		});
		const fund = await InvestmentHoldingRepository.create(key, {
			name: 'Index fund',
			type: 'mutual_fund',
			costBasis: 0
		});
		await InvestmentValuationRepository.create(key, {
			holdingId: fund.id,
			date: '2026-01-01',
			value: 0
		});
		const trade = { accountId: bank.id, date: '2026-03-06' };
		await recordPurchase(key, fund.id, { units: 10, price: 1_000, ...trade });
		await recordSale(key, fund.id, { units: 4, price: 1_500, ...trade });
		return buildDataTemplate(key);
	}

	const state = async () => {
		const [bank] = await AccountRepository.list(key);
		const [loan] = await LiabilityRepository.list(key);
		const [fund] = await InvestmentHoldingRepository.list(key);
		const contributions = await GoalContributionRepository.list(key);
		return {
			bank: bank.currentBalance,
			owed: loan.outstandingBalance,
			payments: loan.payments?.length ?? 0,
			saved: contributions.reduce((sum, c) => sum + c.amount, 0),
			contributions: contributions.length,
			units: fund.units,
			costBasis: fund.costBasis,
			value: await InvestmentValuationRepository.latestValue(key, fund),
			trades: fund.trades?.length ?? 0
		};
	};
	const entry = async (notes: string) =>
		(await TransactionRepository.search(key)).find((t) => t.notes === notes)!;

	it('restores every link, and applies nothing a second time', async () => {
		const template = await seed();
		const before = await state();
		expect(before).toMatchObject({ owed: 450_000, payments: 2, saved: 11_000, trades: 2 });

		key = await freshInstall('3030');
		await importDataTemplate(key, template);

		expect(await state()).toEqual(before);
		const [loan] = await LiabilityRepository.list(key);
		const [goal] = await SavingsGoalRepository.list(key);
		const [fund] = await InvestmentHoldingRepository.list(key);
		for (const payment of loan.payments!) {
			expect(await TransactionRepository.getLoanLink(key, payment.transactionId)).toEqual({
				kind: 'liability-payment',
				liabilityId: loan.id
			});
		}
		for (const trade of fund.trades!) {
			expect(await TransactionRepository.getLoanLink(key, trade.transactionId!)).toEqual({
				kind: 'investment-trade',
				holdingId: fund.id
			});
		}
		expect((await entry('EMI')).purpose).toEqual({ kind: 'debt', targetId: loan.id });
		expect((await entry('Saved')).purpose).toEqual({ kind: 'savings', targetId: goal.id });
		expect((await entry('Saved again')).purpose).toEqual({ kind: 'savings', targetId: goal.id });
	});

	it('leaves payments, contributions and trades that can still be corrected', async () => {
		const template = await seed();
		key = await freshInstall('3030');
		await importDataTemplate(key, template);

		const [loan] = await LiabilityRepository.list(key);
		const emi = await entry('EMI');
		await TransactionEngine.editTransaction(key, emi.id, { amount: -25_000 }, [
			{ categoryId: '__uncategorized__', amount: -25_000 }
		]);
		expect(await state()).toMatchObject({ owed: 455_000, payments: 2 });

		const direct = (await LiabilityRepository.getById(key, loan.id))!.payments!.find(
			(p) => p.transactionId !== emi.id
		)!;
		await undoLiabilityPayment(key, loan.id, direct.id);
		expect(await state()).toMatchObject({ owed: 475_000, payments: 1 });

		await TransactionEngine.confirmTransaction(key, (await entry('To review')).id);
		expect(await state()).toMatchObject({ owed: 468_000, payments: 2 });

		await TransactionEngine.deleteTransaction(key, (await entry('Saved')).id);
		expect(await state()).toMatchObject({ saved: 6_000, contributions: 2 });

		const [fund] = await InvestmentHoldingRepository.list(key);
		await undoLatestTrade(key, fund.id, fund.trades![1].id);
		expect(await state()).toMatchObject({ units: 10, costBasis: 10_000, value: 10_000 });
		await undoLatestTrade(key, fund.id, fund.trades![0].id);
		expect(await state()).toMatchObject({ costBasis: 0, value: 0, trades: 0 });
	});

	it('importing the same file again links nothing to the flagged copies', async () => {
		const template = await seed();
		const before = await state();
		await importDataTemplate(key, template);

		const { bank: _bank, ...after } = await state();
		const { bank: _bankBefore, ...expected } = before;
		expect(after).toEqual(expected);
		const [loan] = await LiabilityRepository.list(key);
		const copies = (await TransactionRepository.search(key)).filter(
			(t) => t.notes === 'EMI' && t.reviewStatus === 'unreviewed'
		);
		expect(copies).toHaveLength(1);
		expect(copies[0].purpose).toEqual({ kind: 'debt', targetId: null });
		await TransactionEngine.deleteTransaction(key, copies[0].id);
		expect((await LiabilityRepository.getById(key, loan.id))!.outstandingBalance).toBe(450_000);
	});

	it('does not link a payment or trade whose entry is missing or has another amount', async () => {
		const template = await seed();
		const { liabilities, transactions, investmentHoldings } = template.entities;
		liabilities[0].payments![0].amount += 1;
		const sale = investmentHoldings[0].trades![1];
		template.entities.transactions = transactions.filter((t) => t.id !== sale.transactionId);

		key = await freshInstall('3030');
		const result = await importDataTemplate(key, template);

		expect(await state()).toMatchObject({ owed: 450_000, payments: 1, units: 6, trades: 0 });
		expect(result.perEntity.liabilityPayments.skipped).toBe(1);
		expect(result.perEntity.investmentTrades.skipped).toBe(2);
	});
});
