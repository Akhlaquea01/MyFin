import type ExcelJS from 'exceljs';

/** An empty workbook. ExcelJS is close to 1 MB, so it loads only when an Excel file is used. */
export async function newWorkbook(): Promise<ExcelJS.Workbook> {
	const { default: Excel } = await import('exceljs');
	return new Excel.Workbook();
}
