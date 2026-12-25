import { Capacitor } from '@capacitor/core';
import { saveAs } from 'file-saver';
import { bytesToBase64 } from './base64';

async function blobToBase64(blob: Blob): Promise<string> {
	return bytesToBase64(new Uint8Array(await blob.arrayBuffer()));
}

/**
 * Hands a generated file to the user: a browser download on the web, the Android share sheet
 * (Save to Drive / Files, or send elsewhere) inside the Capacitor APK.
 *
 * Needed because the Android WebView silently ignores `<a download>` on blob URLs, which is
 * how `file-saver` works — without this, every export and backup button would do nothing in
 * the APK. The plugins are imported lazily so the web bundle never pays for them.
 *
 * Rejects with `Error('Save cancelled.')` when the user dismisses the share sheet, so callers'
 * existing `catch` blocks report it instead of announcing a file that was never saved.
 */
export async function saveFile(blob: Blob, filename: string): Promise<void> {
	if (!Capacitor.isNativePlatform()) {
		saveAs(blob, filename);
		return;
	}

	const [{ Filesystem, Directory }, { Share }] = await Promise.all([
		import('@capacitor/filesystem'),
		import('@capacitor/share')
	]);
	const { uri } = await Filesystem.writeFile({
		path: filename,
		data: await blobToBase64(blob),
		directory: Directory.Cache
	});
	try {
		await Share.share({ title: filename, url: uri, dialogTitle: 'Save or share' });
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		throw new Error(/cancel/i.test(message) ? 'Save cancelled.' : message, { cause: err });
	}
}
