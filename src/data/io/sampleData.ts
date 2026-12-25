import { AccountRepository } from '../dexie/accountRepository';
import { TransactionRepository } from '../dexie/transactionRepository';
import { monthsBetween, todayLocalISO } from '../../domain/shared/dateMath';
import { SAMPLE_DATA_TEMPLATE } from './sampleTemplate';
import { importDataTemplate } from './templateService';
import type { DataTemplate } from './templateTypes';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const SAMPLE_MONTH = SAMPLE_DATA_TEMPLATE.exportedAt.slice(0, 10);

/** `iso` moved by whole months; the last day of a month stays the last day. */
function shiftMonths(iso: string, months: number): string {
	const [year, month, day] = iso.split('-').map(Number);
	const lastDay = (monthIndex: number) => new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
	const target = month - 1 + months;
	const wasLastDay = day === lastDay(month - 1);
	const newDay = wasLastDay ? lastDay(target) : Math.min(day, lastDay(target));
	return new Date(Date.UTC(year, target, newDay)).toISOString().slice(0, 10);
}

/** The sample template moved to the current month, so the dashboard has something to show. */
export function sampleTemplateFor(today: string = todayLocalISO()): DataTemplate {
	const months = monthsBetween(SAMPLE_MONTH, today);
	const text = JSON.stringify(SAMPLE_DATA_TEMPLATE, (field: string, value: unknown) => {
		if (typeof value !== 'string' || !ISO_DATE.test(value)) return value;
		const shifted = shiftMonths(value, months);
		// `date` is when something happened, which cannot be in the future.
		return field === 'date' && shifted > today ? today : shifted;
	});
	const template = JSON.parse(text) as DataTemplate;
	// The file's receipt is a placeholder with no picture, and alert settings are the user's own.
	template.entities.attachments = [];
	template.entities.notificationPreference = null;
	return template;
}

/** Whether nothing has been entered yet, archived accounts included. */
export async function isLedgerEmpty(key: CryptoKey): Promise<boolean> {
	const [accounts, transactions] = await Promise.all([
		AccountRepository.list(key),
		TransactionRepository.search(key)
	]);
	return accounts.length === 0 && transactions.length === 0;
}

/** Fills an empty ledger with the sample data; refuses once there is real data to mix it with. */
export async function loadSampleData(key: CryptoKey): Promise<void> {
	if (!(await isLedgerEmpty(key))) {
		throw new Error('Sample data can only be added while there are no accounts or transactions.');
	}
	await importDataTemplate(key, sampleTemplateFor());
}
