/** The waits after a failure of a queued row, a loop, a rule check, or a start of pi-loops in the background (its first three steps): one table for all of them. */
export const BACKOFF_MS: readonly number[] = [60_000, 5 * 60_000, 30 * 60_000, 2 * 3_600_000, 6 * 3_600_000];

/** The wait after the n-th failure in a row, n >= 1. Past the table it stays at the last step. */
export function backoffFor(n: number): number {
	return BACKOFF_MS[Math.min(Math.max(n, 1), BACKOFF_MS.length) - 1];
}

/** Failures of one row before it is a dead letter. */
export const DEAD_AFTER_ATTEMPTS = 3;

/** Failures in a row at which a loop or a rule check counts as failing, and starts to wait. */
export const FAILING_AFTER = 3;

/** How long a loop or a check with `streak` failures in a row waits after its last failure: nothing below FAILING_AFTER, then the table from its first step. */
export function failurePause(streak: number): number {
	return streak < FAILING_AFTER ? 0 : backoffFor(streak - FAILING_AFTER + 1);
}

/** When the pause after a loop's or a check's last failure ends (its `failurePause` after that failure), or undefined when it has none. */
export function failurePauseEnds(history: { readonly streak: number; readonly failed?: { readonly at: string } } | undefined): number | undefined {
	const pause = history?.failed ? failurePause(history.streak) : 0;
	return pause ? Date.parse(history!.failed!.at) + pause : undefined;
}
