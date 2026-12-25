/**
 * Recurring & Budget Notifications domain types (spec 004). A NotificationCandidate is
 * always derived on demand — never persisted (only its dedupe key survives, as a
 * NotifiedItem, once actually dispatched — see data-model.md).
 */

export type NotificationCandidateKind =
	'recurring' | 'budget' | 'personLoan' | 'lowBalance' | 'emiDue';

export interface NotificationCandidate {
	kind: NotificationCandidateKind;
	/** Dedupe key: `recurring:{expectedEventId}`, `budget:{budgetId}:{periodStart}:{thresholdPercent}`,
	 *  `personLoan:{loanId}:overdue` (spec 010), `lowBalance:{accountId}:{month}:{threshold}`, or
	 *  `emiDue:{liabilityId}:{dueDate}`. */
	key: string;
	title: string;
	body: string;
}
