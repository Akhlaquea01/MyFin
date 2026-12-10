import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { isNativePlatform, share } = vi.hoisted(() => ({
	isNativePlatform: vi.fn(),
	share: vi.fn()
}));

vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform } }));
vi.mock('@capacitor/share', () => ({ Share: { share } }));

import { APP_DOWNLOAD_URL, shareAppLink } from '../../src/lib/shareAppLink';

const webShare = vi.fn();
const writeText = vi.fn();

describe('shareAppLink', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		isNativePlatform.mockReturnValue(false);
		share.mockResolvedValue({});
		webShare.mockResolvedValue(undefined);
		writeText.mockResolvedValue(undefined);
		vi.stubGlobal('navigator', { ...navigator, share: undefined, clipboard: { writeText } });
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('links to the latest GitHub release, which survives new versions', () => {
		expect(APP_DOWNLOAD_URL).toBe('https://github.com/Akhlaquea01/MyFin/releases/latest');
	});

	it('opens the Android share sheet inside the app', async () => {
		isNativePlatform.mockReturnValue(true);

		await expect(shareAppLink()).resolves.toBe('shared');

		expect(share).toHaveBeenCalledWith(expect.objectContaining({ url: APP_DOWNLOAD_URL }));
		expect(writeText).not.toHaveBeenCalled();
	});

	it('reports a dismissed Android share sheet as cancelled', async () => {
		isNativePlatform.mockReturnValue(true);
		share.mockRejectedValue(new Error('Share canceled'));

		await expect(shareAppLink()).resolves.toBe('cancelled');
	});

	it('rethrows other Android share failures', async () => {
		isNativePlatform.mockReturnValue(true);
		share.mockRejectedValue(new Error('boom'));

		await expect(shareAppLink()).rejects.toThrow('boom');
	});

	it('uses the Web Share API in a browser that has it', async () => {
		vi.stubGlobal('navigator', { share: webShare, clipboard: { writeText } });

		await expect(shareAppLink()).resolves.toBe('shared');

		expect(webShare).toHaveBeenCalledWith(expect.objectContaining({ url: APP_DOWNLOAD_URL }));
		expect(writeText).not.toHaveBeenCalled();
	});

	it('treats an aborted web share as cancelled without copying', async () => {
		webShare.mockRejectedValue(new DOMException('Share canceled', 'AbortError'));
		vi.stubGlobal('navigator', { share: webShare, clipboard: { writeText } });

		await expect(shareAppLink()).resolves.toBe('cancelled');
		expect(writeText).not.toHaveBeenCalled();
	});

	it('copies the link when the browser refuses to share', async () => {
		webShare.mockRejectedValue(new DOMException('Not allowed', 'NotAllowedError'));
		vi.stubGlobal('navigator', { share: webShare, clipboard: { writeText } });

		await expect(shareAppLink()).resolves.toBe('copied');
		expect(writeText).toHaveBeenCalledWith(APP_DOWNLOAD_URL);
	});

	it('copies the link when the browser has no Web Share API', async () => {
		await expect(shareAppLink()).resolves.toBe('copied');
		expect(writeText).toHaveBeenCalledWith(APP_DOWNLOAD_URL);
	});

	it('fails when neither sharing nor the clipboard is available', async () => {
		vi.stubGlobal('navigator', {});

		await expect(shareAppLink()).rejects.toThrow('Clipboard is not available.');
	});
});
