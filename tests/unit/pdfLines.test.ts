import { describe, it, expect } from 'vitest';
import { itemsToLines } from '../../src/domain/reconcile/pdfLines';

const item = (str: string, x: number, y: number, width = str.length * 5) => ({ str, x, y, width });

describe('itemsToLines', () => {
	it('groups items into lines top-down and left-to-right', () => {
		const lines = itemsToLines([
			item('1,000.00', 300, 700),
			item('Second', 10, 690),
			item('First', 10, 700)
		]);
		expect(lines).toEqual(['First  1,000.00', 'Second']);
	});

	it('keeps a glyph that sits a point off the baseline on the same line', () => {
		expect(itemsToLines([item(':', 110, 872.5, 2), item('PLACE OF SUPPLY', 49, 871, 55)])).toEqual([
			'PLACE OF SUPPLY :'
		]);
	});

	it('joins adjacent words with one space and separates columns with two', () => {
		const lines = itemsToLines([
			item('UPI-Flipkart', 70, 500, 60),
			item('156.00', 380, 500, 25),
			item('D', 415, 500, 5)
		]);
		expect(lines).toEqual(['UPI-Flipkart  156.00  D']);
	});

	it('ignores empty and whitespace-only items', () => {
		expect(itemsToLines([item('', 0, 10), item(' ', 5, 10), item('Hi', 10, 10)])).toEqual(['Hi']);
	});
});
