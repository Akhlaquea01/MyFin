import type { ISODateString } from '../entities';

export type StatementKind = 'sbi-card' | 'hdfc-card' | 'hdfc-account';

export interface StatementRow {
	date: ISODateString;
	/** "HH:mm" when the statement prints a time (HDFC card does); used only to break ties. */
	time: string | null;
	description: string;
	/** Signed minor units exactly as the ledger stores them: negative = money out. */
	amount: number;
	/** Bank reference (UPI/UTR) when the line carries one. */
	refNo: string | null;
}

/** What the statement itself says it contains, in positive minor units. */
export interface DeclaredTotals {
	debits: number;
	credits: number;
	debitCount?: number;
	creditCount?: number;
}

export interface ParsedStatement {
	kind: StatementKind;
	issuer: string;
	/** Trailing digits of the card/account number as printed (2-4 digits), if found. */
	lastDigits: string | null;
	periodStart: ISODateString | null;
	periodEnd: ISODateString | null;
	rows: StatementRow[];
	declared: DeclaredTotals | null;
	/** Things that made the read less certain, shown next to the result. */
	warnings: string[];
}

/** Whether the rows we read add up to what the statement says it holds. */
export interface StatementCheck {
	/** `null` when the statement declares no totals to compare with. */
	complete: boolean | null;
	parsedDebits: number;
	parsedCredits: number;
	declared: DeclaredTotals | null;
}

export class StatementParseError extends Error {}
