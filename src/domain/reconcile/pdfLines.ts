// Rebuilds visual text lines from pdf.js text items, so the statement parsers read the same rows a
// person sees. Pure (no pdf.js import) so it can be tested without a PDF.

export interface PdfTextItem {
	str: string;
	x: number;
	y: number;
	width: number;
}

/** Items within this many points vertically are one line (a ₹ glyph or a colon sits a point off). */
const SAME_LINE_TOLERANCE = 3;
/** A gap wider than this is a column break, written as two spaces so parsers can split on it. */
const COLUMN_GAP = 6;
const WORD_GAP = 1;

export function itemsToLines(items: PdfTextItem[]): string[] {
	const visible = items.filter((item) => item.str.trim() !== '');
	// Top of the page first, then left to right.
	visible.sort((a, b) => b.y - a.y || a.x - b.x);

	const rows: PdfTextItem[][] = [];
	for (const item of visible) {
		const row = rows.find((r) => Math.abs(r[0].y - item.y) <= SAME_LINE_TOLERANCE);
		if (row) row.push(item);
		else rows.push([item]);
	}

	return rows
		.sort((a, b) => b[0].y - a[0].y)
		.map((row) => {
			row.sort((a, b) => a.x - b.x);
			let line = '';
			let end = row[0].x;
			for (const item of row) {
				const gap = item.x - end;
				if (line) line += gap > COLUMN_GAP ? '  ' : gap > WORD_GAP ? ' ' : '';
				line += item.str.trim();
				end = Math.max(end, item.x + item.width);
			}
			return line;
		});
}
