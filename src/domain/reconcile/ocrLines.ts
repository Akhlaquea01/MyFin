// Turns OCR word boxes into the same text items pdf.js gives, so a scanned statement goes through
// itemsToLines and the statement parsers unchanged. Pure (no tesseract import) so it is testable.

import type { PdfTextItem } from './pdfLines';

export interface OcrBox {
	x0: number;
	y0: number;
	x1: number;
	y1: number;
}

export interface OcrSymbol {
	text: string;
	bbox: OcrBox;
}

export interface OcrWord {
	text: string;
	bbox: OcrBox;
	symbols?: OcrSymbol[];
}

export interface OcrLine {
	baseline: OcrBox;
	words: OcrWord[];
}

/**
 * The LSTM engine sometimes emits one glyph twice, the copy starting where the original starts
 * (a statement's lone credit marker "C" comes back as "Cc"). Two different letters cannot share a
 * left edge, so a repeat of the same letter that does not move right is dropped.
 */
export function ocrWordText(word: OcrWord): string {
	if (!word.symbols?.length) return word.text;
	const kept: OcrSymbol[] = [];
	for (const symbol of word.symbols) {
		const prev = kept.at(-1);
		const repeat =
			prev &&
			symbol.text.toLowerCase() === prev.text.toLowerCase() &&
			symbol.bbox.x0 <= prev.bbox.x0;
		if (!repeat) kept.push(symbol);
	}
	return kept.map((symbol) => symbol.text).join('');
}

/**
 * Image pixels (origin top-left) become PDF points (origin bottom-left), so itemsToLines' point
 * tolerances hold at any render scale. A word's y is its line's baseline, not its own box bottom,
 * which moves with descenders ("g" vs "a") by more than the same-line tolerance. The baseline is
 * taken at the page's left edge, which undoes a slightly skewed scan: pieces of one row that the
 * OCR read as separate lines (table columns) still land on the same y.
 */
export function ocrLinesToItems(
	lines: OcrLine[],
	pageHeightPx: number,
	scale: number
): PdfTextItem[] {
	// One skew for the page, weighted by line length: a one-word line's own slope is mostly noise.
	let rise = 0;
	let run = 0;
	for (const { baseline } of lines) {
		if (baseline.x1 > baseline.x0) {
			rise += baseline.y1 - baseline.y0;
			run += baseline.x1 - baseline.x0;
		}
	}
	const slope = run > 0 ? rise / run : 0;

	return lines.flatMap(({ baseline, words }) => {
		const y = (pageHeightPx - (baseline.y0 - slope * baseline.x0)) / scale;
		return words
			.map((word) => ({ text: ocrWordText(word), bbox: word.bbox }))
			.filter((word) => word.text.trim() !== '')
			.map((word) => ({
				str: word.text,
				x: word.bbox.x0 / scale,
				y,
				width: (word.bbox.x1 - word.bbox.x0) / scale
			}));
	});
}
