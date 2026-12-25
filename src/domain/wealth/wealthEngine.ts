import { AccountRepository } from '../../data/dexie/accountRepository';
import {
	InvestmentHoldingRepository,
	InvestmentValuationRepository,
	LiabilityRepository,
	NetWorthSnapshotRepository
} from '../../data/dexie/wealthRepository';
import {
	PersonRepository,
	PersonLoanRepository,
	LoanRepaymentRepository
} from '../../data/dexie/personLoanRepository';
import { computePendingBalance } from '../personLoans/loanProgress';
import { TransactionEngine } from '../transactions/transactionEngine';
import { todayLocalISO } from '../shared/dateMath';
import { formatMoney } from '../shared/money';
import type {
	Account,
	InvestmentHolding,
	InvestmentTrade,
	InvestmentType,
	InvestmentValueChange,
	InvestmentValuation,
	Liability,
	LiabilityPayment,
	NetWorthSnapshot
} from '../../domain/entities';

/** FR-003 / spec Assumptions: a commonly-used default, revisitable without a data migration
 *  since it's never persisted — only ever computed at render time. */
export const HIGH_UTILIZATION_THRESHOLD_PERCENT = 90;

export interface CardUtilization {
	used: number;
	available: number | null;
	utilizationPercent: number | null;
	isOverLimit: boolean;
	isHighUtilization: boolean;
}

/**
 * Used/available/utilization for a credit card account (FR-002/FR-003/FR-004). `used` is never
 * negative — a temporarily positive `currentBalance` (overpayment/refund) clamps to 0 used /
 * 100% available rather than displaying a negative amount (spec Edge Cases).
 */
export function computeCardUtilization(account: {
	currentBalance: number;
	creditLimit: number | null;
}): CardUtilization {
	const used = Math.max(0, -account.currentBalance);
	if (account.creditLimit === null || account.creditLimit <= 0) {
		return {
			used,
			available: null,
			utilizationPercent: null,
			isOverLimit: false,
			isHighUtilization: false
		};
	}
	const available = Math.max(0, account.creditLimit - used);
	const utilizationPercent = Math.round((used / account.creditLimit) * 100);
	return {
		used,
		available,
		utilizationPercent,
		isOverLimit: used > account.creditLimit,
		isHighUtilization: utilizationPercent >= HIGH_UTILIZATION_THRESHOLD_PERCENT
	};
}

export type NetWorthItemSource = 'account' | 'liability' | 'investment' | 'personLoan';

export interface NetWorthCategoryItem {
	id: string;
	name: string;
	amount: number;
	source: NetWorthItemSource;
}

export interface NetWorthCategory {
	subtotal: number;
	items: NetWorthCategoryItem[];
}

function emptyCategory(): NetWorthCategory {
	return { subtotal: 0, items: [] };
}

function addItem(category: NetWorthCategory, item: NetWorthCategoryItem): void {
	category.items.push(item);
	category.subtotal += item.amount;
}

export interface NetWorthBreakdown {
	cash: NetWorthCategory;
	creditCardDebt: NetWorthCategory;
	investments: NetWorthCategory;
	loansLent: NetWorthCategory;
	loansBorrowed: NetWorthCategory;
	otherLiabilities: NetWorthCategory;
	totalAssets: number;
	totalLiabilities: number;
	netWorth: number;
}

const CASH_ACCOUNT_TYPES = new Set(['bank', 'cash', 'wallet']);

/**
 * Net worth broken into labeled, drillable categories (FR-005/FR-006, spec 017) that sum exactly
 * to the total (SC-002). A `credit_card` Account's used amount is its own category
 * (`creditCardDebt`), separate from `cash` — previously every account type, including credit
 * cards, was folded into one undifferentiated `cashBalance` figure (research.md §2). A
 * `Liability` of type `credit_card` that has been linked to a transaction-linked Account
 * (`linkedAccountId` set) is excluded here — that Account is the single source of truth for its
 * debt (FR-007/FR-009); an unlinked one still counts independently (FR-010).
 */
export async function computeNetWorth(key: CryptoKey): Promise<NetWorthBreakdown> {
	const [accounts, holdings, liabilities, openLoans, people] = await Promise.all([
		AccountRepository.list(key, false),
		InvestmentHoldingRepository.list(key),
		LiabilityRepository.list(key),
		PersonLoanRepository.listAllOpen(key),
		PersonRepository.list(key)
	]);
	const personNameById = new Map(people.map((p) => [p.id, p.name]));

	const cash = emptyCategory();
	const creditCardDebt = emptyCategory();
	for (const account of accounts) {
		if (CASH_ACCOUNT_TYPES.has(account.type)) {
			addItem(cash, {
				id: account.id,
				name: account.name,
				amount: account.currentBalance,
				source: 'account'
			});
		} else if (account.type === 'credit_card') {
			const { used } = computeCardUtilization(account);
			// A card paid past what it owed (or refunded) holds money in the user's favour. The debt below
			// is clamped at zero, so without this that credit vanished from net worth while the account
			// balances still added it up.
			if (account.currentBalance > 0) {
				addItem(cash, {
					id: account.id,
					name: `${account.name} (credit balance)`,
					amount: account.currentBalance,
					source: 'account'
				});
			}
			addItem(creditCardDebt, {
				id: account.id,
				name: account.name,
				amount: used,
				source: 'account'
			});
		}
	}

	const otherLiabilities = emptyCategory();
	for (const liability of liabilities) {
		if (liability.type === 'credit_card') {
			if (liability.linkedAccountId) continue; // FR-007/FR-009: the linked Account already counted it
			addItem(creditCardDebt, {
				id: liability.id,
				name: liability.name,
				amount: liability.outstandingBalance,
				source: 'liability'
			});
		} else {
			addItem(otherLiabilities, {
				id: liability.id,
				name: liability.name,
				amount: liability.outstandingBalance,
				source: 'liability'
			});
		}
	}

	const investments = emptyCategory();
	for (const holding of holdings) {
		const value = await InvestmentValuationRepository.latestValue(key, holding);
		addItem(investments, {
			id: holding.id,
			name: holding.name,
			amount: value,
			source: 'investment'
		});
	}

	const loansWithBalance = await Promise.all(
		openLoans.map(async (loan) => {
			const repayments = await LoanRepaymentRepository.listForLoan(key, loan.id);
			const pendingBalance = computePendingBalance({
				principalAmount: loan.principalAmount,
				writeOffAmount: loan.writeOffAmount,
				repayments
			});
			return { loan, pendingBalance };
		})
	);
	const loansLent = emptyCategory();
	const loansBorrowed = emptyCategory();
	for (const { loan, pendingBalance } of loansWithBalance) {
		if (pendingBalance <= 0) continue; // computeOpenLoanTotals' own semantics: fully settled loans don't count
		const item: NetWorthCategoryItem = {
			id: loan.id,
			name: personNameById.get(loan.personId) ?? 'Unknown',
			amount: pendingBalance,
			source: 'personLoan'
		};
		addItem(loan.direction === 'lent' ? loansLent : loansBorrowed, item);
	}

	const totalAssets = cash.subtotal + investments.subtotal + loansLent.subtotal;
	const totalLiabilities =
		creditCardDebt.subtotal + loansBorrowed.subtotal + otherLiabilities.subtotal;

	return {
		cash,
		creditCardDebt,
		investments,
		loansLent,
		loansBorrowed,
		otherLiabilities,
		totalAssets,
		totalLiabilities,
		netWorth: totalAssets - totalLiabilities
	};
}

/**
 * Finds credit_card Accounts that likely represent the same real card as a manually-entered
 * Liability, by name/nickname/last-4 matching (FR-008). Heuristic, not a guarantee (spec
 * Assumptions) — a false negative is acceptable, a detection must always be surfaced, never
 * silently auto-merged (plan.md Constraints).
 */
export function findLikelyDuplicateAccounts(
	liability: Pick<Liability, 'name' | 'type'>,
	accounts: Account[]
): Account[] {
	if (liability.type !== 'credit_card') return [];
	const normalizedLiabilityName = liability.name.trim().toLowerCase();
	return accounts.filter((account) => {
		if (account.type !== 'credit_card') return false;
		const normalizedAccountName = account.name.trim().toLowerCase();
		if (
			normalizedLiabilityName.includes(normalizedAccountName) ||
			normalizedAccountName.includes(normalizedLiabilityName)
		) {
			return true;
		}
		if (account.cardNickname) {
			const normalizedNickname = account.cardNickname.trim().toLowerCase();
			if (
				normalizedNickname &&
				(normalizedLiabilityName.includes(normalizedNickname) ||
					normalizedNickname.includes(normalizedLiabilityName))
			) {
				return true;
			}
		}
		if (account.cardLast4 && liability.name.includes(account.cardLast4)) {
			return true;
		}
		return false;
	});
}

/**
 * Merges a manually-entered Liability into an existing transaction-linked credit_card Account
 * (FR-009) — the Liability row is kept (for its own history / the Debt Payoff Planner,
 * research.md §3), only `linkedAccountId` is set so `computeNetWorth` stops double-counting it.
 */
export async function linkLiabilityToAccount(
	key: CryptoKey,
	liabilityId: string,
	accountId: string
): Promise<Liability> {
	const account = await AccountRepository.getById(key, accountId);
	if (!account || account.type !== 'credit_card') {
		throw new Error('Can only link a liability to a credit card account.');
	}
	return LiabilityRepository.update(key, liabilityId, { linkedAccountId: accountId });
}

/**
 * Records a payment toward a liability (a loan EMI, or a card tracked only as a liability) from one
 * of the user's accounts: ONE action that posts the money leaving the account AND brings the
 * balance owed down by the same amount. Until now a liability was a static number — paying an EMI
 * from the bank left the loan's balance untouched, and the only way to keep it right was to delete
 * and re-add the liability by hand.
 *
 * Net worth is unchanged by a payment (cash and debt fall together), which is exactly why both
 * halves have to move in one step. The ledger entry is an ordinary expense — so cash-flow, the
 * forecast and the financial-health score all see the outflow — linked to the payment record so it
 * cannot be edited or deleted on its own and leave the two disagreeing.
 *
 * A card that is already tracked as an account (`linkedAccountId`) is refused: that account is the
 * single source of truth for its debt, and it is paid with "Pay bill" on the Accounts page.
 */
export async function recordLiabilityPayment(
	key: CryptoKey,
	input: {
		liabilityId: string;
		amount: number;
		date: string;
		accountId: string;
		categoryId?: string | null;
	}
): Promise<{ liability: Liability; payment: LiabilityPayment }> {
	if (input.amount <= 0) throw new Error('Payment amount must be greater than zero.');
	const liability = await LiabilityRepository.getById(key, input.liabilityId);
	if (!liability) throw new Error('Liability not found.');
	if (liability.linkedAccountId) {
		throw new Error(
			'This card is tracked as an account, so pay it with "Pay bill" on the Accounts page.'
		);
	}
	if (input.amount > liability.outstandingBalance) {
		throw new Error(
			`That is more than the ${formatMoney(liability.outstandingBalance)} still owed. Enter the amount actually paid, or at most the balance.`
		);
	}
	const account = await AccountRepository.getById(key, input.accountId);
	if (!account) throw new Error('Account not found.');
	if (account.type === 'credit_card') {
		throw new Error('Pay from a bank, cash or wallet account, not from a credit card.');
	}

	const transaction = await TransactionEngine.recordTransaction(
		key,
		{
			accountId: input.accountId,
			date: input.date,
			amount: -input.amount,
			type: 'expense',
			notes: `Payment to ${liability.name}`,
			// Tagged as a debt payment like one marked that way on any other form. The balance is
			// moved just below, so the tag must not move it a second time.
			purpose: { kind: 'debt', targetId: liability.id },
			source: 'manual',
			reviewStatus: 'confirmed'
		},
		input.categoryId ? [{ categoryId: input.categoryId, amount: -input.amount }] : [],
		{ skipPurposeEffects: true }
	);

	const payment: LiabilityPayment = {
		id: crypto.randomUUID(),
		amount: input.amount,
		date: input.date,
		accountId: input.accountId,
		transactionId: transaction.id
	};
	try {
		const updated = await LiabilityRepository.update(key, liability.id, {
			outstandingBalance: liability.outstandingBalance - input.amount,
			payments: [...(liability.payments ?? []), payment]
		});
		return { liability: updated, payment };
	} catch (err) {
		// Never leave money taken out of the account with the debt unchanged.
		await TransactionEngine.deleteTransaction(key, transaction.id).catch(() => undefined);
		throw err;
	}
}

/**
 * Reverses a payment recorded with `recordLiabilityPayment`: the amount is owed again and the
 * ledger entry is deleted, returning the money to the account. The way to correct a payment
 * recorded with the wrong amount, date or account (its ledger entry is deliberately not editable).
 */
export async function undoLiabilityPayment(
	key: CryptoKey,
	liabilityId: string,
	paymentId: string
): Promise<Liability> {
	const liability = await LiabilityRepository.getById(key, liabilityId);
	if (!liability) throw new Error('Liability not found.');
	const payment = liability.payments?.find((p) => p.id === paymentId);
	if (!payment) throw new Error('Payment not found.');

	// The debt first, then the (irreversible) ledger delete — and put the debt back if that fails,
	// so the money and the debt are never left moved by only one half.
	const updated = await LiabilityRepository.update(key, liabilityId, {
		outstandingBalance: liability.outstandingBalance + payment.amount,
		payments: (liability.payments ?? []).filter((p) => p.id !== paymentId)
	});
	try {
		await TransactionEngine.deleteTransaction(key, payment.transactionId);
	} catch (err) {
		await LiabilityRepository.update(key, liabilityId, {
			outstandingBalance: liability.outstandingBalance,
			payments: liability.payments
		}).catch(() => undefined);
		throw err;
	}
	return updated;
}

/** Records that the user confirmed a flagged pair are NOT the same card (FR-010) — the warning
 *  stops reappearing; both continue to count independently (no change to net worth). */
export async function dismissDuplicateWarning(
	key: CryptoKey,
	liabilityId: string
): Promise<Liability> {
	return LiabilityRepository.update(key, liabilityId, { duplicateWarningDismissed: true });
}

function snapshotFigures(breakdown: NetWorthBreakdown) {
	return {
		totalAssets: breakdown.totalAssets,
		totalLiabilities: breakdown.totalLiabilities,
		netWorth: breakdown.netWorth
	};
}

/**
 * Records net worth as the history point for `date` (FR-034's "history over time"). There is one
 * point per day: recording again the same day REFRESHES it rather than adding a second, which is
 * what "Record snapshot" means after the numbers have changed.
 */
export async function recordNetWorthSnapshot(
	key: CryptoKey,
	date: string = todayLocalISO()
): Promise<NetWorthSnapshot> {
	const figures = snapshotFigures(await computeNetWorth(key));
	const existing = await NetWorthSnapshotRepository.findByDate(key, date);
	return existing
		? NetWorthSnapshotRepository.update(key, existing.id, figures)
		: NetWorthSnapshotRepository.create(key, { date, ...figures });
}

/**
 * Makes sure today has a history point, without anyone having to remember to click: the history was
 * only ever as long as the number of times the user thought of recording it. Run when the app is
 * opened and when Net Worth is. It records the day's FIRST look and never overwrites an existing
 * point, so it is cheap to call and cannot undo a snapshot the user took on purpose.
 *
 * Nothing is recorded for a ledger with nothing in it — a fresh install would otherwise start its
 * history with a meaningless zero. Returns the snapshot it created, or null if it did nothing.
 * Pass a `breakdown` already computed for the page to avoid computing it twice.
 */
export async function ensureDailyNetWorthSnapshot(
	key: CryptoKey,
	options: { date?: string; breakdown?: NetWorthBreakdown } = {}
): Promise<NetWorthSnapshot | null> {
	const date = options.date ?? todayLocalISO();
	if (await NetWorthSnapshotRepository.findByDate(key, date)) return null;

	const breakdown = options.breakdown ?? (await computeNetWorth(key));
	const hasAnything = [
		breakdown.cash,
		breakdown.creditCardDebt,
		breakdown.investments,
		breakdown.loansLent,
		breakdown.loansBorrowed,
		breakdown.otherLiabilities
	].some((category) => category.items.length > 0);
	if (!hasAnything) return null;

	return NetWorthSnapshotRepository.create(key, { date, ...snapshotFigures(breakdown) });
}

export async function netWorthHistory(key: CryptoKey): Promise<NetWorthSnapshot[]> {
	return NetWorthSnapshotRepository.list(key);
}

/**
 * What `units` held at `avgPrice` (smallest currency unit per unit) cost. Units may be fractional
 * (0.333 of a fund), so the product is rounded to a whole minor unit — a cost basis is money, and
 * money here is always an integer.
 */
function costBasisFor(units: number, avgPrice: number): number {
	return Math.round(units * avgPrice);
}

type RecordedValueChange = InvestmentValueChange;

/**
 * Moves a holding's RECORDED value along with a change in its units. The recorded value is the
 * whole holding's worth, not a price per unit, so buying or selling units without touching it left
 * it describing a holding that no longer existed: sell everything and the old value kept counting
 * toward net worth; buy more and the portfolio's gain quietly shrank by the amount just spent.
 *
 * `next` maps the latest recorded value to what it should become. Nothing is done for a holding that
 * has no recorded value — it is valued at its cost basis, which follows its units by itself.
 * Returns what changed (for undo), or null if nothing did.
 */
async function adjustRecordedValue(
	key: CryptoKey,
	holdingId: string,
	next: (latestValue: number) => number
): Promise<RecordedValueChange | null> {
	const [latest] = await InvestmentValuationRepository.listForHolding(key, holdingId);
	if (!latest) return null;
	const value = Math.max(0, Math.round(next(latest.value)));
	// The adjustment is dated today, the moment the units changed — unless the latest value is
	// somehow dated later, in which case that is the one that counts and the one to adjust.
	const today = todayLocalISO();
	const date = latest.date > today ? latest.date : today;
	if (latest.date === date) {
		await InvestmentValuationRepository.update(key, latest.id, { value });
		return { id: latest.id, created: false, previousValue: latest.value };
	}
	const created = await InvestmentValuationRepository.create(key, { holdingId, date, value });
	return { id: created.id, created: true, previousValue: latest.value };
}

/** Undoes `adjustRecordedValue`. A value the user has since deleted by hand is simply gone. */
async function revertRecordedValue(key: CryptoKey, change: RecordedValueChange): Promise<void> {
	try {
		if (change.created) await InvestmentValuationRepository.delete(change.id);
		else
			await InvestmentValuationRepository.update(key, change.id, { value: change.previousValue });
	} catch (err) {
		if (!(err instanceof Error && /not found/.test(err.message))) throw err;
	}
}

/** Where and when a trade happened. With an account, the money's movement is posted to the ledger. */
export interface TradeOptions {
	/** The day of the trade; today when omitted. */
	date?: string;
	/** The account the money left (a purchase) or arrived in (a sale). Omit to record the trade on
	 *  the holding only, leaving every account untouched. */
	accountId?: string | null;
}

/** "Bought 5 units of BEL" - the description on the account's side of a trade. */
function tradeNote(kind: 'buy' | 'sell', units: number, holdingName: string): string {
	const count = units.toLocaleString(undefined, { maximumFractionDigits: 4 });
	return `${kind === 'buy' ? 'Bought' : 'Sold'} ${count} ${units === 1 ? 'unit' : 'units'} of ${holdingName}`;
}

/** Money for a trade comes from, or goes to, a bank, cash or wallet account - never a card. */
async function assertTradeAccount(key: CryptoKey, accountId: string): Promise<void> {
	const account = await AccountRepository.getById(key, accountId);
	if (!account) throw new Error('Account not found.');
	if (account.type === 'credit_card') {
		throw new Error('Use a bank, cash or wallet account for this, not a credit card.');
	}
}

/**
 * Posts the account's side of a trade. It is a single-sided transfer, as a person loan's movement
 * is: money moving between the account and an asset the user owns - not spending, not income - so
 * it stays out of budgets and reports while still moving the account's balance. Net worth is
 * unchanged by it (cash down, holding up).
 */
async function postTradeEntry(
	key: CryptoKey,
	input: { accountId: string; date: string; amount: number; note: string }
): Promise<string> {
	const tx = await TransactionEngine.recordTransaction(key, {
		accountId: input.accountId,
		date: input.date,
		amount: input.amount,
		type: 'transfer',
		transferPairId: null,
		notes: input.note,
		source: 'manual',
		reviewStatus: 'confirmed'
	});
	return tx.id;
}

/**
 * Records a purchase of additional units for an existing holding, recalculating the
 * weighted-average price and cost basis (spec 016, FR-017, contracts/wealth-engine.md). A recorded
 * value goes up by what the units cost, so the extra money put in is not reported as a loss.
 *
 * Given an `accountId`, the cost also leaves that account, as ONE action: the ledger entry and the
 * holding change together, and the entry is tied to the trade so it cannot be edited or deleted on
 * its own and leave the two disagreeing. Without one, only the holding changes. Either way the
 * latest trade can be undone - see `undoLatestTrade`.
 */
export async function recordPurchase(
	key: CryptoKey,
	holdingId: string,
	purchase: { units: number; price: number } & TradeOptions
): Promise<InvestmentHolding> {
	if (purchase.units <= 0) throw new Error('Units must be positive.');
	if (purchase.price <= 0) throw new Error('Price must be positive.');

	const holding = await InvestmentHoldingRepository.getById(key, holdingId);
	if (!holding) throw new Error('Holding not found.');
	const accountId = purchase.accountId || null;
	if (accountId) await assertTradeAccount(key, accountId);

	// A holding that only ever had a cost basis has no units to add to: buying on top of it used to
	// replace the money already invested with just this purchase. It has to be given its units first
	// (unless nothing was invested, when there is nothing to lose).
	const tracksUnits = holding.units !== undefined && holding.avgPrice !== undefined;
	if (!tracksUnits && holding.costBasis > 0) {
		throw new Error(
			'This holding has no unit data yet. Edit it and enter the units you hold, then record the purchase.'
		);
	}

	const newUnits = (holding.units ?? 0) + purchase.units;
	const spent = Math.round(purchase.units * purchase.price);
	// The cost basis is the money actually put in, added up exactly. It is not re-derived from the
	// rounded average price (that drifts by up to half a paisa per unit held): the average is the
	// figure worked out from it.
	const newCostBasis = (tracksUnits ? holding.costBasis : 0) + spent;
	const newAvgPrice = Math.round(newCostBasis / newUnits);
	const date = purchase.date ?? todayLocalISO();

	const transactionId = accountId
		? await postTradeEntry(key, {
				accountId,
				date,
				amount: -spent,
				note: tradeNote('buy', purchase.units, holding.name)
			})
		: null;
	let valueChange: RecordedValueChange | null = null;
	try {
		valueChange = await adjustRecordedValue(key, holdingId, (value) => value + spent);
		const trade: InvestmentTrade = {
			id: crypto.randomUUID(),
			kind: 'buy',
			units: purchase.units,
			price: purchase.price,
			amount: spent,
			date,
			accountId,
			transactionId,
			before: { units: holding.units, avgPrice: holding.avgPrice, costBasis: holding.costBasis },
			valueChange
		};
		return await InvestmentHoldingRepository.update(key, holdingId, {
			units: newUnits,
			avgPrice: newAvgPrice,
			costBasis: newCostBasis,
			trades: [...(holding.trades ?? []), trade]
		});
	} catch (err) {
		// Never leave money taken out of the account with the holding unchanged.
		if (valueChange) await revertRecordedValue(key, valueChange);
		if (transactionId) {
			await TransactionEngine.deleteTransaction(key, transactionId).catch(() => undefined);
		}
		throw err;
	}
}

/**
 * Records a sale (decrease) of units for an existing holding. Average price is unchanged;
 * costBasis falls to the remaining share of what was paid (spec 016, FR-019/020,
 * contracts/wealth-engine.md). A recorded value shrinks in proportion to the units that remain -
 * to nothing when they are all sold.
 *
 * Given an `accountId`, the proceeds (units × `price`) arrive in that account in the same action;
 * the price is then required, since the amount has to come from somewhere. See `recordPurchase`.
 */
export async function recordSale(
	key: CryptoKey,
	holdingId: string,
	sale: { units: number; price?: number | null } & TradeOptions
): Promise<InvestmentHolding> {
	if (sale.units <= 0) throw new Error('Units must be positive.');
	const price = sale.price ?? null;
	if (price !== null && price < 0) throw new Error('Price must be positive.');

	const holding = await InvestmentHoldingRepository.getById(key, holdingId);
	if (!holding) throw new Error('Holding not found.');

	const existingUnits = holding.units ?? 0;
	if (sale.units > existingUnits) {
		throw new Error('Cannot sell more units than currently held.');
	}
	const accountId = sale.accountId || null;
	if (accountId) {
		if (price === null || price === 0) {
			throw new Error('Enter the sale price per unit to record the proceeds in an account.');
		}
		await assertTradeAccount(key, accountId);
	}

	const newUnits = existingUnits - sale.units;
	// What is left cost its share of what was paid, taken from the exact cost basis rather than from
	// the rounded average price.
	const newCostBasis =
		existingUnits > 0 ? Math.round((holding.costBasis * newUnits) / existingUnits) : 0;
	const proceeds = price ? Math.round(sale.units * price) : null;
	const date = sale.date ?? todayLocalISO();

	const transactionId =
		accountId && proceeds !== null
			? await postTradeEntry(key, {
					accountId,
					date,
					amount: proceeds,
					note: tradeNote('sell', sale.units, holding.name)
				})
			: null;
	let valueChange: RecordedValueChange | null = null;
	try {
		valueChange = await adjustRecordedValue(key, holdingId, (value) =>
			existingUnits > 0 ? (value * newUnits) / existingUnits : 0
		);
		const trade: InvestmentTrade = {
			id: crypto.randomUUID(),
			kind: 'sell',
			units: sale.units,
			price: price || null,
			amount: proceeds,
			date,
			accountId: transactionId ? accountId : null,
			transactionId,
			before: { units: holding.units, avgPrice: holding.avgPrice, costBasis: holding.costBasis },
			valueChange
		};
		return await InvestmentHoldingRepository.update(key, holdingId, {
			units: newUnits,
			costBasis: newCostBasis,
			trades: [...(holding.trades ?? []), trade]
		});
	} catch (err) {
		if (valueChange) await revertRecordedValue(key, valueChange);
		if (transactionId) {
			await TransactionEngine.deleteTransaction(key, transactionId).catch(() => undefined);
		}
		throw err;
	}
}

/**
 * Reverses the MOST RECENT trade on a holding: its units, average price and cost basis go back to
 * what they were, the value it adjusted is put back, and the account entry it posted (if any) is
 * deleted, returning the money. The way to correct a trade recorded with the wrong units, price,
 * date or account (its ledger entry is deliberately not editable on its own).
 *
 * Only the latest can be undone: each trade's "before" assumes every trade after it still stands.
 */
export async function undoLatestTrade(
	key: CryptoKey,
	holdingId: string,
	tradeId: string
): Promise<InvestmentHolding> {
	const holding = await InvestmentHoldingRepository.getById(key, holdingId);
	if (!holding) throw new Error('Holding not found.');
	const trades = holding.trades ?? [];
	const trade = trades.find((t) => t.id === tradeId);
	if (!trade) throw new Error('Trade not found.');
	if (trades[trades.length - 1].id !== tradeId) {
		throw new Error('Only the most recent trade can be undone. Undo the later ones first.');
	}

	// The holding first, then the (irreversible) ledger delete - and put the holding back if that
	// fails, so the money and the holding are never left moved by only one half.
	const reverted = await InvestmentHoldingRepository.update(key, holdingId, {
		units: trade.before.units,
		avgPrice: trade.before.avgPrice,
		costBasis: trade.before.costBasis,
		trades: trades.slice(0, -1)
	});
	if (trade.transactionId) {
		try {
			await TransactionEngine.deleteTransaction(key, trade.transactionId);
		} catch (err) {
			await InvestmentHoldingRepository.update(key, holdingId, {
				units: holding.units,
				avgPrice: holding.avgPrice,
				costBasis: holding.costBasis,
				trades
			}).catch(() => undefined);
			throw err;
		}
	}
	if (trade.valueChange) await revertRecordedValue(key, trade.valueChange);
	return reverted;
}

/** What can be corrected on a holding. A holding tracked in units is corrected through its units and
 *  average price (the cost basis follows); a legacy one that only ever had a cost basis, through that -
 *  and, given its `units` too, it starts being tracked in units (the average price is worked out from
 *  the cost basis, which stays exactly as entered). */
export type HoldingEdit = { name: string; type: InvestmentType } & (
	{ units: number; avgPrice: number } | { costBasis: number; units?: number }
);

/**
 * Corrects a holding's details as entered — a misspelled name, the wrong type, a units or price typo.
 * It is not how a purchase or sale is recorded (those weight the average price / reduce the units
 * and keep the history coherent); it overwrites the numbers outright. Doing so clears the list of
 * trades that could be undone - their "before" figures no longer describe the holding. (The ledger
 * entries they posted stay, but are then ordinary entries, no longer tied to a trade.)
 */
export async function editHolding(
	key: CryptoKey,
	holdingId: string,
	edit: HoldingEdit
): Promise<InvestmentHolding> {
	const name = edit.name.trim();
	if (!name) throw new Error('Name is required.');
	const holding = await InvestmentHoldingRepository.getById(key, holdingId);
	if (!holding) throw new Error('Holding not found.');

	if ('avgPrice' in edit) {
		if (!Number.isFinite(edit.units) || edit.units < 0)
			throw new Error('Units cannot be negative.');
		if (!Number.isInteger(edit.avgPrice) || edit.avgPrice < 0) {
			throw new Error('The average price cannot be negative.');
		}
		const numbersChanged = edit.units !== holding.units || edit.avgPrice !== holding.avgPrice;
		return InvestmentHoldingRepository.update(key, holdingId, {
			name,
			type: edit.type,
			units: edit.units,
			avgPrice: edit.avgPrice,
			// Saving a rename must not replace an exact cost basis with units x the rounded average.
			costBasis: numbersChanged ? costBasisFor(edit.units, edit.avgPrice) : holding.costBasis,
			...(numbersChanged ? { trades: [] } : {})
		});
	}
	if (!Number.isInteger(edit.costBasis) || edit.costBasis < 0) {
		throw new Error('The cost basis cannot be negative.');
	}
	if (edit.units !== undefined) {
		if (!Number.isFinite(edit.units) || edit.units <= 0) {
			throw new Error('Enter how many units are held, more than zero, or leave it blank.');
		}
		return InvestmentHoldingRepository.update(key, holdingId, {
			name,
			type: edit.type,
			units: edit.units,
			avgPrice: Math.round(edit.costBasis / edit.units),
			costBasis: edit.costBasis,
			// Any earlier trade's "before" figures described a holding without units.
			trades: []
		});
	}
	return InvestmentHoldingRepository.update(key, holdingId, {
		name,
		type: edit.type,
		costBasis: edit.costBasis,
		...(edit.costBasis !== holding.costBasis ? { trades: [] } : {})
	});
}

/**
 * Records what a holding is worth on `date`. One value per holding per day: entering it again the
 * same day REPLACES that day's value rather than adding a second one — which is how a mistyped value
 * is corrected, and what keeps "the latest value" unambiguous.
 */
export async function recordValuation(
	key: CryptoKey,
	holdingId: string,
	input: { date: string; value: number }
): Promise<InvestmentValuation> {
	if (!Number.isInteger(input.value) || input.value < 0) {
		throw new Error('The value cannot be negative.');
	}
	const holding = await InvestmentHoldingRepository.getById(key, holdingId);
	if (!holding) throw new Error('Holding not found.');

	const [sameDay, ...extras] = (
		await InvestmentValuationRepository.listForHolding(key, holdingId)
	).filter((valuation) => valuation.date === input.date);
	if (!sameDay) {
		return InvestmentValuationRepository.create(key, {
			holdingId,
			date: input.date,
			value: input.value
		});
	}
	// Older data may already hold several for the day; fold them into the one that counts.
	for (const extra of extras) await InvestmentValuationRepository.delete(extra.id);
	return InvestmentValuationRepository.update(key, sameDay.id, { value: input.value });
}

/**
 * What a sale made or lost: its proceeds less the share of the cost basis the sold units carried,
 * worked out as `recordSale` does. Null for a purchase, and for a sale recorded without a price.
 */
export function realizedGain(
	trade: Pick<InvestmentTrade, 'kind' | 'units' | 'amount' | 'before'>
): number | null {
	if (trade.kind !== 'sell' || trade.amount === null) return null;
	const { units = 0, costBasis } = trade.before;
	const remainingCost = units > 0 ? Math.round((costBasis * (units - trade.units)) / units) : 0;
	return trade.amount - (costBasis - remainingCost);
}

/** Realized gain over every priced sale of `holdings`; null when there has been none. */
export function totalRealizedGain(holdings: Pick<InvestmentHolding, 'trades'>[]): number | null {
	const gains = holdings
		.flatMap((holding) => holding.trades ?? [])
		.map(realizedGain)
		.filter((gain): gain is number => gain !== null);
	return gains.length > 0 ? gains.reduce((sum, gain) => sum + gain, 0) : null;
}

export interface PortfolioTypeSummary {
	currentValue: number;
	invested: number;
	gainLoss: number;
	gainLossPercent: number | null;
	hasEstimatedValue: boolean;
}

export interface PortfolioSummary {
	totalCurrentValue: number;
	totalInvested: number;
	totalGainLoss: number;
	totalGainLossPercent: number | null;
	byType: Partial<Record<InvestmentType, PortfolioTypeSummary>>;
}

/** Rounds to 2 decimal places without binary-float drift for a percentage display value —
 *  never used for a stored/persisted monetary amount (Constitution Principle VI still applies
 *  only to those). */
function gainLossPercent(gainLoss: number, invested: number): number | null {
	if (invested === 0) return null;
	return Math.round((gainLoss / invested) * 10000) / 100;
}

/**
 * Portfolio-level aggregate (FR-016/FR-017) computed purely over holdings and valuations the
 * caller already fetched (e.g. `InvestmentsPage`'s existing per-holding `latestValueWithSource`
 * calls) — no repository access of its own, per contracts/wealth-engine.md.
 */
export function computePortfolioSummary(
	holdings: Pick<InvestmentHolding, 'id' | 'name' | 'type' | 'costBasis'>[],
	values: Map<string, { value: number; isEstimate: boolean }>
): PortfolioSummary {
	let totalCurrentValue = 0;
	let totalInvested = 0;
	const byType: Partial<
		Record<InvestmentType, { currentValue: number; invested: number; hasEstimatedValue: boolean }>
	> = {};

	for (const holding of holdings) {
		const { value, isEstimate } = values.get(holding.id) ?? { value: 0, isEstimate: false };
		totalCurrentValue += value;
		totalInvested += holding.costBasis;

		const bucket = (byType[holding.type] ??= {
			currentValue: 0,
			invested: 0,
			hasEstimatedValue: false
		});
		bucket.currentValue += value;
		bucket.invested += holding.costBasis;
		bucket.hasEstimatedValue = bucket.hasEstimatedValue || isEstimate;
	}

	const byTypeSummary: Partial<Record<InvestmentType, PortfolioTypeSummary>> = {};
	for (const [type, bucket] of Object.entries(byType) as [
		InvestmentType,
		(typeof byType)[InvestmentType]
	][]) {
		if (!bucket) continue;
		const gainLoss = bucket.currentValue - bucket.invested;
		byTypeSummary[type] = {
			currentValue: bucket.currentValue,
			invested: bucket.invested,
			gainLoss,
			gainLossPercent: gainLossPercent(gainLoss, bucket.invested),
			hasEstimatedValue: bucket.hasEstimatedValue
		};
	}

	const totalGainLoss = totalCurrentValue - totalInvested;
	return {
		totalCurrentValue,
		totalInvested,
		totalGainLoss,
		totalGainLossPercent: gainLossPercent(totalGainLoss, totalInvested),
		byType: byTypeSummary
	};
}
