import { failurePauseEnds } from "./backoff.ts";
import { claimAlive, plainCollapseKey } from "./engine.ts";
import { loopLane, parseLane } from "./lane.ts";
import { runEnd } from "./settle.ts";
import type { ClockFile, JobClock } from "./clock.ts";
import type { ClaimedRow, RequestStore, Row, UnclaimedRow } from "./requests.ts";
import { computeNext, formatLocal, nextRunAt, stamp } from "./schedule.ts";
import { plural } from "./plural.ts";
import { DISABLED_BY_PERSON, type Disabled, type JobStore, type LoopJob, type RunningMarker, type RunRecord } from "./store.ts";

export interface BudgetState { readonly spent: number; readonly cap: number; readonly over: boolean }

/** The local midnight that begins the day of `now`: where "today" starts, for the budget and for `/cron cost`. */
export function localMidnight(now: number): number {
	const midnight = new Date(now);
	midnight.setHours(0, 0, 0, 0);
	return midnight.getTime();
}

/** Automation cost since local midnight. An unreadable run log does not stop the clock. */
export function budgetState(ledger: Pick<JobStore, "spend">, capValue: number | undefined, now: number): BudgetState {
	const cap = capValue ?? 0;
	if (cap <= 0) return { spent: 0, cap: 0, over: false };
	try {
		const spent = ledger.spend(localMidnight(now)).total;
		return { spent, cap, over: spent >= cap };
	} catch {
		return { spent: 0, cap, over: false }; // an unreadable run log must not stop the clock
	}
}

/** What a window and pi-loops in the background say once a day when the budget holds dispatching back. */
export function budgetHeldLine(budget: BudgetState): string {
	return `today's automation has cost $${budget.spent.toFixed(2)} of the $${budget.cap.toFixed(2)} budget; dispatching is paused until tomorrow or a higher [limits] daily_budget_usd`;
}

/** `/cron cost`'s window, `today`, `<n>d` or `all`: when it starts and how a title names it; undefined for any other word. */
export function costWindow(window: string, now: number): { since: number; label: string } | undefined {
	if (window === "all") return { since: 0, label: "since the run log was last rotated" };
	if (window === "today") return { since: localMidnight(now), label: "today" };
	if (/^\d+d$/.test(window)) return { since: now - Number(window.slice(0, -1)) * 86_400_000, label: `the last ${window}` };
	return undefined;
}

/**
 * What `/cron cost` shows for one window: the total, the budget, then the twelve jobs that cost most,
 * each beside what it bought (`worthOf`, its findings in the same window and what a person did with
 * them). `$0.410  28 runs  pr-watch  —  6 findings · 6 dismissed` is a line that answers itself.
 */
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

/**
 * A listed job's next run, as every list says it: the schedule's, after the quiet the loop asked
 * for — but never before the end of the pause its failures in a row earned, because the slot's row
 * waits out the pause instead of skipping to a later slot (`not_before`, clock.ts decideSlotRow).
 */
export function listedNextRun(job: ListedJob, now: number): number | undefined {
	const next = nextRunAt({ schedule: job.schedule, createdAt: job.createdAt, fired: job.status.fired, quietUntil: job.status.quiet?.until }, now);
	const pause = job.status.pausedUntil === undefined ? undefined : Date.parse(job.status.pausedUntil);
	return next !== undefined && pause !== undefined && pause > next ? pause : next;
}

/** The earliest next run of `jobs`, as `/cron` says each (`nextRunAt`: the quiet a loop asked for counts); undefined when none has one. */
export function earliestNextRun(jobs: readonly ListedJob[], now: number): number | undefined {
	return jobs
		.map((j) => listedNextRun(j, now))
		.filter((n): n is number => n !== undefined)
		.sort((a, b) => a - b)[0];
}

/** The background's next due: the earliest next run of the enabled loops (`pi-loops status`, the Background view). */
export function nextDue(jobs: readonly ListedJob[], now: number): number | undefined {
	return earliestNextRun(jobs.filter((j) => j.enabled && j.stateful), now);
}

/** A record of a project's check: its `jobId` is the check lane (`@check-…`), which is no job of jobs.json and no loop. */
export function checkRecord(record: Pick<RunRecord, "jobId">): boolean {
	return parseLane(record.jobId)?.kind === "check";
}

/** The records a list of runs shows, newest last, at most `limit`: those of `jobId`, else those of every job, a project's checks left out. */
export function jobRuns(records: readonly RunRecord[], jobId: string | undefined, limit: number): RunRecord[] {
	return records.filter((record) => (jobId === undefined ? !checkRecord(record) : record.jobId === jobId)).slice(-limit);
}

/** What the run log says about one job, folded in file order. */
export interface JobHistory {
	readonly ordinal: number;
	readonly streak: number;
	readonly failed?: { readonly at: string; readonly error: string };
	readonly finished?: string;
	/** The end of the newest run that wrote its own record: what main listed as last completed. An interrupted run wrote none. */
	readonly completed?: string;
	/** The end of the newest run that ended there or was stopped by a person: a plain turn's closing wrote no field for a hand-back. */
	readonly settled?: string;
	/** The ends of the interrupted runs at the end of the log: a run that ended in any other way starts it again. */
	readonly interrupted: readonly string[];
	readonly spent: ReadonlySet<string>;
}

/** A job's failures in a row, and its interrupted runs in a row since its last enable (`cleared`): what a closing counts. */
export function jobCounts(history: JobHistory | undefined, cleared: string | undefined): { readonly streak: number; readonly interrupted: number } {
	const since = cleared === undefined ? -Infinity : Date.parse(cleared);
	return { streak: history?.streak ?? 0, interrupted: (history?.interrupted ?? []).filter((at) => Date.parse(at) > since).length };
}

/** Fold run records once for all jobs. */
type MutableHistory = { ordinal: number; streak: number; failed?: { at: string; error: string }; finished?: string; completed?: string; settled?: string; interrupted: string[]; spent: Set<string> };

/** A counted run (succeeded, failed or stopped): the ordinal so far and the run id among the spent. */
function countRun(history: MutableHistory, record: RunRecord): void {
	history.ordinal = Math.max(history.ordinal, record.ordinal ?? 0);
	history.spent.add(record.runId);
}

/** The fold of one record into its job's history: the finished times, the interruptions, the streak. */
function foldRecord(history: MutableHistory, record: RunRecord): void {
	history.finished = record.finishedAt;
	const end = runEnd(record);
	if (end.how !== "interrupted") history.completed = record.finishedAt;
	if (end.how !== "interrupted" && end.how !== "handed-back") history.settled = record.finishedAt;
	if (end.how === "interrupted") history.interrupted.push(record.finishedAt);
	else if (end.how !== "handed-back") history.interrupted = [];
	if (end.how === "succeeded") {
		history.streak = 0;
		history.failed = undefined;
		countRun(history, record);
	} else if (end.how === "failed") {
		history.streak += 1;
		history.failed = { at: end.at, error: end.error };
		countRun(history, record);
	} else if (end.how === "stopped") history.spent.add(record.runId);
}

export function runHistory(records: readonly RunRecord[]): ReadonlyMap<string, JobHistory> {
	const histories = new Map<string, MutableHistory>();
	for (const record of records) {
		// An answer's run is a person's yes, not a run of the schedule: it counts no slot, failure or interruption. `JobStore.spend` still counts its cost.
		if (record.cause === "answer") continue;
		let history = histories.get(record.jobId);
		if (!history) {
			history = { ordinal: 0, streak: 0, interrupted: [], spent: new Set() };
			histories.set(record.jobId, history);
		}
		foldRecord(history, record);
	}
	return histories;
}

/** What a listing shows for one job, with each field derived from its clock, rows or records. */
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

/** How many runs a job has had: a loop's run log (`ordinal`) or its clock's count, whichever is ahead; a plain job's clock count. What lists show and the one-shot rule reads. */
export function runCount(stateful: boolean, clock: Pick<JobClock, "runs"> | undefined, history: Pick<JobHistory, "ordinal"> | undefined): number {
	return stateful ? Math.max(history?.ordinal ?? 0, clock?.runs ?? 0) : clock?.runs ?? 0;
}

/** The job's next scheduled run as a number, when it is enabled and its schedule computes one. */
function nextRun(job: LoopJob, clock: JobClock | undefined, now: number, state: string): number | undefined {
	if (state !== "enabled") return undefined;
	try { return computeNext({ schedule: job.schedule, createdAt: Date.parse(job.createdAt), fired: clock?.fired === undefined ? undefined : Date.parse(clock.fired) }, now); }
	catch { return undefined; }
}

/** The job's own input rows: a loop's lane rows, or a plain job's rows under its collapse key. */
function jobRows(job: LoopJob, rows: readonly Row[]): { runningRow: Row | undefined; queuedRow: Row | undefined } {
	const key = job.stateful ? undefined : plainCollapseKey(job.id);
	const mine = rows.filter((row) => row.kind === "input" && (job.stateful ? row.lane === loopLane(job.id) : row.collapse_key === key));
	const runningRow = mine.find((row) => row.run);
	const queuedRow = mine.filter((row) => !row.run).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))[0];
	return { runningRow, queuedRow };
}

/** The `running` field of the status, while a claimed row's run is going. */
function runningStatus(row: Row | undefined): JobStatus["running"] | undefined {
	return row?.run ? { runId: row.run.id, since: row.run.started_at } : undefined;
}

/** The `queued` field of the status: the oldest unclaimed row, with its backoff while it applies. */
function queuedStatus(row: Row | undefined, now: number): JobStatus["queued"] | undefined {
	if (!row) return undefined;
	return { since: row.created_at, ...(row.not_before && Date.parse(row.not_before) > now ? { why: `backing off${row.last_error ? `: ${row.last_error}` : ""}` } : {}), attempts: row.attempts };
}

/** The `error` field of the status: the last failure's streak, with its retry time while the pause holds. */
function errorStatus(history: JobHistory | undefined, now: number): JobStatus["error"] | undefined {
	if (!history?.failed) return undefined;
	const retryAt = failurePauseEnds(history);
	return { text: history.failed.error, streak: history.streak, ...(retryAt !== undefined && retryAt > now ? { retryAt } : {}) };
}

export function jobStatus(job: LoopJob, clock: JobClock | undefined, rows: readonly Row[], history: JobHistory | undefined, now: number): JobStatus {
	const state = job.proposed ? "proposed" : job.enabled ? "enabled" : "disabled";
	const next = nextRun(job, clock, now, state);
	const { runningRow, queuedRow } = jobRows(job, rows);
	const running = runningStatus(runningRow);
	const queued = queuedStatus(queuedRow, now);
	const error = errorStatus(history, now);
	return {
		state,
		...(state === "disabled" && job.disabled ? { disabled: job.disabled } : {}),
		...(next === undefined ? {} : { next }),
		...(clock?.slot === undefined ? {} : { slot: clock.slot }),
		...(clock?.fired === undefined ? {} : { fired: clock.fired }),
		...(history?.finished === undefined ? {} : { finished: history.finished }),
		...(running ? { running } : {}),
		...(queued ? { queued } : {}),
		...(error ? { error } : {}),
		...(clock?.note ? { note: clock.note.text } : {}),
		runs: runCount(job.stateful, clock, history),
	};
}


/** What says why a loop's queued row does not start yet: the background's drain asks it, and writes the answer on the row (`Row.waiting`). */
export interface GateFacts {
	readonly cwdExists: (cwd: string) => boolean;
	readonly budget: () => BudgetState;
	/** The sub-agent slots of the process that runs loops; a window does not know them. */
	readonly slots?: () => { readonly inUse: number; readonly free: number; readonly limit: number };
}

/** Why a loop's queued row waits, in the words main wrote into `lastError`, or undefined when it can start. */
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

/** What a list shows of a job beside its definition: its cursor, its run and its failures. */
export interface ListedStatus {
	/** The last slot the schedule fired or owes. */
	readonly due?: string;
	/** When the last run started. */
	readonly fired?: string;
	/** When the last run that wrote its own record ended. */
	readonly completed?: string;
	readonly runs: number;
	/** Skipped overlaps, a lifetime count. */
	readonly collapsed: number;
	/** Failures in a row. */
	readonly streak: number;
	/** The one line a list shows after `last error:`. */
	readonly error?: string;
	/**
	 * Which recorded fact `error` is, when it is one of design 6.8's lines: the last run's failure
	 * (with when it ended, for the pause after it), the clock's note, or why the waiting row waits
	 * (with when the row was queued). Absent: `error` is some other word, printed as `last error:`.
	 */
	readonly errorIs?: { readonly kind: "failed"; readonly at: string } | { readonly kind: "note" } | { readonly kind: "waiting"; readonly since: string };
	/** The run going now. */
	readonly run?: RunningMarker;
	/** The follow-up the loop set for itself (`wake_me`): when, and its note. */
	readonly wake?: { readonly at: string; readonly note: string };
	/** The loop asked for no scheduled run before this (`wake_me` with quiet), and why. Shown while it is ahead. */
	readonly quiet?: { readonly until: string; readonly why: string };
	/**
	 * The end of the pause the loop's failures in a row earned (backoff.ts), when it has one: the slot's
	 * row waits out the pause instead of skipping to a later slot, so the next run is never before it.
	 */
	readonly pausedUntil?: string;
	/**
	 * A gated loop's gate (design 6.7): its command; how many looks held the loop since the reading
	 * changed, and when the reading the last gated run saw was taken (`since`); and why the last look
	 * failed, while it is the last one.
	 */
	readonly gate?: { readonly command: string; readonly looks: number; readonly since?: string; readonly failing?: string };
}

/** A gated loop's gate as the lists show it, from its definition and its clock entry. */
function gateStatus(job: LoopJob, clock: JobClock | undefined): Pick<ListedStatus, "gate"> {
	if (!job.stateful || !job.gate) return {};
	const g = clock?.gate;
	return { gate: { command: job.gate.command, looks: g?.looks ?? 0, ...(g?.seen ? { since: g.seen.at } : {}), ...(g?.last?.failed !== undefined ? { failing: g.last.failed } : {}) } };
}

/** What the loop set for itself, as the lists show it: from its clock entry, for a loop only. */
function wakeStatus(clock: JobClock | undefined): Pick<ListedStatus, "wake" | "quiet"> {
	return {
		...(clock?.followup ? { wake: { at: clock.followup.at, note: clock.followup.note } } : {}),
		...(clock?.quietUntil !== undefined ? { quiet: { until: clock.quietUntil, why: clock.quietWhy ?? "" } } : {}),
	};
}

/** A job as every list shows it: the definition, and its status from its clock, its rows and its run log. */
export type ListedJob = LoopJob & { readonly status: ListedStatus };

/**
 * When a run on this row fired the schedule (`fired`, the base of an `every` schedule), or undefined
 * when it did not. A follow-up's own row (`wake_me`) is the loop's one timer beside its schedule, so
 * its run fires nothing; a slot that collapsed onto it fired at that slot. Any other row fired when
 * its run started.
 */
export function firedBy(row: Pick<Row, "source" | "collapsed_slot"> & { readonly run?: { readonly started_at: string } }): string | undefined {
	return row.source.startsWith("wake:") ? row.collapsed_slot : row.run?.started_at;
}

/**
 * A job as every list shows it, each value derived as main wrote it into its version 2 file:
 *
 *   run        the live claim on a row of the loop's lane
 *   fired      that claim's start while it goes (main wrote it at the launch), else the cursor's
 *   due        none while a row waits to start: main wrote it at the launch, and the slot of the
 *              launch before is not kept, so it is not shown
 *   due, fired neither, for a row that is owed again (an interrupted run, a one-shot's second try)
 *              and for a loop parked after interrupted runs: main rolled both back so that the slot
 *              fires again
 *   completed  the end of the newest run that wrote its own record
 *   streak     the failed records at the end of the run log
 *   error      the first that applies: a disabled job's reason; why a waiting row waits
 *              (`Row.waiting`, which the background writes); an interrupted run's retry; a slot
 *              skipped while the run goes (`Row.skipped`); nothing else while it goes (the launch
 *              cleared it); then the last failure (while it is the newest run that ended, and
 *              not one before an enable); then the clock's note
 *
 * A plain job's values come from its cursor and its run log in the same way; its last error stays
 * until a success, as its turns wrote it.
 */
type ListedWord = { readonly text: string; readonly is?: ListedStatus["errorIs"] };
type ListedFailure = { readonly at: string; readonly error: string };

function afterEnable(cleared: string | undefined, at: string): boolean {
	return !(cleared && Date.parse(at) <= Date.parse(cleared));
}

// A note older than the last run that ended is gone: main's launch, and a plain turn's success, cleared the field.
function listedNote(job: LoopJob, clock: JobClock | undefined, history: JobHistory | undefined): JobClock["note"] {
	return job.enabled && clock?.note && !(history?.completed && Date.parse(clock.note.at) <= Date.parse(history.completed)) ? clock.note : undefined;
}

// The last failure stays until a run succeeds; a later clock note does not hide why the job fails (#229).
function lastErrorWord(note: JobClock["note"], failed: ListedFailure | undefined, retrying: boolean): ListedWord | undefined {
	if (failed) return { text: retrying ? `${failed.error} (one-shot: retrying once)` : failed.error, is: { kind: "failed", at: failed.at } };
	if (note) return { text: note.text, is: { kind: "note" } };
	return undefined;
}

function listedErrorFields(w: ListedWord | string | undefined): Pick<ListedStatus, "error" | "errorIs"> {
	if (typeof w === "string") return { error: w };
	if (w) return { error: w.text, ...(w.is ? { errorIs: w.is } : {}) };
	return {};
}

// A person's disable wrote no error on main; any other disable wrote its reason.
function disabledWord(job: LoopJob, clock: JobClock | undefined, failed: Pick<ListedFailure, "error"> | undefined): string | undefined {
	return job.disabled && job.disabled.why !== DISABLED_BY_PERSON ? job.disabled.why : failed?.error ?? clock?.note?.text;
}

function listedCounts(job: LoopJob, clock: JobClock | undefined, history: JobHistory | undefined): Pick<ListedStatus, "runs" | "collapsed" | "streak"> {
	return { runs: runCount(job.stateful, clock, history), collapsed: clock?.collapsed ?? 0, streak: history?.streak ?? 0 };
}

function plainListedJob(job: LoopJob, clock: JobClock | undefined, history: JobHistory | undefined, note: JobClock["note"], counts: Pick<ListedStatus, "runs" | "collapsed" | "streak">): ListedJob {
	// A plain job's turns kept their last error until the next success; a stop did not clear it.
	const failed = history?.failed && afterEnable(clock?.cleared, history.failed.at) ? history.failed : undefined;
	const error = listedErrorFields(job.enabled ? lastErrorWord(note, failed, job.schedule?.kind === "once" && history?.streak === 1) : disabledWord(job, clock, failed));
	return { ...job, status: { ...(clock?.slot ? { due: clock.slot } : {}), ...(clock?.fired ? { fired: clock.fired } : {}), ...(history?.settled ? { completed: history.settled } : {}), ...counts, ...(error.error ? error : {}) } };
}

function laneRows(rows: readonly Row[], live: (row: ClaimedRow) => boolean): { claim?: ClaimedRow; waiting?: UnclaimedRow } {
	const mine = rows.filter((row) => row.kind === "input");
	const claim = mine.find((row): row is ClaimedRow => row.run !== undefined && live(row as ClaimedRow));
	const waiting = mine.filter((row): row is UnclaimedRow => !row.run).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))[0];
	return { ...(claim ? { claim } : {}), ...(waiting ? { waiting } : {}) };
}

// Main cleared the error at every launch: a failure shows while it is the newest run that ended with a record of its own.
function statefulFailure(clock: JobClock | undefined, history: JobHistory | undefined): ListedFailure | undefined {
	return history?.failed && history.failed.at === history.completed && afterEnable(clock?.cleared, history.failed.at) ? history.failed : undefined;
}

function oneShotRetrying(job: LoopJob, waiting: UnclaimedRow | undefined, failed: ListedFailure | undefined, history: JobHistory | undefined): boolean {
	return job.schedule?.kind === "once" && waiting !== undefined && failed !== undefined && (history?.streak ?? 0) === 1;
}

function statefulTimes(clock: JobClock | undefined, claim: ClaimedRow | undefined, waiting: UnclaimedRow | undefined, owedAgain: boolean): { due?: string; fired?: string } {
	let fired = clock?.fired;
	const claimFired = claim ? firedBy(claim) : undefined;
	if (claimFired && (!fired || Date.parse(claimFired) > Date.parse(fired))) fired = claimFired;
	let due = clock?.slot;
	if (owedAgain || (!claim && waiting)) due = undefined;
	if (owedAgain) fired = undefined;
	return { ...(due === undefined ? {} : { due }), ...(fired === undefined ? {} : { fired }) };
}

function statefulErrorWord(job: LoopJob, clock: JobClock | undefined, note: JobClock["note"], failed: ListedFailure | undefined, claim: ClaimedRow | undefined, waiting: UnclaimedRow | undefined, retrying: boolean): ListedWord | string | undefined {
	if (!job.enabled) return disabledWord(job, clock, failed);
	if (waiting && !claim) {
		if (typeof waiting.waiting === "string" && waiting.waiting) return { text: waiting.waiting, is: { kind: "waiting", since: waiting.created_at } };
		if (waiting.attempts > 0) return "cleared stale running state (previous pi process ended mid-run); the run will be retried";
	}
	// Only a slot counted while this run went is a skip (`Row.skipped`): not one counted while the row waited or its process was gone.
	if (claim) return claim.skipped ? "skipped: previous run still active" : undefined;
	return lastErrorWord(note, failed, retrying);
}

export function listedJob(job: LoopJob, clock: JobClock | undefined, rows: readonly Row[], history: JobHistory | undefined, live: (row: ClaimedRow) => boolean = claimAlive): ListedJob {
	const note = listedNote(job, clock, history);
	const counts = listedCounts(job, clock, history);
	if (!job.stateful) return plainListedJob(job, clock, history, note, counts);
	const { claim, waiting } = laneRows(rows, live);
	const failed = statefulFailure(clock, history);
	const retrying = oneShotRetrying(job, waiting, failed, history);
	const parked = !job.enabled && job.disabled?.code === "interrupted";
	const owedAgain = parked || (!claim && waiting !== undefined && (waiting.attempts > 0 || retrying));
	const error = listedErrorFields(statefulErrorWord(job, clock, note, failed, claim, waiting, retrying));
	return {
		...job,
		status: {
			...statefulTimes(clock, claim, waiting, owedAgain),
			...(history?.completed === undefined ? {} : { completed: history.completed }),
			...counts,
			...error,
			...(claim ? { run: { runId: claim.run.id, pid: claim.run.pid, startedAt: claim.run.started_at } } : {}),
			...wakeStatus(clock),
			...gateStatus(job, clock),
			...(failurePauseEnds(history) === undefined ? {} : { pausedUntil: stamp(failurePauseEnds(history)!) }),
		},
	};
}

/** Every job of `jobs.json` as the lists show it (`listedJob`): one read of the jobs and the clock, of each loop's lane, and of the folded run log. */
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

/**
 * What `/cron enable|disable --all` and `/triggers enable|disable --all` change: the records in scope
 * whose state is not the one asked for. A proposal is never one: it waits for its own answer (design 2.5).
 */
export function switchTargets<T extends { readonly enabled: boolean; readonly proposed?: unknown }>(records: readonly T[], enable: boolean, inScope: (record: T) => boolean): T[] {
	return records.filter((r) => inScope(r) && r.enabled !== enable && !r.proposed);
}
