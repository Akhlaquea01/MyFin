import Papa from 'papaparse';
import ExcelJS from 'exceljs';
import { cellToText } from './importService';

/** A CSV as rows of cell text, header and all: a bank's file starts with an account block, so the
 *  header row is not the first one. */
export function readCsvGrid(text: string): string[][] {
	return Papa.parse<string[]>(text, { skipEmptyLines: true }).data;
}

/** The first worksheet of an .xlsx as rows of cell text. */
export async function readXlsxGrid(buffer: ArrayBuffer): Promise<string[][]> {
	const workbook = new ExcelJS.Workbook();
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
