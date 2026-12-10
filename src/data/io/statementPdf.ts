import type { PDFDocumentProxy } from 'pdfjs-dist';
import { itemsToLines } from '../../domain/reconcile/pdfLines';
import { ocrLinesToItems, type OcrLine } from '../../domain/reconcile/ocrLines';

/** The PDF needs a password (or the one given was wrong). */
export class PdfPasswordError extends Error {
	incorrect: boolean;
	constructor(incorrect: boolean) {
		super(incorrect ? 'That password did not open the PDF.' : 'This PDF is password-protected.');
		this.incorrect = incorrect;
	}
}

/** Pages are pictures of text (a scan, or a "print to PDF"), so only OCR can read them. */
export class ImageOnlyPdfError extends Error {
	constructor() {
		super('This PDF has no readable text: its pages are pictures, such as a scan.');
	}
}

/** The OCR engine could not be loaded, almost always because its one-time download needs a network. */
export class OcrUnavailableError extends Error {
	constructor() {
		super(
			'Could not load text recognition. Connect to the internet once so MyFin can download it ' +
				'(about 4 MB), then try again. After that it works offline.'
		);
	}
}

/** OCR found no text on any page. */
export class OcrNoTextError extends Error {
	constructor() {
		super(
			'Text recognition found no text in this PDF. Try a clearer scan, or the CSV / Excel download.'
		);
	}
}

async function openPdf<T>(
	data: ArrayBuffer,
	password: string | undefined,
	read: (doc: PDFDocumentProxy) => Promise<T>
): Promise<T> {
	// The legacy build runs on the older WebViews some Android phones still ship.
	const [pdfjs, worker] = await Promise.all([
		import('pdfjs-dist/legacy/build/pdf.mjs'),
		import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url')
	]);
	pdfjs.GlobalWorkerOptions.workerSrc = worker.default;

	// A copy: pdf.js transfers the buffer to its worker, which would empty the caller's `data` and
	// break a second read (a password retry, or OCR after the text read found nothing).
	const task = pdfjs.getDocument({ data: new Uint8Array(data.slice(0)), password });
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
		return await read(doc);
	} finally {
		void task.destroy();
	}
}

/** Reads a statement PDF into text lines. pdf.js is loaded on demand so it costs nothing until used. */
export async function readPdfLines(data: ArrayBuffer, password?: string): Promise<string[]> {
	return openPdf(data, password, async (doc) => {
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
	});
}

/** Tesseract reads statement-size print best at about 300 DPI. */
const OCR_SCALE = 300 / 72;
/** Caps a page's canvas (~45 MB of pixels at this size) so a huge page cannot exhaust a phone's memory. */
const MAX_CANVAS_SIDE = 5000;

export interface OcrOptions {
	/** Called before each page is read, from 1. */
	onPage?: (page: number, pages: number) => void;
	signal?: AbortSignal;
}

/** Settles with the abort reason as soon as `signal` fires: a terminated tesseract job never settles. */
function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	if (!signal) return promise;
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(signal.reason);
		if (signal.aborted) return onAbort();
		signal.addEventListener('abort', onAbort, { once: true });
		promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
	});
}

async function createOcrWorker() {
	const [{ createWorker, OEM }, { simd }] = await Promise.all([
		import('tesseract.js'),
		import('wasm-feature-detect')
	]);
	// Self-hosted (see ocrAssetsPlugin in vite.config.ts); the default CDN is blocked by the CSP.
	const base = new URL('ocr/', document.baseURI).href;
	const core = (await simd()) ? 'tesseract-core-simd-lstm.js' : 'tesseract-core-lstm.js';
	try {
		return await createWorker('eng', OEM.LSTM_ONLY, {
			workerPath: base + 'worker.min.js',
			corePath: base + core,
			langPath: base.replace(/\/$/, ''),
			// worker-src 'self' forbids blob: workers.
			workerBlobURL: false,
			// The PWA's service worker (or the APK itself) already keeps the model; no second copy in IndexedDB.
			cacheMethod: 'none'
		});
	} catch {
		throw new OcrUnavailableError();
	}
}

/**
 * Reads a picture-only statement PDF with on-device OCR, into the same lines `readPdfLines` gives.
 * Slow (seconds per page), so it reports each page and can be cancelled through `signal`.
 */
export async function readPdfLinesWithOcr(
	data: ArrayBuffer,
	password: string | undefined,
	{ onPage, signal }: OcrOptions = {}
): Promise<string[]> {
	return openPdf(data, password, async (doc) => {
		signal?.throwIfAborted();
		const pending = createOcrWorker();
		let worker: Awaited<typeof pending>;
		try {
			// Loading can mean a 4 MB download, so Cancel must work here too.
			worker = await abortable(pending, signal);
		} catch (err) {
			if (signal?.aborted)
				void pending.then(
					(w) => w.terminate(),
					() => undefined
				);
			throw err;
		}
		// Terminating the worker is what actually stops a page mid-recognition.
		const stop = () => void worker.terminate();
		signal?.addEventListener('abort', stop, { once: true });
		try {
			const lines: string[] = [];
			for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber++) {
				signal?.throwIfAborted();
				onPage?.(pageNumber, doc.numPages);
				const page = await doc.getPage(pageNumber);
				const base = page.getViewport({ scale: 1 });
				const scale = Math.min(OCR_SCALE, MAX_CANVAS_SIDE / Math.max(base.width, base.height));
				const viewport = page.getViewport({ scale });
				const canvas = document.createElement('canvas');
				canvas.width = Math.floor(viewport.width);
				canvas.height = Math.floor(viewport.height);
				try {
					await page.render({ canvas, viewport }).promise;
					const { data: result } = await abortable(
						worker.recognize(canvas, {}, { blocks: true }),
						signal
					);
					const ocrLines: OcrLine[] = (result.blocks ?? []).flatMap((block) =>
						block.paragraphs.flatMap((paragraph) => paragraph.lines)
					);
					lines.push(...itemsToLines(ocrLinesToItems(ocrLines, canvas.height, scale)));
				} finally {
					// Frees the pixels now rather than at the next GC; a phone may not have room for two pages.
					canvas.width = 0;
					canvas.height = 0;
					page.cleanup();
				}
			}
			if (lines.length === 0) throw new OcrNoTextError();
			return lines;
		} finally {
			signal?.removeEventListener('abort', stop);
			if (!signal?.aborted) await worker.terminate();
		}
	});
}
