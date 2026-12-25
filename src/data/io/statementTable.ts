import Papa from 'papaparse';
import { newWorkbook } from './excelWorkbook';
import { cellToText } from './importService';

/** A CSV as rows of cell text, header and all: a bank's file starts with an account block, so the
 *  header row is not the first one. */
export function readCsvGrid(text: string): string[][] {
	return Papa.parse<string[]>(text, { skipEmptyLines: true }).data;
}

/** The first worksheet of an .xlsx as rows of cell text. */
export async function readXlsxGrid(buffer: ArrayBuffer): Promise<string[][]> {
	const workbook = await newWorkbook();
	await workbook.xlsx.load(buffer);
	const sheet = workbook.worksheets[0];
	if (!sheet) return [];
	const grid: string[][] = [];
	sheet.eachRow({ includeEmpty: false }, (row) => {
		const cells: string[] = [];
		row.eachCell({ includeEmpty: true }, (cell, col) => {
			cells[col - 1] = cellToText(cell.value);
		});
		grid.push(Array.from(cells, (c) => c ?? ''));
	});
	return grid;
}

/** The first sheet of a legacy .xls (Excel 97-2003) as rows of cell text. Loaded on demand. */
export async function readXlsGrid(buffer: ArrayBuffer): Promise<string[][]> {
	const XLSX = await import('@e965/xlsx');
	const workbook = XLSX.read(new Uint8Array(buffer), { type: 'array' });
	const sheet = workbook.Sheets[workbook.SheetNames[0]];
	if (!sheet) return [];
	return XLSX.utils
		.sheet_to_json<unknown[]>(sheet, { header: 1, raw: false, defval: '' })
		.map((row) => row.map((cell) => String(cell ?? '')));
}
