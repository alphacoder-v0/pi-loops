export const BACKOFF_MS: readonly number[] = [60_000, 5 * 60_000, 30 * 60_000, 2 * 3_600_000, 6 * 3_600_000];

export function backoffFor(n: number): number {
	return BACKOFF_MS[Math.min(Math.max(n, 1), BACKOFF_MS.length) - 1];
}

export const DEAD_AFTER_ATTEMPTS = 3;

export const FAILING_AFTER = 3;

export function failurePause(streak: number): number {
	return streak < FAILING_AFTER ? 0 : backoffFor(streak - FAILING_AFTER + 1);
}

export function failurePauseEnds(history: { readonly streak: number; readonly failed?: { readonly at: string } } | undefined): number | undefined {
	const pause = history?.failed ? failurePause(history.streak) : 0;
	return pause ? Date.parse(history!.failed!.at) + pause : undefined;
}
