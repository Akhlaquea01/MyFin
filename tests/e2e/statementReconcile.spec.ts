import { test, expect, type Page } from '@playwright/test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { jsPDF } from 'jspdf';
import * as XLSX from '@e965/xlsx';
import { acceptConfirm, openScreen } from './helpers';

// Check a statement: a card statement PDF is read in the browser and lined up against what is
// recorded — one payment is missing, one is recorded twice. The PDF is generated here with the SBI
// Card layout (date, description, amount, C/D), so the real PDF reader runs under the real CSP.

const tmpDir = mkdtempSync(join(tmpdir(), 'myfin-e2e-'));

function sbiStatementPdf(): string {
	const doc = new jsPDF({ unit: 'pt' });
	// Statement-sized text, so columns sit apart as they do on a real statement.
	doc.setFontSize(8);
	const at = (text: string, x: number, y: number) => doc.text(text, x, y);
	at('SBI Card statement', 25, 30);
	at('XXXX XXXX XXXX XX52', 25, 45);
	// Previous balance, credits, purchases, fees, outstanding.
	at('3,000.00', 25, 60);
	at('1,001.00', 120, 60);
	at('5,795.00', 215, 60);
	at('0.00', 310, 60);
	at('7,794.00', 405, 60);
	at('for Statement Period: 01 Nov 26 to 30 Nov 26', 25, 80);
	const rows: [string, string, string, string][] = [
		['04 Nov 26', 'PAYMENT RECEIVED 000DP0000000000000000', '1,001.00', 'C'],
		['03 Nov 26', 'UPI-Flipkart', '156.00', 'D'],
		['05 Nov 26', 'UPI-Chai point', '1,250.00', 'D'],
		['08 Nov 26', 'UPI-Blinkit', '4,389.00', 'D']
	];
	rows.forEach(([date, description, amount, side], i) => {
		const y = 100 + i * 14;
		at(date, 25, y);
		at(description, 90, y);
		at(amount, 380, y);
		at(side, 430, y);
	});
	at('Transactions highlighted in grey color, if any, do not form part of Purchases', 25, 200);
	const path = join(tmpDir, 'sbi-nov.pdf');
	writeFileSync(path, Buffer.from(doc.output('arraybuffer')));
	return path;
}

function csv(name: string, content: string): string {
	const path = join(tmpDir, name);
	writeFileSync(path, content);
	return path;
}

async function pick(page: Page, label: string, option: string) {
	await page.getByLabel(label, { exact: true }).click();
	await page.getByRole('option', { name: option, exact: true }).click();
}

test('finds the missing payment and the duplicate, then both are fixed', async ({ page }) => {
	await page.goto('/');
	await page.getByLabel('Create PIN').fill('717172');
	await page.getByLabel('Confirm PIN').fill('717172');
	await page.getByRole('button', { name: 'Set PIN' }).click();
	await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();

	// A tagged card, so the statement's "•• 52" finds it on its own.
	await page.getByRole('link', { name: 'Accounts' }).click();
	await page.getByRole('button', { name: 'Add account' }).click();
	const dialog = page.getByRole('dialog');
	await dialog.getByLabel('Name').fill('SBI Card');
	await page.getByLabel('Type').click();
	await page.getByRole('option', { name: 'Credit Card', exact: true }).click();
	await dialog.getByLabel('Last 4 digits (optional)').fill('1752');
	await dialog.getByRole('button', { name: 'Add account' }).click();
	await expect(dialog).not.toBeVisible();

	// What is recorded: Flipkart, and the Chai payment twice. Blinkit and the card payment are absent.
	await openScreen(page, 'Data', 'Import');
	await page
		.locator('input[type="file"]')
		.setInputFiles(
			csv(
				'recorded.csv',
				'Date,Description,Amount\n2026-11-03,Flipkart,-156.00\n2026-11-05,Chai,-1250.00\n2026-11-05,Chai again,-1250.00\n'
			)
		);
	await pick(page, 'Account', 'SBI Card');
	await pick(page, 'Date column', 'Date');
	await page.getByLabel('Date format').fill('YYYY-MM-DD');
	await pick(page, 'Amount column', 'Amount');
	await pick(page, 'Description column (optional)', 'Description');
	await page.getByRole('button', { name: /Import \d+ row/ }).click();
	await expect(page.getByText('Created 3 unreviewed transactions')).toBeVisible();

	await openScreen(page, 'Data', 'Check statement');
	// The page loads on demand; its file input must be the one that receives the file.
	await expect(page.getByRole('heading', { name: 'Check a statement' })).toBeVisible();
	await page.locator('input[type="file"]').setInputFiles(sbiStatementPdf());

	// Read completely, and filed on the card by its digits.
	await expect(page.getByText(/Every line was read/)).toBeVisible();
	await expect(page.getByText('Matched to SBI Card by its saved digits')).toBeVisible();
	await expect(page.getByText('2 matched')).toBeVisible();
	await expect(page.getByText('2 missing')).toBeVisible();
	await expect(page.getByText('1 recorded twice')).toBeVisible();

	await page.getByRole('button', { name: 'Add 2 selected' }).click();
	await expect(page.getByText('Added 2 to Review.')).toBeVisible();
	await expect(page.getByText('0 missing')).toBeVisible();

	await page.getByRole('button', { name: 'Delete copy' }).click();
	await acceptConfirm(page, /shows this payment only once/);
	await expect(page.getByText(/Everything on this statement is recorded/)).toBeVisible();
	await expect(page.getByText('4 matched')).toBeVisible();
});

test('says so plainly when the PDF is only a picture', async ({ page }) => {
	await page.goto('/');
	await page.getByLabel('Create PIN').fill('717173');
	await page.getByLabel('Confirm PIN').fill('717173');
	await page.getByRole('button', { name: 'Set PIN' }).click();
	await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();

	// A page with only a drawn rectangle: no text layer at all.
	const doc = new jsPDF({ unit: 'pt' });
	doc.rect(20, 20, 200, 100);
	const path = join(tmpDir, 'picture.pdf');
	writeFileSync(path, Buffer.from(doc.output('arraybuffer')));

	await openScreen(page, 'Data', 'Check statement');
	// The page loads on demand; its file input must be the one that receives the file.
	await expect(page.getByRole('heading', { name: 'Check a statement' })).toBeVisible();
	await page.locator('input[type="file"]').setInputFiles(path);
	await expect(page.getByRole('alert').filter({ hasText: 'pictures' })).toBeVisible();
});

test('reads an HDFC account download in the old .xls format', async ({ page }) => {
	await page.goto('/');
	await page.getByLabel('Create PIN').fill('717174');
	await page.getByLabel('Confirm PIN').fill('717174');
	await page.getByRole('button', { name: 'Set PIN' }).click();
	await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();

	const sheet = XLSX.utils.aoa_to_sheet([
		['Account No :50100000001234   OTHER'],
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
	const path = join(tmpDir, 'account.xls');
	writeFileSync(path, new Uint8Array(XLSX.write(workbook, { type: 'array', bookType: 'biff8' })));

	await openScreen(page, 'Data', 'Check statement');
	await expect(page.getByRole('heading', { name: 'Check a statement' })).toBeVisible();
	// setInputFiles ignores the picker's filter, so check what the file dialog will offer.
	for (const type of ['.pdf', '.csv', '.xls', '.xlsx']) {
		await expect(page.locator('input[type="file"]')).toHaveAttribute(
			'accept',
			new RegExp(`(^|,)\\${type}(,|$)`)
		);
	}
	await page.locator('input[type="file"]').setInputFiles(path);
	await expect(page.getByText(/Every line was read/)).toBeVisible();
	await expect(page.getByText(/HDFC Bank account •• 1234/)).toBeVisible();
});
