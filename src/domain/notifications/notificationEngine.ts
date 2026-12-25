import type { NotificationCandidate } from './types';
import { addDaysISO as shiftISO, localDateAsUtc, todayLocalISO } from '../shared/dateMath';
import { formatMoney } from '../shared/money';
import type { Account, Liability, RecurringRule } from '../entities';

/** The user's local calendar date `days` from `date`, as "YYYY-MM-DD". */
function addDaysISO(date: Date, days: number): string {
	const d = localDateAsUtc(date);
	d.setUTCDate(d.getUTCDate() + days);
	return d.toISOString().slice(0, 10);
}

export interface DueEventInput {
	id: string;
	expectedDate: string; // ISO date
	status: 'pending' | 'matched' | 'missed';
	categoryName: string;
	/** The rule's own name, and what it pays. Two rules in one category read the same by category
	 *  alone, so an alert names the rule when it has a name and says the amount. */
	label?: string;
	amount?: number;
}

/**
 * Pure — per contracts/notification-engine.md. Returns one candidate for every `pending`
 * event whose `expectedDate` falls on or before `asOfDate + leadDays` (inclusive; no lower
 * bound, since a still-`pending` overdue event is rare once `markMissedPastDue` has run,
 * but should still surface if it somehow occurs).
 */
export function findDueRecurringEvents(
	events: DueEventInput[],
	leadDays: number,
	asOfDate: Date
): NotificationCandidate[] {
	const cutoff = addDaysISO(asOfDate, leadDays);
	return events
		.filter((e) => e.status === 'pending' && e.expectedDate <= cutoff)
		.map((e) => ({
			kind: 'recurring' as const,
			key: `recurring:${e.id}`,
			title: `Upcoming: ${e.label?.trim() || e.categoryName}`,
			body:
				e.amount === undefined
					? `Due ${e.expectedDate}`
					: `Due ${e.expectedDate} · ${formatMoney(Math.abs(e.amount))}`
		}));
}

export interface BudgetThresholdInput {
	budgetId: string;
	periodStart: string; // ISO date
	plannedAmount: number; // integer, smallest currency unit
	actualAmount: number; // integer, smallest currency unit
	categoryName: string;
}

/**
 * Pure — per contracts/notification-engine.md. Returns one candidate for every item with a
 * positive `plannedAmount` whose spend ratio has reached `thresholdPercent`.
 */
export function findCrossedBudgetThresholds(
	items: BudgetThresholdInput[],
	thresholdPercent: number
): NotificationCandidate[] {
	return items
		.filter(
			(i) => i.plannedAmount > 0 && (i.actualAmount / i.plannedAmount) * 100 >= thresholdPercent
		)
		.map((i) => {
			const percentUsed = Math.round((i.actualAmount / i.plannedAmount) * 100);
			return {
				kind: 'budget' as const,
				key: `budget:${i.budgetId}:${i.periodStart}:${thresholdPercent}`,
				title: `${i.categoryName} budget`,
				body: `${percentUsed}% used`
			};
		});
}

/**
 * Pure. One candidate per account whose balance is below its own threshold (zero unless set, as in
 * the cash-flow forecast), once a month while it stays low. A card's balance is what is owed, so it
 * has no low balance.
 */
export function findLowBalances(
	accounts: Pick<
		Account,
		'id' | 'name' | 'type' | 'currentBalance' | 'isArchived' | 'lowBalanceThresholdMinor'
	>[],
	asOfDate: Date
): NotificationCandidate[] {
	const month = todayLocalISO(asOfDate).slice(0, 7);
	return accounts.flatMap((account) => {
		const threshold = account.lowBalanceThresholdMinor ?? 0;
		if (account.isArchived || account.type === 'credit_card') return [];
		if (account.currentBalance >= threshold) return [];
		return {
			kind: 'lowBalance' as const,
			key: `lowBalance:${account.id}:${month}:${threshold}`,
			title: `Low balance: ${account.name}`,
			body: `${formatMoney(account.currentBalance)} left, below ${formatMoney(threshold)}`
		};
	});
}

/** How long after its due day an EMI is still worth raising, for a user who did not open the app. */
const EMI_GRACE_DAYS = 7;
/** A payment this many days before the due date is taken as that month's. */
const EMI_PAID_EARLY_DAYS = 15;

/** The due date in the month `monthOffset` away; day 31 falls on the last day of a short month. */
function dueDateInMonth(today: string, dueDay: number, monthOffset: number): string {
	const [year, month] = today.split('-').map(Number);
	const lastDay = new Date(Date.UTC(year, month + monthOffset, 0)).getUTCDate();
	const due = new Date(Date.UTC(year, month - 1 + monthOffset, Math.min(dueDay, lastDay)));
	return due.toISOString().slice(0, 10);
}

/**
 * Pure. One candidate per debt with an EMI due within `leadDays`, or due in the last few days and not
 * recorded as paid. Skipped when a monthly recurring payment of the same amount and day already
 * reminds of it, and for a card tracked as an account, whose payments are transfers seen only there.
 */
export function findDueEmis(
	liabilities: Pick<
		Liability,
		| 'id'
		| 'name'
		| 'outstandingBalance'
		| 'emiAmount'
		| 'emiDueDay'
		| 'linkedAccountId'
		| 'payments'
		| 'createdAt'
	>[],
	activeRules: Pick<RecurringRule, 'amount' | 'frequency' | 'dayOfPeriod'>[],
	leadDays: number,
	asOfDate: Date
): NotificationCandidate[] {
	const today = todayLocalISO(asOfDate);
	const cutoff = shiftISO(today, leadDays);
	return liabilities.flatMap((liability) => {
		const { emiDueDay, emiAmount } = liability;
		if (!emiDueDay || liability.outstandingBalance <= 0 || liability.linkedAccountId) return [];
		const remindedByRule = activeRules.some(
			(rule) =>
				rule.frequency === 'monthly' &&
				rule.dayOfPeriod === emiDueDay &&
				Math.abs(rule.amount) === emiAmount
		);
		if (remindedByRule) return [];

		// A due date from before the debt was added here was never this app's to remind about.
		const addedOn = todayLocalISO(new Date(liability.createdAt));
		const earliest = shiftISO(today, -EMI_GRACE_DAYS);
		const due = [-1, 0, 1]
			.map((offset) => dueDateInMonth(today, emiDueDay, offset))
			.filter((date) => date <= cutoff && date >= earliest && (date >= today || date >= addedOn))
			.filter(
				(date) => !liability.payments?.some((p) => p.date >= shiftISO(date, -EMI_PAID_EARLY_DAYS))
			);
		return due.map((date) => ({
			kind: 'emiDue' as const,
			key: `emiDue:${liability.id}:${date}`,
			title: `EMI due: ${liability.name}`,
			body: emiAmount
				? `Due ${date} · ${formatMoney(Math.min(emiAmount, liability.outstandingBalance))}`
				: `Due ${date}`
		}));
	});
}
