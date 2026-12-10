import type { ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { cn } from 'cn';

export interface ScreenTab {
	/** The `?view=` value, or null for the screen's main view. */
	view: string | null;
	label: string;
	element: ReactNode;
}

/**
 * One address with several views (Budgets and Budget vs. Actual, …), picked by `?view=`. An unknown
 * view falls back to the first tab rather than an empty page.
 */
export function TabbedScreen({ label, tabs }: { label: string; tabs: ScreenTab[] }) {
	const [searchParams] = useSearchParams();
	const requested = searchParams.get('view');
	const active = tabs.find((t) => t.view === requested) ?? tabs[0];
	return (
		<>
			<nav aria-label={`${label} views`} className="mx-auto max-w-3xl px-4 pt-6 sm:px-6">
				<ul className="flex gap-1 border-b">
					{tabs.map((tab) => {
						const isActive = tab === active;
						return (
							<li key={tab.view ?? 'main'}>
								<Link
									to={tab.view ? `?view=${tab.view}` : '.'}
									// Views swap in place, like the strip: Back leaves the screen.
									replace
									aria-current={isActive ? 'page' : undefined}
									className={cn(
										'-mb-px inline-flex min-h-9 items-center border-b-2 px-3 text-sm whitespace-nowrap transition-colors',
										isActive
											? 'border-primary font-medium text-primary'
											: 'border-transparent text-muted-foreground hover:text-foreground'
									)}
								>
									{tab.label}
								</Link>
							</li>
						);
					})}
				</ul>
			</nav>
			{active.element}
		</>
	);
}
