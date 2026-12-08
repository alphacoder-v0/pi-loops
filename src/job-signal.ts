import type { InboxEntry } from "./inbox.ts";
import type { RunRecord } from "./store.ts";
import { plural } from "./plural.ts";

export interface LoopSignal {
	/** Runs that finished in the window (failed ones included: they cost, and they are what `quiet` is measured against). */
	runs: number;
	/** Findings that reached the inbox in the window, from the run log. */
	findings: number;
	/** Of the findings the inbox still holds from this window: claimed, dismissed, and dismissed with a reason. */
	claimed: number;
	dismissed: number;
	dismissedWithReason: number;
	/** Consecutive finished runs, newest backwards over the whole log, that found nothing. Not bounded by the window. */
	quiet: number;
}

/** How long the `/cron` listing looks back. Long enough for a weekly loop to have a few runs in it. */
export const SIGNAL_WINDOW_MS = 30 * 86_400_000;
/** From here `/cron` marks a loop `quiet ×N`: three empty runs is where a loop stops looking merely between events. */
export const QUIET_MARK_AFTER = 3;

/**
 * `runs` is the run log, any order; `inbox` the whole inbox. Both are filtered here so a caller can
 * hand over what it already loaded. `sinceMs` bounds the counts; `quiet` is counted from the newest
 * run backwards regardless of it, because a streak is a streak whenever it started.
 */
export function loopSignal(jobId: string, runs: RunRecord[], inbox: InboxEntry[], sinceMs: number): LoopSignal {
	const own = runs.filter((r) => r.jobId === jobId);
	const at = (iso: string) => Date.parse(iso);
	const inWindow = own.filter((r) => {
		const t = at(r.finishedAt || r.startedAt);
		return Number.isFinite(t) && t >= sinceMs;
	});
	const findings = inWindow.reduce((n, r) => n + (r.findings ?? 0), 0);
	let claimed = 0;
	let dismissed = 0;
	let dismissedWithReason = 0;
	for (const e of inbox) {
		if (e.job_id !== jobId) continue;
		const t = at(e.created_at);
		if (!Number.isFinite(t) || t < sinceMs) continue;
		if (e.status === "claimed") claimed++;
		else if (e.status === "dismissed") {
			dismissed++;
			if (e.dismiss_reason) dismissedWithReason++;
		}
	}
	const finishedByTime = own.filter((run) => !run.interrupted)
		.sort((a, b) => at(a.finishedAt || a.startedAt) - at(b.finishedAt || b.startedAt));
	let quiet = 0;
	for (let i = finishedByTime.length - 1; i >= 0; i--) {
		const run = finishedByTime[i];
		if ((run.findings ?? 0) !== 0 || run.repeats) break;
		quiet++;
	}
	return { runs: inWindow.length, findings, claimed, dismissed, dismissedWithReason, quiet };
}

/**
 * `9 findings · 2 claimed · 7 dismissed` — the counts a person reads a loop's worth off. Nothing
 * when no finding was filed: a loop that found nothing has nothing to be judged by yet, and
 * `quiet ×N` says that part.
 */
export function signalSummary(s: LoopSignal): string | undefined {
	if (!s.findings) return undefined;
	const parts = [`${plural(s.findings, "finding")}`];
	if (s.claimed) parts.push(`${s.claimed} claimed`);
	if (s.dismissed) parts.push(`${s.dismissed} dismissed${s.dismissedWithReason ? ` (${s.dismissedWithReason} with a reason)` : ""}`);
	return parts.join(" · ");
}
