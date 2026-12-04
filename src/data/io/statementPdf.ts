import { itemsToLines } from '../../domain/reconcile/pdfLines';

/** The PDF needs a password (or the one given was wrong). */
export class PdfPasswordError extends Error {
	incorrect: boolean;
	constructor(incorrect: boolean) {
		super(incorrect ? 'That password did not open the PDF.' : 'This PDF is password-protected.');
		this.incorrect = incorrect;
	}
}

/** Pages are pictures of text (a "print to PDF" of a web page), so there is nothing to read. */
export class ImageOnlyPdfError extends Error {
	constructor() {
		super(
			'This PDF has no readable text: its pages are pictures. Download the statement again as a ' +
				'CSV or Excel file from net banking, or save the original PDF instead of printing it.'
		);
	}
}

/** Reads a statement PDF into text lines. pdf.js is loaded on demand so it costs nothing until used. */
export async function readPdfLines(data: ArrayBuffer, password?: string): Promise<string[]> {
	// The legacy build runs on the older WebViews some Android phones still ship.
	const [pdfjs, worker] = await Promise.all([
		import('pdfjs-dist/legacy/build/pdf.mjs'),
		import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url')
	]);
	pdfjs.GlobalWorkerOptions.workerSrc = worker.default;

	const task = pdfjs.getDocument({ data: new Uint8Array(data), password });
	try {
		let doc;
		try {
			doc = await task.promise;
		} catch (err) {
			if (err instanceof Error && err.name === 'PasswordException') {
				throw new PdfPasswordError(password !== undefined);
			}
			throw err;
		}
		const lines: string[] = [];
		for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber++) {
			const content = await (await doc.getPage(pageNumber)).getTextContent();
			const items = content.items.flatMap((item) =>
				'str' in item
					? [{ str: item.str, x: item.transform[4], y: item.transform[5], width: item.width }]
					: []
			);
			lines.push(...itemsToLines(items));
		}
		if (lines.length === 0) throw new ImageOnlyPdfError();
		return lines;
	} finally {
		void task.destroy();
	}
}
