import { useEffect, useMemo, useState } from 'react';
import {
	Chart,
	type ChartConfiguration,
	BarController,
	BarElement,
	LineController,
	LineElement,
	PointElement,
	LinearScale,
	CategoryScale,
	Tooltip,
	Legend
} from 'chart.js';
import { BarChart3, PieChart, ArrowLeftRight, Activity, TrendingUp, Target } from 'lucide-react';
import { toast } from 'sonner';
import { Card, CardContent, CardHeader, CardTitle } from '../components/ui/card';
import { ChartCanvas } from '../components/ChartCanvas';
import { BarList } from '../components/charts/BarList';
import { BudgetPerformanceCard } from '../components/BudgetPerformanceCard';
import { Button } from '../components/ui/button';
import { PURPOSE_LABELS } from '../domain/transactions/purposeEngine';
import { CategoryRepository } from '../data/dexie/categoryRepository';
import { DateRangeSelector, type DateRange } from '../components/DateRangeSelector';
import { useSession } from '../context/SessionContext';
import { describeNetWorthSeries } from '../lib/netWorthSeriesLabel';
import { withAlpha } from '../lib/chartColors';
import { useChartColors } from '../hooks/useChartColors';
import {
	categoryBreakdown,
	purposeBreakdown,
	incomeExpenseTrend,
	cashFlowTrend,
	foldSmallCategories,
	OTHER_CATEGORY_ID,
	netWorthTrend,
	type CategoryBreakdownItem,
	type PurposeBreakdownItem,
	type MonthlyTrendPoint,
	type CashFlowPoint,
	type NetWorthTrendPoint
} from '../domain/analytics/analyticsEngine';
import { todayLocalISO } from '../domain/shared/dateMath';
import { formatMoney } from '../domain/shared/money';

Chart.register(
	BarController,
	BarElement,
	LineController,
	LineElement,
	PointElement,
	LinearScale,
	CategoryScale,
	Tooltip,
	Legend
);

// The charts plot major units; tables for screen readers show the formatted amount.
const chartMoney = (value: number) => formatMoney(Math.round(value * 100));

// More bars than this are unreadable on a phone; the rest fold into "Other" until asked for.
const TOP_CATEGORIES = 10;

function defaultRange(): DateRange {
	const now = new Date();
	// Local calendar dates (see DateRangeSelector): the UTC date excluded today's entries early in
	// the day for anyone ahead of UTC.
	const start = new Date(now.getFullYear(), now.getMonth() - 5, 1);
	return { from: todayLocalISO(start), to: todayLocalISO(now) };
}

// User Story 8 (P8): visual breakdowns of spending, income/expense, cash flow, budget
// performance, and net worth trend over a selectable range (FR-035/FR-036).
export function AnalyticsPage() {
	const { getEncryptionKey } = useSession();
	const key = getEncryptionKey();

	// Resolved from CSS custom properties (index.css) rather than hardcoded — see
	// src/lib/chartColors.ts for why canvas needs literal color strings, not var(...).
	const colors = useChartColors();

	const [range, setRange] = useState<DateRange>(defaultRange);
	const [loading, setLoading] = useState(true);
	const [categories, setCategories] = useState<CategoryBreakdownItem[]>([]);
	const [purposes, setPurposes] = useState<PurposeBreakdownItem[]>([]);
	// Offered only when there is a hierarchy to group by. Off by default: each category on its own,
	// labelled with its full path, is what this chart has always shown.
	const [hasSubcategories, setHasSubcategories] = useState(false);
	const [rollUp, setRollUp] = useState(false);
	const [showAllCategories, setShowAllCategories] = useState(false);
	const [trend, setTrend] = useState<MonthlyTrendPoint[]>([]);
	const [cashFlow, setCashFlow] = useState<CashFlowPoint[]>([]);
	const [netWorth, setNetWorth] = useState<NetWorthTrendPoint[]>([]);

	useEffect(() => {
		let cancelled = false;
		setLoading(true);
		void Promise.all([
			categoryBreakdown(key, range.from, range.to, { rollUp }),
			purposeBreakdown(key, range.from, range.to),
			// Refunds come off money out, as in the category chart, so the two totals agree.
			incomeExpenseTrend(key, range.from, range.to, { netRefunds: true, rollUp }),
			cashFlowTrend(key, range.from, range.to),
			netWorthTrend(key, range.from, range.to)
		])
			.then(([cat, purpose, inc, flow, nw]) => {
				if (cancelled) return;
				setCategories(cat);
				setPurposes(purpose);
				setTrend(inc);
				setCashFlow(flow);
				setNetWorth(nw);
			})
			.catch((err: unknown) => {
				if (cancelled) return;
				toast.error(err instanceof Error ? err.message : 'Could not load analytics.');
			})
			.finally(() => {
				// Always clears: a rejection here previously left the page on "Loading..." forever.
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [key, range, rollUp]);

	useEffect(() => {
		void CategoryRepository.list(key)
			.then((all) => setHasSubcategories(all.some((c) => c.parentId !== null)))
			.catch(() => setHasSubcategories(false));
	}, [key]);

	const chartCategories = useMemo(
		() => (showAllCategories ? categories : foldSmallCategories(categories, TOP_CATEGORIES)),
		[categories, showAllCategories]
	);

	// Memoized: a new config rebuilds the chart, which unrelated state (a checkbox, "show all") must not do.
	const categoryConfig = useMemo<ChartConfiguration>(
		() => ({
			type: 'bar',
			data: {
				labels: chartCategories.map((c) => c.categoryName),
				datasets: [
					{
						label: 'Spent',
						data: chartCategories.map((c) => c.total / 100),
						backgroundColor: chartCategories.map((c, i) =>
							c.categoryId === OTHER_CATEGORY_ID
								? colors.axis
								: colors.palette[i % colors.palette.length]
						)
					}
				]
			},
			options: {
				responsive: true,
				maintainAspectRatio: false,
				scales: colors.scales,
				plugins: { legend: { display: false } }
			}
		}),
		[chartCategories, colors]
	);
	const incomeExpenseConfig = useMemo<ChartConfiguration>(
		() => ({
			type: 'bar',
			data: {
				labels: trend.map((t) => t.month),
				datasets: [
					{
						label: 'Income',
						data: trend.map((t) => t.income / 100),
						backgroundColor: withAlpha(colors.income, 0.8)
					},
					{
						label: 'Expense',
						data: trend.map((t) => t.expense / 100),
						backgroundColor: withAlpha(colors.expense, 0.8)
					}
				]
			},
			options: {
				responsive: true,
				maintainAspectRatio: false,
				scales: colors.scales,
				plugins: { legend: { labels: { color: colors.axis } } }
			}
		}),
		[trend, colors]
	);
	const cashFlowConfig = useMemo<ChartConfiguration>(
		() => ({
			type: 'line',
			data: {
				labels: cashFlow.map((f) => f.month),
				datasets: [
					{
						label: 'Cumulative',
						data: cashFlow.map((f) => f.cumulativeFlow / 100),
						borderColor: colors.palette[0],
						backgroundColor: withAlpha(colors.palette[0], 0.2),
						fill: true,
						tension: 0.3
					}
				]
			},
			options: {
				responsive: true,
				maintainAspectRatio: false,
				scales: colors.scales,
				plugins: { legend: { display: false } }
			}
		}),
		[cashFlow, colors]
	);
	const netWorthConfig = useMemo<ChartConfiguration>(
		() => ({
			type: 'line',
			data: {
				labels: netWorth.map((p) => p.date),
				datasets: [
					{
						label: 'Net worth',
						data: netWorth.map((p) => p.netWorth / 100),
						borderColor: colors.palette[1],
						backgroundColor: withAlpha(colors.palette[1], 0.2),
						fill: true,
						tension: 0.3
					}
				]
			},
			options: {
				responsive: true,
				maintainAspectRatio: false,
				scales: colors.scales,
				plugins: { legend: { display: false } }
			}
		}),
		[netWorth, colors]
	);

	return (
		<div className="mx-auto max-w-5xl px-4 py-8 sm:px-6">
			<div className="mb-6 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
				<h1 className="text-2xl font-semibold tracking-tight">Analytics</h1>
				<DateRangeSelector value={range} onChange={setRange} />
			</div>

			{loading ? (
				<p className="text-sm text-muted-foreground">Loading…</p>
			) : (
				<div className="grid gap-4 sm:grid-cols-2">
					<Card>
						<CardHeader>
							<CardTitle className="flex items-center gap-2 text-base">
								<PieChart className="size-4 text-primary" /> Spending by category
							</CardTitle>
							{hasSubcategories && (
								<label className="mt-1 flex items-center gap-2 text-xs font-normal text-muted-foreground">
									<input
										type="checkbox"
										checked={rollUp}
										onChange={(e) => setRollUp(e.target.checked)}
									/>
									Group subcategories under their parent
								</label>
							)}
						</CardHeader>
						<CardContent>
							{categories.length === 0 ? (
								<EmptyState />
							) : (
								<ChartCanvas
									label={`Bar chart of spending by category: ${chartCategories
										.map((c) => `${c.categoryName} ${formatMoney(c.total)}`)
										.join(', ')}`}
									config={categoryConfig}
									formatValue={chartMoney}
								/>
							)}
							{categories.length > TOP_CATEGORIES + 1 && (
								<Button
									type="button"
									variant="ghost"
									size="sm"
									className="mt-2"
									onClick={() => setShowAllCategories((all) => !all)}
								>
									{showAllCategories
										? `Show top ${TOP_CATEGORIES} only`
										: `Show all ${categories.length} categories`}
								</Button>
							)}
						</CardContent>
					</Card>

					{purposes.length > 0 && (
						<Card>
							<CardHeader>
								<CardTitle className="flex items-center gap-2 text-base">
									<Target className="size-4 text-primary" /> Spending by purpose
								</CardTitle>
							</CardHeader>
							<CardContent>
								<BarList
									items={purposes.map((p, i) => ({
										id: p.kind,
										label: PURPOSE_LABELS[p.kind],
										value: p.total,
										color: `var(--cat-${(i % 8) + 1})`,
										note: `${p.count} ${p.count === 1 ? 'entry' : 'entries'}`
									}))}
									format={formatMoney}
								/>
							</CardContent>
						</Card>
					)}
					<Card>
						<CardHeader>
							<CardTitle className="flex items-center gap-2 text-base">
								<ArrowLeftRight className="size-4 text-primary" /> Income vs. expense
							</CardTitle>
						</CardHeader>
						<CardContent>
							{trend.length === 0 ? (
								<EmptyState />
							) : (
								<ChartCanvas
									label={`Bar chart of monthly income vs. expense: ${trend
										.map(
											(t) =>
												`${t.month} income ${formatMoney(t.income)}, expense ${formatMoney(t.expense)}`
										)
										.join(', ')}`}
									config={incomeExpenseConfig}
									formatValue={chartMoney}
								/>
							)}
						</CardContent>
					</Card>

					<Card>
						<CardHeader>
							<CardTitle className="flex items-center gap-2 text-base">
								<Activity className="size-4 text-primary" /> Cash flow
							</CardTitle>
						</CardHeader>
						<CardContent>
							{cashFlow.length === 0 ? (
								<EmptyState />
							) : (
								<ChartCanvas
									label={`Line chart of cumulative cash flow: ${cashFlow
										.map((f) => `${f.month} ${formatMoney(f.cumulativeFlow)}`)
										.join(', ')}`}
									config={cashFlowConfig}
									formatValue={chartMoney}
								/>
							)}
						</CardContent>
					</Card>

					<Card>
						<CardHeader>
							<CardTitle className="flex items-center gap-2 text-base">
								<TrendingUp className="size-4 text-primary" /> Net worth trend
							</CardTitle>
						</CardHeader>
						<CardContent>
							{netWorth.length === 0 ? (
								<EmptyState />
							) : (
								<ChartCanvas
									label={`Line chart of net worth trend: ${describeNetWorthSeries(netWorth)}`}
									config={netWorthConfig}
									formatValue={chartMoney}
								/>
							)}
						</CardContent>
					</Card>
				</div>
			)}

			<BudgetPerformanceCard className="mt-4" />
		</div>
	);
}

function EmptyState() {
	return (
		<p className="flex items-center gap-2 py-10 text-sm text-muted-foreground">
			<BarChart3 className="size-4" /> No data in this range yet.
		</p>
	);
}
