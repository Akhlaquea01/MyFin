import { Capacitor } from '@capacitor/core';

// The release page, not the .apk itself: asset names carry the version, so only this URL stays
// valid as new builds are published. It lists the APK under "Assets".
export const APP_DOWNLOAD_URL = 'https://github.com/Akhlaquea01/MyFin/releases/latest';

const SHARE_TITLE = 'MyFin';
const SHARE_TEXT = 'MyFin, a private offline-first finance app. Download the Android APK here:';

export type ShareAppLinkResult = 'shared' | 'copied' | 'cancelled';

function isCancel(err: unknown): boolean {
	if (err instanceof DOMException && err.name === 'AbortError') return true;
	const message = err instanceof Error ? err.message : String(err);
	return /cancel/i.test(message);
}

/**
 * Shares the APK download link: the Android share sheet in the app, the Web Share API where the
 * browser has it, otherwise the link is copied to the clipboard.
 */
export async function shareAppLink(): Promise<ShareAppLinkResult> {
	if (Capacitor.isNativePlatform()) {
		const { Share } = await import('@capacitor/share');
		try {
			await Share.share({
				title: SHARE_TITLE,
				text: SHARE_TEXT,
				url: APP_DOWNLOAD_URL,
				dialogTitle: 'Share MyFin'
			});
			return 'shared';
		} catch (err) {
			if (isCancel(err)) return 'cancelled';
			throw err;
		}
	}

	if (typeof navigator.share === 'function') {
		try {
			await navigator.share({ title: SHARE_TITLE, text: SHARE_TEXT, url: APP_DOWNLOAD_URL });
			return 'shared';
		} catch (err) {
			if (isCancel(err)) return 'cancelled';
			// Desktop browsers can expose share() yet refuse it (no share targets): copy instead.
		}
	}

	if (!navigator.clipboard) throw new Error('Clipboard is not available.');
	await navigator.clipboard.writeText(APP_DOWNLOAD_URL);
	return 'copied';
}
