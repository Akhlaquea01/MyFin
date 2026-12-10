import { describe, it, expect } from 'vitest';
import { ocrLinesToItems, ocrWordText, type OcrLine } from '../../src/domain/reconcile/ocrLines';
import { itemsToLines } from '../../src/domain/reconcile/pdfLines';

const box = (x0: number, y0: number, x1: number, y1: number) => ({ x0, y0, x1, y1 });
const line = (baseline: ReturnType<typeof box>, words: [string, number, number][]): OcrLine => ({
	baseline,
	words: words.map(([text, x0, x1]) => ({ text, bbox: box(x0, baseline.y0 - 20, x1, baseline.y0) }))
});

describe('ocrLinesToItems', () => {
	it('converts pixels to points with the origin at the bottom of the page', () => {
		const items = ocrLinesToItems([line(box(40, 100, 400, 100), [['Total', 40, 120]])], 1100, 4);
		expect(items).toEqual([{ str: 'Total', x: 10, y: 250, width: 20 }]);
	});

	it('puts words with and without descenders on one line', () => {
		const ocr: OcrLine = {
			baseline: box(0, 500, 1000, 500),
			words: [
				{ text: 'Shopping', bbox: box(0, 470, 200, 512) },
				{ text: '1,250.00', bbox: box(800, 470, 1000, 500) }
			]
		};
		expect(itemsToLines(ocrLinesToItems([ocr], 3000, 4))).toEqual(['Shopping  1,250.00']);
	});

	it('keeps a skewed row together when the OCR splits it into column pieces', () => {
		// 1.25% skew: the amount column sits 26 px (6.5 pt at 4x) lower, past the same-line tolerance.
		const slope = 0.0125;
		const piece = (x0: number, x1: number, y: number) =>
			box(x0, y + slope * x0, x1, y + slope * x1);
		const left = line(piece(0, 700, 1000), [
			['01/11/2026', 0, 300],
			['AMAZON', 400, 700]
		]);
		// A short piece's own slope is noise; the page's skew comes from the long lines.
		const right = line(box(2100, 1026, 2400, 1036), [['499.00', 2100, 2400]]);
		const next = line(piece(0, 2400, 1100), [
			['02/11/2026', 0, 300],
			['REFUND', 400, 700]
		]);
		expect(itemsToLines(ocrLinesToItems([left, right, next], 3500, 4))).toEqual([
			'01/11/2026  AMAZON  499.00',
			'02/11/2026  REFUND'
		]);
	});

	it('drops blank words and copes with a zero-width baseline', () => {
		const ocr = line(box(50, 200, 50, 200), [
			[' ', 50, 60],
			['Cr', 50, 90]
		]);
		expect(ocrLinesToItems([ocr], 1000, 2)).toEqual([{ str: 'Cr', x: 25, y: 400, width: 20 }]);
	});
});

describe('ocrWordText', () => {
	const sym = (text: string, x0: number, x1: number) => ({ text, bbox: box(x0, 0, x1, 20) });

	it('drops a glyph the engine repeated at the same left edge', () => {
		// As read from a real render: the credit marker "C" came back as "Cc".
		const word = {
			text: 'Cc',
			bbox: box(1722, 0, 1742, 20),
			symbols: [sym('C', 1722, 1732), sym('c', 1722, 1742)]
		};
		expect(ocrWordText(word)).toBe('C');
	});

	it('keeps real double letters and plain words', () => {
		const word = {
			text: 'Tool',
			bbox: box(0, 0, 40, 20),
			symbols: [sym('T', 0, 10), sym('o', 10, 20), sym('o', 20, 30), sym('l', 30, 40)]
		};
		expect(ocrWordText(word)).toBe('Tool');
		expect(ocrWordText({ text: 'D', bbox: box(0, 0, 10, 20) })).toBe('D');
	});
});
