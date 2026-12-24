import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const mocks = vi.hoisted(() => ({
	available: false,
	shareAppLink: vi.fn(),
	toastSuccess: vi.fn(),
	toastError: vi.fn()
}));

vi.mock('../../src/lib/shareAppLink', () => ({ shareAppLink: mocks.shareAppLink }));
vi.mock('sonner', () => ({ toast: { success: mocks.toastSuccess, error: mocks.toastError } }));

vi.mock('../../src/hooks/useQuickTour', () => ({ useQuickTour: () => ({ startTour: vi.fn() }) }));
vi.mock('../../src/lib/native/nativeAppUpdate', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../src/lib/native/nativeAppUpdate')>()),
	isNativeAppUpdateAvailable: () => mocks.available
}));

import { AboutPage } from '../../src/pages/AboutPage';

describe('About page: app updates', () => {
	beforeEach(() => {
		mocks.available = false;
		vi.clearAllMocks();
	});

	it('shows the version but no update card in a browser or installed PWA', () => {
		render(<AboutPage />);
		expect(screen.getByRole('heading', { name: 'About' })).toBeInTheDocument();
		expect(screen.getByText(__APP_VERSION__)).toBeInTheDocument();
		expect(screen.getByText(/^\d{4}-\d{2}-\d{2} \([0-9a-f]+\)$/)).toBeInTheDocument();
		expect(screen.queryByText('App updates')).not.toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Check for updates' })).not.toBeInTheDocument();
	});

	it('shows the update card inside the Android app', () => {
		mocks.available = true;
		render(<AboutPage />);
		expect(screen.getByText('App updates')).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Check for updates' })).toBeEnabled();
	});
});

describe('About page: share app', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('shares the download link and confirms only when it was copied', async () => {
		mocks.shareAppLink.mockResolvedValue('copied');
		render(<AboutPage />);

		await userEvent.click(screen.getByRole('button', { name: 'Share app' }));

		expect(mocks.shareAppLink).toHaveBeenCalledTimes(1);
		expect(mocks.toastSuccess).toHaveBeenCalledWith('Download link copied.');
	});

	it('stays quiet after the share sheet is used or dismissed', async () => {
		mocks.shareAppLink.mockResolvedValue('cancelled');
		render(<AboutPage />);

		await userEvent.click(screen.getByRole('button', { name: 'Share app' }));

		expect(mocks.toastSuccess).not.toHaveBeenCalled();
		expect(mocks.toastError).not.toHaveBeenCalled();
	});

	it('reports a failure to share', async () => {
		mocks.shareAppLink.mockRejectedValue(new Error('boom'));
		render(<AboutPage />);

		await userEvent.click(screen.getByRole('button', { name: 'Share app' }));

		expect(mocks.toastError).toHaveBeenCalledWith('Could not share the download link.');
	});
});
