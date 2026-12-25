import type {
	DataTemplate,
	ParseTemplateResult,
	TemplateImportResult,
	EntityImportStats,
	SkippedReason
} from './templateTypes';
import { AccountRepository } from '../dexie/accountRepository';
import { CategoryRepository } from '../dexie/categoryRepository';
import { MerchantRepository, MerchantAliasRepository } from '../dexie/merchantRepository';
import { TagRepository, TransactionTagRepository } from '../dexie/tagRepository';
import {
	InvestmentHoldingRepository,
	InvestmentValuationRepository,
	LiabilityRepository,
	NetWorthSnapshotRepository
} from '../dexie/wealthRepository';
import { SavingsGoalRepository, GoalContributionRepository } from '../dexie/savingsGoalRepository';
import { BudgetRepository, BudgetItemRepository } from '../dexie/budgetRepository';
import { ensureBudgetItemForPeriod } from '../../domain/budgets/budgetEngine';
import type {
	InvestmentTrade,
	InvestmentType,
	LiabilityPayment,
	Transaction,
	TransactionPurpose
} from '../../domain/entities';
import { RecurringRepository, ExpectedEventRepository } from '../dexie/recurringRepository';
import { CategorizationRuleRepository, isKeywordRule } from '../dexie/categorizationRuleRepository';
import { normalizeMatchText } from '../../domain/categorization/keywordMatching';
import { MerchantCategorySignalRepository } from '../dexie/merchantCategorySignalRepository';
import { NotificationPreferenceRepository } from '../dexie/notificationRepository';
import { DebtPlannerPreferenceRepository } from '../dexie/debtPlannerPreferenceRepository';
import {
	TransactionRepository,
	TransactionSplitRepository,
	UNCATEGORIZED_CATEGORY_ID
} from '../dexie/transactionRepository';
import { AttachmentRepository } from '../dexie/attachmentRepository';
import {
	PersonRepository,
	PersonLoanRepository,
	LoanRepaymentRepository
} from '../dexie/personLoanRepository';
import { SavedFilterViewRepository } from '../dexie/savedFilterViewRepository';
import { restoreSnapshot, snapshotDatabase } from '../dexie/snapshot';
import { TransactionEngine } from '../../domain/transactions/transactionEngine';
import { isValidIsoDate, todayLocalISO } from '../../domain/shared/dateMath';
import { duplicateKey, findDuplicateId } from './importService';

export const CURRENT_TEMPLATE_VERSION = 1;

/** Case/spacing-insensitive synonyms for legacy free-text investment `type` values, mapped to
 *  the fixed `InvestmentType` dropdown (spec 016, FR-018, contracts/wealth-engine.md). */
const INVESTMENT_TYPE_SYNONYMS: Record<string, InvestmentType> = {
	stock: 'stock',
	stocks: 'stock',
	equity: 'stock',
	equities: 'stock',
	share: 'stock',
	shares: 'stock',
	mf: 'mutual_fund',
	mutualfund: 'mutual_fund',
	mutualfunds: 'mutual_fund',
	etf: 'etf',
	bond: 'bond',
	bonds: 'bond',
	fd: 'fixed_deposit',
	fixeddeposit: 'fixed_deposit',
	fixeddeposits: 'fixed_deposit',
	crypto: 'crypto',
	cryptocurrency: 'crypto',
	bitcoin: 'crypto'
};

/** Maps a legacy/imported free-text investment type to the closest fixed `InvestmentType`
 *  member, defaulting to `'other'` for anything unmatched (FR-018). Pure. */
export function mapLegacyInvestmentType(raw: string): InvestmentType {
	const normalized = raw
		.trim()
		.toLowerCase()
		.replace(/[\s_-]/g, '');
	if (normalized in INVESTMENT_TYPE_SYNONYMS) return INVESTMENT_TYPE_SYNONYMS[normalized];
	for (const [needle, type] of Object.entries(INVESTMENT_TYPE_SYNONYMS)) {
		if (normalized.includes(needle)) return type;
	}
	return 'other';
}

/**
 * Parses raw JSON string into a validated DataTemplate object.
 * Returns an error object with a human-readable message if the file is invalid (FR-009).
 * Unknown extra fields are ignored for forward-compatibility.
 */
export function parseDataTemplate(raw: string): ParseTemplateResult {
	let data: unknown;
	try {
		data = JSON.parse(raw);
	} catch {
		return { ok: false, message: 'Invalid JSON file: file could not be parsed.' };
	}

	if (!data || typeof data !== 'object' || Array.isArray(data)) {
		return { ok: false, message: 'Invalid template format: root must be a JSON object.' };
	}

	const record = data as Record<string, unknown>;

	if (record.container !== 'myfin-data-template') {
		return {
			ok: false,
			message: 'Invalid template file: missing or incorrect "myfin-data-template" container header.'
		};
	}

	if (typeof record.templateVersion !== 'number' || record.templateVersion < 1) {
		return {
			ok: false,
			message: 'Unsupported template version: "templateVersion" must be a positive integer.'
		};
	}

	if (!record.entities || typeof record.entities !== 'object' || Array.isArray(record.entities)) {
		return {
			ok: false,
			message: 'Invalid template format: missing "entities" collection.'
		};
	}

	return {
		ok: true,
		template: data as DataTemplate
	};
}

/**
 * Builds an unencrypted, complete DataTemplate from current database records.
 * NEVER includes user security credentials (UserProfile, PIN, salts, biometric enrollments).
 */
export async function buildDataTemplate(key: CryptoKey): Promise<DataTemplate> {
	const [
		accounts,
		categories,
		merchants,
		merchantAliases,
		tags,
		investmentHoldings,
		investmentValuations,
		liabilities,
		netWorthSnapshots,
		savingsGoals,
		goalContributions,
		budgets,
		budgetItems,
		recurringRules,
		expectedEvents,
		categorizationRulesWithStatus,
		merchantCategorySignals,
		notificationPreference,
		debtPlannerPreference,
		transactions,
		transactionSplits,
		transactionTags,
		attachments,
		people,
		personLoans,
		loanRepayments,
		savedFilterViews
	] = await Promise.all([
		AccountRepository.list(key),
		CategoryRepository.list(key),
		MerchantRepository.list(key),
		MerchantAliasRepository.list(key),
		TagRepository.list(key),
		InvestmentHoldingRepository.list(key),
		InvestmentValuationRepository.list(key),
		LiabilityRepository.list(key),
		NetWorthSnapshotRepository.list(key),
		SavingsGoalRepository.list(key),
		GoalContributionRepository.list(key),
		BudgetRepository.list(key),
		BudgetItemRepository.list(key),
		RecurringRepository.list(key),
		ExpectedEventRepository.listAll(key),
		CategorizationRuleRepository.list(key),
		MerchantCategorySignalRepository.listAll(key),
		NotificationPreferenceRepository.get(key),
		DebtPlannerPreferenceRepository.get(key),
		TransactionRepository.search(key),
		TransactionSplitRepository.listAll(key),
		TransactionTagRepository.list(),
		AttachmentRepository.list(key),
		PersonRepository.list(key),
		PersonLoanRepository.listAllOpen(key),
		LoanRepaymentRepository.listAll(key),
		SavedFilterViewRepository.list(key)
	]);

	const categorizationRules = categorizationRulesWithStatus.map((rule) => {
		const { isInvalid, ...cleanRule } = rule;
		return cleanRule;
	});

	return {
		container: 'myfin-data-template',
		templateVersion: CURRENT_TEMPLATE_VERSION,
		exportedAt: new Date().toISOString(),
		entities: {
			accounts,
			categories,
			merchants,
			merchantAliases,
			tags,
			investmentHoldings,
			investmentValuations,
			liabilities,
			netWorthSnapshots,
			savingsGoals,
			goalContributions,
			budgets,
			budgetItems,
			recurringRules,
			expectedEvents,
			categorizationRules,
			merchantCategorySignals,
			notificationPreference,
			debtPlannerPreference,
			transactions,
			transactionSplits,
			transactionTags,
			attachments,
			people,
			personLoans,
			loanRepayments,
			savedFilterViews
		}
	};
}

/**
 * Serializes a DataTemplate into an application/json Blob with formatted indentation.
 */
export function exportDataTemplateToJsonBlob(template: DataTemplate): Blob {
	const json = JSON.stringify(template, null, 2);
	return new Blob([json], { type: 'application/json' });
}

/**
 * Imports a DataTemplate into the database in dependency order, additively and non-destructively.
 * - Structural records matching existing items are skipped (skip-if-exists, FR-007).
 * - Matching transactions are created and flagged with reviewStatus: 'unreviewed' and duplicateOfId (FR-008).
 * - Foreign keys across all entities are remapped to new or existing UUIDs.
 * - Unresolved references are skipped gracefully with reasons reported (FR-010).
 * - Balances are recalculated in a single batch pass per touched account (FR-014).
 */
async function runTemplateImport(
	key: CryptoKey,
	template: DataTemplate
): Promise<TemplateImportResult> {
	const perEntity: Record<string, EntityImportStats> = {};
	const skippedReasons: SkippedReason[] = [];

	function initStats(entity: string) {
		if (!perEntity[entity]) {
			perEntity[entity] = { created: 0, skipped: 0 };
		}
	}

	function recordCreated(entity: string) {
		initStats(entity);
		perEntity[entity].created++;
	}

	function recordSkipped(
		entity: string,
		reason: 'already-exists' | 'unresolved-relationship' | 'parent-duplicate',
		identifier?: string
	) {
		initStats(entity);
		perEntity[entity].skipped++;
		skippedReasons.push({ entity, reason, identifier });
	}

	function recordFlagged(entity: string) {
		initStats(entity);
		perEntity[entity].flaggedDuplicate = (perEntity[entity].flaggedDuplicate ?? 0) + 1;
	}

	/** Merged into an already-existing record, distinct from a fresh `recordCreated` — see
	 *  EntityImportStats.updated. */
	function recordUpdated(entity: string) {
		initStats(entity);
		perEntity[entity].updated = (perEntity[entity].updated ?? 0) + 1;
	}

	const accountRemap = new Map<string, string>();
	const categoryRemap = new Map<string, string>();
	const merchantRemap = new Map<string, string>();
	const merchantAliasRemap = new Map<string, string>();
	const tagRemap = new Map<string, string>();
	const holdingRemap = new Map<string, string>();
	const valuationRemap = new Map<string, string>();
	const liabilityRemap = new Map<string, string>();
	// Payments and trades are only rebuilt on records this import creates: one that was already here
	// has its own balance and history, which the file's payments are not part of.
	const createdHoldingIds = new Set<string>();
	const createdLiabilityIds = new Set<string>();
	const createdGoalIds = new Set<string>();
	const savingsGoalRemap = new Map<string, string>();
	const budgetRemap = new Map<string, string>();
	const recurringRuleRemap = new Map<string, string>();
	const transactionRemap = new Map<string, string>();
	const personRemap = new Map<string, string>();
	const personLoanRemap = new Map<string, string>();
	const transactionIsDuplicateOfExisting = new Set<string>();
	// Entries by file id that no entry from before this import matches. Only these can carry a link:
	// a copy of an existing entry must not own a payment, or deleting it would undo that payment.
	const newTransactions = new Map<string, Transaction>();
	const createdTransactionIds = new Set<string>();
	// (spec 016, FR-010): every `${resolvedBudgetId}|${periodStart}` pair touched while importing
	// budgetItems, recomputed from the destination's own transactions once import finishes —
	// the file's own actualAmount/plannedAmount is never trusted (see step 25 below).
	const touchedBudgetPeriods = new Set<string>();
	// Deferred until `transactionRemap` is populated by the Transactions step (21): file
	// (expectedEventId, matchedTransactionId) pairs to patch onto the already-created rows.
	const pendingExpectedEventMatches: Array<{ eventId: string; fileMatchedTransactionId: string }> =
		[];

	const entities = template.entities ?? ({} as Partial<typeof template.entities>);

	// 1. Accounts
	const existingAccounts = await AccountRepository.list(key);
	for (const acc of entities.accounts ?? []) {
		const match = existingAccounts.find(
			(a) => a.name.trim().toLowerCase() === acc.name.trim().toLowerCase()
		);
		if (match) {
			accountRemap.set(acc.id, match.id);
			recordSkipped('accounts', 'already-exists', acc.name);
		} else {
			const created = await AccountRepository.create(key, {
				name: acc.name,
				type: acc.type,
				openingBalance: acc.openingBalance,
				creditLimit: acc.creditLimit,
				billingCycleDay: acc.billingCycleDay,
				cardLast4: acc.cardLast4,
				cardNickname: acc.cardNickname,
				accountLast4: acc.accountLast4,
				lowBalanceThresholdMinor: acc.lowBalanceThresholdMinor
			});
			accountRemap.set(acc.id, created.id);
			existingAccounts.push(created);
			recordCreated('accounts');
		}
	}

	// 2. Categories (Order parents before children)
	const existingCategories = await CategoryRepository.list(key);
	const rawCategories = [...(entities.categories ?? [])];
	let pendingCategories = rawCategories;
	let progress = true;

	while (pendingCategories.length > 0 && progress) {
		progress = false;
		const nextPending = [];

		for (const cat of pendingCategories) {
			let resolvedParentId: string | null = null;
			if (cat.parentId) {
				if (categoryRemap.has(cat.parentId)) {
					resolvedParentId = categoryRemap.get(cat.parentId)!;
				} else if (existingCategories.some((c) => c.id === cat.parentId)) {
					resolvedParentId = cat.parentId;
				} else if (rawCategories.some((c) => c.id === cat.parentId)) {
					// Parent is in the file but not created yet; defer to next pass
					nextPending.push(cat);
					continue;
				} else {
					// Parent exists nowhere: create as top-level category with fallback
					resolvedParentId = null;
				}
			}

			const match = existingCategories.find(
				(c) =>
					c.name.trim().toLowerCase() === cat.name.trim().toLowerCase() &&
					(c.parentId ?? null) === (resolvedParentId ?? null)
			);

			if (match) {
				categoryRemap.set(cat.id, match.id);
				recordSkipped('categories', 'already-exists', cat.name);
			} else {
				const created = await CategoryRepository.create(key, {
					name: cat.name,
					parentId: resolvedParentId,
					icon: cat.icon,
					color: cat.color,
					kind: cat.kind
				});
				categoryRemap.set(cat.id, created.id);
				existingCategories.push(created);
				recordCreated('categories');
			}
			progress = true;
		}

		pendingCategories = nextPending;
	}

	// Any remaining cyclic/unresolved categories fallback to top-level
	for (const cat of pendingCategories) {
		const match = existingCategories.find(
			(c) => c.name.trim().toLowerCase() === cat.name.trim().toLowerCase()
		);
		if (match) {
			categoryRemap.set(cat.id, match.id);
			recordSkipped('categories', 'already-exists', cat.name);
		} else {
			const created = await CategoryRepository.create(key, {
				name: cat.name,
				parentId: null,
				icon: cat.icon,
				color: cat.color,
				kind: cat.kind
			});
			categoryRemap.set(cat.id, created.id);
			existingCategories.push(created);
			recordCreated('categories');
		}
	}

	// 3. Merchants
	const existingMerchants = await MerchantRepository.list(key);
	for (const m of entities.merchants ?? []) {
		const match = existingMerchants.find(
			(em) => em.name.trim().toLowerCase() === m.name.trim().toLowerCase()
		);
		if (match) {
			merchantRemap.set(m.id, match.id);
			recordSkipped('merchants', 'already-exists', m.name);
		} else {
			let created = await MerchantRepository.create(key, m.name);
			// A merchant the user dismissed from Subscriptions stays dismissed.
			if (m.subscriptionDismissed) {
				created = await MerchantRepository.setSubscriptionDismissed(key, created.id, true);
			}
			merchantRemap.set(m.id, created.id);
			existingMerchants.push(created);
			recordCreated('merchants');
		}
	}

	// 4. Merchant Aliases
	const existingAliases = await MerchantAliasRepository.list(key);
	for (const a of entities.merchantAliases ?? []) {
		const resolvedMerchantId = merchantRemap.get(a.merchantId);
		if (!resolvedMerchantId) {
			recordSkipped('merchantAliases', 'unresolved-relationship', a.aliasText);
			continue;
		}
		const match = existingAliases.find(
			(ea) =>
				ea.merchantId === resolvedMerchantId &&
				ea.aliasText.trim().toLowerCase() === a.aliasText.trim().toLowerCase()
		);
		if (match) {
			merchantAliasRemap.set(a.id, match.id);
			recordSkipped('merchantAliases', 'already-exists', a.aliasText);
		} else {
			const created = await MerchantAliasRepository.create(key, resolvedMerchantId, a.aliasText);
			merchantAliasRemap.set(a.id, created.id);
			existingAliases.push(created);
			recordCreated('merchantAliases');
		}
	}

	// 5. Tags
	const existingTags = await TagRepository.list(key);
	for (const t of entities.tags ?? []) {
		const match = existingTags.find(
			(et) => et.name.trim().toLowerCase() === t.name.trim().toLowerCase()
		);
		if (match) {
			tagRemap.set(t.id, match.id);
			recordSkipped('tags', 'already-exists', t.name);
		} else {
			const created = await TagRepository.getOrCreate(key, t.name);
			tagRemap.set(t.id, created.id);
			existingTags.push(created);
			recordCreated('tags');
		}
	}

	// 6. Investment Holdings
	const existingHoldings = await InvestmentHoldingRepository.list(key);
	for (const h of entities.investmentHoldings ?? []) {
		const match = existingHoldings.find(
			(eh) => eh.name.trim().toLowerCase() === h.name.trim().toLowerCase()
		);
		if (match) {
			holdingRemap.set(h.id, match.id);
			recordSkipped('investmentHoldings', 'already-exists', h.name);
		} else {
			const created = await InvestmentHoldingRepository.create(key, {
				name: h.name,
				type: mapLegacyInvestmentType(h.type),
				costBasis: h.costBasis,
				// Without these a holding bought through "Buy more units" came back as a legacy one that
				// only knows its cost, losing the units it holds and their average price.
				units: h.units,
				avgPrice: h.avgPrice
			});
			holdingRemap.set(h.id, created.id);
			createdHoldingIds.add(created.id);
			existingHoldings.push(created);
			recordCreated('investmentHoldings');
		}
	}

	// 7. Investment Valuations
	const existingValuations = await InvestmentValuationRepository.list(key);
	for (const v of entities.investmentValuations ?? []) {
		const resolvedHoldingId = holdingRemap.get(v.holdingId);
		if (!resolvedHoldingId) {
			recordSkipped('investmentValuations', 'unresolved-relationship');
			continue;
		}
		const match = existingValuations.find(
			(ev) => ev.holdingId === resolvedHoldingId && ev.date === v.date
		);
		if (match) {
			recordSkipped('investmentValuations', 'already-exists');
		} else {
			const created = await InvestmentValuationRepository.create(key, {
				holdingId: resolvedHoldingId,
				date: v.date,
				value: v.value
			});
			valuationRemap.set(v.id, created.id);
			recordCreated('investmentValuations');
		}
	}

	// 8. Liabilities
	const existingLiabilities = await LiabilityRepository.list(key);
	for (const l of entities.liabilities ?? []) {
		const match = existingLiabilities.find(
			(el) => el.name.trim().toLowerCase() === l.name.trim().toLowerCase()
		);
		if (match) {
			liabilityRemap.set(l.id, match.id);
			recordSkipped('liabilities', 'already-exists', l.name);
		} else {
			const created = await LiabilityRepository.create(key, {
				name: l.name,
				type: l.type,
				outstandingBalance: l.outstandingBalance,
				emiAmount: l.emiAmount,
				emiDueDay: l.emiDueDay,
				interestRate: l.interestRate,
				minimumPayment: l.minimumPayment,
				// spec 017: remapped through accountRemap (accounts are step 1, already resolved)
				// rather than trusted verbatim — the file's id is from the exporting installation.
				linkedAccountId: l.linkedAccountId ? (accountRemap.get(l.linkedAccountId) ?? null) : null,
				duplicateWarningDismissed: l.duplicateWarningDismissed ?? false
			});
			liabilityRemap.set(l.id, created.id);
			createdLiabilityIds.add(created.id);
			existingLiabilities.push(created);
			recordCreated('liabilities');
		}
	}

	// 9. Net Worth Snapshots
	const existingSnapshots = await NetWorthSnapshotRepository.list(key);
	for (const s of entities.netWorthSnapshots ?? []) {
		const match = existingSnapshots.find((es) => es.date === s.date);
		if (match) {
			recordSkipped('netWorthSnapshots', 'already-exists', s.date);
		} else {
			await NetWorthSnapshotRepository.create(key, {
				date: s.date,
				totalAssets: s.totalAssets,
				totalLiabilities: s.totalLiabilities,
				netWorth: s.netWorth
			});
			recordCreated('netWorthSnapshots');
		}
	}

	// 10. Savings Goals
	const existingGoals = await SavingsGoalRepository.list(key);
	for (const g of entities.savingsGoals ?? []) {
		const match = existingGoals.find(
			(eg) => eg.name.trim().toLowerCase() === g.name.trim().toLowerCase()
		);
		if (match) {
			savingsGoalRemap.set(g.id, match.id);
			recordSkipped('savingsGoals', 'already-exists', g.name);
		} else {
			const created = await SavingsGoalRepository.create(key, {
				name: g.name,
				targetAmount: g.targetAmount,
				targetDate: g.targetDate
			});
			savingsGoalRemap.set(g.id, created.id);
			createdGoalIds.add(created.id);
			existingGoals.push(created);
			recordCreated('savingsGoals');
		}
	}

	// 12. Budgets
	const existingBudgets = await BudgetRepository.list(key);
	for (const b of entities.budgets ?? []) {
		const resolvedCatId = categoryRemap.get(b.categoryId);
		if (!resolvedCatId) {
			recordSkipped('budgets', 'unresolved-relationship');
			continue;
		}
		const match = existingBudgets.find(
			(eb) => eb.categoryId === resolvedCatId && eb.periodType === b.periodType
		);
		if (match) {
			budgetRemap.set(b.id, match.id);
			recordSkipped('budgets', 'already-exists');
		} else {
			const created = await BudgetRepository.create(key, {
				categoryId: resolvedCatId,
				periodType: b.periodType,
				amount: b.amount,
				rolloverEnabled: b.rolloverEnabled,
				isSinkingFund: b.isSinkingFund,
				rolloverMode: b.rolloverMode
			});
			budgetRemap.set(b.id, created.id);
			existingBudgets.push(created);
			recordCreated('budgets');
		}
	}

	// 13. Budget Items
	const existingBudgetItems = await BudgetItemRepository.list(key);
	for (const bi of entities.budgetItems ?? []) {
		const resolvedBudgetId = budgetRemap.get(bi.budgetId);
		if (!resolvedBudgetId) {
			recordSkipped('budgetItems', 'unresolved-relationship');
			continue;
		}
		// Tracked regardless of match/create below — the file's actualAmount is only ever a
		// placeholder; step 25 recomputes it from the destination's own transactions once every
		// entity (including this import's own transactions) has been written.
		touchedBudgetPeriods.add(`${resolvedBudgetId}|${bi.periodStart}`);
		const match = existingBudgetItems.find(
			(ebi) => ebi.budgetId === resolvedBudgetId && ebi.periodStart === bi.periodStart
		);
		if (match) {
			recordSkipped('budgetItems', 'already-exists');
		} else {
			await BudgetItemRepository.create(key, {
				budgetId: resolvedBudgetId,
				periodStart: bi.periodStart,
				periodEnd: bi.periodEnd,
				plannedAmount: bi.plannedAmount,
				actualAmount: bi.actualAmount,
				rolloverInAmount: bi.rolloverInAmount
			});
			recordCreated('budgetItems');
		}
	}

	// 14. Recurring Rules
	const existingRules = await RecurringRepository.list(key);
	for (const rr of entities.recurringRules ?? []) {
		const resolvedAccountId = accountRemap.get(rr.accountId);
		const resolvedCatId = categoryRemap.get(rr.categoryId);
		if (!resolvedAccountId || !resolvedCatId) {
			recordSkipped('recurringRules', 'unresolved-relationship');
			continue;
		}
		const match = existingRules.find(
			(er) =>
				er.accountId === resolvedAccountId &&
				er.categoryId === resolvedCatId &&
				er.amount === rr.amount &&
				er.frequency === rr.frequency &&
				er.dayOfPeriod === rr.dayOfPeriod &&
				(er.monthOfYear ?? null) === (rr.monthOfYear ?? null)
		);
		if (match) {
			recurringRuleRemap.set(rr.id, match.id);
			recordSkipped('recurringRules', 'already-exists');
		} else {
			let created = await RecurringRepository.create(key, {
				accountId: resolvedAccountId,
				categoryId: resolvedCatId,
				amount: rr.amount,
				frequency: rr.frequency,
				dayOfPeriod: rr.dayOfPeriod,
				monthOfYear: rr.monthOfYear,
				label: rr.label,
				isSubscription: rr.isSubscription
			});
			// `create` always starts a rule active; a paused one must not come back switched on.
			if (rr.isActive === false) {
				created = await RecurringRepository.update(key, created.id, { isActive: false });
			}
			recurringRuleRemap.set(rr.id, created.id);
			existingRules.push(created);
			recordCreated('recurringRules');
		}
	}

	// 15. Expected Events
	const existingEvents = await ExpectedEventRepository.listAll(key);
	for (const ee of entities.expectedEvents ?? []) {
		const resolvedRuleId = recurringRuleRemap.get(ee.recurringRuleId);
		if (!resolvedRuleId) {
			recordSkipped('expectedEvents', 'unresolved-relationship');
			continue;
		}
		const match = existingEvents.find(
			(ev) => ev.recurringRuleId === resolvedRuleId && ev.expectedDate === ee.expectedDate
		);
		if (match) {
			recordSkipped('expectedEvents', 'already-exists');
		} else {
			// A reminder marked as paid is only restored as paid once the entry that paid it has been
			// imported (step 21a). Until then — and for good when that entry is skipped — it is still
			// due, or missed once its date has passed; left "matched" it would claim a payment that is
			// not in the ledger and could never be matched again.
			const created = await ExpectedEventRepository.create(key, {
				recurringRuleId: resolvedRuleId,
				expectedDate: ee.expectedDate,
				status:
					ee.status === 'matched'
						? ee.expectedDate < todayLocalISO()
							? 'missed'
							: 'pending'
						: ee.status,
				matchedTransactionId: null
			});
			// The file's matchedTransactionId refers to a transaction not yet imported (Transactions
			// is step 21) — resolve and patch it in afterward via transactionRemap.
			if (ee.matchedTransactionId) {
				pendingExpectedEventMatches.push({
					eventId: created.id,
					fileMatchedTransactionId: ee.matchedTransactionId
				});
			}
			recordCreated('expectedEvents');
		}
	}

	// 16. Categorization Rules
	const existingCatRules = await CategorizationRuleRepository.list(key);
	for (const cr of entities.categorizationRules ?? []) {
		// A keyword rule is about text, not a merchant: its `merchantId` is the shared pseudo-merchant,
		// which has no entry in `merchantRemap` and must not be treated as an unresolved merchant.
		if (isKeywordRule(cr)) {
			const keywordCategoryId = categoryRemap.get(cr.categoryId);
			if (!keywordCategoryId || !cr.keyword) {
				recordSkipped('categorizationRules', 'unresolved-relationship');
				continue;
			}
			const wanted = normalizeMatchText(cr.keyword);
			const duplicate = existingCatRules.find(
				(er) => isKeywordRule(er) && normalizeMatchText(er.keyword ?? '') === wanted
			);
			if (duplicate) {
				recordSkipped('categorizationRules', 'already-exists');
				continue;
			}
			try {
				await CategorizationRuleRepository.create(key, {
					keyword: cr.keyword,
					categoryId: keywordCategoryId,
					tagIds: (cr.tagIds ?? [])
						.map((tid) => tagRemap.get(tid))
						.filter((t): t is string => Boolean(t))
				});
				recordCreated('categorizationRules');
			} catch {
				// e.g. a hand-edited file with a keyword too short to be accepted.
				recordSkipped('categorizationRules', 'unresolved-relationship');
			}
			continue;
		}

		const resolvedMerchantId = merchantRemap.get(cr.merchantId);
		const resolvedCatId = categoryRemap.get(cr.categoryId);
		if (!resolvedMerchantId || !resolvedCatId) {
			recordSkipped('categorizationRules', 'unresolved-relationship');
			continue;
		}
		const resolvedAliasId = cr.merchantAliasId
			? (merchantAliasRemap.get(cr.merchantAliasId) ?? null)
			: null;
		const resolvedTagIds = (cr.tagIds ?? [])
			.map((tid) => tagRemap.get(tid))
			.filter((t): t is string => Boolean(t));

		const match = existingCatRules.find(
			(er) =>
				er.merchantId === resolvedMerchantId &&
				(er.merchantAliasId ?? null) === (resolvedAliasId ?? null) &&
				er.categoryId === resolvedCatId
		);
		if (match) {
			recordSkipped('categorizationRules', 'already-exists');
		} else {
			await CategorizationRuleRepository.create(key, {
				merchantId: resolvedMerchantId,
				merchantAliasId: resolvedAliasId,
				categoryId: resolvedCatId,
				tagIds: resolvedTagIds
			});
			recordCreated('categorizationRules');
		}
	}

	// 17. Merchant Category Signals (Merged rolling window)
	for (const mcs of entities.merchantCategorySignals ?? []) {
		const resolvedMerchantId = merchantRemap.get(mcs.id);
		if (!resolvedMerchantId) continue;
		const resolvedCategories = (mcs.recentCategoryIds ?? [])
			.map((cid) => categoryRemap.get(cid))
			.filter((c): c is string => Boolean(c));

		const existing = await MerchantCategorySignalRepository.get(key, resolvedMerchantId);
		if (existing) {
			const merged = [...existing.recentCategoryIds, ...resolvedCategories].slice(-3);
			await MerchantCategorySignalRepository.set(key, resolvedMerchantId, merged);
			recordUpdated('merchantCategorySignals');
		} else {
			await MerchantCategorySignalRepository.set(
				key,
				resolvedMerchantId,
				resolvedCategories.slice(-3)
			);
			recordCreated('merchantCategorySignals');
		}
	}

	// 18. Singleton Preferences (skip-if-already-explicitly-saved; both repositories return an
	// in-memory default rather than undefined, so presence is tracked via a dedicated flag)
	if (entities.notificationPreference) {
		if (await NotificationPreferenceRepository.has()) {
			recordSkipped('notificationPreference', 'already-exists');
		} else {
			await NotificationPreferenceRepository.save(key, entities.notificationPreference);
			recordCreated('notificationPreference');
		}
	}
	if (entities.debtPlannerPreference) {
		if (await DebtPlannerPreferenceRepository.has()) {
			recordSkipped('debtPlannerPreference', 'already-exists');
		} else {
			await DebtPlannerPreferenceRepository.save(key, entities.debtPlannerPreference);
			recordCreated('debtPlannerPreference');
		}
	}

	// 19. People & Loans
	const existingPeople = await PersonRepository.list(key);
	for (const p of entities.people ?? []) {
		const match = existingPeople.find(
			(ep) => ep.name.trim().toLowerCase() === p.name.trim().toLowerCase()
		);
		if (match) {
			personRemap.set(p.id, match.id);
			recordSkipped('people', 'already-exists', p.name);
		} else {
			const created = await PersonRepository.create(key, {
				name: p.name,
				notes: p.notes
			});
			personRemap.set(p.id, created.id);
			existingPeople.push(created);
			recordCreated('people');
		}
	}

	// 20. Saved Filter Views
	const existingViews = await SavedFilterViewRepository.list(key);
	for (const v of entities.savedFilterViews ?? []) {
		const match = existingViews.find(
			(ev) => ev.name.trim().toLowerCase() === v.name.trim().toLowerCase()
		);
		if (match) {
			recordSkipped('savedFilterViews', 'already-exists', v.name);
		} else {
			const accId = v.accountId ? (accountRemap.get(v.accountId) ?? null) : null;
			const tagIds = (v.tagIds ?? [])
				.map((t) => tagRemap.get(t))
				.filter((t): t is string => Boolean(t));
			await SavedFilterViewRepository.create(key, {
				name: v.name,
				accountId: accId,
				dateFrom: v.dateFrom,
				dateTo: v.dateTo,
				freeText: v.freeText,
				tagIds,
				amountMin: v.amountMin ?? null,
				amountMax: v.amountMax ?? null
			});
			recordCreated('savedFilterViews');
		}
	}

	// 21. Transactions (Flag-not-skip duplicate rule, deferBalance: true)
	const touchedAccountIds = new Set<string>();
	const txIndexByAccount = new Map<string, Map<string, string>>();

	// Pre-index existing transactions in all touched destination accounts
	for (const acc of entities.accounts ?? []) {
		const resolvedAccId = accountRemap.get(acc.id);
		if (resolvedAccId && !txIndexByAccount.has(resolvedAccId)) {
			const existingTxs = await TransactionRepository.search(key, { accountId: resolvedAccId });
			const accIndex = new Map<string, string>();
			for (const tx of existingTxs) {
				accIndex.set(duplicateKey(tx.date, tx.amount), tx.id);
			}
			txIndexByAccount.set(resolvedAccId, accIndex);
		}
	}

	const rawTransactions = entities.transactions ?? [];
	for (let i = 0; i < rawTransactions.length; i++) {
		// Yield to event loop periodically (FR-014 / SC-005)
		if (i > 0 && i % 100 === 0) {
			await new Promise((resolve) => setTimeout(resolve, 0));
		}

		const tx = rawTransactions[i];
		const resolvedAccountId = accountRemap.get(tx.accountId);
		// An entry without a real date cannot be placed in any period; skip it and say so rather
		// than let the rest of the file fail on it.
		if (!resolvedAccountId || !isValidIsoDate(tx.date)) {
			recordSkipped('transactions', 'unresolved-relationship', tx.id);
			continue;
		}

		let accIndex = txIndexByAccount.get(resolvedAccountId);
		if (!accIndex) {
			accIndex = new Map<string, string>();
			txIndexByAccount.set(resolvedAccountId, accIndex);
		}

		const resolvedMerchantId = tx.merchantId ? (merchantRemap.get(tx.merchantId) ?? null) : null;
		const duplicateId = findDuplicateId(accIndex, tx.date, tx.amount);
		const isDuplicate = duplicateId !== null;

		// Resolve splits
		const fileSplits = (entities.transactionSplits ?? []).filter((s) => s.transactionId === tx.id);
		const resolvedSplits = fileSplits.map((s) => {
			// "Uncategorized" is a built-in placeholder, not a category row, so it never appears in
			// `categoryRemap`; reporting it as unresolved flagged every transfer leg and every
			// uncategorized entry as a skipped split.
			const resolvedCategoryId =
				s.categoryId === UNCATEGORIZED_CATEGORY_ID
					? UNCATEGORIZED_CATEGORY_ID
					: categoryRemap.get(s.categoryId);
			if (!resolvedCategoryId) {
				recordSkipped('transactionSplits', 'unresolved-relationship');
			}
			return {
				categoryId: resolvedCategoryId ?? UNCATEGORIZED_CATEGORY_ID,
				amount: s.amount,
				categorizationSource: s.categorizationSource
			};
		});

		// A hand-edited or damaged file can carry splits that do not add up to the amount. Storing
		// them throws, which used to abort the whole import half-way; keep the entry, uncategorized.
		if (resolvedSplits.reduce((sum, split) => sum + split.amount, 0) !== tx.amount) {
			recordSkipped('transactionSplits', 'unresolved-relationship', tx.id);
			resolvedSplits.length = 0;
		}

		if (resolvedSplits.length === 0) {
			resolvedSplits.push({
				categoryId: UNCATEGORIZED_CATEGORY_ID,
				amount: tx.amount,
				categorizationSource: undefined
			});
		}

		const importedPurpose: TransactionPurpose | null = tx.purpose
			? {
					kind: tx.purpose.kind,
					targetId:
						tx.purpose.targetId && tx.purpose.kind === 'bills'
							? (recurringRuleRemap.get(tx.purpose.targetId) ?? null)
							: tx.purpose.targetId && tx.purpose.kind === 'investment'
								? (holdingRemap.get(tx.purpose.targetId) ?? null)
								: null
				}
			: null;
		const createdTx = await TransactionEngine.recordTransaction(
			key,
			{
				accountId: resolvedAccountId,
				date: tx.date,
				amount: tx.amount,
				type: tx.type,
				merchantId: resolvedMerchantId,
				notes: tx.notes,
				source: tx.source ?? 'manual',
				reviewStatus: isDuplicate ? 'unreviewed' : (tx.reviewStatus ?? 'confirmed'),
				duplicateOfId: duplicateId,
				// Keep where a captured entry came from, including when its message arrived and
				// what time it states, so a restored ledger can still tell a repeat from a new payment.
				...(tx.capture ? { capture: tx.capture } : {}),
				// A debt or goal is named afterwards (step 21d), and only once the payment or contribution
				// is linked: naming it without one would make a later edit apply the entry a second time.
				...(importedPurpose ? { purpose: importedPurpose } : {}),
				// Rules are imported before transactions (step 14), so the rule the entry created remaps.
				...(tx.recurringRuleId && recurringRuleRemap.has(tx.recurringRuleId)
					? { recurringRuleId: recurringRuleRemap.get(tx.recurringRuleId) }
					: {})
			},
			resolvedSplits,
			{ deferBalance: true, skipLearning: true, skipPurposeEffects: true }
		);

		transactionRemap.set(tx.id, createdTx.id);
		// Two equal payments on one day are flagged too, but both are the file's own and keep their links.
		if (duplicateId === null || createdTransactionIds.has(duplicateId)) {
			newTransactions.set(tx.id, createdTx);
		}
		createdTransactionIds.add(createdTx.id);
		recordCreated('transactions');
		if (isDuplicate) {
			recordFlagged('transactions');
			transactionIsDuplicateOfExisting.add(tx.id);
		} else {
			accIndex.set(duplicateKey(tx.date, tx.amount), createdTx.id);
		}

		touchedAccountIds.add(resolvedAccountId);
	}

	// 21-pair. Transfer pairing. Each leg of a transfer carries its partner's id in `transferPairId`,
	// but those are the FILE's ids: the legs were just created under new ids, and a leg can only be
	// pointed at its partner once both exist. Skipping this left every imported transfer as two
	// unlinked single-sided movements — deleting one no longer removed the other, and the Transactions
	// list labelled them as loans. Done after the loop, once `transactionRemap` is complete.
	const pairedFileIds = new Set<string>();
	for (const tx of rawTransactions) {
		if (!tx.transferPairId || pairedFileIds.has(tx.id)) continue;
		const firstId = transactionRemap.get(tx.id);
		const secondId = transactionRemap.get(tx.transferPairId);
		if (!firstId) continue; // this leg itself was not imported
		const first = await TransactionRepository.getById(key, firstId);
		if (!first) continue;

		const second = secondId ? await TransactionRepository.getById(key, secondId) : null;
		if (second && second.accountId !== first.accountId && second.amount === -first.amount) {
			pairedFileIds.add(tx.id);
			pairedFileIds.add(tx.transferPairId);
			const now = Date.now();
			await TransactionRepository.writeAtomic(key, [
				{ transaction: { ...first, transferPairId: second.id, updatedAt: now } },
				{ transaction: { ...second, transferPairId: first.id, updatedAt: now } }
			]);
		} else if (first.type === 'transfer' && !first.transferPairId) {
			// The other side was not imported (its account is unresolved, or the file is damaged). A
			// transfer with no partner is a half-movement nothing can reconcile — and is
			// indistinguishable from a person-loan movement — so keep it as the plain income or
			// expense it effectively is on this account.
			await TransactionRepository.update(key, first.id, {
				type: first.amount < 0 ? 'expense' : 'income'
			});
		}
	}

	// 21a. Expected Event matches (deferred from step 15 until transactionRemap is populated)
	for (const { eventId, fileMatchedTransactionId } of pendingExpectedEventMatches) {
		const resolvedTransactionId = transactionRemap.get(fileMatchedTransactionId);
		if (resolvedTransactionId) {
			await ExpectedEventRepository.update(key, eventId, {
				status: 'matched',
				matchedTransactionId: resolvedTransactionId
			});
		}
	}

	// 21b. Person Loans (must run after Transactions: reuses the already-imported linked
	// Transaction rather than posting a duplicate movement via PersonLoanRepository.create)
	const existingLoans = await PersonLoanRepository.listAllOpen(key);
	for (const pl of entities.personLoans ?? []) {
		const resolvedPersonId = personRemap.get(pl.personId);
		const resolvedAccountId = accountRemap.get(pl.accountId);
		const resolvedTransactionId = transactionRemap.get(pl.transactionId);
		if (!resolvedPersonId || !resolvedAccountId || !resolvedTransactionId) {
			recordSkipped('personLoans', 'unresolved-relationship');
			continue;
		}
		const match = existingLoans.find(
			(el) =>
				el.personId === resolvedPersonId &&
				el.accountId === resolvedAccountId &&
				el.direction === pl.direction &&
				el.date === pl.date &&
				el.principalAmount === pl.principalAmount
		);
		if (match) {
			personLoanRemap.set(pl.id, match.id);
			recordSkipped('personLoans', 'already-exists');
		} else {
			const created = await PersonLoanRepository.createFromImport(key, {
				personId: resolvedPersonId,
				direction: pl.direction,
				principalAmount: pl.principalAmount,
				date: pl.date,
				dueDate: pl.dueDate,
				notes: pl.notes,
				accountId: resolvedAccountId,
				transactionId: resolvedTransactionId,
				writeOffAmount: pl.writeOffAmount,
				writeOffAt: pl.writeOffAt
			});
			personLoanRemap.set(pl.id, created.id);
			existingLoans.push(created);
			recordCreated('personLoans');
		}
	}

	// 21c. Loan Repayments (same reasoning as Person Loans above)
	const existingLoanRepayments = await LoanRepaymentRepository.listAll(key);
	for (const lr of entities.loanRepayments ?? []) {
		const resolvedLoanId = personLoanRemap.get(lr.loanId);
		const resolvedAccountId = accountRemap.get(lr.accountId);
		const resolvedTransactionId = transactionRemap.get(lr.transactionId);
		if (!resolvedLoanId || !resolvedAccountId || !resolvedTransactionId) {
			recordSkipped('loanRepayments', 'unresolved-relationship');
			continue;
		}
		const match = existingLoanRepayments.find(
			(er) => er.loanId === resolvedLoanId && er.date === lr.date && er.amount === lr.amount
		);
		if (match) {
			recordSkipped('loanRepayments', 'already-exists');
		} else {
			await LoanRepaymentRepository.createFromImport(key, {
				loanId: resolvedLoanId,
				amount: lr.amount,
				date: lr.date,
				accountId: resolvedAccountId,
				transactionId: resolvedTransactionId
			});
			recordCreated('loanRepayments');
		}
	}

	// 21d. Debt payments, goal contributions and trades, linked to the entries they came from. Balances
	// and units already include them, so only the links are restored; nothing is applied again.
	const linkedTargets = new Map<string, string>(); // file transaction id -> debt or goal it is linked to

	for (const l of entities.liabilities ?? []) {
		const liabilityId = liabilityRemap.get(l.id);
		if (!liabilityId || !createdLiabilityIds.has(liabilityId) || !l.payments?.length) continue;
		const payments: LiabilityPayment[] = [];
		for (const payment of l.payments) {
			const entry = newTransactions.get(payment.transactionId);
			// An entry that no longer matches its payment is left unlinked: undoing it would move the
			// wrong amount.
			if (!entry || entry.amount !== -payment.amount || linkedTargets.has(payment.transactionId)) {
				recordSkipped('liabilityPayments', 'unresolved-relationship', l.name);
				continue;
			}
			payments.push({
				id: crypto.randomUUID(),
				amount: payment.amount,
				date: payment.date,
				accountId: entry.accountId,
				transactionId: entry.id
			});
			linkedTargets.set(payment.transactionId, liabilityId);
		}
		if (payments.length > 0) await LiabilityRepository.update(key, liabilityId, { payments });
	}

	const existingContribs = await GoalContributionRepository.list(key);
	for (const gc of entities.goalContributions ?? []) {
		const resolvedGoalId = savingsGoalRemap.get(gc.goalId);
		if (!resolvedGoalId) {
			recordSkipped('goalContributions', 'unresolved-relationship');
			continue;
		}
		const match = existingContribs.find(
			(ec) => ec.goalId === resolvedGoalId && ec.date === gc.date && ec.amount === gc.amount
		);
		if (match) {
			recordSkipped('goalContributions', 'already-exists');
			continue;
		}
		const entry = gc.transactionId ? newTransactions.get(gc.transactionId) : undefined;
		const linkable = entry && entry.amount === -gc.amount && !linkedTargets.has(gc.transactionId!);
		await GoalContributionRepository.create(key, {
			goalId: resolvedGoalId,
			amount: gc.amount,
			date: gc.date,
			transactionId: linkable ? entry.id : null
		});
		if (linkable) linkedTargets.set(gc.transactionId!, resolvedGoalId);
		recordCreated('goalContributions');
	}

	for (const h of entities.investmentHoldings ?? []) {
		const holdingId = holdingRemap.get(h.id);
		if (!holdingId || !createdHoldingIds.has(holdingId) || !h.trades?.length) continue;
		let trades: InvestmentTrade[] = [];
		for (const trade of h.trades) {
			const entry = trade.transactionId ? newTransactions.get(trade.transactionId) : undefined;
			const movement = trade.kind === 'buy' ? -(trade.amount ?? 0) : trade.amount;
			const valuationId = trade.valueChange && valuationRemap.get(trade.valueChange.id);
			if (trade.transactionId && (!entry || entry.amount !== movement)) {
				// Undoing goes back one trade at a time, so nothing before a missing one can be kept.
				for (let i = 0; i <= trades.length; i++) {
					recordSkipped('investmentTrades', 'unresolved-relationship', h.name);
				}
				trades = [];
				continue;
			}
			trades.push({
				...trade,
				id: crypto.randomUUID(),
				accountId: entry?.accountId ?? null,
				transactionId: entry?.id ?? null,
				valueChange:
					trade.valueChange && valuationId ? { ...trade.valueChange, id: valuationId } : null
			});
		}
		if (trades.length > 0) await InvestmentHoldingRepository.update(key, holdingId, { trades });
	}

	for (const tx of rawTransactions) {
		const purpose = tx.purpose;
		const entry = newTransactions.get(tx.id);
		if (!entry || !purpose?.targetId) continue;
		if (purpose.kind !== 'debt' && purpose.kind !== 'savings') continue;
		const targetId = (purpose.kind === 'debt' ? liabilityRemap : savingsGoalRemap).get(
			purpose.targetId
		);
		if (!targetId) continue;
		// One still waiting in Review has not been applied yet, so confirming it is its first time.
		const appliesOnConfirm =
			tx.reviewStatus === 'unreviewed' &&
			(createdLiabilityIds.has(targetId) || createdGoalIds.has(targetId));
		if (linkedTargets.get(tx.id) === targetId || appliesOnConfirm) {
			await TransactionRepository.update(key, entry.id, {
				purpose: { kind: purpose.kind, targetId }
			});
		}
	}

	// 22. Transaction Tags
	const tagsByTx = new Map<string, string[]>();
	for (const tt of entities.transactionTags ?? []) {
		const newTxId = transactionRemap.get(tt.transactionId);
		const newTagId = tagRemap.get(tt.tagId);
		if (newTxId && newTagId) {
			const existing = tagsByTx.get(newTxId) ?? [];
			existing.push(newTagId);
			tagsByTx.set(newTxId, existing);
		}
	}
	for (const [txId, tagIds] of tagsByTx.entries()) {
		await TransactionTagRepository.setTags(txId, tagIds);
	}

	// 23. Attachments (Skip if parent transaction resolved to a pre-existing duplicate)
	for (const att of entities.attachments ?? []) {
		const newTxId = transactionRemap.get(att.transactionId);
		if (!newTxId) {
			recordSkipped('attachments', 'unresolved-relationship');
			continue;
		}

		if (transactionIsDuplicateOfExisting.has(att.transactionId)) {
			// Do not steal/attach to duplicate transaction. Distinct from 'already-exists': the
			// attachment itself never existed — its *parent transaction* was the duplicate.
			recordSkipped('attachments', 'parent-duplicate');
			continue;
		}

		await AttachmentRepository.create(key, {
			transactionId: newTxId,
			mimeType: att.mimeType,
			data: att.data,
			sizeBytes: att.sizeBytes
		});
		recordCreated('attachments');
	}

	// 24. Batch Balance Recalculation (One call per touched account, FR-014)
	for (const accountId of touchedAccountIds) {
		await TransactionEngine.recalculateAccountBalance(key, accountId);
	}

	// 25. Budget Item Recomputation (spec 016, FR-010) — now that every imported transaction is
	// committed, recompute each touched budget/period's actualAmount from the destination's own
	// data instead of trusting whatever the file's own budgetItems.actualAmount happened to say.
	for (const composite of touchedBudgetPeriods) {
		const [resolvedBudgetId, periodStart] = composite.split('|');
		const budget = existingBudgets.find((b) => b.id === resolvedBudgetId);
		if (!budget) continue;
		// Build a reference date safely from the period's own year/month rather than
		// `new Date(periodStart)`, which parses a "YYYY-MM-DD" string as UTC midnight and can
		// read back the wrong local month near a timezone boundary (the same pitfall
		// budgetEngine.ts's getCurrentPeriodRange already documents). Day 15 stays safely inside
		// the month regardless of month length or timezone.
		const [y, m] = periodStart.split('-').map(Number);
		const referenceDate = new Date(y, (m || 1) - 1, 15);
		await ensureBudgetItemForPeriod(key, budget, referenceDate);
	}

	return {
		perEntity,
		skippedReasons
	};
}

/**
 * Imports a data template as ONE unit: either all of it lands, or — if anything fails part-way — the
 * data goes back to exactly what it was and the error says so. The import is a long sequence of
 * writes (each encrypts first, so it cannot be a single database transaction), and a failure at step
 * 14 of 25 used to leave a half-imported file: new accounts and categories, no transactions,
 * balances not recalculated, and no way to re-run it without duplicating what had already landed.
 * See `importDataTemplate`'s sibling doc above for what the import itself does.
 */
export async function importDataTemplate(
	key: CryptoKey,
	template: DataTemplate
): Promise<TemplateImportResult> {
	const snapshot = await snapshotDatabase();
	try {
		return await runTemplateImport(key, template);
	} catch (err) {
		const reason = err instanceof Error ? err.message : 'unknown error';
		try {
			await restoreSnapshot(snapshot);
		} catch {
			throw new Error(
				`The import failed (${reason}) and could not be fully undone. Open Backup → Check my data to see what is out of step.`,
				{ cause: err }
			);
		}
		throw new Error(`The import failed, so nothing was changed. (${reason})`, { cause: err });
	}
}
