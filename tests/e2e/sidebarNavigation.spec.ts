import { test, expect } from '@playwright/test';
import { openScreen } from './helpers';

// The sidebar lists the everyday money screens one by one and every other group as one entry
// (Categories, Plan, Wealth, Insights, Data, Settings). Each entry opens its first screen, and a
// strip along the top of the page reaches the others.

test('the sidebar has eleven entries, each group reaching its screens through a tab strip', async ({
	page
}) => {
	await page.goto('/');
	await page.getByLabel('Create PIN').fill('518203');
	await page.getByLabel('Confirm PIN').fill('518203');
	await page.getByRole('button', { name: 'Set PIN' }).click();
	await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();

	const sidebar = page.locator('aside');
	await expect(sidebar.locator('nav p')).toHaveText(['Money', 'Track', 'Manage']);
	await expect(sidebar.locator('nav a')).toHaveText([
		'Dashboard',
		'Alerts',
		'Transactions',
		'Review',
		'Accounts',
		'Categories',
		'Plan',
		'Wealth',
		'Insights',
		'Data',
		'Settings'
	]);

	// Data opens Import; its strip lists the rest and marks the open one.
	await sidebar.getByRole('link', { name: 'Data', exact: true }).click();
	await expect(page.getByRole('heading', { name: 'Import Transactions' })).toBeVisible();
	const dataStrip = page.getByRole('navigation', { name: 'Data screens' });
	await expect(dataStrip.getByRole('link')).toHaveText([
		'Import',
		'Quick Add',
		'Bulk import',
		'Check statement',
		'Export',
		'Backup'
	]);
	await expect(dataStrip.getByRole('link', { name: 'Import', exact: true })).toHaveAttribute(
		'aria-current',
		'page'
	);
	await expect(sidebar.getByRole('link', { name: 'Data', exact: true })).toHaveAttribute(
		'aria-current',
		'page'
	);

	await dataStrip.getByRole('link', { name: 'Backup' }).click();
	await expect(page.getByRole('heading', { name: 'Backup & Restore' })).toBeVisible();
	// Still inside Data: the entry stays highlighted while its other screens are open.
	await expect(sidebar.getByRole('link', { name: 'Data', exact: true })).toHaveAttribute(
		'aria-current',
		'page'
	);

	await openScreen(page, 'Settings', 'Notifications');
	await expect(page.getByRole('heading', { name: 'Notifications' })).toBeVisible();
	await expect(sidebar.getByRole('link', { name: 'Data', exact: true })).not.toHaveAttribute(
		'aria-current',
		'page'
	);
	await expect(sidebar.getByRole('link', { name: 'Settings', exact: true })).toHaveAttribute(
		'aria-current',
		'page'
	);

	await openScreen(page, 'Plan', 'Recurring');
	await expect(page).toHaveURL(/\/recurring$/);
	await openScreen(page, 'Wealth', 'People');
	await expect(page).toHaveURL(/\/people$/);
	await openScreen(page, 'Categories', 'Auto-Categorize');
	await expect(page).toHaveURL(/\/categorization-rules$/);

	// The money screens the sidebar lists one by one carry no strip on a desktop screen.
	await sidebar.getByRole('link', { name: 'Accounts', exact: true }).click();
	await expect(page).toHaveURL(/\/accounts$/);
	await expect(page.getByRole('navigation', { name: /screens$/ })).toHaveCount(0);
});
