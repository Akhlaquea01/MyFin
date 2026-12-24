import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

const mocks = vi.hoisted(() => ({ native: false }));

vi.mock('../../src/context/SessionContext', () => ({
	useSession: () => ({ getEncryptionKey: () => null })
}));
vi.mock('../../src/lib/native/nativeAppUpdate', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../src/lib/native/nativeAppUpdate')>()),
	isNativeAppUpdateAvailable: () => mocks.native
}));

import { SecurityPage } from '../../src/pages/SecurityPage';

describe('Security page: internet access', () => {
	it('explains the Android permission in the Android app only', async () => {
		const { unmount } = render(<SecurityPage />);
		expect(await screen.findByRole('heading', { name: 'Security' })).toBeInTheDocument();
		expect(screen.queryByText('Internet access')).not.toBeInTheDocument();
		unmount();

		mocks.native = true;
		render(<SecurityPage />);
		expect(await screen.findByText('Internet access')).toBeInTheDocument();
	});
});
