import { describe, it, expect } from 'vitest';
import {
	findDueRecurringEvents,
	findCrossedBudgetThresholds,
	findDueEmis,
	findLowBalances
} from '../../src/domain/notifications/notificationEngine';

const asOfDate = new Date(Date.UTC(2026, 5, 1)); // 2026-06-01

describe('findDueRecurringEvents', () => {
	it('includes a pending event due today', () => {
		const candidates = findDueRecurringEvents(
			[{ id: 'e1', expectedDate: '2026-06-01', status: 'pending', categoryName: 'Rent' }],
			1,
			asOfDate
		);
		expect(candidates).toHaveLength(1);
		expect(candidates[0]).toMatchObject({ kind: 'recurring', key: 'recurring:e1' });
	});

	it('includes a pending event due within the lead time window', () => {
		const candidates = findDueRecurringEvents(
			[{ id: 'e1', expectedDate: '2026-06-03', status: 'pending', categoryName: 'Rent' }],
			3,
			asOfDate
		);
		expect(candidates).toHaveLength(1);
	});

	it('excludes a pending event due beyond the lead time window', () => {
		const candidates = findDueRecurringEvents(
			[{ id: 'e1', expectedDate: '2026-06-05', status: 'pending', categoryName: 'Rent' }],
			3,
			asOfDate
		);
		expect(candidates).toHaveLength(0);
	});

	it('excludes matched and missed events regardless of date', () => {
		const candidates = findDueRecurringEvents(
			[
				{ id: 'e1', expectedDate: '2026-06-01', status: 'matched', categoryName: 'Rent' },
				{ id: 'e2', expectedDate: '2026-06-01', status: 'missed', categoryName: 'Rent' }
			],
			5,
			asOfDate
		);
		expect(candidates).toHaveLength(0);
	});

	it('produces a title/body referencing the category and due date', () => {
		const [candidate] = findDueRecurringEvents(
			[{ id: 'e1', expectedDate: '2026-06-02', status: 'pending', categoryName: 'Rent' }],
			1,
			asOfDate
		);
		expect(candidate.title).toContain('Rent');
		expect(candidate.body).toContain('2026-06-02');
	});
});

describe('findCrossedBudgetThresholds', () => {
	it('includes a budget at or above the threshold', () => {
		const candidates = findCrossedBudgetThresholds(
			[
				{
					budgetId: 'b1',
					periodStart: '2026-06-01',
					plannedAmount: 10000,
					actualAmount: 8200,
					categoryName: 'Dining'
				}
			],
			80
		);
		expect(candidates).toHaveLength(1);
		expect(candidates[0]).toMatchObject({
			kind: 'budget',
			key: 'budget:b1:2026-06-01:80'
		});
		expect(candidates[0].body).toContain('82%');
	});

	it('excludes a budget below the threshold', () => {
		const candidates = findCrossedBudgetThresholds(
			[
				{
					budgetId: 'b1',
					periodStart: '2026-06-01',
					plannedAmount: 10000,
					actualAmount: 7999,
					categoryName: 'Dining'
				}
			],
			80
		);
		expect(candidates).toHaveLength(0);
	});

	it('excludes a budget with a zero planned amount regardless of actual spend', () => {
		const candidates = findCrossedBudgetThresholds(
			[
				{
					budgetId: 'b1',
					periodStart: '2026-06-01',
					plannedAmount: 0,
					actualAmount: 5000,
					categoryName: 'Dining'
				}
			],
			80
		);
		expect(candidates).toHaveLength(0);
	});
});

describe('findDueRecurringEvents — local calendar', () => {
	it('measures the lead time from the local date, not the UTC date', () => {
		// 01:00 local on 12 Oct. Ahead of UTC, the UTC date is still 11 Oct, which used to make
		// "due today" look like it was due the day after tomorrow.
		const asOf = new Date(2026, 9, 12, 1, 0);
		const events = [
			{ id: 'a', expectedDate: '2026-10-12', status: 'pending' as const, categoryName: 'Rent' },
			{ id: 'b', expectedDate: '2026-10-13', status: 'pending' as const, categoryName: 'Bills' },
			{ id: 'c', expectedDate: '2026-10-14', status: 'pending' as const, categoryName: 'Gym' }
		];
		const due = findDueRecurringEvents(events, 1, asOf).map((c) => c.key);
		expect(due).toEqual(['recurring:a', 'recurring:b']);
	});
});

describe('findLowBalances', () => {
	const account = {
		id: 'a1',
		name: 'Checking',
		type: 'bank' as const,
		currentBalance: 40_000,
		isArchived: false
	};

	it('compares with the threshold of the account, zero unless set', () => {
		expect(findLowBalances([account], asOfDate)).toEqual([]);
		expect(findLowBalances([{ ...account, currentBalance: 0 }], asOfDate)).toEqual([]);
		expect(findLowBalances([{ ...account, currentBalance: -1 }], asOfDate)).toHaveLength(1);
		expect(
			findLowBalances([{ ...account, lowBalanceThresholdMinor: 50_000 }], asOfDate)
		).toMatchObject([
			{ kind: 'lowBalance', key: 'lowBalance:a1:2026-06:50000', title: 'Low balance: Checking' }
		]);
	});

	it('leaves out cards, whose balance is what is owed, and archived accounts', () => {
		const low = { ...account, currentBalance: -5_000 };
		expect(
			findLowBalances(
				[
					{ ...low, type: 'credit_card' },
					{ ...low, isArchived: true }
				],
				asOfDate
			)
		).toEqual([]);
	});
});

describe('findDueEmis', () => {
	const loan = {
		id: 'l1',
		name: 'Car loan',
		outstandingBalance: 500_000,
		emiAmount: 20_000,
		emiDueDay: 5,
		linkedAccountId: null,
		createdAt: new Date(2026, 0, 1).getTime()
	};
	const at = (month: number, day: number) => new Date(2026, month - 1, day, 12);
	const keys = (
		over: Partial<Parameters<typeof findDueEmis>[0][number]>,
		date: Date,
		rules: Parameters<typeof findDueEmis>[1] = []
	) => findDueEmis([{ ...loan, ...over }], rules, 1, date).map((c) => c.key);

	it('raises an EMI from the lead time until a week after its due day', () => {
		expect(keys({}, at(6, 3))).toEqual([]);
		expect(keys({}, at(6, 4))).toEqual(['emiDue:l1:2026-06-05']);
		expect(keys({}, at(6, 12))).toEqual(['emiDue:l1:2026-06-05']);
		expect(keys({}, at(6, 13))).toEqual([]);
	});

	it('handles short months and the turn of a month', () => {
		expect(keys({ emiDueDay: 31 }, at(2, 27))).toEqual(['emiDue:l1:2026-02-28']);
		expect(keys({ emiDueDay: 1 }, at(6, 30))).toEqual(['emiDue:l1:2026-07-01']);
		expect(keys({ emiDueDay: 30 }, at(5, 2))).toEqual(['emiDue:l1:2026-04-30']);
	});

	it('stops once a payment is recorded, but not for last month’s payment', () => {
		const paid = (date: string) => ({
			payments: [{ id: 'p', amount: 20_000, date, accountId: 'a', transactionId: 't' }]
		});
		expect(keys(paid('2026-06-03'), at(6, 4))).toEqual([]);
		expect(keys(paid('2026-06-07'), at(6, 8))).toEqual([]);
		expect(keys(paid('2026-05-05'), at(6, 4))).toEqual(['emiDue:l1:2026-06-05']);
	});

	it('stays quiet when nothing is owed, no day is set, or another reminder covers it', () => {
		const rule = { amount: -20_000, frequency: 'monthly' as const, dayOfPeriod: 5 };
		expect(keys({ outstandingBalance: 0 }, at(6, 4))).toEqual([]);
		expect(keys({ emiDueDay: null }, at(6, 4))).toEqual([]);
		expect(keys({ linkedAccountId: 'card' }, at(6, 4))).toEqual([]);
		expect(keys({}, at(6, 4), [rule])).toEqual([]);
		expect(keys({}, at(6, 4), [{ ...rule, amount: -100 }])).toHaveLength(1);
	});

	it('does not raise a due date from before the debt was added', () => {
		const createdAt = at(6, 7).getTime();
		expect(keys({ createdAt }, at(6, 8))).toEqual([]);
		expect(keys({ createdAt }, at(7, 4))).toEqual(['emiDue:l1:2026-07-05']);
	});
});
