import { useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Upload, ClipboardCopy } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Label } from '../components/ui/label';
import { Card, CardContent } from '../components/ui/card';
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue
} from '../components/ui/select';
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow
} from '../components/ui/table';
import { useSession } from '../context/SessionContext';
import { AccountRepository } from '../data/dexie/accountRepository';
import { ImportMappingRepository } from '../data/dexie/importMappingRepository';
import {
	parseCsv,
	parseXlsx,
	previewRows,
	importRows,
	resolveAccountForRow,
	findAccountNameCollisions,
	MAX_IMPORT_ROWS,
	MAX_IMPORT_FILE_BYTES,
	type ColumnMapping,
	type ParsedFile,
	type ImportResult
} from '../data/io/importService';
import { findCardMatches, type CardMatch } from '../domain/parser/cardIdentifierMatcher';
import { detectCardPayment } from '../domain/parser/cardPaymentDetector';
import { buildReconciliationPrompt } from '../domain/io/reconciliationPrompt';
import {
	headerSignature,
	presetFromMapping,
	resolvePreset
} from '../domain/io/importMappingPresets';
import type { Account, ImportMappingPreset } from '../domain/entities';

const NONE = '__none__';

// User Story 9 (P9): CSV/XLSX import with interactive column mapping (FR-037, FR-038).
export function ImportPage() {
	const { getEncryptionKey } = useSession();
	const key = getEncryptionKey();

	const [accounts, setAccounts] = useState<Account[]>([]);
	const [accountId, setAccountId] = useState('');
	const [accountColumn, setAccountColumn] = useState(NONE);
	const [parsed, setParsed] = useState<ParsedFile | null>(null);
	const [dateColumn, setDateColumn] = useState('');
	const [dateFormat, setDateFormat] = useState('YYYY-MM-DD');
	const [amountColumn, setAmountColumn] = useState('');
	const [descriptionColumn, setDescriptionColumn] = useState(NONE);
	const [signConvention, setSignConvention] =
		useState<ColumnMapping['amountSignConvention']>('negative-is-expense');
	const [debitColumn, setDebitColumn] = useState('');
	const [creditColumn, setCreditColumn] = useState('');
	const [importing, setImporting] = useState(false);
	const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
	const [result, setResult] = useState<ImportResult | null>(null);
	const [cardMatchReason, setCardMatchReason] = useState<CardMatch | null>(null);
	const [cardDisambiguation, setCardDisambiguation] = useState<CardMatch[] | null>(null);
	// A mapping remembered from an earlier import of this same file layout, when one filled in the
	// form — shown so the user knows where the choices came from, and can discard it.
	const [appliedPreset, setAppliedPreset] = useState<ImportMappingPreset | null>(null);
	const [rememberMapping, setRememberMapping] = useState(true);
	const [mappingRemembered, setMappingRemembered] = useState(false);
	const fileInputRef = useRef<HTMLInputElement>(null);
	// A statement shared in from another app arrives as router state (see NativeShareBridge).
	const location = useLocation();
	useEffect(() => {
		const shared = (location.state as { sharedFile?: File } | null)?.sharedFile;
		if (shared) {
			toast.info(`Opened ${shared.name} from your share.`);
			void loadFile(shared);
		}
		// Once, on arrival: the file is consumed by this visit.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	useEffect(() => {
		// Includes archived accounts: they're valid destinations for column-based resolution
		// (FR-003), even though the plain fallback picker below must stay active-only.
		void AccountRepository.list(key, true).then(setAccounts);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);
	const activeAccounts = accounts.filter((a) => !a.isArchived);

	// FR-020/FR-022/FR-023: detected once when the user picks a description column, over a
	// preview slice of the file (not the whole thing — this is a lightweight suggestion, distinct
	// from the per-row matching importRows itself does at commit time). Only applies when no
	// explicit account column is mapped — that already fully determines each row's destination.
	useEffect(() => {
		setCardMatchReason(null);
		setCardDisambiguation(null);
		if (accountColumn !== NONE || descriptionColumn === NONE || !parsed) return;
		// See BulkTextImportPage: card *payment* lines must not vote on the file's destination.
		const text = previewRows(parsed)
			.map((r) => r[descriptionColumn] ?? '')
			.filter((cell) => !detectCardPayment(cell))
			.join('\n');
		const matches = findCardMatches(text, accounts);
		const distinctIds = [...new Set(matches.map((m) => m.accountId))];
		if (distinctIds.length === 1) {
			setAccountId(distinctIds[0]);
			setCardMatchReason(matches.find((m) => m.accountId === distinctIds[0]) ?? null);
		} else if (distinctIds.length > 1) {
			setCardDisambiguation(distinctIds.map((id) => matches.find((m) => m.accountId === id)!));
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [descriptionColumn, accountColumn, parsed]);

	// Whole-file collision pre-check (FR-006), recomputed whenever the file or the account
	// column selection changes — mirrors the check importRows() itself performs, surfaced
	// early so the user isn't left waiting for a throw.
	const accountNameCollisions =
		accountColumn !== NONE && parsed
			? findAccountNameCollisions(
					parsed.rows.map((r) => r[accountColumn] ?? ''),
					accounts
				)
			: [];

	// spec 018, User Story 2 (FR-007/FR-008/FR-011): copies a self-contained prompt — no file,
	// account, or transaction data is read — so reconciliation never requires a plaintext export
	// of this app's encrypted data. See contracts/reconciliation-prompt.md.
	async function handleCopyPrompt() {
		try {
			await navigator.clipboard.writeText(buildReconciliationPrompt());
			toast.success(
				'Reconciliation prompt copied — paste it into your AI tool along with your statement.'
			);
		} catch {
			toast.error('Could not copy to clipboard.');
		}
	}

	async function handleFileChange(event: React.ChangeEvent<HTMLInputElement>) {
		const file = event.target.files?.[0];
		if (!file) return;
		await loadFile(file);
	}

	/** Reads `file` and offers its columns for mapping — whether it was picked here or shared in. */
	async function loadFile(file: File) {
		setResult(null);
		setProgress(null);
		setMappingRemembered(false);
		// Checked before any parsing runs: parseCsv/parseXlsx read the whole file synchronously
		// or into memory, so the row-count check below is too late to stop an oversized file
		// from hanging the tab.
		if (file.size > MAX_IMPORT_FILE_BYTES) {
			toast.error(
				`That file is ${(file.size / (1024 * 1024)).toFixed(1)} MB. Files larger than ` +
					`${MAX_IMPORT_FILE_BYTES / (1024 * 1024)} MB are not supported — split it into smaller files.`
			);
			return;
		}
		// Legacy binary Excel read as CSV text gives garbage columns; Check statement reads it.
		if (file.name.toLowerCase().endsWith('.xls')) {
			toast.error(
				'Import reads CSV and .xlsx files. For an HDFC .xls account download, use Data → Check statement, or save the file as .xlsx or CSV.'
			);
			return;
		}
		try {
			const isXlsx = file.name.toLowerCase().endsWith('.xlsx');
			const parsedFile = isXlsx
				? await parseXlsx(await file.arrayBuffer())
				: parseCsv(await file.text());
			if (parsedFile.rows.length > MAX_IMPORT_ROWS) {
				toast.error(
					`That file has ${parsedFile.rows.length.toLocaleString()} rows. ` +
						`Split it into files of ${MAX_IMPORT_ROWS.toLocaleString()} rows or fewer.`
				);
				return;
			}
			// No column is GUESSED: a wrong guess would misfile every amount as the wrong sign or
			// category. What is filled in is what the user themselves chose for a file with exactly
			// these headers last time — and it is shown as such, with a way to discard it.
			const remembered = await findRememberedMapping(parsedFile);
			setParsed(parsedFile);
			setAppliedPreset(remembered?.preset ?? null);
			applyMapping(remembered?.mapping ?? null);
		} catch (err) {
			toast.error(err instanceof Error ? err.message : 'Could not read that file.');
			return;
		}
	}

	/** The mapping remembered for a file with these headers, if it still fits the file. */
	async function findRememberedMapping(file: ParsedFile) {
		try {
			const preset = await ImportMappingRepository.findBySignature(
				key,
				headerSignature(file.headers)
			);
			const mapping = preset ? resolvePreset(preset, file.headers) : null;
			return preset && mapping ? { preset, mapping } : null;
		} catch {
			// A remembered mapping is a convenience; never let it stop a file from opening.
			return null;
		}
	}

	/** Fills the column choices from a remembered mapping, or blanks them for the user to pick. */
	function applyMapping(mapping: ReturnType<typeof resolvePreset>) {
		setDateColumn(mapping?.dateColumn ?? '');
		setAmountColumn(mapping?.amountColumn ?? '');
		setDescriptionColumn(mapping?.descriptionColumn ?? NONE);
		setAccountColumn(mapping?.accountColumn ?? NONE);
		setDebitColumn(mapping?.debitColumn ?? '');
		setCreditColumn(mapping?.creditColumn ?? '');
		if (mapping) {
			setDateFormat(mapping.dateFormat);
			setSignConvention(mapping.amountSignConvention);
		}
	}

	async function forgetRememberedMapping() {
		if (!appliedPreset) return;
		try {
			await ImportMappingRepository.delete(appliedPreset.id);
			setAppliedPreset(null);
			applyMapping(null);
			toast.success('Forgot the saved column mapping for this file layout.');
		} catch (err) {
			toast.error(err instanceof Error ? err.message : 'Could not forget the saved mapping.');
		}
	}

	async function handleImport() {
		const hasAccountColumn = accountColumn !== NONE;
		if (!parsed || !dateColumn || !dateFormat) return;
		if (!hasAccountColumn && !accountId) return;
		if (signConvention !== 'separate-debit-credit-columns' && !amountColumn) return;
		if (signConvention === 'separate-debit-credit-columns' && (!debitColumn || !creditColumn))
			return;
		if (accountNameCollisions.length > 0) return;

		const mapping: ColumnMapping = {
			dateColumn,
			amountColumn,
			descriptionColumn: descriptionColumn === NONE ? undefined : descriptionColumn,
			accountId,
			accountColumn: hasAccountColumn ? accountColumn : undefined,
			dateFormat,
			amountSignConvention: signConvention,
			debitColumn: signConvention === 'separate-debit-credit-columns' ? debitColumn : undefined,
			creditColumn: signConvention === 'separate-debit-credit-columns' ? creditColumn : undefined
		};

		setImporting(true);
		setProgress({ done: 0, total: parsed.rows.length });
		try {
			const importResult = await importRows(key, parsed.rows, mapping, accounts, (done, total) =>
				setProgress({ done, total })
			);
			setResult(importResult);
			toast.success(`Imported ${importResult.createdCount} transaction(s)`);
			if (rememberMapping && importResult.createdCount > 0) {
				try {
					await ImportMappingRepository.save(key, presetFromMapping(parsed.headers, mapping));
					setMappingRemembered(true);
				} catch {
					// The import itself succeeded; failing to remember its columns is not worth an error.
				}
			}
		} catch (err) {
			toast.error(err instanceof Error ? err.message : 'Could not import file.');
		} finally {
			setImporting(false);
			setProgress(null);
		}
	}

	const canImport =
		!!parsed &&
		(accountColumn !== NONE || !!accountId) &&
		accountNameCollisions.length === 0 &&
		!!dateColumn &&
		!!dateFormat &&
		(signConvention !== 'separate-debit-credit-columns'
			? !!amountColumn
			: !!debitColumn && !!creditColumn);

	return (
		<div className="mx-auto max-w-3xl px-4 py-8 sm:px-6">
			<h1 className="mb-6 text-2xl font-semibold tracking-tight">Import Transactions</h1>

			<Card>
				<CardContent className="flex flex-col gap-4 pt-6">
					<p className="text-sm text-muted-foreground">
						Import a CSV or XLSX file. Map its columns below — nothing is imported until you
						confirm.
					</p>
					<p className="text-sm text-muted-foreground">
						Have bank messages instead of a file?{' '}
						<Link
							to="/import/bulk-text"
							className="font-medium text-primary underline underline-offset-2"
						>
							Paste several at once
						</Link>
						.
					</p>
					<div className="flex flex-wrap gap-2">
						<Button
							type="button"
							variant="outline"
							className="w-fit"
							onClick={() => fileInputRef.current?.click()}
						>
							<Upload /> Choose file…
						</Button>
						<Button
							type="button"
							variant="outline"
							className="w-fit"
							onClick={() => void handleCopyPrompt()}
						>
							<ClipboardCopy /> Copy reconciliation prompt
						</Button>
					</div>
					<p className="text-xs text-muted-foreground">
						Paste the copied prompt plus your statement into an AI tool, then upload the CSV it
						returns using: Date column → Date, Description column → Description, Amount column →
						Amount, Date format → YYYY-MM-DD.
					</p>
					<input
						ref={fileInputRef}
						type="file"
						accept=".csv,.xlsx,text/csv"
						className="hidden"
						onChange={(e) => void handleFileChange(e)}
					/>

					{parsed && (
						<>
							{cardMatchReason && (
								<p className="rounded-md border border-emerald-500/40 bg-emerald-500/5 p-2 text-xs text-muted-foreground">
									Matched by {cardMatchReason.matchType === 'last4' ? 'card ending' : 'nickname'} "
									{cardMatchReason.matchedIdentifier}" — the Account fallback below was
									pre-selected. You can still choose a different account.
								</p>
							)}
							{cardDisambiguation && (
								<div className="flex flex-col gap-1.5 rounded-md border border-amber-500/40 bg-amber-500/5 p-2">
									<p className="text-xs text-muted-foreground">
										The description column matches more than one tagged card — pick which one:
									</p>
									<div className="flex flex-wrap gap-2">
										{cardDisambiguation.map((match) => (
											<Button
												key={match.accountId}
												type="button"
												variant={accountId === match.accountId ? 'default' : 'outline'}
												size="sm"
												className="h-auto py-1"
												onClick={() => setAccountId(match.accountId)}
											>
												{match.accountName} (ending {match.matchedIdentifier})
											</Button>
										))}
									</div>
								</div>
							)}
							{appliedPreset && (
								<div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-sky-500/40 bg-sky-500/5 p-2">
									<p className="text-xs text-muted-foreground">
										Columns and date format were filled in from the last time you imported a file
										with these headers. Check them against the preview; change anything that is off.
									</p>
									<Button
										type="button"
										size="sm"
										variant="outline"
										onClick={() => void forgetRememberedMapping()}
									>
										Forget saved mapping
									</Button>
								</div>
							)}
							<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
								<div className="flex flex-col gap-1.5">
									<Label htmlFor="import-account">
										Account{accountColumn !== NONE ? ' (fallback, not used)' : ''}
									</Label>
									<Select
										value={accountId}
										onValueChange={setAccountId}
										disabled={accountColumn !== NONE}
									>
										<SelectTrigger id="import-account" className="w-full">
											<SelectValue placeholder="Choose account…" />
										</SelectTrigger>
										<SelectContent>
											{activeAccounts.map((a) => (
												<SelectItem key={a.id} value={a.id}>
													{a.name}
												</SelectItem>
											))}
										</SelectContent>
									</Select>
								</div>
								<div className="flex flex-col gap-1.5">
									<Label htmlFor="import-account-col">Account column (optional)</Label>
									<Select value={accountColumn} onValueChange={setAccountColumn}>
										<SelectTrigger id="import-account-col" className="w-full">
											<SelectValue />
										</SelectTrigger>
										<SelectContent>
											<SelectItem value={NONE}>None - use selected account</SelectItem>
											{parsed.headers.map((h) => (
												<SelectItem key={h} value={h}>
													{h}
												</SelectItem>
											))}
										</SelectContent>
									</Select>
									{accountColumn !== NONE && (
										<p className="text-xs text-muted-foreground">
											Account will be read from the "{accountColumn}" column per row (including
											archived accounts).
										</p>
									)}
								</div>
								<div className="flex flex-col gap-1.5">
									<Label htmlFor="import-date-format">Date format</Label>
									<Input
										id="import-date-format"
										value={dateFormat}
										onChange={(e) => setDateFormat(e.target.value)}
										placeholder="DD/MM/YYYY"
									/>
								</div>
								<div className="flex flex-col gap-1.5">
									<Label htmlFor="import-date-col">Date column</Label>
									<Select value={dateColumn} onValueChange={setDateColumn}>
										<SelectTrigger id="import-date-col" className="w-full">
											<SelectValue placeholder="Choose column…" />
										</SelectTrigger>
										<SelectContent>
											{parsed.headers.map((h) => (
												<SelectItem key={h} value={h}>
													{h}
												</SelectItem>
											))}
										</SelectContent>
									</Select>
								</div>
								<div className="flex flex-col gap-1.5">
									<Label htmlFor="import-desc-col">Description column (optional)</Label>
									<Select value={descriptionColumn} onValueChange={setDescriptionColumn}>
										<SelectTrigger id="import-desc-col" className="w-full">
											<SelectValue />
										</SelectTrigger>
										<SelectContent>
											<SelectItem value={NONE}>None</SelectItem>
											{parsed.headers.map((h) => (
												<SelectItem key={h} value={h}>
													{h}
												</SelectItem>
											))}
										</SelectContent>
									</Select>
								</div>
								<div className="col-span-2 flex flex-col gap-1.5">
									<Label htmlFor="import-sign">Amount convention</Label>
									<Select
										value={signConvention}
										onValueChange={(v) =>
											setSignConvention(v as ColumnMapping['amountSignConvention'])
										}
									>
										<SelectTrigger id="import-sign" className="w-full">
											<SelectValue />
										</SelectTrigger>
										<SelectContent>
											<SelectItem value="negative-is-expense">
												Single amount column (negative = expense)
											</SelectItem>
											<SelectItem value="positive-is-expense">
												Single amount column (positive = expense, e.g. card statements)
											</SelectItem>
											<SelectItem value="separate-debit-credit-columns">
												Separate debit/credit columns
											</SelectItem>
										</SelectContent>
									</Select>
								</div>
								{signConvention !== 'separate-debit-credit-columns' ? (
									<div className="col-span-2 flex flex-col gap-1.5">
										<Label htmlFor="import-amount-col">Amount column</Label>
										<Select value={amountColumn} onValueChange={setAmountColumn}>
											<SelectTrigger id="import-amount-col" className="w-full">
												<SelectValue placeholder="Choose column…" />
											</SelectTrigger>
											<SelectContent>
												{parsed.headers.map((h) => (
													<SelectItem key={h} value={h}>
														{h}
													</SelectItem>
												))}
											</SelectContent>
										</Select>
									</div>
								) : (
									<>
										<div className="flex flex-col gap-1.5">
											<Label htmlFor="import-debit-col">Debit column</Label>
											<Select value={debitColumn} onValueChange={setDebitColumn}>
												<SelectTrigger id="import-debit-col" className="w-full">
													<SelectValue placeholder="Choose column…" />
												</SelectTrigger>
												<SelectContent>
													{parsed.headers.map((h) => (
														<SelectItem key={h} value={h}>
															{h}
														</SelectItem>
													))}
												</SelectContent>
											</Select>
										</div>
										<div className="flex flex-col gap-1.5">
											<Label htmlFor="import-credit-col">Credit column</Label>
											<Select value={creditColumn} onValueChange={setCreditColumn}>
												<SelectTrigger id="import-credit-col" className="w-full">
													<SelectValue placeholder="Choose column…" />
												</SelectTrigger>
												<SelectContent>
													{parsed.headers.map((h) => (
														<SelectItem key={h} value={h}>
															{h}
														</SelectItem>
													))}
												</SelectContent>
											</Select>
										</div>
									</>
								)}
							</div>

							{accountNameCollisions.length > 0 && (
								<div className="rounded-md border border-destructive/40 bg-destructive/5 p-3">
									<p className="text-xs font-medium text-destructive">
										Account name "{accountNameCollisions[0]}" matches more than one account. Rename
										one of them before importing.
									</p>
								</div>
							)}
							{parsed.errors.length > 0 && (
								<div className="mb-3 rounded-md border border-destructive/40 bg-destructive/5 p-3">
									<p className="text-xs font-medium text-destructive">
										{parsed.errors.length} line{parsed.errors.length === 1 ? '' : 's'} in this file
										couldn't be parsed cleanly. Check the preview before importing.
									</p>
									<ul className="mt-1 list-inside list-disc text-xs text-muted-foreground">
										{parsed.errors.slice(0, 5).map((e, i) => (
											<li key={i}>
												Row {e.row}: {e.message}
											</li>
										))}
									</ul>
								</div>
							)}
							{parsed.rows.length > 0 && (
								<div>
									<p className="mb-2 text-xs text-muted-foreground">Preview (first 5 rows)</p>
									<Table>
										<TableHeader>
											<TableRow>
												{parsed.headers.map((h) => (
													<TableHead key={h}>{h}</TableHead>
												))}
												{accountColumn !== NONE && <TableHead>Account (resolved)</TableHead>}
											</TableRow>
										</TableHeader>
										<TableBody>
											{previewRows(parsed).map((row, i) => (
												<TableRow key={i}>
													{parsed.headers.map((h) => (
														<TableCell key={h}>{row[h]}</TableCell>
													))}
													{accountColumn !== NONE &&
														(() => {
															const resolvedAccount = resolveAccountForRow(
																row[accountColumn] ?? '',
																accounts
															);
															const raw = row[accountColumn]?.trim();
															return (
																<TableCell>
																	{resolvedAccount
																		? `✅ ${resolvedAccount.name}`
																		: raw
																			? `❌ ${raw} (not found)`
																			: '❌ Empty'}
																</TableCell>
															);
														})()}
												</TableRow>
											))}
										</TableBody>
									</Table>
								</div>
							)}

							<label className="flex items-center gap-2 text-xs text-muted-foreground">
								<input
									type="checkbox"
									checked={rememberMapping}
									onChange={(e) => setRememberMapping(e.target.checked)}
								/>
								Remember these columns for files with the same headers (the account is not
								remembered)
							</label>
							<Button type="button" disabled={!canImport || importing} onClick={handleImport}>
								{importing
									? progress
										? `Importing ${progress.done.toLocaleString()}/${progress.total.toLocaleString()}…`
										: 'Importing…'
									: `Import ${parsed.rows.length} row(s)`}
							</Button>
						</>
					)}
				</CardContent>
			</Card>

			{result && (
				<Card className="mt-6">
					<CardContent className="flex flex-col gap-3 pt-6">
						<p className="text-sm">
							Created <strong>{result.createdCount}</strong> unreviewed transaction
							{result.createdCount === 1 ? '' : 's'}.
						</p>
						{mappingRemembered && (
							<p className="text-xs text-muted-foreground">
								Column mapping remembered — the next file with these headers is filled in for you.
							</p>
						)}
						{result.flaggedDuplicates.length > 0 && (
							<p className="text-sm text-amber-600 dark:text-amber-400">
								{result.flaggedDuplicates.length} flagged as possible duplicates.
							</p>
						)}
						{result.perAccountSummary && Object.keys(result.perAccountSummary).length > 1 && (
							<div>
								<p className="mb-1 text-sm font-medium">Imported by account:</p>
								<ul className="list-inside list-disc text-xs text-muted-foreground">
									{Object.entries(result.perAccountSummary).map(([accId, summary]) => (
										<li key={accId}>
											{summary.count} to {summary.accountName}
										</li>
									))}
								</ul>
							</div>
						)}
						{result.skippedMalformedRows.length > 0 && (
							<div>
								<p className="mb-1 text-sm text-muted-foreground">
									{result.skippedMalformedRows.length} row
									{result.skippedMalformedRows.length === 1 ? '' : 's'} couldn't be read:
								</p>
								<ul className="list-inside list-disc text-xs text-muted-foreground">
									{result.skippedMalformedRows.map((row) => (
										<li key={row.rowNumber}>
											Row {row.rowNumber}: {row.reason}
										</li>
									))}
								</ul>
							</div>
						)}
						<Button asChild variant="outline">
							<Link to="/review">Go to review queue</Link>
						</Button>
					</CardContent>
				</Card>
			)}
		</div>
	);
}
