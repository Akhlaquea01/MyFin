import { describe, it, expect } from 'vitest';
import {
	checkStatement,
	detectStatementKind,
	parseHdfcAccountGrid,
	parseStatementLines
} from '../../src/domain/reconcile/statementParsers';
import { StatementParseError } from '../../src/domain/reconcile/types';
import { readXlsGrid } from '../../src/data/io/statementTable';

// Invented statements that keep the real layouts' quirks; totals are internally consistent.
const SBI = [
	'GSTIN of SBI Card : 00AAAAA0000A0Z0  Stmt/Debit Note/Credit Note/Tax Invoice',
	'XXXX XXXX XXXX XX07',
	'3,000.00  1,589.82  2,150.00  0.00  3,560.18',
	'Date  Transaction Details  Amount ( ` )',
	'for Statement Period: 04 Nov 26 to 03 Dec 26',
	'04 Nov 26  PAYMENT RECEIVED 000DP0000000000000000  1,001.00  C',
	'03 Nov 26  SBR ANNUAL FEE REVERSA(EXCL TAX  89.82)  499.00  C',
	'IGST CR @ 18.00%  89.82  C',
	'TRANSACTIONS FOR SOMEONE',
	'03 Nov 26  UPI-Flipkart  156.00  D',
	'05 Nov 26  UPI-Chai point  1,250.00  D',
	'08 Nov 26  FlipkartInternetPrivat  IN  744.00  D',
	'Transactions highlighted in grey color, if any, do not form part of Purchases & Other Debits',
	'12 Nov 26  A LINE AFTER THE TABLE  999.00  D'
];

const HDFC_CARD = [
	'DUPLICATE Regalia Gold Credit Card Statement',
	'HSN Code: 997113  HDFC Bank Credit Cards GSTIN: 00AAAAA0000A0Z0',
	'Credit Card No.  400000XXXXXX1234',
	'Billing Period  19 Oct, 2026 - 18 Nov, 2026',
	'C-1,000.00  C500.00  +  C3,200.00  +  C0.00  =  C3,700.00',
	'Domestic Transactions',
	'DATE & TIME  TRANSACTION DESCRIPTION  REWARDS  AMOUNT  PI',
	'MYNTRA DESIGNS PRIVATEL Bangalore (Ref#',
	'18/10/2026| 00:00  - 25  + C 500.00  l',
	'VT262930075028390000127)',
	'01/11/2026| 18:18  EMI  WWW AMAZON INGURGAON  + 935  C 2,000.00  l',
	'05/11/2026| 00:00  OFFUS EMI,PROCNG FEE,00000000001478 (Ref# 09999999981105000169265)  C 1,200.00  l'
];

const HDFC_ACCOUNT = [
	'HDFC BANK LIMITED',
	'Account No  :  50100000001234  OTHER',
	'From : 01/11/2026  To : 30/11/2026  Statement of account',
	'Date  Narration  Chq./Ref.No.  Value Dt  Withdrawal Amt.  Deposit Amt.  Closing Balance',
	'01/11/26  UPI-ZERODHA BROKING LIMI-***  0000111054666191  01/11/26  800.00  9,200.00',
	'.BRK@VALIDICICI-ICIC0DC0099-111054666191',
	'01/11/26  UPI-AMAN-PAYMENT FROM PHONE  0000411051143300  01/11/26  5,000.00  14,200.00',
	'03/11/26  NEFT CR-BANK-ACME LTD-SALARY  YESF363116929547  03/11/26  2,000.00  16,200.00',
	'03/11/26  EMI 453413649 CHQ S45  0000000000000  03/11/26  1,200.00  15,000.00',
	'STATEMENT SUMMARY :-',
	'Opening Balance  Dr Count  Cr Count  Debits  Credits  Closing Bal',
	'10,000.00  2  2  2,000.00  7,000.00  15,000.00'
];

describe('detectStatementKind', () => {
	it('recognises each supported statement', () => {
		expect(detectStatementKind(SBI)).toBe('sbi-card');
		expect(detectStatementKind(HDFC_CARD)).toBe('hdfc-card');
		expect(detectStatementKind(HDFC_ACCOUNT)).toBe('hdfc-account');
	});

	it('refuses a document it does not know', () => {
		expect(() => parseStatementLines(['Some other bank', 'Page 1'])).toThrow(StatementParseError);
	});
});

describe('SBI Card', () => {
	const parsed = parseStatementLines(SBI);

	it('reads the card, period and signed rows, stopping at the end of the table', () => {
		expect(parsed.lastDigits).toBe('07');
		expect([parsed.periodStart, parsed.periodEnd]).toEqual(['2026-11-04', '2026-12-03']);
		expect(parsed.rows.map((r) => r.amount)).toEqual([
			100100, 49900, 8982, -15600, -125000, -74400
		]);
	});

	it('gives an undated tax line the date of the row above it', () => {
		const tax = parsed.rows.find((r) => r.description.startsWith('IGST'));
		expect(tax?.date).toBe('2026-11-03');
	});

	it('proves it read everything when the rows add up to the printed totals', () => {
		expect(checkStatement(parsed)).toMatchObject({
			complete: true,
			parsedDebits: 215000,
			parsedCredits: 158982
		});
	});

	it('shows incompleteness when a row is lost', () => {
		const lost = parseStatementLines(SBI.filter((l) => !l.includes('Chai point')));
		expect(checkStatement(lost).complete).toBe(false);
	});
});

describe('HDFC credit card', () => {
	const parsed = parseStatementLines(HDFC_CARD);

	it('reads the card, billing period, times and signs ("+ C" is a credit)', () => {
		expect(parsed.lastDigits).toBe('1234');
		expect([parsed.periodStart, parsed.periodEnd]).toEqual(['2026-10-19', '2026-11-18']);
		expect(parsed.rows.map((r) => [r.date, r.time, r.amount])).toEqual([
			['2026-10-18', '00:00', 50000],
			['2026-11-01', '18:18', -200000],
			['2026-11-05', '00:00', -120000]
		]);
	});

	it('joins a description wrapped above and below the date line, and drops reward points', () => {
		expect(parsed.rows[0].description).toBe(
			'MYNTRA DESIGNS PRIVATEL Bangalore (Ref# VT262930075028390000127)'
		);
		expect(parsed.rows[1].description).toBe('WWW AMAZON INGURGAON');
	});

	it('matches the totals printed on the statement', () => {
		expect(checkStatement(parsed)).toMatchObject({ complete: true, declared: { debits: 320000 } });
	});
});

describe('HDFC bank account (PDF text)', () => {
	const parsed = parseStatementLines(HDFC_ACCOUNT);

	it('tells money in from money out using the running balance', () => {
		expect(parsed.rows.map((r) => r.amount)).toEqual([-80000, 500000, 200000, -120000]);
		expect(parsed.warnings).toEqual([]);
	});

	it('reads account digits, period, the UPI reference and ignores wrapped narration lines', () => {
		expect(parsed.lastDigits).toBe('1234');
		expect([parsed.periodStart, parsed.periodEnd]).toEqual(['2026-11-01', '2026-11-30']);
		expect(parsed.rows[0]).toMatchObject({
			refNo: '111054666191',
			description: expect.any(String)
		});
		expect(parsed.rows[2].refNo).toBeNull();
	});

	it('checks amounts and counts against the statement summary', () => {
		expect(checkStatement(parsed)).toMatchObject({ complete: true });
	});

	it('flags a missing row from the broken balance chain and from the totals', () => {
		const lost = parseStatementLines(HDFC_ACCOUNT.filter((l) => !l.includes('AMAN')));
		expect(lost.warnings.join()).toMatch(/running balance does not follow/);
		expect(checkStatement(lost).complete).toBe(false);
	});
});

describe('HDFC account CSV/Excel', () => {
	// The net-banking download: an account block, the header, a "*****" line, the rows, a summary.
	const grid = [
		['HDFC BANK Ltd.', '', '', '', '', '', 'Statement of accounts'],
		['', '', '', '', 'Account No :50100000001234   OTHER', '', ''],
		['Statement From  :  01/11/2026         To  :  30/11/2026', '', '', '', '', '', ''],
		[
			'Date',
			'Narration',
			'Chq./Ref.No.',
			'Value Dt',
			'Withdrawal Amt.',
			'Deposit Amt.',
			'Closing Balance'
		],
		['********', '*****', '************', '********', '******', '******', '******'],
		['01/11/26', 'UPI-ZERODHA', '0000111054666191', '01/11/26', '800', '', '9200'],
		[
			'01/11/26',
			'UPI-AMAN-PAYMENT FROM PHONE',
			'0000411051143300',
			'01/11/26',
			'',
			'5000',
			'14200'
		],
		['03/11/26', 'NEFT CR-ACME-SALARY', 'YESF363116929547', '03/11/26', '', '2,000.00', '16200'],
		['03/11/26', 'EMI 453413649', '0000000000000', '03/11/26', '1200.00', '', '15000'],
		['', '', '', '', '', '', ''],
		['Opening Balance', '', '', '', 'Debits', 'Credits', 'Closing Bal'],
		['10000', '', '', '', '2000', '7000', '15000'],
		['', '', '', '', 'Dr Count', 'Cr Count', ''],
		['', '', '', '', '2', '2', ''],
		['Generated On:', '04-Dec-2026 10:15', '', '', '', '', '']
	];

	it('finds the header below the account block and signs rows from their column', () => {
		const parsed = parseHdfcAccountGrid(grid);
		expect(parsed.rows.map((r) => r.amount)).toEqual([-80000, 500000, 200000, -120000]);
		expect(parsed.rows[0].refNo).toBe('111054666191');
		expect(parsed.lastDigits).toBe('1234');
		expect([parsed.periodStart, parsed.periodEnd]).toEqual(['2026-11-01', '2026-11-30']);
		expect(parsed.warnings).toEqual([]);
	});

	it('proves completeness from the summary printed under the rows', () => {
		expect(checkStatement(parseHdfcAccountGrid(grid))).toMatchObject({
			complete: true,
			declared: { debits: 200000, credits: 700000, debitCount: 2, creditCount: 2 }
		});
	});

	it('shows a lost row in the totals and in the running balance', () => {
		const lost = parseHdfcAccountGrid(grid.filter((r) => !r[1].includes('AMAN')));
		expect(checkStatement(lost).complete).toBe(false);
		expect(lost.warnings.join()).toMatch(/running balance does not follow/);
	});

	it('still reads a file with no summary, and says the totals could not be checked', () => {
		const parsed = parseHdfcAccountGrid(grid.slice(0, 9));
		expect(parsed.rows).toHaveLength(4);
		expect(checkStatement(parsed).complete).toBeNull();
		expect(parsed.warnings.join()).toMatch(/summary/);
	});

	it('names the columns it needs when they are missing', () => {
		expect(() => parseHdfcAccountGrid([['Foo', 'Bar']])).toThrow(/HDFC account columns/);
	});
});

describe('HDFC account .xls', () => {
	it('opens a legacy Excel 97-2003 workbook and reads it like the other formats', async () => {
		const XLSX = await import('@e965/xlsx');
		const sheet = XLSX.utils.aoa_to_sheet([
			['Statement From  :  01/11/2026         To  :  30/11/2026'],
			[
				'Date',
				'Narration',
				'Chq./Ref.No.',
				'Value Dt',
				'Withdrawal Amt.',
				'Deposit Amt.',
				'Closing Balance'
			],
			['01/11/26', 'UPI-ZERODHA', '0000111054666191', '01/11/26', 800, '', 9200],
			['01/11/26', 'UPI-AMAN', '0000411051143300', '01/11/26', '', 5000, 14200],
			['Opening Balance', '', '', '', 'Debits', 'Credits', 'Closing Bal'],
			[10000, '', '', '', 800, 5000, 14200],
			['', '', '', '', 'Dr Count', 'Cr Count', ''],
			['', '', '', '', 1, 1, '']
		]);
		const workbook = XLSX.utils.book_new();
		XLSX.utils.book_append_sheet(workbook, sheet, 'Sheet1');
		const buffer = XLSX.write(workbook, { type: 'array', bookType: 'biff8' }) as ArrayBuffer;
		const bytes = new Uint8Array(buffer);
		// A real .xls, not a zip: the old compound-file signature.
		expect([...bytes.slice(0, 4)]).toEqual([0xd0, 0xcf, 0x11, 0xe0]);

		const grid = await readXlsGrid(buffer);
		const parsed = parseHdfcAccountGrid(grid);
		expect(parsed.rows.map((r) => r.amount)).toEqual([-80000, 500000]);
		expect(checkStatement(parsed).complete).toBe(true);
	});
});
