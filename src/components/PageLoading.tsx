/** Shown for the instant a page's code is being fetched. */
export function PageLoading() {
	return (
		<div role="status" aria-live="polite" className="p-8 text-sm text-muted-foreground">
			Loading…
		</div>
	);
}
