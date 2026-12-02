import { db, type BudgetRow, type BudgetItemRow } from './db';
import { putEncrypted, getDecrypted, decryptRows } from './encryptedTable';
import type {
	Budget,
	BudgetItem,
	BudgetPeriodType,
	BudgetRolloverMode
} from '../../domain/entities';

export interface NewBudget {
	categoryId: string;
	periodType: BudgetPeriodType;
	amount: number;
	rolloverEnabled: boolean;
	isSinkingFund: boolean;
	rolloverMode?: BudgetRolloverMode;
}

export const BudgetRepository = {
	async create(key: CryptoKey, input: NewBudget): Promise<Budget> {
		const now = Date.now();
		const budget: Budget = {
			id: crypto.randomUUID(),
			categoryId: input.categoryId,
			periodType: input.periodType,
			amount: input.amount,
			rolloverEnabled: input.rolloverEnabled,
			isSinkingFund: input.isSinkingFund,
			rolloverMode: input.rolloverMode,
			createdAt: now,
			updatedAt: now
		};
		await putEncrypted(db.budgets, key, budget, { categoryId: budget.categoryId });
		return budget;
	},

	async update(key: CryptoKey, id: string, changes: Partial<Budget>): Promise<Budget> {
		const existing = await getDecrypted<BudgetRow, Budget>(db.budgets, key, id);
		if (!existing) throw new Error(`Budget ${id} not found`);
		const updated: Budget = { ...existing, ...changes, id, updatedAt: Date.now() };
		await putEncrypted(db.budgets, key, updated, { categoryId: updated.categoryId });
		return updated;
	},

	/** Deletes the budget along with its per-period items. */
	async remove(id: string): Promise<void> {
		await db.transaction('rw', db.budgets, db.budgetItems, async () => {
			await db.budgetItems.where('budgetId').equals(id).delete();
			await db.budgets.delete(id);
		});
	},

	async getById(key: CryptoKey, id: string): Promise<Budget | null> {
		return (await getDecrypted<BudgetRow, Budget>(db.budgets, key, id)) ?? null;
	},

	async list(key: CryptoKey): Promise<Budget[]> {
		const rows = await db.budgets.toArray();
		return decryptRows<BudgetRow, Budget>(key, rows);
	}
};

export const BudgetItemRepository = {
	async findForPeriod(
		key: CryptoKey,
		budgetId: string,
		periodStart: string
	): Promise<BudgetItem | null> {
		const rows = await db.budgetItems.where('budgetId').equals(budgetId).toArray();
		const items = await decryptRows<BudgetItemRow, BudgetItem>(key, rows);
		const matches = items
			.filter((item) => item.periodStart === periodStart)
			.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
		// A period must have one item. Older versions could create two when two screens asked for
		// the same new period at once; the first one made is kept and the copies are removed here,
		// so a ledger that already holds them repairs itself the next time the period is read.
		if (matches.length > 1) {
			await db.budgetItems.bulkDelete(matches.slice(1).map((item) => item.id));
		}
		return matches[0] ?? null;
	},

	async create(
		key: CryptoKey,
		input: Omit<BudgetItem, 'id' | 'createdAt' | 'updatedAt'>
	): Promise<BudgetItem> {
		const now = Date.now();
		const item: BudgetItem = { id: crypto.randomUUID(), createdAt: now, updatedAt: now, ...input };
		await putEncrypted(db.budgetItems, key, item, {
			budgetId: item.budgetId,
			periodStart: item.periodStart,
			periodEnd: item.periodEnd
		});
		return item;
	},

	async update(key: CryptoKey, id: string, changes: Partial<BudgetItem>): Promise<BudgetItem> {
		const existing = await getDecrypted<BudgetItemRow, BudgetItem>(db.budgetItems, key, id);
		if (!existing) throw new Error(`BudgetItem ${id} not found`);
		const updated: BudgetItem = { ...existing, ...changes, id, updatedAt: Date.now() };
		await putEncrypted(db.budgetItems, key, updated, {
			budgetId: updated.budgetId,
			periodStart: updated.periodStart,
			periodEnd: updated.periodEnd
		});
		return updated;
	},

	async removeForBudget(budgetId: string): Promise<void> {
		await db.budgetItems.where('budgetId').equals(budgetId).delete();
	},

	async listForBudget(key: CryptoKey, budgetId: string): Promise<BudgetItem[]> {
		const rows = await db.budgetItems.where('budgetId').equals(budgetId).toArray();
		const items = await decryptRows<BudgetItemRow, BudgetItem>(key, rows);
		return items.sort((a, b) => (a.periodStart < b.periodStart ? 1 : -1));
	},

	async list(key: CryptoKey): Promise<BudgetItem[]> {
		const rows = await db.budgetItems.toArray();
		return decryptRows<BudgetItemRow, BudgetItem>(key, rows);
	}
};
