import { failurePauseEnds } from "./backoff.ts";
import { claimAlive, plainCollapseKey } from "./engine.ts";
import { loopLane, parseLane } from "./lane.ts";
import { runEnd } from "./settle.ts";
import type { ClockFile, JobClock } from "./clock.ts";
import type { ClaimedRow, RequestStore, Row } from "./requests.ts";
import { computeNext, formatLocal, nextRunAt } from "./schedule.ts";
import { plural } from "./plural.ts";
import { DISABLED_BY_PERSON, type Disabled, type JobStore, type LoopJob, type RunningMarker, type RunRecord } from "./store.ts";

export interface BudgetState { readonly spent: number; readonly cap: number; readonly over: boolean }

export function localMidnight(now: number): number {
	const midnight = new Date(now);
	midnight.setHours(0, 0, 0, 0);
	return midnight.getTime();
}

export function budgetState(ledger: Pick<JobStore, "spend">, capValue: number | undefined, now: number): BudgetState {
	const cap = capValue ?? 0;
	if (cap <= 0) return { spent: 0, cap: 0, over: false };
	try {
		const spent = ledger.spend(localMidnight(now)).total;
		return { spent, cap, over: spent >= cap };
	} catch {
		return { spent: 0, cap, over: false };
	}
}

export function budgetHeldLine(budget: BudgetState): string {
	return `today's automation has cost $${budget.spent.toFixed(2)} of the $${budget.cap.toFixed(2)} budget; dispatching is paused until tomorrow or a higher [limits] daily_budget_usd`;
}

export function costWindow(window: string, now: number): { since: number; label: string } | undefined {
	if (window === "all") return { since: 0, label: "since the run log was last rotated" };
	if (window === "today") return { since: localMidnight(now), label: "today" };
	if (/^\d+d$/.test(window)) return { since: now - Number(window.slice(0, -1)) * 86_400_000, label: `the last ${window}` };
	return undefined;
}

export function costLines(label: string, spend: ReturnType<JobStore["spend"]>, budget: BudgetState, worthOf: (jobId: string) => string | undefined): { title: string; lines: string[] } {
	const byJob = [...spend.byJob.entries()].sort((a, b) => b[1].cost - a[1].cost);
	return {
		title: `Automation cost ${label}: $${spend.total.toFixed(3)} over ${plural(spend.runs, "run")}`,
		lines: [
			...(spend.rotated > 0 ? [`  including $${spend.rotated.toFixed(3)} from runs the log has already rotated away`] : []),
			...(budget.cap > 0 ? [`  today's budget: $${budget.spent.toFixed(2)} of $${budget.cap.toFixed(2)}${budget.over ? " — dispatching is paused" : ""}`] : ["  no budget cap set ([limits] daily_budget_usd)"]),
			...byJob.slice(0, 12).map(([id, e]) => {
				const worth = worthOf(id);
				return `  $${e.cost.toFixed(3)}  ${plural(e.runs, "run")}  ${e.name ?? id}${worth ? `  —  ${worth}` : ""}`;
			}),
			...(byJob.length > 12 ? [`  (+${byJob.length - 12} more)`] : []),
			...(spend.runs ? [] : ["  nothing has run in this window"]),
		],
	};
}

export function earliestNextRun(jobs: readonly ListedJob[], now: number): number | undefined {
	return jobs
		.map((j) => nextRunAt({ schedule: j.schedule, createdAt: j.createdAt, fired: j.status.fired, quietUntil: j.status.quiet?.until }, now))
		.filter((n): n is number => n !== undefined)
		.sort((a, b) => a - b)[0];
}

export function nextDue(jobs: readonly ListedJob[], now: number): number | undefined {
	return earliestNextRun(jobs.filter((j) => j.enabled && j.stateful), now);
}

export function checkRecord(record: Pick<RunRecord, "jobId">): boolean {
	return parseLane(record.jobId)?.kind === "check";
}

export function jobRuns(records: readonly RunRecord[], jobId: string | undefined, limit: number): RunRecord[] {
	return records.filter((record) => (jobId === undefined ? !checkRecord(record) : record.jobId === jobId)).slice(-limit);
}

export interface JobHistory {
	readonly ordinal: number;
	readonly streak: number;
	readonly failed?: { readonly at: string; readonly error: string };
	readonly finished?: string;
	readonly completed?: string;
	readonly settled?: string;
	readonly interrupted: readonly string[];
	readonly spent: ReadonlySet<string>;
}

export function jobCounts(history: JobHistory | undefined, cleared: string | undefined): { readonly streak: number; readonly interrupted: number } {
	const since = cleared === undefined ? -Infinity : Date.parse(cleared);
	return { streak: history?.streak ?? 0, interrupted: (history?.interrupted ?? []).filter((at) => Date.parse(at) > since).length };
}

export function runHistory(records: readonly RunRecord[]): ReadonlyMap<string, JobHistory> {
	const histories = new Map<string, { ordinal: number; streak: number; failed?: { at: string; error: string }; finished?: string; completed?: string; settled?: string; interrupted: string[]; spent: Set<string> }>();
	for (const record of records) {
		if (record.cause === "answer") continue;
		let history = histories.get(record.jobId);
		if (!history) {
			history = { ordinal: 0, streak: 0, interrupted: [], spent: new Set() };
			histories.set(record.jobId, history);
		}
		history.finished = record.finishedAt;
		const end = runEnd(record);
		if (end.how !== "interrupted") history.completed = record.finishedAt;
		if (end.how !== "interrupted" && end.how !== "handed-back") history.settled = record.finishedAt;
		if (end.how === "interrupted") history.interrupted.push(record.finishedAt);
		else if (end.how !== "handed-back") history.interrupted = [];
		if (end.how === "succeeded") {
			history.streak = 0;
			history.failed = undefined;
			history.ordinal = Math.max(history.ordinal, record.ordinal ?? 0);
			history.spent.add(record.runId);
		} else if (end.how === "failed") {
			history.streak += 1;
			history.failed = { at: end.at, error: end.error };
			history.ordinal = Math.max(history.ordinal, record.ordinal ?? 0);
			history.spent.add(record.runId);
		} else if (end.how === "stopped") history.spent.add(record.runId);
	}
	return histories;
}

export interface JobStatus {
	readonly state: "enabled" | "disabled" | "proposed";
	readonly disabled?: Disabled;
	readonly next?: number;
	readonly slot?: string;
	readonly fired?: string;
	readonly finished?: string;
	readonly running?: { readonly runId: string; readonly since: string };
	readonly queued?: { readonly since: string; readonly why?: string; readonly attempts: number };
	readonly error?: { readonly text: string; readonly streak: number; readonly retryAt?: number };
	readonly note?: string;
	readonly runs: number;
}

export function runCount(stateful: boolean, clock: Pick<JobClock, "runs"> | undefined, history: Pick<JobHistory, "ordinal"> | undefined): number {
	return stateful ? Math.max(history?.ordinal ?? 0, clock?.runs ?? 0) : clock?.runs ?? 0;
}

export function jobStatus(job: LoopJob, clock: JobClock | undefined, rows: readonly Row[], history: JobHistory | undefined, now: number): JobStatus {
	const state = job.proposed ? "proposed" : job.enabled ? "enabled" : "disabled";
	let next: number | undefined;
	if (state === "enabled") {
		try { next = computeNext({ schedule: job.schedule, createdAt: Date.parse(job.createdAt), fired: clock?.fired === undefined ? undefined : Date.parse(clock.fired) }, now); }
		catch { next = undefined; }
	}
	const key = job.stateful ? undefined : plainCollapseKey(job.id);
	const mine = rows.filter((row) => row.kind === "input" && (job.stateful ? row.lane === loopLane(job.id) : row.collapse_key === key));
	const runningRow = mine.find((row) => row.run);
	const queuedRow = mine.filter((row) => !row.run).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))[0];
	const retryAt = failurePauseEnds(history);
	return {
		state,
		...(state === "disabled" && job.disabled ? { disabled: job.disabled } : {}),
		...(next === undefined ? {} : { next }),
		...(clock?.slot === undefined ? {} : { slot: clock.slot }),
		...(clock?.fired === undefined ? {} : { fired: clock.fired }),
		...(history?.finished === undefined ? {} : { finished: history.finished }),
		...(runningRow?.run ? { running: { runId: runningRow.run.id, since: runningRow.run.started_at } } : {}),
		...(queuedRow ? { queued: { since: queuedRow.created_at, ...(queuedRow.not_before && Date.parse(queuedRow.not_before) > now ? { why: `backing off${queuedRow.last_error ? `: ${queuedRow.last_error}` : ""}` } : {}), attempts: queuedRow.attempts } } : {}),
		...(history?.failed ? { error: { text: history.failed.error, streak: history.streak, ...(retryAt !== undefined && retryAt > now ? { retryAt } : {}) } } : {}),
		...(clock?.note ? { note: clock.note.text } : {}),
		runs: runCount(job.stateful, clock, history),
	};
}


export interface GateFacts {
	readonly cwdExists: (cwd: string) => boolean;
	readonly budget: () => BudgetState;
	readonly slots?: () => { readonly inUse: number; readonly free: number; readonly limit: number };
}

export function loopWait(job: Pick<LoopJob, "cwd">, cwdMissing: string | undefined, facts: GateFacts, now: number): string | undefined {
	if (!facts.cwdExists(job.cwd)) {
		const since = Date.parse(cwdMissing ?? "") || now;
		return `waiting: cwd ${job.cwd} is not there yet (since ${formatLocal(since)}; disabled if it stays missing)`;
	}
	const budget = facts.budget();
	if (budget.over) return `paused: today's automation has cost $${budget.spent.toFixed(2)} of the $${budget.cap.toFixed(2)} budget ([limits] daily_budget_usd)`;
	const slots = facts.slots?.();
	if (slots && slots.free <= 0) return `deferred: ${slots.inUse} sub-agent(s) already in flight (max ${slots.limit})`;
	return undefined;
}

export interface ListedStatus {
	readonly due?: string;
	readonly fired?: string;
	readonly completed?: string;
	readonly runs: number;
	readonly collapsed: number;
	readonly streak: number;
	readonly error?: string;
	readonly errorIs?: { readonly kind: "failed"; readonly at: string } | { readonly kind: "note" } | { readonly kind: "waiting"; readonly since: string };
	readonly run?: RunningMarker;
	readonly wake?: { readonly at: string; readonly note: string };
	readonly quiet?: { readonly until: string; readonly why: string };
	readonly gate?: { readonly command: string; readonly looks: number; readonly since?: string; readonly failing?: string };
}

function gateStatus(job: LoopJob, clock: JobClock | undefined): Pick<ListedStatus, "gate"> {
	if (!job.stateful || !job.gate) return {};
	const g = clock?.gate;
	return { gate: { command: job.gate.command, looks: g?.looks ?? 0, ...(g?.seen ? { since: g.seen.at } : {}), ...(g?.last?.failed !== undefined ? { failing: g.last.failed } : {}) } };
}

function wakeStatus(clock: JobClock | undefined): Pick<ListedStatus, "wake" | "quiet"> {
	return {
		...(clock?.followup ? { wake: { at: clock.followup.at, note: clock.followup.note } } : {}),
		...(clock?.quietUntil !== undefined ? { quiet: { until: clock.quietUntil, why: clock.quietWhy ?? "" } } : {}),
	};
}

export type ListedJob = LoopJob & { readonly status: ListedStatus };

export function firedBy(row: Pick<Row, "source" | "collapsed_slot"> & { readonly run?: { readonly started_at: string } }): string | undefined {
	return row.source.startsWith("wake:") ? row.collapsed_slot : row.run?.started_at;
}

export function listedJob(job: LoopJob, clock: JobClock | undefined, rows: readonly Row[], history: JobHistory | undefined, live: (row: ClaimedRow) => boolean = claimAlive): ListedJob {
	const cleared = clock?.cleared;
	const afterEnable = (at: string) => !(cleared && Date.parse(at) <= Date.parse(cleared));
	const note = job.enabled && clock?.note && !(history?.completed && Date.parse(clock.note.at) <= Date.parse(history.completed)) ? clock.note : undefined;
	type Word = { readonly text: string; readonly is?: ListedStatus["errorIs"] };
	const lastWord = (failed: { readonly at: string; readonly error: string } | undefined, retrying: boolean): Word | undefined =>
		failed ? { text: retrying ? `${failed.error} (one-shot: retrying once)` : failed.error, is: { kind: "failed", at: failed.at } } : note ? { text: note.text, is: { kind: "note" } } : undefined;
	const word = (w: Word | string | undefined): Pick<ListedStatus, "error" | "errorIs"> => (typeof w === "string" ? { error: w } : w ? { error: w.text, ...(w.is ? { errorIs: w.is } : {}) } : {});
	const offWord = (failed: { readonly error: string } | undefined): string | undefined =>
		job.disabled && job.disabled.why !== DISABLED_BY_PERSON ? job.disabled.why : failed?.error ?? clock?.note?.text;
	const counts = { runs: runCount(job.stateful, clock, history), collapsed: clock?.collapsed ?? 0, streak: history?.streak ?? 0 };
	if (!job.stateful) {
		const failed = history?.failed && afterEnable(history.failed.at) ? history.failed : undefined;
		const error = word(job.enabled ? lastWord(failed, job.schedule?.kind === "once" && history?.streak === 1) : offWord(failed));
		return { ...job, status: { ...(clock?.slot ? { due: clock.slot } : {}), ...(clock?.fired ? { fired: clock.fired } : {}), ...(history?.settled ? { completed: history.settled } : {}), ...counts, ...(error.error ? error : {}) } };
	}
	const mine = rows.filter((row) => row.kind === "input");
	const claim = mine.find((row): row is ClaimedRow => row.run !== undefined && live(row as ClaimedRow));
	const waiting = mine.filter((row) => !row.run).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))[0];
	const failed = history?.failed && history.failed.at === history.completed && afterEnable(history.failed.at) ? history.failed : undefined;
	const oneShotRetry = job.schedule?.kind === "once" && waiting !== undefined && failed !== undefined && (history?.streak ?? 0) === 1;
	const parked = !job.enabled && job.disabled?.code === "interrupted";
	const owedAgain = parked || (!claim && waiting !== undefined && (waiting.attempts > 0 || oneShotRetry));
	let fired = clock?.fired;
	const claimFired = claim ? firedBy(claim) : undefined;
	if (claimFired && (!fired || Date.parse(claimFired) > Date.parse(fired))) fired = claimFired;
	let due = clock?.slot;
	if (owedAgain || (!claim && waiting)) due = undefined;
	if (owedAgain) fired = undefined;
	const error = word(((): Word | string | undefined => {
		if (!job.enabled) return offWord(failed);
		if (waiting && !claim) {
			if (typeof waiting.waiting === "string" && waiting.waiting) return { text: waiting.waiting, is: { kind: "waiting", since: waiting.created_at } };
			if (waiting.attempts > 0) return "cleared stale running state (previous pi process ended mid-run); the run will be retried";
		}
		if (claim) return claim.skipped ? "skipped: previous run still active" : undefined;
		return lastWord(failed, oneShotRetry);
	})());
	return {
		...job,
		status: {
			...(due === undefined ? {} : { due }),
			...(fired === undefined ? {} : { fired }),
			...(history?.completed === undefined ? {} : { completed: history.completed }),
			...counts,
			...error,
			...(claim ? { run: { runId: claim.run.id, pid: claim.run.pid, startedAt: claim.run.started_at } } : {}),
			...wakeStatus(clock),
			...gateStatus(job, clock),
		},
	};
}

export function listedJobs(stores: { book(): { readonly jobs: readonly LoopJob[]; readonly clock: ClockFile }; readonly requests: Pick<RequestStore, "list">; history(): ReadonlyMap<string, JobHistory> }, live?: (row: ClaimedRow) => boolean): ListedJob[] {
	const { jobs, clock } = stores.book();
	const histories = stores.history();
	return jobs.map((job) => {
		const lane = job.stateful ? loopLane(job.id) : undefined;
		let rows: Row[] = [];
		try { if (lane) rows = stores.requests.list(lane); }
		catch { /* an unreadable lane lists as one with no rows */ }
		return listedJob(job, clock.jobs[job.id], rows, histories.get(job.id), live);
	});
}

export function switchTargets<T extends { readonly enabled: boolean; readonly proposed?: unknown }>(records: readonly T[], enable: boolean, inScope: (record: T) => boolean): T[] {
	return records.filter((r) => inScope(r) && r.enabled !== enable && !r.proposed);
}
