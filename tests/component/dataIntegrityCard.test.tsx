import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const mocks = vi.hoisted(() => ({ checkIntegrity: vi.fn(), repairStuckReminders: vi.fn() }));

vi.mock('../../src/context/SessionContext', () => ({
	useSession: () => ({ getEncryptionKey: () => ({}) })
}));
vi.mock('../../src/data/io/integrityService', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../src/data/io/integrityService')>()),
	checkIntegrity: mocks.checkIntegrity,
	repairStuckReminders: mocks.repairStuckReminders
}));

import { DataIntegrityCard } from '../../src/components/DataIntegrityCard';

describe('Check my data: stuck reminders', () => {
	it('offers to reopen them, and only them, then checks again', async () => {
		const counts = { checkedTransactions: 1 };
		mocks.checkIntegrity
			.mockResolvedValueOnce({ ...counts, issues: [{ kind: 'stuck-reminder', eventId: 'e1' }] })
			.mockResolvedValueOnce({ ...counts, issues: [] });
		mocks.repairStuckReminders.mockResolvedValue(1);
		render(<DataIntegrityCard />);

		await userEvent.click(screen.getByRole('button', { name: 'Check now' }));
		const reopen = await screen.findByRole('button', { name: 'Reopen reminders' });
		expect(screen.queryByRole('button', { name: 'Rebuild balances' })).not.toBeInTheDocument();

		await userEvent.click(reopen);
		expect(mocks.repairStuckReminders).toHaveBeenCalledTimes(1);
		expect(mocks.checkIntegrity).toHaveBeenCalledTimes(2);
		expect(screen.queryByRole('button', { name: 'Reopen reminders' })).not.toBeInTheDocument();
	});
});
