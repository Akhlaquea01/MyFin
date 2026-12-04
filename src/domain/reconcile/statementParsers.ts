// Reads the text of a bank/card statement PDF (as rebuilt lines, see pdfLines.ts) into rows. Each
// issuer lays its table out differently, so each gets its own small reader; all of them also pull
// out the totals the statement prints about itself so the caller can prove nothing was missed.
import { extractRefNo } from '../capture/captureParser';
import { parseMoneyToMinorUnits } from '../shared/money';
import type { ISODateString } from '../entities';
import {
	StatementParseError,
	type DeclaredTotals,
	type ParsedStatement,
	type StatementCheck,
	type StatementKind,
	type StatementRow
} from './types';

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONEY = String.raw`[\d,]*\d\.\d{2}`;
const MAX_WARNINGS = 5;

function toIso(year: number, month: number, day: number): ISODateString | null {
	const d = new Date(Date.UTC(year, month - 1, day));
	if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
		return null;
	}
	return d.toISOString().slice(0, 10);
}

function fullYear(yy: string): number {
	return yy.length === 2 ? 2000 + Number(yy) : Number(yy);
}

/** "04 Nov 26", "03 Dec 2026" or "19 Oct, 2026". */
function parseNamedDate(text: string): ISODateString | null {
	const m = /^(\d{1,2})\s+([A-Za-z]{3})[A-Za-z]*,?\s+(\d{2}|\d{4})$/.exec(text.trim());
	if (!m) return null;
	const month = MONTHS.indexOf(m[2].toLowerCase()) + 1;
	return month ? toIso(fullYear(m[3]), month, Number(m[1])) : null;
}

/** "18/10/2026" or "01/11/26". */
function parseSlashDate(text: string): ISODateString | null {
	const m = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(text.trim());
	return m ? toIso(fullYear(m[3]), Number(m[2]), Number(m[1])) : null;
}

function money(text: string): number {
	return parseMoneyToMinorUnits(text) ?? 0;
}

function amountsIn(line: string): number[] {
	return [...line.matchAll(new RegExp(MONEY, 'g'))].map((m) => money(m[0]));
}

function warn(warnings: string[], message: string): void {
	if (warnings.length < MAX_WARNINGS) warnings.push(message);
}

export function detectStatementKind(lines: string[]): StatementKind | null {
	const text = lines.join('\n');
	if (/SBI Card/i.test(text) && /Statement Period/i.test(text)) return 'sbi-card';
	if (/HDFC Bank Credit Cards/i.test(text) && /Billing Period/i.test(text)) return 'hdfc-card';
	if (
		/HDFC BANK/i.test(text) &&
		/Statement of account/i.test(text) &&
		/Withdrawal Amt/i.test(text)
	) {
		return 'hdfc-account';
	}
	return null;
}

export function parseStatementLines(lines: string[]): ParsedStatement {
	const kind = detectStatementKind(lines);
	if (kind === 'sbi-card') return parseSbiCard(lines);
	if (kind === 'hdfc-card') return parseHdfcCard(lines);
	if (kind === 'hdfc-account') return parseHdfcAccount(lines);
	throw new StatementParseError(
		'This does not look like an SBI Card, HDFC credit card or HDFC account statement.'
	);
}

// ---- SBI Card -------------------------------------------------------------------------------

const SBI_ROW = new RegExp(
	String.raw`^(\d{2} [A-Za-z]{3} \d{2})\s+(.+?)\s+(${MONEY})\s+([CD])(?:\s+\S{1,3})?$`
);
// Tax lines under a fee carry no date of their own.
const SBI_TAX_ROW = new RegExp(
	String.raw`^((?:IGST|CGST|SGST|CESS)\b.*?)\s+(${MONEY})\s+([CD])$`,
	'i'
);
const SBI_SUMMARY = new RegExp(String.raw`^${MONEY}(?:\s+${MONEY}){4}$`);

function parseSbiCard(lines: string[]): ParsedStatement {
	const warnings: string[] = [];
	const rows: StatementRow[] = [];
	let lastDigits: string | null = null;
	let periodStart: ISODateString | null = null;
	let periodEnd: ISODateString | null = null;
	let declared: DeclaredTotals | null = null;
	let inTable = false;
	let lastDate: ISODateString | null = null;

	for (const line of lines) {
		lastDigits ??= /(?:X{4}\s+){3}X*(\d{2,4})\b/.exec(line)?.[1] ?? null;

		const period = /Statement Period:\s*(\d{2} \w{3} \d{2,4})\s+to\s+(\d{2} \w{3} \d{2,4})/i.exec(
			line
		);
		if (period) {
			periodStart = parseNamedDate(period[1]);
			periodEnd = parseNamedDate(period[2]);
			inTable = true;
			continue;
		}
		if (SBI_SUMMARY.test(line) && !declared) {
			const [, credits, debits, fees] = amountsIn(line);
			declared = { credits, debits: debits + fees };
			continue;
		}
		if (!inTable) continue;
		if (/^Transactions highlighted/i.test(line)) {
			inTable = false;
			continue;
		}

		const row = SBI_ROW.exec(line);
		const tax = row ? null : SBI_TAX_ROW.exec(line);
		if (!row && !tax) continue;
		const date: ISODateString | null = row ? parseNamedDate(row[1]) : lastDate;
		if (!date) {
			warn(warnings, `Skipped a line with no usable date: ${line}`);
			continue;
		}
		lastDate = date;
		const description = (row ? row[2] : tax![1]).trim();
		const cents = money(row ? row[3] : tax![2]);
		const isDebit = (row ? row[4] : tax![3]) === 'D';
		rows.push({
			date,
			time: null,
			description,
			amount: isDebit ? -cents : cents,
			refNo: extractRefNo(description)
		});
	}

	if (!periodStart) throw new StatementParseError('Could not find the transaction table.');
	return {
		kind: 'sbi-card',
		issuer: 'SBI Card',
		lastDigits,
		periodStart,
		periodEnd,
		rows,
		declared,
		warnings
	};
}

// ---- HDFC credit card -----------------------------------------------------------------------

const HDFC_CARD_ROW = /^(\d{2}\/\d{2}\/\d{4})\|\s*(\d{2}:\d{2})\s*(.*)$/;
// "+ C 1,007.20" is a credit; "C 1,007.20" a debit. The "C" is how the rupee sign comes out.
const HDFC_CARD_AMOUNT = new RegExp(String.raw`(\+\s*)?(?:C|₹)\s*(${MONEY})`, 'g');

function parseHdfcCard(lines: string[]): ParsedStatement {
	const warnings: string[] = [];
	const rows: StatementRow[] = [];
	let lastDigits: string | null = null;
	let periodStart: ISODateString | null = null;
	let periodEnd: ISODateString | null = null;
	let declared: DeclaredTotals | null = null;

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		lastDigits ??= /Credit Card No\.?\s+\d*X+(\d{4})\b/i.exec(line)?.[1] ?? null;

		const period = /Billing Period\s+(\d{1,2} \w{3},? \d{4})\s*-\s*(\d{1,2} \w{3},? \d{4})/i.exec(
			line
		);
		if (period) {
			periodStart = parseNamedDate(period[1]);
			periodEnd = parseNamedDate(period[2]);
			continue;
		}
		// "C-1,52,918.03  C39,754.04  +  C1,59,416.29  +  C0.00  =  C66,744.00": the totals line.
		if (!declared && line.includes('=') && /(?:C|₹)\s*[\d,]/.test(line)) {
			const [, credits, purchases, finance] = amountsIn(line);
			if (purchases !== undefined) declared = { credits, debits: purchases + (finance ?? 0) };
			continue;
		}

		const head = HDFC_CARD_ROW.exec(line);
		if (!head) continue;
		const date = parseSlashDate(head[1]);
		if (!date) {
			warn(warnings, `Skipped a line with no usable date: ${line}`);
			continue;
		}

		const rest = head[3];
		const found = [...rest.matchAll(HDFC_CARD_AMOUNT)].pop();
		if (!found) {
			warn(warnings, `Skipped a line with no amount: ${line}`);
			continue;
		}
		const cents = money(found[2]);
		// What precedes the amount: an "EMI" tag, the description, a reward-points figure.
		let description = rest
			.slice(0, found.index)
			.replace(/^EMI\s+/, '')
			.replace(/\s+[+-]\s*\d+\s*$/, '')
			.replace(/^[+-]\s*\d+\s*$/, '')
			.trim();

		// A long description wraps around the date line: its first half sits above, the rest below.
		if (!description) {
			const above = lines[i - 1] ?? '';
			const below = lines[i + 1] ?? '';
			description = [/\(Ref#\s*$/.test(above) ? above : '', /^\S+\)$/.test(below) ? below : '']
				.join(' ')
				.trim();
		}

		rows.push({
			date,
			time: head[2],
			description,
			amount: found[1] ? cents : -cents,
			refNo: extractRefNo(description)
		});
	}

	if (!periodStart) throw new StatementParseError('Could not find the billing period.');
	return {
		kind: 'hdfc-card',
		issuer: 'HDFC credit card',
		lastDigits,
		periodStart,
		periodEnd,
		rows,
		declared,
		warnings
	};
}

// ---- HDFC bank account ----------------------------------------------------------------------

interface RawAccountRow {
	date: ISODateString;
	description: string;
	chqRef: string;
	/** Absolute size of the movement. */
	cents: number;
	/** Set when the source says which column it was in (CSV/Excel); the PDF text does not. */
	direction: 'debit' | 'credit' | null;
	closing: number;
}

const HDFC_ACCOUNT_ROW = new RegExp(
	String.raw`^(\d{2}\/\d{2}\/\d{2})\s+(.*?)\s+(\d{2}\/\d{2}\/\d{2})((?:\s+${MONEY}){1,3})\s*$`
);

/** The UPI/UTR number from the cheque/ref column ("0000111054666191" is UPI ref 111054666191). */
function refFromChqColumn(value: string): string | null {
	const digits = value.trim();
	if (!/^\d{9,18}$/.test(digits)) return null;
	const stripped = digits.replace(/^0+/, '');
	return stripped.length >= 9 ? stripped : null;
}

/** Turns raw account rows into signed rows. A PDF's text does not say which column an amount was
 *  in, but the running balance does: the move from one closing balance to the next is the amount,
 *  with its sign. That same chain also shows where a row is missing. */
function signAccountRows(
	raw: RawAccountRow[],
	opening: number | null,
	warnings: string[]
): StatementRow[] {
	let previous = opening;
	return raw.map((r) => {
		let sign: 1 | -1;
		if (r.direction) {
			sign = r.direction === 'credit' ? 1 : -1;
		} else if (previous !== null) {
			sign = r.closing - previous >= 0 ? 1 : -1;
		} else {
			sign = -1;
			warn(warnings, 'Could not tell money in from money out for the first row; treated as out.');
		}
		if (previous !== null && Math.abs(r.closing - previous) !== r.cents) {
			warn(
				warnings,
				`The running balance does not follow on ${r.date} (${r.description.slice(0, 40)}): a row may be missing or misread.`
			);
		}
		previous = r.closing;
		return {
			date: r.date,
			time: null,
			description: r.description,
			amount: sign * r.cents,
			refNo: refFromChqColumn(r.chqRef) ?? extractRefNo(r.description)
		};
	});
}

function parseHdfcAccount(lines: string[]): ParsedStatement {
	const warnings: string[] = [];
	const raw: RawAccountRow[] = [];
	let lastDigits: string | null = null;
	let periodStart: ISODateString | null = null;
	let periodEnd: ISODateString | null = null;
	let opening: number | null = null;
	let declared: DeclaredTotals | null = null;

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		lastDigits ??= /Account No\s*:\s*\d*?(\d{4})\b/i.exec(line)?.[1] ?? null;

		const period = /From\s*:\s*(\d{2}\/\d{2}\/\d{4})\s+To\s*:\s*(\d{2}\/\d{2}\/\d{4})/i.exec(line);
		if (period) {
			periodStart ??= parseSlashDate(period[1]);
			periodEnd ??= parseSlashDate(period[2]);
			continue;
		}
		// "Opening Balance  Dr Count  Cr Count  Debits  Credits  Closing Bal", then the six figures.
		if (/Opening Balance/i.test(line) && /Closing Bal/i.test(line)) {
			const figures = (lines[i + 1] ?? '').trim().split(/\s+/);
			if (figures.length >= 6) {
				opening = money(figures[0]);
				declared = {
					debitCount: Number(figures[1]),
					creditCount: Number(figures[2]),
					debits: money(figures[3]),
					credits: money(figures[4])
				};
			}
			continue;
		}

		const row = HDFC_ACCOUNT_ROW.exec(line);
		if (!row) continue;
		const date = parseSlashDate(row[1]);
		const figures = amountsIn(row[4]);
		if (!date || figures.length < 2) {
			warn(warnings, `Skipped a line that could not be read: ${line.slice(0, 60)}`);
			continue;
		}
		// Narration and the cheque/ref number are separate columns, so they sit a gap apart.
		const parts = row[2].split(/\s{2,}/);
		const chqRef = parts.length > 1 ? parts[parts.length - 1] : '';
		const description = (parts.length > 1 ? parts.slice(0, -1) : parts).join(' ').trim();
		raw.push({
			date,
			description,
			chqRef,
			cents: figures[figures.length - 2],
			direction: null,
			closing: figures[figures.length - 1]
		});
	}

	if (!periodStart) throw new StatementParseError('Could not find the statement period.');
	if (opening === null) {
		warn(warnings, 'Could not find the statement summary, so the totals could not be checked.');
	}
	return {
		kind: 'hdfc-account',
		issuer: 'HDFC Bank account',
		lastDigits,
		periodStart,
		periodEnd,
		rows: signAccountRows(raw, opening, warnings),
		declared,
		warnings
	};
}

/**
 * The same account statement downloaded from net banking as CSV or Excel, as a grid of cell text.
 * The download opens with the account block, and the header row (Date, Narration, Chq./Ref.No.,
 * Value Dt, Withdrawal Amt., Deposit Amt., Closing Balance) sits below it; a summary closes the file.
 */
export function parseHdfcAccountGrid(grid: string[][]): ParsedStatement {
	const cellAt = (row: string[], i: number) => (i >= 0 ? (row[i] ?? '').trim() : '');
	const indexIn = (row: string[], pattern: RegExp) => row.findIndex((c) => pattern.test(c.trim()));

	const headerAt = grid.findIndex(
		(r) => indexIn(r, /^narration/i) >= 0 && indexIn(r, /^withdrawal/i) >= 0
	);
	if (headerAt < 0) {
		throw new StatementParseError(
			'Could not find the HDFC account columns (Date, Narration, Withdrawal Amt., Deposit Amt.).'
		);
	}
	const header = grid[headerAt];
	const [dateCol, narrationCol, refCol, withdrawalCol, depositCol, closingCol] = [
		/^date$/i,
		/^narration/i,
		/^chq/i,
		/^withdrawal/i,
		/^deposit/i,
		/^closing/i
	].map((pattern) => indexIn(header, pattern));
	if (dateCol < 0 || depositCol < 0) {
		throw new StatementParseError('Could not find the Date and Deposit Amt. columns.');
	}

	const intro = grid.slice(0, headerAt).flat().join(' ');
	const lastDigits = /Account No\s*:?\s*\d*?(\d{4})\b/i.exec(intro)?.[1] ?? null;
	const period =
		/Statement From\s*:\s*(\d{2}\/\d{2}\/\d{4})\s+To\s*:\s*(\d{2}\/\d{2}\/\d{4})/i.exec(intro);

	const raw: RawAccountRow[] = [];
	let opening: number | null = null;
	let declared: DeclaredTotals | null = null;
	for (let i = headerAt + 1; i < grid.length; i++) {
		const row = grid[i];
		const date = parseSlashDate(cellAt(row, dateCol));
		// Separator lines ("*****") and footers are not dated; only dated rows are transactions.
		if (date) {
			const withdrawal = parseMoneyToMinorUnits(cellAt(row, withdrawalCol)) ?? 0;
			const deposit = parseMoneyToMinorUnits(cellAt(row, depositCol)) ?? 0;
			if (withdrawal === 0 && deposit === 0) continue;
			raw.push({
				date,
				description: cellAt(row, narrationCol),
				chqRef: cellAt(row, refCol),
				cents: withdrawal || deposit,
				direction: withdrawal ? 'debit' : 'credit',
				closing: parseMoneyToMinorUnits(cellAt(row, closingCol)) ?? 0
			});
			continue;
		}
		// "Opening Balance | Debits | Credits | Closing Bal", then the figures; the counts follow the
		// same way under "Dr Count | Cr Count".
		if (indexIn(row, /^opening balance/i) >= 0 && grid[i + 1]) {
			const figures = grid[i + 1];
			opening = parseMoneyToMinorUnits(cellAt(figures, indexIn(row, /^opening balance/i)));
			declared = {
				debits: parseMoneyToMinorUnits(cellAt(figures, indexIn(row, /^debits/i))) ?? 0,
				credits: parseMoneyToMinorUnits(cellAt(figures, indexIn(row, /^credits/i))) ?? 0
			};
		} else if (declared && indexIn(row, /^dr count/i) >= 0 && grid[i + 1]) {
			declared.debitCount = Number(cellAt(grid[i + 1], indexIn(row, /^dr count/i)));
			declared.creditCount = Number(cellAt(grid[i + 1], indexIn(row, /^cr count/i)));
		}
	}
	if (raw.length === 0) {
		throw new StatementParseError('No dated transactions were found in this file.');
	}

	const warnings: string[] = [];
	if (opening === null) {
		// No printed summary: the first row's own balance gives the opening one.
		const first = raw[0];
		opening = first.closing + (first.direction === 'debit' ? first.cents : -first.cents);
		warn(warnings, 'Could not find the statement summary, so the totals could not be checked.');
	}
	const rows = signAccountRows(raw, opening, warnings);
	const dates = rows.map((r) => r.date).sort();
	return {
		kind: 'hdfc-account',
		issuer: 'HDFC Bank account',
		lastDigits,
		periodStart: (period && parseSlashDate(period[1])) || dates[0],
		periodEnd: (period && parseSlashDate(period[2])) || dates[dates.length - 1],
		rows,
		declared,
		warnings
	};
}

/** Do the rows we read add up to what the statement says it holds? */
export function checkStatement(parsed: ParsedStatement): StatementCheck {
	const parsedDebits = parsed.rows.filter((r) => r.amount < 0).reduce((s, r) => s - r.amount, 0);
	const parsedCredits = parsed.rows.filter((r) => r.amount > 0).reduce((s, r) => s + r.amount, 0);
	const { declared } = parsed;
	if (!declared) return { complete: null, parsedDebits, parsedCredits, declared };
	const countsOk =
		(declared.debitCount === undefined ||
			declared.debitCount === parsed.rows.filter((r) => r.amount < 0).length) &&
		(declared.creditCount === undefined ||
			declared.creditCount === parsed.rows.filter((r) => r.amount > 0).length);
	return {
		complete: parsedDebits === declared.debits && parsedCredits === declared.credits && countsOk,
		parsedDebits,
		parsedCredits,
		declared
	};
}
