import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { TabbedScreen } from '../../src/components/TabbedScreen';

const at = (path: string) =>
	render(
		<MemoryRouter initialEntries={[path]}>
			<Routes>
				<Route
					path="budgets"
					element={
						<TabbedScreen
							label="Budgets"
							tabs={[
								{ view: null, label: 'Budgets', element: <p>main view</p> },
								{ view: 'variance', label: 'Budget vs. Actual', element: <p>variance view</p> }
							]}
						/>
					}
				/>
			</Routes>
		</MemoryRouter>
	);

describe('TabbedScreen', () => {
	it('shows the main view with no ?view=', () => {
		at('/budgets');
		expect(screen.getByText('main view')).toBeInTheDocument();
		expect(screen.getByRole('link', { name: 'Budgets' })).toHaveAttribute('aria-current', 'page');
	});

	it('shows the view named in ?view= and switches back', async () => {
		at('/budgets?view=variance');
		expect(screen.getByText('variance view')).toBeInTheDocument();
		expect(screen.getByRole('link', { name: 'Budget vs. Actual' })).toHaveAttribute(
			'aria-current',
			'page'
		);
		await userEvent.click(screen.getByRole('link', { name: 'Budgets' }));
		expect(screen.getByText('main view')).toBeInTheDocument();
	});

	it('falls back to the main view for an unknown view', () => {
		at('/budgets?view=nope');
		expect(screen.getByText('main view')).toBeInTheDocument();
	});
});
