import type { InboxEntry } from "./inbox.ts";
import type { RunRecord } from "./store.ts";
import { plural } from "./plural.ts";

export interface LoopSignal {
	runs: number;
	findings: number;
	claimed: number;
	dismissed: number;
	dismissedWithReason: number;
	quiet: number;
}

export const SIGNAL_WINDOW_MS = 30 * 86_400_000;
export const QUIET_MARK_AFTER = 3;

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

export function signalSummary(s: LoopSignal): string | undefined {
	if (!s.findings) return undefined;
	const parts = [`${plural(s.findings, "finding")}`];
	if (s.claimed) parts.push(`${s.claimed} claimed`);
	if (s.dismissed) parts.push(`${s.dismissed} dismissed${s.dismissedWithReason ? ` (${s.dismissedWithReason} with a reason)` : ""}`);
	return parts.join(" · ");
}
