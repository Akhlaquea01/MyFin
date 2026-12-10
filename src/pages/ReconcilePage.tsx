import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { CheckCircle2, TriangleAlert, Upload } from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardContent } from '../components/ui/card';
import { Input } from '../components/ui/input';
import { Label } from '../components/ui/label';
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue
} from '../components/ui/select';
import { useSession } from '../context/SessionContext';
import { AccountRepository } from '../data/dexie/accountRepository';
import { MAX_IMPORT_FILE_BYTES } from '../data/io/importService';
import { readCsvGrid, readXlsGrid, readXlsxGrid } from '../data/io/statementTable';
import {
	ImageOnlyPdfError,
	OcrNoTextError,
	OcrUnavailableError,
	PdfPasswordError,
	readPdfLines,
	readPdfLinesWithOcr
} from '../data/io/statementPdf';
import {
	addMissingRows,
	deleteEntry,
	moveEntryToAccount,
	reconcileStatement
} from '../data/io/statementReconcileService';
import { useConfirm } from '../lib/confirm';
import { isNativeApp } from '../lib/native/platform';
import type { Account } from '../domain/entities';
import type { LedgerEntry, ReconcileResult } from '../domain/reconcile/reconcileEngine';
import {
	checkStatement,
	parseHdfcAccountGrid,
	parseStatementLines
} from '../domain/reconcile/statementParsers';
import { StatementParseError, type ParsedStatement } from '../domain/reconcile/types';
import { formatMoney } from '../domain/shared/money';

function shortDate(date: string): string {
	return new Date(`${date}T00:00:00`).toLocaleDateString(undefined, {
		day: 'numeric',
		month: 'short'
	});
}

/** The one account whose saved digits end the way the statement's do, if exactly one does. */
function accountForDigits(accounts: Account[], digits: string | null): Account | null {
	if (!digits) return null;
	const found = accounts.filter((a) =>
		[a.cardLast4, a.accountLast4].some(
			(tag) => !!tag && (digits.endsWith(tag) || tag.endsWith(digits))
		)
	);
	return found.length === 1 ? found[0] : null;
}

/** A real statement's text layer runs to dozens of lines; this few means the pages are pictures. */
const SCAN_TEXT_LINES = 10;

function errorText(err: unknown, fallback: string): string {
	return err instanceof Error ? err.message : fallback;
}

export function ReconcilePage() {
	const { getEncryptionKey } = useSession();
	const key = getEncryptionKey();
	const confirm = useConfirm();

	const [accounts, setAccounts] = useState<Account[] | null>(null);
	const [accountId, setAccountId] = useState('');
	const [accountNote, setAccountNote] = useState('');
	const [statement, setStatement] = useState<ParsedStatement | null>(null);
	const [result, setResult] = useState<ReconcileResult | null>(null);
	const [selected, setSelected] = useState<Set<number>>(new Set());
	const [error, setError] = useState('');
	const [busy, setBusy] = useState(false);
	// A password-protected PDF waits here for its password.
	const [locked, setLocked] = useState<{ data: ArrayBuffer; wrong: boolean } | null>(null);
	const [password, setPassword] = useState('');
	// A picture-only PDF waits here until the person chooses to read it with OCR.
	const [scanned, setScanned] = useState<{ data: ArrayBuffer; password?: string } | null>(null);
	// Page 0 while the engine loads.
	const [ocrPage, setOcrPage] = useState<{ page: number; pages: number } | null>(null);
	const [readByOcr, setReadByOcr] = useState(false);
	const ocrAbort = useRef<AbortController | null>(null);
	const fileInputRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		void AccountRepository.list(key, false).then(setAccounts);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	// A statement shared in from another app (Android) arrives as router state. It is read once
	// the accounts are in, so the account can still be found by its digits.
	const location = useLocation();
	const sharedTaken = useRef(false);
	useEffect(() => {
		if (!accounts || sharedTaken.current) return;
		sharedTaken.current = true;
		const shared = (location.state as { sharedFile?: File } | null)?.sharedFile;
		if (shared) {
			toast.info(`Opened ${shared.name} from your share.`);
			void readFile(shared);
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [accounts]);

	// Leaving the page stops a running OCR rather than letting it finish in the background.
	useEffect(() => () => ocrAbort.current?.abort(), []);

	const accountName = useMemo(
		() => new Map((accounts ?? []).map((a) => [a.id, a.name])),
		[accounts]
	);
	const check = useMemo(() => (statement ? checkStatement(statement) : null), [statement]);

	async function run(parsed: ParsedStatement, forAccountId: string) {
		const next = await reconcileStatement(key, forAccountId, parsed);
		setResult(next);
		// A reversed charge needs no entry, and one already filed on another account would be doubled.
		setSelected(
			new Set(
				next.missing.filter((m) => m.cancelsWith === null && !m.elsewhere).map((m) => m.rowIndex)
			)
		);
	}

	async function loadStatement(parsed: ParsedStatement) {
		setStatement(parsed);
		const detected = accountForDigits(accounts ?? [], parsed.lastDigits);
		if (detected) {
			setAccountId(detected.id);
			setAccountNote(`Matched to ${detected.name} by its saved digits •• ${parsed.lastDigits}.`);
			await run(parsed, detected.id);
		} else {
			setAccountId('');
			setAccountNote(
				parsed.lastDigits
					? `Statement is for an account ending ${parsed.lastDigits}; choose which one that is.`
					: 'Choose which account this statement is for.'
			);
			setResult(null);
		}
	}

	async function readPdf(data: ArrayBuffer, pdfPassword?: string) {
		let lineCount = 0;
		try {
			const lines = await readPdfLines(data, pdfPassword);
			lineCount = lines.length;
			setLocked(null);
			setPassword('');
			await loadStatement(parseStatementLines(lines));
		} catch (err) {
			if (err instanceof PdfPasswordError) {
				setLocked({ data, wrong: err.incorrect });
			} else if (err instanceof ImageOnlyPdfError) {
				setLocked(null);
				setScanned({ data, password: pdfPassword });
			} else if (err instanceof StatementParseError) {
				setError(err.message);
				// A scan often carries a stamped header or page number as text, so a near-empty text
				// layer still deserves the OCR offer.
				if (lineCount <= SCAN_TEXT_LINES) setScanned({ data, password: pdfPassword });
			} else {
				setError(errorText(err, 'Could not read this PDF.'));
			}
		}
	}

	async function readWithOcr() {
		if (!scanned) return;
		const controller = new AbortController();
		ocrAbort.current = controller;
		setError('');
		setBusy(true);
		setOcrPage({ page: 0, pages: 0 });
		try {
			const lines = await readPdfLinesWithOcr(scanned.data, scanned.password, {
				signal: controller.signal,
				onPage: (page, pages) => setOcrPage({ page, pages })
			});
			await loadStatement(parseStatementLines(lines));
			setReadByOcr(true);
			setScanned(null);
		} catch (err) {
			if (controller.signal.aborted) return;
			if (err instanceof StatementParseError) {
				setError(
					'Text recognition read the pages, but they do not look like a supported statement: ' +
						err.message
				);
			} else if (err instanceof OcrUnavailableError || err instanceof OcrNoTextError) {
				setError(err.message);
			} else {
				setError(errorText(err, 'Could not read this PDF.'));
			}
		} finally {
			if (ocrAbort.current === controller) ocrAbort.current = null;
			setOcrPage(null);
			setBusy(false);
		}
	}

	async function handleFile(event: React.ChangeEvent<HTMLInputElement>) {
		const file = event.target.files?.[0];
		if (fileInputRef.current) fileInputRef.current.value = '';
		if (file) await readFile(file);
	}

	async function readFile(file: File) {
		setError('');
		setStatement(null);
		setResult(null);
		setLocked(null);
		setScanned(null);
		setReadByOcr(false);
		if (file.size > MAX_IMPORT_FILE_BYTES) {
			setError('This file is too large to read.');
			return;
		}
		setBusy(true);
		try {
			const name = file.name.toLowerCase();
			if (name.endsWith('.pdf') || file.type === 'application/pdf') {
				await readPdf(await file.arrayBuffer());
			} else if (name.endsWith('.csv')) {
				await loadStatement(parseHdfcAccountGrid(readCsvGrid(await file.text())));
			} else if (name.endsWith('.xlsx')) {
				await loadStatement(parseHdfcAccountGrid(await readXlsxGrid(await file.arrayBuffer())));
			} else if (name.endsWith('.xls')) {
				await loadStatement(parseHdfcAccountGrid(await readXlsGrid(await file.arrayBuffer())));
			} else {
				setError('Choose a PDF statement, or a CSV / Excel account statement.');
			}
		} catch (err) {
			setError(errorText(err, 'Could not read this file.'));
		} finally {
			setBusy(false);
		}
	}

	async function chooseAccount(id: string) {
		setAccountId(id);
		setAccountNote('');
		if (statement) await guarded(() => run(statement, id), 'Could not check this account.');
	}

	/** Runs a fix, then re-checks so the lists show what is left. */
	async function guarded(action: () => Promise<void>, failure: string) {
		setBusy(true);
		try {
			await action();
		} catch (err) {
			toast.error(errorText(err, failure));
		} finally {
			setBusy(false);
		}
	}

	function addSelected() {
		if (!result || !statement) return;
		const rows = result.missing.filter((m) => selected.has(m.rowIndex)).map((m) => m.row);
		void guarded(async () => {
			const added = await addMissingRows(key, accountId, rows);
			toast.success(
				`Added ${added.createdCount} to Review.` +
					(added.skippedMalformedRows.length
						? ` ${added.skippedMalformedRows.length} skipped.`
						: '')
			);
			await run(statement, accountId);
		}, 'Could not add these rows.');
	}

	function moveHere(entry: LedgerEntry) {
		if (!statement) return;
		void guarded(async () => {
			await moveEntryToAccount(key, entry.id, accountId);
			toast.success('Moved to this account.');
			await run(statement, accountId);
		}, 'Could not move this entry.');
	}

	async function removeDuplicate(entry: LedgerEntry) {
		if (!statement) return;
		const ok = await confirm({
			message: `Delete the copy dated ${shortDate(entry.date)} for ${formatMoney(entry.amount)}? The statement shows this payment only once. It is deleted permanently.`,
			confirmLabel: 'Delete copy',
			destructive: true
		});
		if (!ok) return;
		void guarded(async () => {
			await deleteEntry(key, entry.id);
			toast.success('Deleted.');
			await run(statement, accountId);
		}, 'Could not delete this entry.');
	}

	function toggle(rowIndex: number) {
		setSelected((prev) => {
			const next = new Set(prev);
			if (!next.delete(rowIndex)) next.add(rowIndex);
			return next;
		});
	}

	const duplicates = result?.extra.filter((x) => x.duplicateOf) ?? [];
	const notOnStatement = result?.extra.filter((x) => !x.duplicateOf) ?? [];
	const openMissing = result?.missing.filter((m) => m.cancelsWith === null) ?? [];
	const allGood = !!result && openMissing.length === 0 && result.extra.length === 0;

	return (
		<div className="mx-auto max-w-2xl px-4 py-8 sm:px-6">
			<h1 className="mb-6 text-2xl font-semibold tracking-tight">Check a statement</h1>

			<Card>
				<CardContent className="flex flex-col gap-4 pt-6">
					<p className="text-sm text-muted-foreground">
						Upload this month's SBI Card, HDFC credit card or HDFC account statement. MyFin lines
						every statement row up against what you have recorded, by amount, date and time, and
						shows what is missing, what is recorded twice and what is on the wrong account. The file
						is read on this device and never uploaded.
					</p>
					<Button
						type="button"
						variant="outline"
						className="w-fit"
						disabled={busy}
						onClick={() => fileInputRef.current?.click()}
					>
						<Upload /> Choose statement…
					</Button>
					<input
						ref={fileInputRef}
						type="file"
						accept=".pdf,.csv,.xls,.xlsx,application/pdf,text/csv,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
						className="hidden"
						onChange={(e) => void handleFile(e)}
					/>

					{error && (
						<p
							role="alert"
							className="rounded-md border border-destructive/40 bg-destructive/5 p-2 text-sm"
						>
							{error}
						</p>
					)}

					{locked && (
						<form
							className="flex flex-col gap-2"
							onSubmit={(e) => {
								e.preventDefault();
								void guarded(() => readPdf(locked.data, password), 'Could not open this PDF.');
							}}
						>
							<Label htmlFor="stmt-password">
								{locked.wrong ? 'Wrong password. Try again' : 'This PDF is password-protected'}
							</Label>
							<div className="flex gap-2">
								<Input
									id="stmt-password"
									type="password"
									autoComplete="off"
									value={password}
									onChange={(e) => setPassword(e.target.value)}
								/>
								<Button type="submit" disabled={!password || busy}>
									Unlock
								</Button>
							</div>
						</form>
					)}

					{scanned && (
						<div className="flex flex-col gap-2 rounded-md border p-3 text-sm">
							<p>
								This PDF's pages look like pictures (a scan or a printed copy), with little or no
								text to read directly. MyFin can read them with text recognition (OCR) on this
								device. It takes a few seconds per page.
							</p>
							{!isNativeApp() && (
								<p className="text-muted-foreground">
									The first time, this downloads about 4 MB. After that it works offline.
								</p>
							)}
							<p className="text-muted-foreground">
								A CSV or Excel download from net banking is quicker and exact, if you can get one.
							</p>
							{ocrPage ? (
								<div className="flex items-center gap-3">
									<p role="status" aria-live="polite">
										{ocrPage.page > 0
											? `Reading page ${ocrPage.page} of ${ocrPage.pages}…`
											: 'Loading text recognition…'}
									</p>
									<Button type="button" variant="outline" onClick={() => ocrAbort.current?.abort()}>
										Cancel
									</Button>
								</div>
							) : (
								<Button
									type="button"
									className="w-fit"
									disabled={busy}
									onClick={() => void readWithOcr()}
								>
									Read with OCR
								</Button>
							)}
						</div>
					)}

					{statement && check && (
						<div className="flex flex-col gap-2 rounded-md border p-3 text-sm">
							<p>
								<strong>{statement.issuer}</strong>
								{statement.lastDigits && ` •• ${statement.lastDigits}`}
								{statement.periodStart &&
									statement.periodEnd &&
									` · ${shortDate(statement.periodStart)} to ${shortDate(statement.periodEnd)}`}
								{` · ${statement.rows.length} lines`}
							</p>
							{readByOcr && (
								<p className="text-amber-700 dark:text-amber-400">
									Read by text recognition (OCR): check amounts and dates that look wrong against
									the statement before adding or deleting anything.
								</p>
							)}
							{check.complete === true && (
								<p className="flex items-center gap-1.5 text-emerald-700 dark:text-emerald-400">
									<CheckCircle2 className="size-4" /> Every line was read:{' '}
									{formatMoney(-check.parsedDebits)} out and {formatMoney(check.parsedCredits)} in
									match the statement's own totals.
								</p>
							)}
							{check.complete === false && check.declared && (
								<p className="flex items-start gap-1.5 text-amber-700 dark:text-amber-400">
									<TriangleAlert className="mt-0.5 size-4 shrink-0" />
									<span>
										Some lines were not read: found {formatMoney(-check.parsedDebits)} out and{' '}
										{formatMoney(check.parsedCredits)} in, but the statement says{' '}
										{formatMoney(-check.declared.debits)} and {formatMoney(check.declared.credits)}.
										Treat the result below as incomplete.
									</span>
								</p>
							)}
							{check.complete === null && (
								<p className="text-muted-foreground">
									This file prints no totals, so completeness could not be checked.
								</p>
							)}
							{statement.warnings.map((w) => (
								<p key={w} className="text-xs text-amber-700 dark:text-amber-400">
									{w}
								</p>
							))}
						</div>
					)}

					{statement && (
						<div className="flex flex-col gap-1.5">
							<Label htmlFor="stmt-account">Account</Label>
							<Select value={accountId} onValueChange={(id) => void chooseAccount(id)}>
								<SelectTrigger id="stmt-account" className="w-full">
									<SelectValue placeholder="Choose account…" />
								</SelectTrigger>
								<SelectContent>
									{(accounts ?? []).map((a) => (
										<SelectItem key={a.id} value={a.id}>
											{a.name}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
							{accountNote && <p className="text-xs text-muted-foreground">{accountNote}</p>}
						</div>
					)}
				</CardContent>
			</Card>

			{result && statement && (
				<div className="mt-6 flex flex-col gap-4">
					<Card>
						<CardContent className="flex flex-wrap items-center gap-2 pt-6">
							<Badge variant="secondary">{result.matched.length} matched</Badge>
							<Badge variant={openMissing.length ? 'destructive' : 'secondary'}>
								{openMissing.length} missing
							</Badge>
							<Badge variant={duplicates.length ? 'destructive' : 'secondary'}>
								{duplicates.length} recorded twice
							</Badge>
							<Badge variant="outline">{notOnStatement.length} not on statement</Badge>
							{allGood && (
								<p className="flex w-full items-center gap-1.5 pt-2 text-sm text-emerald-700 dark:text-emerald-400">
									<CheckCircle2 className="size-4" /> Everything on this statement is recorded, and
									nothing is doubled.
								</p>
							)}
						</CardContent>
					</Card>

					{result.missing.length > 0 && (
						<Card>
							<CardContent className="flex flex-col gap-3 pt-6">
								<h2 className="text-base font-semibold">On the statement, not in MyFin</h2>
								<ul className="flex flex-col divide-y">
									{result.missing.map((m) => (
										<li key={m.rowIndex} className="flex items-start gap-3 py-2 text-sm">
											<input
												type="checkbox"
												aria-label={`Add ${m.row.description}`}
												className="mt-1"
												checked={selected.has(m.rowIndex)}
												disabled={busy}
												onChange={() => toggle(m.rowIndex)}
											/>
											<div className="min-w-0 flex-1">
												<p className="truncate">{m.row.description || 'No description'}</p>
												<p className="text-xs text-muted-foreground">
													{shortDate(m.row.date)}
													{m.row.time && m.row.time !== '00:00' ? ` ${m.row.time}` : ''}
												</p>
												{m.cancelsWith !== null && (
													<p className="text-xs text-muted-foreground">
														Cancelled by an equal and opposite line, so nothing to record.
													</p>
												)}
												{m.elsewhere && (
													<div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-amber-700 dark:text-amber-400">
														Same amount is on{' '}
														{accountName.get(m.elsewhere.accountId) ?? 'another account'} (
														{shortDate(m.elsewhere.date)}).
														{!m.elsewhere.locked && (
															<Button
																size="sm"
																variant="outline"
																className="h-6 px-2 text-xs"
																disabled={busy}
																onClick={() => moveHere(m.elsewhere!)}
															>
																Move here
															</Button>
														)}
													</div>
												)}
											</div>
											<span className="shrink-0 tabular-nums">{formatMoney(m.row.amount)}</span>
										</li>
									))}
								</ul>
								<Button disabled={busy || selected.size === 0} onClick={addSelected}>
									Add {selected.size} selected
								</Button>
								<p className="text-xs text-muted-foreground">
									Added rows go to{' '}
									<Link to="/review" className="underline">
										Review
									</Link>{' '}
									for a category, like any import.
								</p>
							</CardContent>
						</Card>
					)}

					{duplicates.length > 0 && (
						<Card>
							<CardContent className="flex flex-col gap-3 pt-6">
								<h2 className="text-base font-semibold">Recorded twice</h2>
								<p className="text-xs text-muted-foreground">
									The statement shows each of these payments once, but MyFin holds two entries.
								</p>
								<ul className="flex flex-col divide-y">
									{duplicates.map(({ entry, duplicateOf }) => (
										<li key={entry.id} className="flex items-start gap-3 py-2 text-sm">
											<div className="min-w-0 flex-1">
												<p className="truncate">{entry.label || 'No description'}</p>
												<p className="text-xs text-muted-foreground">
													{shortDate(entry.date)} · same as “{duplicateOf?.label || 'entry'}” on{' '}
													{duplicateOf ? shortDate(duplicateOf.date) : ''}
												</p>
											</div>
											<span className="shrink-0 tabular-nums">{formatMoney(entry.amount)}</span>
											{entry.locked ? (
												<Button asChild size="sm" variant="outline">
													<Link to="/transactions">Open</Link>
												</Button>
											) : (
												<Button
													size="sm"
													variant="outline"
													disabled={busy}
													onClick={() => void removeDuplicate(entry)}
												>
													Delete copy
												</Button>
											)}
										</li>
									))}
								</ul>
							</CardContent>
						</Card>
					)}

					{notOnStatement.length > 0 && (
						<Card>
							<CardContent className="flex flex-col gap-3 pt-6">
								<h2 className="text-base font-semibold">In MyFin, not on the statement</h2>
								<p className="text-xs text-muted-foreground">
									Often a payment that posts on the next statement, or one filed under the wrong
									account.
								</p>
								<ul className="flex flex-col divide-y">
									{notOnStatement.map(({ entry, nearEdge }) => (
										<li key={entry.id} className="flex items-start gap-3 py-2 text-sm">
											<div className="min-w-0 flex-1">
												<p className="truncate">{entry.label || 'No description'}</p>
												<p className="text-xs text-muted-foreground">
													{shortDate(entry.date)}
													{nearEdge &&
														' · near the end of the period, may post on the next statement'}
												</p>
											</div>
											<span className="shrink-0 tabular-nums">{formatMoney(entry.amount)}</span>
										</li>
									))}
								</ul>
							</CardContent>
						</Card>
					)}

					{result.matched.length > 0 && (
						<details className="rounded-md border p-3 text-sm">
							<summary className="cursor-pointer">Matched ({result.matched.length})</summary>
							<ul className="mt-2 flex flex-col divide-y">
								{result.matched.map((m) => (
									<li key={m.rowIndex} className="flex items-center gap-3 py-1.5">
										<span className="w-14 shrink-0 text-xs text-muted-foreground">
											{shortDate(m.row.date)}
										</span>
										<span className="min-w-0 flex-1 truncate">{m.row.description}</span>
										<span className="shrink-0 tabular-nums">{formatMoney(m.row.amount)}</span>
									</li>
								))}
							</ul>
						</details>
					)}
				</div>
			)}
		</div>
	);
}
