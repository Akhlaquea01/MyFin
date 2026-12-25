import { useEffect, useState } from 'react';
import { Controller, useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { LineChart, Minus, Pencil, Plus, Trash2, TrendingDown, TrendingUp } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Label } from '../components/ui/label';
import { Badge } from '../components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '../components/ui/card';
import {
	Dialog,
	DialogContent,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger
} from '../components/ui/dialog';
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue
} from '../components/ui/select';
import { useSession } from '../context/SessionContext';
import { detachPurposeTarget } from '../domain/transactions/purposeEngine';
import { AccountRepository } from '../data/dexie/accountRepository';
import {
	InvestmentHoldingRepository,
	InvestmentValuationRepository
} from '../data/dexie/wealthRepository';
import { HoldingEditDialog } from '../components/HoldingEditDialog';
import {
	computePortfolioSummary,
	recordPurchase,
	recordSale,
	recordValuation,
	totalRealizedGain
} from '../domain/wealth/wealthEngine';
import { INVESTMENT_TYPE_LABELS as TYPE_LABELS } from '../domain/wealth/investmentTypeLabels';
import { todayLocalISO } from '../domain/shared/dateMath';
import type { Account, InvestmentHolding, InvestmentType } from '../domain/entities';
import {
	formatMinorUnits,
	isNonNegativeMoney,
	isPositiveMoney,
	parseMoneyOrZero
} from '../domain/shared/money';
import { useConfirm } from '../lib/confirm';
import { formatMoney } from '../domain/shared/money';
import { SegmentedBar } from '../components/charts/SegmentedBar';

/** One fixed hue per kind of holding, so "Stocks" is the same colour on every visit. */
const TYPE_COLORS: Record<InvestmentType, string> = {
	stock: 'var(--cat-1)',
	mutual_fund: 'var(--cat-2)',
	etf: 'var(--cat-3)',
	bond: 'var(--cat-4)',
	fixed_deposit: 'var(--cat-5)',
	crypto: 'var(--cat-7)',
	other: 'var(--muted-foreground)'
};

function isPositiveUnits(raw: string): boolean {
	const n = Number(raw);
	return Number.isFinite(n) && n > 0;
}

function parseUnits(raw: string): number {
	const n = Number(raw);
	return Number.isFinite(n) ? n : 0;
}

const holdingSchema = z.object({
	name: z.string().trim().min(1, 'Name is required.'),
	type: z.enum(['stock', 'mutual_fund', 'etf', 'bond', 'fixed_deposit', 'crypto', 'other']),
	units: z.string().refine(isPositiveUnits, 'Enter a positive number of units.'),
	avgPrice: z.string().refine((v) => isPositiveMoney(v), 'Enter a positive price per unit.')
});
type HoldingFormValues = z.infer<typeof holdingSchema>;

const valuationSchema = z.object({
	value: z.string().refine((v) => isNonNegativeMoney(v || '0'), 'Enter a valid amount.')
});
type ValuationFormValues = z.infer<typeof valuationSchema>;

/** The account picker's "no account" choice: the trade is recorded on the holding alone. */
const NO_ACCOUNT = '__none__';

const purchaseSchema = z.object({
	units: z.string().refine(isPositiveUnits, 'Enter a positive number of units.'),
	price: z.string().refine((v) => isPositiveMoney(v), 'Enter a positive price per unit.'),
	date: z.string().min(1, 'Choose a date.'),
	accountId: z.string()
});
type PurchaseFormValues = z.infer<typeof purchaseSchema>;

const saleSchema = z
	.object({
		units: z.string().refine(isPositiveUnits, 'Enter a positive number of units.'),
		date: z.string().min(1, 'Choose a date.'),
		accountId: z.string(),
		price: z.string()
	})
	.superRefine((values, ctx) => {
		// The proceeds are units × price, so an account needs a price to know how much arrives.
		if (values.accountId !== NO_ACCOUNT && !isPositiveMoney(values.price)) {
			ctx.addIssue({
				code: 'custom',
				path: ['price'],
				message: 'Enter the sale price per unit to record the proceeds.'
			});
		}
	});
type SaleFormValues = z.infer<typeof saleSchema>;

const purchaseDefaults = (): PurchaseFormValues => ({
	units: '',
	price: '',
	date: todayLocalISO(),
	accountId: NO_ACCOUNT
});
const saleDefaults = (): SaleFormValues => ({
	units: '',
	price: '',
	date: todayLocalISO(),
	accountId: NO_ACCOUNT
});

function formatUnits(units: number): string {
	return units.toLocaleString(undefined, { maximumFractionDigits: 4 });
}

function formatPercent(percent: number | null): string {
	if (percent === null) return '—';
	return `${percent >= 0 ? '+' : ''}${percent.toFixed(2)}%`;
}

// User Story 7 (P7): investment holdings with periodic valuations (FR-032).
// Spec 016 adds a fixed Type dropdown plus units/average-price tracking with weighted-average
// recalculation on additional purchases and a validated sale/decrease path (FR-015-FR-021).
export function InvestmentsPage() {
	const { getEncryptionKey } = useSession();
	const key = getEncryptionKey();
	const confirm = useConfirm();

	const [holdings, setHoldings] = useState<InvestmentHolding[]>([]);
	// Where a trade's money can come from or go to: never a credit card.
	const [accounts, setAccounts] = useState<Account[]>([]);
	const [valuesWithSource, setValuesWithSource] = useState<
		Record<string, { value: number; isEstimate: boolean }>
	>({});
	const [loading, setLoading] = useState(true);
	const [dialogOpen, setDialogOpen] = useState(false);
	const [valuationTarget, setValuationTarget] = useState<InvestmentHolding | null>(null);
	const [purchaseTarget, setPurchaseTarget] = useState<InvestmentHolding | null>(null);
	const [saleTarget, setSaleTarget] = useState<InvestmentHolding | null>(null);
	const [editTarget, setEditTarget] = useState<InvestmentHolding | null>(null);

	const holdingForm = useForm<HoldingFormValues>({
		resolver: zodResolver(holdingSchema),
		defaultValues: { name: '', type: 'stock', units: '', avgPrice: '' }
	});
	const valuationForm = useForm<ValuationFormValues>({
		resolver: zodResolver(valuationSchema),
		defaultValues: { value: '0' }
	});
	const purchaseForm = useForm<PurchaseFormValues>({
		resolver: zodResolver(purchaseSchema),
		defaultValues: purchaseDefaults()
	});
	const saleForm = useForm<SaleFormValues>({
		resolver: zodResolver(saleSchema),
		defaultValues: saleDefaults()
	});

	async function refresh() {
		setLoading(true);
		try {
			const [list, allAccounts] = await Promise.all([
				InvestmentHoldingRepository.list(key),
				AccountRepository.list(key, false)
			]);
			setHoldings(list);
			setAccounts(allAccounts.filter((a) => a.type !== 'credit_card'));
			const values = await Promise.all(
				list.map((h) => InvestmentValuationRepository.latestValueWithSource(key, h))
			);
			setValuesWithSource(Object.fromEntries(list.map((h, i) => [h.id, values[i]])));
		} catch (err) {
			toast.error(err instanceof Error ? err.message : 'Could not load this page.');
		} finally {
			setLoading(false);
		}
	}

	useEffect(() => {
		void refresh();
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	async function onAddHolding(values: HoldingFormValues) {
		try {
			const units = parseUnits(values.units);
			const avgPrice = parseMoneyOrZero(values.avgPrice);
			await InvestmentHoldingRepository.create(key, {
				name: values.name,
				type: values.type,
				costBasis: Math.round(units * avgPrice),
				units,
				avgPrice
			});
			holdingForm.reset({ name: '', type: 'stock', units: '', avgPrice: '' });
			setDialogOpen(false);
			toast.success('Holding added');
			await refresh();
		} catch (err) {
			toast.error(err instanceof Error ? err.message : 'Could not add holding.');
		}
	}

	async function onAddValuation(values: ValuationFormValues) {
		if (!valuationTarget) return;
		try {
			// Same-day entries replace each other, so re-entering today's value corrects it.
			await recordValuation(key, valuationTarget.id, {
				date: todayLocalISO(),
				value: parseMoneyOrZero(values.value)
			});
			valuationForm.reset();
			setValuationTarget(null);
			toast.success('Valuation recorded');
			await refresh();
		} catch (err) {
			toast.error(err instanceof Error ? err.message : 'Could not record valuation.');
		}
	}

	function accountName(id: string): string {
		return accounts.find((a) => a.id === id)?.name ?? 'the account';
	}

	function openPurchase(holding: InvestmentHolding) {
		purchaseForm.reset(purchaseDefaults());
		setPurchaseTarget(holding);
	}

	function openSale(holding: InvestmentHolding) {
		saleForm.reset(saleDefaults());
		setSaleTarget(holding);
	}

	async function onPurchase(values: PurchaseFormValues) {
		if (!purchaseTarget) return;
		try {
			const units = parseUnits(values.units);
			const price = parseMoneyOrZero(values.price);
			const accountId = values.accountId === NO_ACCOUNT ? null : values.accountId;
			await recordPurchase(key, purchaseTarget.id, {
				units,
				price,
				date: values.date,
				accountId
			});
			purchaseForm.reset(purchaseDefaults());
			setPurchaseTarget(null);
			toast.success(
				accountId
					? `Purchase recorded — ${formatMoney(Math.round(units * price))} taken from ${accountName(accountId)}`
					: 'Purchase recorded'
			);
			await refresh();
		} catch (err) {
			toast.error(err instanceof Error ? err.message : 'Could not record purchase.');
		}
	}

	async function onSale(values: SaleFormValues) {
		if (!saleTarget) return;
		try {
			const units = parseUnits(values.units);
			const accountId = values.accountId === NO_ACCOUNT ? null : values.accountId;
			const price = accountId ? parseMoneyOrZero(values.price) : null;
			await recordSale(key, saleTarget.id, { units, price, date: values.date, accountId });
			saleForm.reset(saleDefaults());
			setSaleTarget(null);
			toast.success(
				accountId && price
					? `Sale recorded — ${formatMoney(Math.round(units * price))} added to ${accountName(accountId)}`
					: 'Sale recorded'
			);
			await refresh();
		} catch (err) {
			toast.error(err instanceof Error ? err.message : 'Could not record sale.');
		}
	}

	/** Opens "Update value" showing what the holding is currently worth, not a zero to overwrite. */
	function openValuation(holding: InvestmentHolding) {
		const current = valuesWithSource[holding.id]?.value ?? holding.costBasis;
		valuationForm.reset({ value: formatMinorUnits(current) });
		setValuationTarget(holding);
	}

	async function remove(holding: InvestmentHolding) {
		if (
			!(await confirm({
				message: `Delete ${holding.name} and its recorded values? It stops counting toward your portfolio and net worth. This cannot be undone.`,
				confirmLabel: 'Delete holding',
				destructive: true
			}))
		) {
			return;
		}
		try {
			await InvestmentHoldingRepository.remove(holding.id);
			await detachPurposeTarget(key, 'investment', holding.id);
			toast.success(`${holding.name} deleted`);
			await refresh();
		} catch (err) {
			toast.error(err instanceof Error ? err.message : 'Could not delete holding.');
		}
	}

	// FR-016/FR-017: computed client-side over data already loaded above — no extra fetch.
	const portfolioSummary = computePortfolioSummary(
		holdings,
		new Map(Object.entries(valuesWithSource))
	);
	const realized = totalRealizedGain(holdings);

	return (
		<div className="mx-auto max-w-3xl px-4 py-8 sm:px-6">
			<div className="mb-6 flex items-center justify-between">
				<h1 className="text-2xl font-semibold tracking-tight">Investments</h1>
				<Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
					<DialogTrigger asChild>
						<Button>
							<Plus /> Add holding
						</Button>
					</DialogTrigger>
					<DialogContent>
						<DialogHeader>
							<DialogTitle>New holding</DialogTitle>
						</DialogHeader>
						<form className="flex flex-col gap-4" onSubmit={holdingForm.handleSubmit(onAddHolding)}>
							<div className="flex flex-col gap-1.5">
								<Label htmlFor="holding-name">Name</Label>
								<Input id="holding-name" {...holdingForm.register('name')} />
								{holdingForm.formState.errors.name && (
									<p className="text-sm text-destructive">
										{holdingForm.formState.errors.name.message}
									</p>
								)}
							</div>
							<div className="flex flex-col gap-1.5">
								<Label htmlFor="holding-type">Type</Label>
								<Controller
									control={holdingForm.control}
									name="type"
									render={({ field }) => (
										<Select value={field.value} onValueChange={field.onChange}>
											<SelectTrigger id="holding-type" className="w-full">
												<SelectValue />
											</SelectTrigger>
											<SelectContent>
												{Object.entries(TYPE_LABELS).map(([value, label]) => (
													<SelectItem key={value} value={value}>
														{label}
													</SelectItem>
												))}
											</SelectContent>
										</Select>
									)}
								/>
							</div>
							<div className="grid grid-cols-2 gap-3">
								<div className="flex flex-col gap-1.5">
									<Label htmlFor="holding-units">Units</Label>
									<Input
										id="holding-units"
										type="number"
										step="any"
										{...holdingForm.register('units')}
									/>
									{holdingForm.formState.errors.units && (
										<p className="text-sm text-destructive">
											{holdingForm.formState.errors.units.message}
										</p>
									)}
								</div>
								<div className="flex flex-col gap-1.5">
									<Label htmlFor="holding-avg-price">Avg. price / unit</Label>
									<Input
										id="holding-avg-price"
										type="number"
										step="0.01"
										{...holdingForm.register('avgPrice')}
									/>
									{holdingForm.formState.errors.avgPrice && (
										<p className="text-sm text-destructive">
											{holdingForm.formState.errors.avgPrice.message}
										</p>
									)}
								</div>
							</div>
							<DialogFooter>
								<Button type="submit" disabled={holdingForm.formState.isSubmitting}>
									Add holding
								</Button>
							</DialogFooter>
						</form>
					</DialogContent>
				</Dialog>
			</div>

			{!loading && holdings.length > 0 && (
				<Card className="mb-6">
					<CardHeader className="pb-2">
						<CardTitle className="text-sm font-medium text-muted-foreground">
							Portfolio Summary
						</CardTitle>
					</CardHeader>
					<CardContent>
						<p className="font-mono text-2xl font-semibold">
							{formatMoney(portfolioSummary.totalCurrentValue)}
						</p>
						<div className="mt-1 flex items-center gap-2 text-sm">
							<span className="text-muted-foreground">
								Invested {formatMoney(portfolioSummary.totalInvested)}
							</span>
							<span
								className={`flex items-center gap-1 font-mono ${
									portfolioSummary.totalGainLoss >= 0
										? 'text-emerald-600 dark:text-emerald-400'
										: 'text-destructive'
								}`}
							>
								{portfolioSummary.totalGainLoss >= 0 ? (
									<TrendingUp className="size-3.5" />
								) : (
									<TrendingDown className="size-3.5" />
								)}
								{formatMoney(portfolioSummary.totalGainLoss)} (
								{formatPercent(portfolioSummary.totalGainLossPercent)})
							</span>
						</div>
						{realized !== null && (
							<p className="mt-1 text-sm text-muted-foreground">
								Realized {realized >= 0 ? 'gain' : 'loss'} on sales{' '}
								<span
									className={`font-mono ${
										realized >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-destructive'
									}`}
								>
									{formatMoney(Math.abs(realized))}
								</span>
							</p>
						)}
						{Object.keys(portfolioSummary.byType).length > 1 && (
							<SegmentedBar
								className="mt-4"
								showLegend={false}
								format={formatMoney}
								segments={(
									Object.entries(portfolioSummary.byType) as [
										InvestmentType,
										(typeof portfolioSummary.byType)[InvestmentType]
									][]
								)
									.filter(([, typeSummary]) => !!typeSummary && typeSummary.currentValue > 0)
									.map(([type, typeSummary]) => ({
										label: TYPE_LABELS[type],
										value: typeSummary!.currentValue,
										color: TYPE_COLORS[type]
									}))}
							/>
						)}
						{Object.keys(portfolioSummary.byType).length > 1 && (
							<dl className="mt-4 flex flex-col gap-1.5 border-t pt-3 text-sm">
								{(
									Object.entries(portfolioSummary.byType) as [
										InvestmentType,
										(typeof portfolioSummary.byType)[InvestmentType]
									][]
								).map(
									([type, typeSummary]) =>
										typeSummary && (
											<div key={type} className="flex items-center justify-between">
												<dt className="flex items-center gap-2 text-muted-foreground">
													<span
														aria-hidden
														className="size-2.5 shrink-0 rounded-full"
														style={{ backgroundColor: TYPE_COLORS[type] }}
													/>
													{TYPE_LABELS[type]}
													{typeSummary.hasEstimatedValue && (
														<span className="ml-1 text-xs italic">(est.)</span>
													)}
												</dt>
												<dd className="font-mono">
													{formatMoney(typeSummary.currentValue)}{' '}
													<span className="text-xs text-muted-foreground">
														({formatPercent(typeSummary.gainLossPercent)})
													</span>
												</dd>
											</div>
										)
								)}
							</dl>
						)}
					</CardContent>
				</Card>
			)}

			{loading ? (
				<p className="text-sm text-muted-foreground">Loading…</p>
			) : holdings.length === 0 ? (
				<Card className="border-dashed">
					<CardContent className="flex flex-col items-center gap-2 py-10 text-center">
						<LineChart className="size-8 text-muted-foreground" />
						<p className="text-sm text-muted-foreground">No holdings yet.</p>
					</CardContent>
				</Card>
			) : (
				<div className="grid gap-4 sm:grid-cols-2">
					{holdings.map((holding) => {
						const valueEntry = valuesWithSource[holding.id];
						return (
							<Card key={holding.id}>
								<CardHeader className="pb-2">
									<div className="flex items-start justify-between gap-2">
										<CardTitle className="text-base">{holding.name}</CardTitle>
										<div className="flex shrink-0 items-center">
											<Button
												size="icon-sm"
												variant="ghost"
												aria-label={`Edit ${holding.name}`}
												onClick={() => setEditTarget(holding)}
											>
												<Pencil />
											</Button>
											<Button
												size="icon-sm"
												variant="ghost"
												aria-label={`Delete ${holding.name}`}
												onClick={() => void remove(holding)}
											>
												<Trash2 className="text-destructive" />
											</Button>
										</div>
									</div>
									<Badge variant="secondary" className="mt-1 w-fit">
										{TYPE_LABELS[holding.type] ?? holding.type}
									</Badge>
								</CardHeader>
								<CardContent className="flex flex-col gap-2">
									<p className="font-mono text-xl font-semibold">
										{formatMoney(valueEntry?.value ?? holding.costBasis)}
										{valueEntry?.isEstimate && (
											<span className="ml-2 align-middle text-xs font-normal text-muted-foreground italic">
												estimated (cost basis)
											</span>
										)}
									</p>
									{holding.units !== undefined && holding.avgPrice !== undefined ? (
										<p className="text-xs text-muted-foreground">
											{formatUnits(holding.units)} units @ {formatMoney(holding.avgPrice)} avg ·
											cost basis {formatMoney(holding.costBasis)}
										</p>
									) : (
										<p className="text-xs text-muted-foreground italic">
											No unit data (legacy holding) · cost basis {formatMoney(holding.costBasis)}
										</p>
									)}
									<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
										<Button
											variant="link"
											size="sm"
											className="h-auto p-0"
											onClick={() => openValuation(holding)}
										>
											Update value
										</Button>
										<Button
											variant="link"
											size="sm"
											className="h-auto p-0"
											onClick={() => openPurchase(holding)}
										>
											<Plus className="size-3" /> Buy more units
										</Button>
										<Button
											variant="link"
											size="sm"
											className="h-auto p-0"
											onClick={() => openSale(holding)}
										>
											<Minus className="size-3" /> Sell units
										</Button>
									</div>
								</CardContent>
							</Card>
						);
					})}
				</div>
			)}

			{editTarget && (
				<HoldingEditDialog
					key={editTarget.id}
					holding={editTarget}
					onOpenChange={(open) => !open && setEditTarget(null)}
					onChanged={() => void refresh()}
				/>
			)}

			<Dialog open={!!valuationTarget} onOpenChange={(open) => !open && setValuationTarget(null)}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Update value — {valuationTarget?.name}</DialogTitle>
					</DialogHeader>
					<form
						className="flex flex-col gap-4"
						onSubmit={valuationForm.handleSubmit(onAddValuation)}
					>
						<div className="flex flex-col gap-1.5">
							<Label htmlFor="valuation-value">Current value</Label>
							<Input
								id="valuation-value"
								type="number"
								step="0.01"
								{...valuationForm.register('value')}
							/>
						</div>
						<DialogFooter>
							<Button type="submit" disabled={valuationForm.formState.isSubmitting}>
								Save
							</Button>
						</DialogFooter>
					</form>
				</DialogContent>
			</Dialog>

			<Dialog open={!!purchaseTarget} onOpenChange={(open) => !open && setPurchaseTarget(null)}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Buy more units — {purchaseTarget?.name}</DialogTitle>
					</DialogHeader>
					<form className="flex flex-col gap-4" onSubmit={purchaseForm.handleSubmit(onPurchase)}>
						<p className="text-sm text-muted-foreground">
							Units and average price are recalculated as a unit-weighted average across the
							existing and new purchase. If you have recorded a value for this holding, it goes up
							by what this purchase costs.
						</p>
						<div className="grid grid-cols-2 gap-3">
							<div className="flex flex-col gap-1.5">
								<Label htmlFor="purchase-units">Units purchased</Label>
								<Input
									id="purchase-units"
									type="number"
									step="any"
									{...purchaseForm.register('units')}
								/>
								{purchaseForm.formState.errors.units && (
									<p className="text-sm text-destructive">
										{purchaseForm.formState.errors.units.message}
									</p>
								)}
							</div>
							<div className="flex flex-col gap-1.5">
								<Label htmlFor="purchase-price">Price / unit</Label>
								<Input
									id="purchase-price"
									type="number"
									step="0.01"
									{...purchaseForm.register('price')}
								/>
								{purchaseForm.formState.errors.price && (
									<p className="text-sm text-destructive">
										{purchaseForm.formState.errors.price.message}
									</p>
								)}
							</div>
						</div>
						<div className="grid grid-cols-2 gap-3">
							<div className="flex flex-col gap-1.5">
								<Label htmlFor="purchase-date">Date</Label>
								<Input id="purchase-date" type="date" {...purchaseForm.register('date')} />
								{purchaseForm.formState.errors.date && (
									<p className="text-sm text-destructive">
										{purchaseForm.formState.errors.date.message}
									</p>
								)}
							</div>
							<Controller
								control={purchaseForm.control}
								name="accountId"
								render={({ field }) => (
									<AccountSelect
										id="purchase-account"
										label="Paid from (optional)"
										accounts={accounts}
										value={field.value}
										onChange={field.onChange}
									/>
								)}
							/>
						</div>
						<p className="text-xs text-muted-foreground">
							Choose an account to take the money out of it in the same step. Leave it as it is to
							change the holding only.
						</p>
						<DialogFooter>
							<Button type="submit" disabled={purchaseForm.formState.isSubmitting}>
								Record purchase
							</Button>
						</DialogFooter>
					</form>
				</DialogContent>
			</Dialog>

			<Dialog open={!!saleTarget} onOpenChange={(open) => !open && setSaleTarget(null)}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Sell units — {saleTarget?.name}</DialogTitle>
					</DialogHeader>
					<form className="flex flex-col gap-4" onSubmit={saleForm.handleSubmit(onSale)}>
						<p className="text-sm text-muted-foreground">
							Currently held: {saleTarget ? formatUnits(saleTarget.units ?? 0) : 0} units. Average
							price stays unchanged; cost basis is recalculated for the remaining units, and a
							recorded value shrinks in proportion (to nothing if you sell them all).
						</p>
						<div className="flex flex-col gap-1.5">
							<Label htmlFor="sale-units">Units sold</Label>
							<Input id="sale-units" type="number" step="any" {...saleForm.register('units')} />
							{saleForm.formState.errors.units && (
								<p className="text-sm text-destructive">
									{saleForm.formState.errors.units.message}
								</p>
							)}
						</div>
						<div className="grid grid-cols-2 gap-3">
							<div className="flex flex-col gap-1.5">
								<Label htmlFor="sale-date">Date</Label>
								<Input id="sale-date" type="date" {...saleForm.register('date')} />
								{saleForm.formState.errors.date && (
									<p className="text-sm text-destructive">
										{saleForm.formState.errors.date.message}
									</p>
								)}
							</div>
							<Controller
								control={saleForm.control}
								name="accountId"
								render={({ field }) => (
									<AccountSelect
										id="sale-account"
										label="Proceeds to (optional)"
										accounts={accounts}
										value={field.value}
										onChange={field.onChange}
									/>
								)}
							/>
						</div>
						{saleForm.watch('accountId') !== NO_ACCOUNT && (
							<div className="flex flex-col gap-1.5">
								<Label htmlFor="sale-price">Sale price / unit</Label>
								<Input id="sale-price" type="number" step="0.01" {...saleForm.register('price')} />
								{saleForm.formState.errors.price && (
									<p className="text-sm text-destructive">
										{saleForm.formState.errors.price.message}
									</p>
								)}
							</div>
						)}
						<p className="text-xs text-muted-foreground">
							Choose an account to add the proceeds to it in the same step. Leave it as it is to
							change the holding only.
						</p>
						<DialogFooter>
							<Button
								type="submit"
								variant="destructive"
								disabled={saleForm.formState.isSubmitting}
							>
								Record sale
							</Button>
						</DialogFooter>
					</form>
				</DialogContent>
			</Dialog>
		</div>
	);
}

/** A bank, cash or wallet account to move a trade's money through - or none, to leave accounts alone. */
function AccountSelect({
	id,
	label,
	accounts,
	value,
	onChange
}: {
	id: string;
	label: string;
	accounts: Account[];
	value: string;
	onChange: (value: string) => void;
}) {
	return (
		<div className="flex flex-col gap-1.5">
			<Label htmlFor={id}>{label}</Label>
			<Select value={value} onValueChange={onChange}>
				<SelectTrigger id={id} className="w-full">
					<SelectValue />
				</SelectTrigger>
				<SelectContent>
					<SelectItem value={NO_ACCOUNT}>No account</SelectItem>
					{accounts.map((a) => (
						<SelectItem key={a.id} value={a.id}>
							{a.name}
						</SelectItem>
					))}
				</SelectContent>
			</Select>
		</div>
	);
}
