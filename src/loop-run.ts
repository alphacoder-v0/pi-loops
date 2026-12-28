import { backoffFor } from "./backoff.ts";
import {
	type LoopResult, type ReviewedFinding, SAVE_PENDING, clearResult, deliverResult, loadResult, saveResult,
} from "./loop-result.ts";
import { askedLines, resolveCap } from "./ask.ts";
import { type EngineSinks, applyFate, plainJobRow, plainRunId, jobOf } from "./engine.ts";
import { notesFileLines, notesFiles as listNotesFiles, reportedFor } from "./notes.ts";
import {
	type RunFinding, composeCheckerPrompt, composeLoopPrompt, findingId, parseCheckerOutput, parseRunOutput,
	stripProtocolTags,
} from "./protocol.ts";
import { followupReceiver } from "./follow-up.ts";
import { fileChange } from "./file-change.ts";
import type { EventLog } from "./events.ts";
import { screenedJobId } from "./inbox.ts";
import { commandReadingOf, readingDigest, readingLines, type CommandReading } from "./gate.ts";
import type { ClaimedRow, Row, UnclaimedRow } from "./requests.ts";
import { RunList, STOPPED_BY_PERSON } from "./run-list.ts";
import { previewRedacted, redact } from "./redact.ts";
import { type RunnerResult, type SubagentRunner, failedRun } from "./runner.ts";
import { formatLocalZoned, stamp } from "./schedule.ts";
import { type JobHistory, firedBy, runHistory, runCount } from "./job-status.ts";
import { type LoopSettlement, INTERRUPTED, loopEnd, oneShotDoneV3, runEnd, settleLoop } from "./settle.ts";
import type { SessionSnapshot } from "./job-owner.ts";
import type { Stores } from "./stores.ts";
import type { Disabled, LoopJob, ProcessStop, RunRecord } from "./store.ts";
import { errorText } from "./error-text.ts";
import type { RunClose } from "./clock.ts";

/** The warning of an ok run whose reply had no closed `<loop-state>` block, and of one whose reply was empty. */
export const NO_LOOP_STATE_WARNING = "the reply had no complete <loop-state> block; the notes are unchanged";
export const EMPTY_REPLY_WARNING = "the reply was empty; the notes are unchanged";

export interface LoopSinks {
	started(job: LoopJob, row: ClaimedRow): void;
	finished(record: RunRecord): void;
	filed?(): void;
	retired?(job: LoopJob, reason: string): void;
	log(message: string, level?: "info" | "warning", job?: Pick<LoopJob, "cwd">): void;
}

/** The job a loop lane's row names: the clock's slot, a person's `/cron run`, or the loop's follow-up. */
export function rowJob(source: Row["source"]): string {
	return jobOf(source) ?? source;
}
export type { ProcessStop } from "./store.ts";

export interface LoopRunDeps {
	readonly stores: Pick<Stores, "jobs" | "clock" | "inbox" | "requests" | "book" | "history">;
	readonly runs: RunList;
	readonly runner: SubagentRunner;
	session(): SessionSnapshot;
	readonly hop: number;
	holder(): { readonly pid: number; readonly procStart: string | undefined };
	readonly engine: () => EngineSinks;
	readonly sinks: LoopSinks;
	readonly now?: () => number;
	/** `events.jsonl`: the gate reading a row names (`payload.events`), for the `[gate]` block and for `seen`. */
	readonly events?: Pick<EventLog, "get" | "append" | "newest">;
}

/** The gate reading a row names, read back from `events.jsonl`, with when it was stored. Undefined when the row names none or the log no longer has it. */
export function gateReadingOf(row: Pick<Row, "payload">, events: Pick<EventLog, "get"> | undefined): { reading: CommandReading; at: string } | undefined {
	const id = row.payload?.events?.[0];
	const event = id === undefined ? undefined : events?.get(id);
	if (!event || !event.source.startsWith("gate:")) return undefined;
	const reading = commandReadingOf(event.raw);
	return reading && { reading, at: event.received_at };
}

interface LoopOutcome {
	ok: boolean;
	stopped: boolean;
	error?: string;
}

export async function runLoop(row: ClaimedRow, job: LoopJob, deps: LoopRunDeps): Promise<LoopOutcome> {
	const now = deps.now ?? Date.now;
	const runId = row.run.id;
	let outcome: LoopOutcome = { ok: false, stopped: false, error: "loop run failed" };
	try { deps.sinks.started(job, row); }
	catch (error) { deps.sinks.log(`loop ${job.id}: start notification failed: ${errorText(error)}`, undefined, job); }
	try {
		const record = await finishResult(row, job, deps, now);
		// A shutdown leaves the row owed. Only an explicit stop should prevent its next admission.
		if (record) outcome = { ok: record.ok, stopped: record.stoppedBy === "person", error: record.error };
	} catch (error) {
		outcome = { ok: false, stopped: false, error: errorText(error) };
		deps.sinks.log(`loop ${job.id}: run failed: ${outcome.error}`, undefined, job);
	} finally {
		deps.runs.remove(runId);
		spendOrphanedSlot(row, runId, job, deps);
	}
	return outcome;
}

async function finishResult(row: ClaimedRow, job: LoopJob, deps: LoopRunDeps, now: () => number): Promise<RunRecord | undefined> {
	const { jobs } = deps.stores;
	let saved: LoopResult | undefined;
	try { saved = loadResult(jobs, job, row); }
	catch (error) {
		await waitForDelivery(row, job, deps, now(), error);
		return undefined;
	}
	const result = saved ?? await prepareResult(row, job, deps, now);
	const { record } = result;
	const deliver = record.ok && (result.state !== undefined || result.reviewed.length > 0);
	if (deliver && loopStillThere(job, deps) && await deliverOrWait(row, job, deps, result, !saved, now)) return record;
	record.finishedAt = stamp(now());
	pruneLoopSessions(job, deps);
	await closeLoopRun(row, deps, now(), record);
	if (saved || (deliver && record.ok)) clearResult(jobs, job.id, row);
	if (record.findings) deps.sinks.filed?.();
	return record;
}

/** True when delivery is still owed. Save the remaining findings if only part of the batch reached the inbox. */
async function deliverOrWait(row: ClaimedRow, job: LoopJob, deps: LoopRunDeps, result: LoopResult,
	first: boolean, now: () => number): Promise<boolean> {
	const { jobs } = deps.stores;
	try { if (first) saveResult(jobs, row, result); }
	catch (error) {
		result.record.ok = false;
		result.record.exitCode = 1;
		result.record.error = redact(`Could not save the loop result: ${errorText(error)}`);
		return false;
	}
	const count = result.reviewed.length;
	try { await deliverResult(row, job, result, deps); }
	catch (error) {
		if (count !== result.reviewed.length) {
			try { saveResult(jobs, row, result); }
			catch (err) {
				deps.sinks.log(`loop ${job.id}: could not update the saved result: ${errorText(err)}`, "warning", job);
			}
		}
		await waitForDelivery(row, job, deps, now(), error, first ? result.record : undefined);
		return true;
	}
	return false;
}

/** Report the first failure once. Later attempts retry only the local writes. */
async function waitForDelivery(row: ClaimedRow, job: LoopJob, deps: LoopRunDeps, now: number,
	error: unknown, first?: RunRecord) {
	const cause = redact(errorText(error));
	deps.sinks.log(`loop ${job.id}: result delivery failed: ${cause}`, "warning", job);
	deps.stores.requests.update(row.lane, row.id, {
		last_error: SAVE_PENDING, not_before: stamp(now + 60_000), ...(first ? {} : { run: undefined }),
	});
	if (!first) return;
	await closeLoopRun(row, deps, now, {
		...first, ok: false, aborted: true, exitCode: 1, error: cause, warning: SAVE_PENDING, finishedAt: stamp(now),
	});
}

async function makeWithModel(row: ClaimedRow, job: LoopJob, deps: LoopRunDeps, now: () => number,
	previousState: string | undefined, session: SessionSnapshot): Promise<RunnerResult> {
	const payload = row.payload;
	const runId = row.run.id;
	const running = deps.runs.get(runId);
	const reads = loopRunReads(row, job, deps, now);
	const prompt = composeLoopPrompt(job.prompt, previousState, {
		name: job.name, oneShot: job.schedule.kind === "once",
		notesDir: reads.notesDir, notesFiles: reads.notesFiles,
		tools: job.tools ?? job.builtinTools,
		reported: reads.reported, asked: reads.asked, woken: payload?.woken, gate: reads.gate,
		timeoutMs: job.timeoutMs, runAt: runAtLine(Date.parse(row.run.started_at), payload),
	});
	const source = `cron:${job.name ?? job.id.slice(0, "cron-".length + 8)}`;
	return invokeLoopRunner(row, job, prompt, runId, source, job.timeoutMs, running?.ctrl.signal, running, session, deps);
}

async function prepareResult(row: ClaimedRow, job: LoopJob, deps: LoopRunDeps, now: () => number): Promise<LoopResult> {
	const payload = row.payload;
	const runId = row.run.id;
	const running = deps.runs.get(runId);
	const session = deps.session();
	const model = job.model ?? session.model;
	const thinking = job.thinking ?? session.thinking;
	const abort = running?.ctrl.signal;
	let previousState: string | undefined;
	let result: RunnerResult;
	let fixed: RunnerResult | undefined;
	try {
		previousState = deps.stores.jobs.readState(job.id);
		fixed = fileChange(job, previousState, row.id, deps.stores.jobs.dir, deps.events);
		result = fixed ?? await makeWithModel(row, job, deps, now, previousState, session);
	} catch (error) {
		result = failedRun(`Could not prepare the loop from its notes: ${errorText(error)}`);
	}
	const stillThere = loopStillThere(job, deps);
	const parsed = parseRunOutput(result.text);
	const { checker, reviewed } = await reviewFindings(job, runId, parsed, previousState,
		stillThere && result.ok, abort, model, thinking, deps, now);
	if (abort?.aborted && result.ok) {
		result = { ...result, ok: false, exitCode: 1, stopReason: "aborted", errorMessage: "aborted" };
	}
	const aborted = !result.ok && (result.stopReason === "aborted" || abort?.aborted === true);
	const byPerson = aborted && abort?.reason === STOPPED_BY_PERSON;
	const noNotes = fixed ? undefined : noNotesWarning(stillThere, result, parsed);
	const record: RunRecord = {
		...loopRunRecordHead(row, job, result, parsed, byPerson, stamp(now())),
		...loopRunRecordRun(result, checker, noNotes, fixed ? undefined : model),
		forSession: job.createdBy?.sessionId, ordinal: nextOrdinal(job.id, deps),
		...loopRunRecordFlags(payload, aborted, byPerson, running),
	};
	return stillThere && result.ok ? { record, reviewed, state: parsed.state } : { record, reviewed: [] };
}

/** The runner invocation itself: the job's cap and tools as jobs.json has them, its failure a failed run. */
async function invokeLoopRunner(row: ClaimedRow, job: LoopJob, prompt: string, runId: string, source: string, timeoutMs: number | undefined, abort: AbortSignal | undefined, running: { sessionFile?: string } | undefined, session: SessionSnapshot, deps: LoopRunDeps): Promise<RunnerResult> {
	// The guard's seat: a dangerous call files a question in this lane. The cap is the job's as jobs.json has it, and the runner runs it.
	const guard = {
		afterBash: followupReceiver(deps.stores, row, job.id, abort),
		lane: row.lane,
		origin: {
			source, run_id: runId, cwd: job.cwd, job_id: job.id,
			...(job.createdBy?.sessionId ? { session_id: job.createdBy.sessionId } : {}),
			who: job.name ?? job.id,
		},
		cap: resolveCap(job),
	};
	try {
		return await deps.runner({
			cwd: job.cwd, prompt, model: job.model ?? session.model, thinking: job.thinking ?? session.thinking, tools: job.tools, builtinTools: job.builtinTools,
			timeoutMs, signal: abort, sessionDir: deps.stores.jobs.sessionDirFor(job.id),
			hop: deps.hop + 1, parentSessionId: session.sessionId, parentCwd: session.cwd,
			kind: "loop", jobId: job.id, runId, guard,
			onSessionFile: (file) => { if (running) running.sessionFile = file; },
		});
	} catch (error) {
		return failedRun(errorText(error));
	}
}

/** Whether jobs.json still has the loop after its run; a store that cannot be read keeps its state and findings. */
function loopStillThere(job: LoopJob, deps: LoopRunDeps): boolean {
	let stillThere = true;
	try { stillThere = deps.stores.jobs.load().some((candidate) => candidate.id === job.id); }
	catch (error) { deps.sinks.log(`loop ${job.id}: could not read the store after the run (${errorText(error)}); keeping its state and findings`, undefined, job); }
	if (!stillThere) deps.sinks.log(`loop ${job.id}: removed during the run; its state and findings are discarded`, undefined, job);
	return stillThere;
}

/** A closing that threw before it wrote the row: the run happened, so its slot is spent now, as main's end of a run clears its marker whatever failed. The lane's drain does the same for a claim this misses. */
function spendOrphanedSlot(row: ClaimedRow, runId: string, job: LoopJob, deps: LoopRunDeps): void {
	try {
		if (deps.stores.requests.list(row.lane).some((item) => item.id === row.id && item.run?.id === runId)) {
			deps.stores.requests.remove(row.lane, [row.id]);
			deps.sinks.log(`loop ${job.id}: run ${runId.slice(0, 12)} ended without its closing; its slot is spent`, "info", job);
		}
	} catch (error) {
		deps.sinks.log(`loop ${job.id}: run ${runId.slice(0, 12)} could not be closed: ${errorText(error)}`, undefined, job);
	}
}

/** When the run fires, as the prompt says it: the local time, and a missed tick marked. */
function runAtLine(started: number, payload: Row["payload"]): string {
	return `${formatLocalZoned(started)}${payload?.catch_up ? " (catching up a missed tick)" : ""}`;
}

/** An ok reply that wrote no notes files nothing and looks like a quiet run, so it says why. */
function noNotesWarning(stillThere: boolean, result: RunnerResult, parsed: ReturnType<typeof parseRunOutput>): string | undefined {
	return stillThere && result.ok && parsed.state === undefined ? (result.text.trim() ? NO_LOOP_STATE_WARNING : EMPTY_REPLY_WARNING) : undefined;
}

/** Optional context for the prompt. The state itself is required when it exists. */
function loopRunReads(row: ClaimedRow, job: LoopJob, deps: LoopRunDeps, now: () => number) {
	const notesDir = deps.stores.jobs.notesDir(job.id);
	let notesFiles: string[] = [];
	try { notesFiles = notesFileLines(listNotesFiles(notesDir)); }
	catch (error) { deps.sinks.log(`loop ${job.id}: notes directory read failed: ${errorText(error)}`, undefined, job); }
	let reported: string[] = [];
	let asked: string[] = [];
	try {
		// Only what the two blocks read: this loop's own findings and the questions of its lane.
		const list = () => deps.stores.inbox.list((f) => screenedJobId(f) === job.id || f.ask?.lane === row.lane);
		let findings = list();
		if (deps.stores.inbox.retireNoteQuestions(findings)) findings = list();
		reported = reportedFor(findings, job.id, now());
		asked = askedLines(findings, row.lane);
	} catch (error) { deps.sinks.log(`loop ${job.id}: inbox read failed: ${errorText(error)}`, undefined, job); }
	let gate: string[] | undefined;
	try { const read = gateReadingOf(row, deps.events); gate = read && readingLines(read.reading); }
	catch (error) { deps.sinks.log(`loop ${job.id}: gate reading read failed: ${errorText(error)}`, undefined, job); }
	return { notesDir, notesFiles, reported, asked, gate };
}

/** The maker/checker pass of a verifying loop: run only for an ok run of a loop that is still there, with findings, not aborted. */
async function reviewFindings(job: LoopJob, runId: string, parsed: ReturnType<typeof parseRunOutput>, previousState: string | undefined, ran: boolean, abort: AbortSignal | undefined, model: string | undefined, thinking: string | undefined, deps: LoopRunDeps, now: () => number): Promise<{ checker: RunRecord["checker"]; reviewed: ReviewedFinding[] }> {
	let checker: RunRecord["checker"];
	let reviewed: ReviewedFinding[] = parsed.findings;
	if (ran && job.verify && parsed.findings.length && !abort?.aborted) {
		const outcome = await runChecker(job, runId, parsed.state ?? previousState, parsed.findings, abort, job.checkerModel ?? model, thinking, deps, now);
		checker = outcome.record;
		reviewed = outcome.reviewed;
	}
	return { checker, reviewed };
}

/** The transcripts of the loop pruned as main does, before the record: the newest kept, and those a finding points at. */
function pruneLoopSessions(job: LoopJob, deps: LoopRunDeps): void {
	try { deps.stores.jobs.pruneSessions(job.id, undefined, deps.stores.inbox.pinnedTranscripts({ job: job.id }, deps.stores.jobs.sessionDirFor(job.id))); }
	catch (error) { deps.sinks.log(`loop ${job.id}: transcript pruning failed: ${errorText(error)}`, "info", job); }
}

/** The record's identity, outcome and notes fields, before the model's. */
function loopRunRecordHead(row: ClaimedRow, job: LoopJob, result: RunnerResult,
	parsed: ReturnType<typeof parseRunOutput>, byPerson: boolean, finishedAt: string) {
	const runId = row.run.id;
	return {
		runId, row: row.id, jobId: job.id, jobName: job.name, stateful: true, cwd: job.cwd,
		pid: row.run.pid, startedAt: row.run.started_at, finishedAt, ok: result.ok,
		exitCode: result.exitCode,
		error: result.ok ? undefined : byPerson ? STOPPED_BY_PERSON : redact(result.errorMessage ?? "unknown error"),
		findings: 0, droppedFindings: parsed.droppedFindings, stateUpdated: false,
	};
}

/** The record's model, usage and transcript fields. */
function loopRunRecordRun(result: RunnerResult, checker: RunRecord["checker"],
	noNotes: string | undefined, model: string | undefined) {
	return {
		model: result.model ?? model, usage: result.usage, warning: [result.warning, noNotes].filter(Boolean).join("; ") || undefined,
		retries: result.retries, compactions: result.compactions,
		summary: previewRedacted(stripProtocolTags(result.text), 400) || undefined,
		sessionId: result.sessionId, sessionFile: result.sessionFile, checker,
	};
}

/** The record's closing flags: who asked, what woke it, and how it stopped. */
function loopRunRecordFlags(payload: Row["payload"], aborted: boolean, byPerson: boolean, running: { stoppedFrom?: "page" | "cli" } | undefined) {
	return {
		...(payload?.requested_by ? { requestedBy: {
			sessionId: payload.requested_by,
			...(payload.also_requested_by?.length ? { also: payload.also_requested_by } : {}),
		} } : {}),
		...(payload?.woken?.length ? { cause: "wake" as const, woken: payload.woken } : {}),
		...(payload?.woken_ids?.length ? { woken_ids: payload.woken_ids } : {}),
		...(aborted ? { aborted: true as const } : {}),
		...(byPerson ? { stoppedBy: "person" as const, stoppedFrom: running?.stoppedFrom ?? "cli" } : {}),
	};
}

/**
 * The ordinal of the run that ends now: one more than the count so far, which is the highest of the
 * run log's ordinals and the cursor's count (a directory 0.24.2 left brings its count in the cursor,
 * and its run log may be gone). A run log that cannot be read leaves it out; the closing counts the
 * run from what it can read.
 */
function nextOrdinal(jobId: string, deps: Pick<LoopRunDeps, "stores" | "sinks">): number | undefined {
	try { return Math.max(deps.stores.history().get(jobId)?.ordinal ?? 0, deps.stores.clock.read().jobs[jobId]?.runs ?? 0) + 1; }
	catch (error) {
		deps.sinks.log(`loop ${jobId}: run history read failed: ${errorText(error)}`, "info");
		return undefined;
	}
}

function runChecker(job: LoopJob, runId: string, makerState: string | undefined, findings: RunFinding[], signal: AbortSignal | undefined, model: string | undefined, thinking: string | undefined, deps: LoopRunDeps, now: () => number): Promise<{ record: NonNullable<RunRecord["checker"]>; reviewed: ReviewedFinding[] }> {
	return (async () => {
		const started = now();
		let result: RunnerResult;
		try {
			const session = deps.session();
			result = await deps.runner({ cwd: job.cwd, prompt: composeCheckerPrompt(job.prompt, makerState, findings.map((f) => f.text), { name: job.name }), model, thinking, tools: job.tools, builtinTools: job.builtinTools, timeoutMs: job.timeoutMs, signal, sessionDir: deps.stores.jobs.sessionDirFor(job.id), hop: deps.hop + 1, parentSessionId: session.sessionId, parentCwd: session.cwd, kind: "checker", jobId: job.id, runId });
		} catch (error) { result = failedRun(errorText(error)); }
		const verdicts = result.ok ? parseCheckerOutput(result.text) : new Map();
		const reviewed: ReviewedFinding[] = [];
		const dropped: NonNullable<RunRecord["checker"]>["dropped"] = [];
		let unreviewed = 0;
		findings.forEach((finding, index) => {
			const { text, kind } = finding;
			const verdict = verdicts.get(index + 1);
			if (!verdict) { unreviewed++; reviewed.push({ kind, text, reason: result.ok ? "checker gave no verdict" : `checker failed: ${result.errorMessage ?? "unknown error"}` }); }
			else if (verdict.verdict === "keep") reviewed.push({ kind, text: verdict.rewrite ?? text, verified: true, reason: verdict.reason || undefined });
			else dropped.push({ text: previewRedacted(text, 500), reason: previewRedacted(verdict.reason || "no reason given", 300) });
		});
		const record = { ok: result.ok, error: result.ok ? undefined : redact(result.errorMessage ?? "unknown error"), kept: reviewed.filter((item) => item.verified).length, dropped, unreviewed, durationMs: now() - started, cost: result.usage.cost, model: result.model ?? model, sessionFile: result.sessionFile };
		if (!result.ok && !signal?.aborted) {
			const message = `checker failed (${record.error}); findings enter the inbox unverified`;
			deps.sinks.log(`loop ${job.name ?? job.id}: ${message}`, undefined, job);
		}
		return { record, reviewed };
	})();
}

export function stoppedTogether(claim: ClaimedRow["run"], claims: readonly ClaimedRow[], records: readonly RunRecord[]): ProcessStop {
	const same = (run: ClaimedRow["run"]): boolean => run.pid === claim.pid && run.procStart === claim.procStart;
	const namesClaim = (record: RunRecord, run: ClaimedRow["run"]): boolean => record.runId === run.id && Date.parse(record.startedAt) >= Date.parse(run.started_at);
	const runs = new Set<string>([claim.id]);
	for (const row of claims) if (same(row.run) && !records.some((record) => namesClaim(record, row.run))) runs.add(row.id);
	for (const record of records) if (record.interrupted && record.stop?.pid === claim.pid && record.stop.procStart === claim.procStart) for (const id of record.stop.runs) runs.add(id);
	return { pid: claim.pid, ...(claim.procStart === undefined ? {} : { procStart: claim.procStart }), runs: [...runs].sort() };
}

export function aloneIn(record: RunRecord): boolean {
	return record.stop === undefined || record.stop.runs.length <= 1;
}

export function ensureRecord(row: ClaimedRow, deps: Pick<LoopRunDeps, "stores" | "holder">, now: number, ended?: RunRecord): RunRecord {
	const self = deps.holder();
	const own = row.run.pid === self.pid && row.run.procStart === self.procStart;
	const claims = own ? [] : deps.stores.requests.lanes().filter((lane) => lane.kind === "loop").flatMap((lane) => deps.stores.requests.list(lane.id).flatMap((candidate) => candidate.run ? [candidate as ClaimedRow] : []));
	let existing: RunRecord | undefined;
	deps.stores.jobs.appendRunOnce((records) => {
		existing = records.find((record) => record.runId === row.run.id && Date.parse(record.startedAt) >= Date.parse(row.run.started_at));
		if (existing) return undefined;
		return ended ?? {
			runId: row.run.id, row: row.id, jobId: rowJob(row.source),
			jobName: undefined, stateful: true, cwd: row.payload?.cwd ?? "", pid: row.run.pid,
			startedAt: row.run.started_at, finishedAt: stamp(now), ok: false, error: INTERRUPTED,
			findings: 0, droppedFindings: 0, stateUpdated: false, interrupted: true,
			...(row.payload?.woken?.length ? { cause: "wake" as const, woken: row.payload.woken } : {}),
			...(row.payload?.woken_ids?.length ? { woken_ids: row.payload.woken_ids } : {}),
			...(own ? {} : { stop: stoppedTogether(row.run, claims, records) }),
		};
	});
	return existing ?? (deps.stores.jobs.listRuns().find((record) => record.runId === row.run.id && Date.parse(record.startedAt) >= Date.parse(row.run.started_at))!);
}

export type Fate =
	| { readonly do: "leave"; readonly exit: "delivered" | "stopped" | "parked" }
	| { readonly do: "owed" }
	| { readonly do: "retry"; readonly attempts: number; readonly why: string; readonly wait?: false }
	| { readonly do: "dead"; readonly attempts: number; readonly why: string };
export type ClosedLoopRun = { readonly end: ReturnType<typeof runEnd>; readonly outcome: "removed" | "waiting" | "failed" | "dead"; readonly job?: LoopJob };
export type CloseStep =
	| { readonly write: "run-end"; readonly record: RunRecord }
	| { readonly write: "clock"; readonly job: string; readonly close: RunClose }
	| { readonly write: "disable"; readonly job: string; readonly disabled: Disabled }
	| { readonly write: "successor"; readonly row: UnclaimedRow };
export type RowStep = { readonly write: "row"; readonly fate: Fate };
export type ClosePlan = readonly [...CloseStep[], RowStep];
export interface CloseInput {
	readonly row: ClaimedRow; readonly job: LoopJob | undefined; readonly record: RunRecord; readonly history: JobHistory; readonly self: Row["created_by"]; readonly now: number;
	/** The gate reading the row named (`gateReadingOf`): `seen` when the run succeeded and the reading is of the job's gate as it is now. */
	readonly gate?: { readonly reading: CommandReading; readonly at: string };
}

/** What a close writes onto the clock: the parts of the run's end the clock keeps. `seen` only after
 * a run that did not fail (design 3.3): a failed one leaves it, and the same change wakes the loop again. */
function closeOf(input: CloseInput, end: ReturnType<typeof runEnd>): RunClose {
	const { row, job, history } = input;
	const digest = input.gate && end.how === "succeeded" && input.gate.reading.command === job?.gate?.command ? readingDigest(input.gate.reading) : undefined;
	return {
		...(end.how === "succeeded" || end.how === "failed" ? { ordinal: history.ordinal } : {}),
		...((end.how === "succeeded" || end.how === "failed" || end.how === "stopped") && firedBy(row) !== undefined ? { fired: firedBy(row) } : {}),
		...(row.payload?.woken_ids?.length ? { followups: row.payload.woken_ids } : {}),
		...(row.collapsed_slot === undefined ? {} : { slot: row.collapsed_slot }),
		...(digest === undefined ? {} : { seen: { digest, at: input.gate!.at } }),
	};
}

/** The successor row a delivered leave starts, on the run's lane, unattended for a stateful job. */
function successorStep(row: CloseInput["row"], job: LoopJob, settled: LoopSettlement, self: CloseInput["self"], now: number): CloseStep | undefined {
	if (!(settled.row.do === "leave" && settled.row.exit === "delivered" && settled.row.successor)) return undefined;
	const successor = plainJobRow(job, plainRunId(job.id, `after ${row.id}`), `cron:${job.id}`, "", self, now);
	return { write: "successor", row: { ...successor, lane: row.lane, ...(job.stateful ? { mode: "unattended" as const } : {}) } };
}

export function closeSteps(input: CloseInput): ClosePlan {
	const { row, job, record, history, self, now } = input;
	const settled: LoopSettlement = settleLoop(row, job, loopEnd(record, history), aloneIn(record));
	const end = runEnd(record);
	const close: RunClose = closeOf(input, end);
	const steps: CloseStep[] = [{ write: "run-end", record }];
	if (job && Object.keys(close).length) steps.push({ write: "clock", job: job.id, close });
	if (job && settled.job) steps.push({ write: "disable", job: job.id, disabled: settled.job.disabled });
	if (job) {
		const successor = successorStep(row, job, settled, self, now);
		if (successor) steps.push(successor);
	}
	return [...steps, { write: "row", fate: settled.row }] as ClosePlan;
}

/** A single handover stays immediate. Count returns of this run, separately from process crashes. */
async function delayRestart(row: ClaimedRow, record: RunRecord, deps: Pick<LoopRunDeps, "stores" | "sinks">) {
	const returned = (r: RunRecord) => r.runId === record.runId && r.jobId === record.jobId &&
		runEnd(r).how === "handed-back" && r.warning !== SAVE_PENDING && !r.error?.startsWith("stopped by today's");
	if (!returned(record)) return;
	const count = deps.stores.jobs.allRuns().filter(returned).length;
	if (count < 2) return;
	const until = stamp(Date.parse(record.finishedAt) + backoffFor(count - 1));
	deps.stores.requests.update(row.lane, row.id, { not_before: until });
	if (count < 3) return;
	const label = record.jobName ?? record.jobId;
	const id = findingId(`loop restart | ${row.lane} | ${row.id}`);
	await deps.stores.inbox.fileOnce({
		source: row.source, run_id: record.runId, cwd: record.cwd, lane: row.lane,
		text: `${label} stopped repeatedly before it finished. It will retry automatically at longer intervals.`,
	}, id);
	if (count === 3) deps.sinks.filed?.();
}

export async function closeLoopRun(row: ClaimedRow, deps: Pick<LoopRunDeps, "stores" | "engine" | "sinks" | "holder" | "events">, now: number, ended?: RunRecord): Promise<ClosedLoopRun> {
	const fail = (what: string, error: unknown): void => deps.sinks.log(`loop run ${row.id}: ${what} failed: ${errorText(error)}`, "warning");
	// A run that ended here closes on what it holds, as main's end of a run does: a store that cannot be
	// read or written now is logged, and the row is still written last. Whatever still throws before the
	// row is written, the loop lane's drain spends the slot of a claim of this process whose run has left
	// the list (src/background-executor.ts), so the lane does not stay "running" and the slot runs once.
	let record: RunRecord;
	let recorded = true;
	try {
		record = ensureRecord(row, deps, now, ended);
	} catch (error) {
		if (!ended) throw error; // a closing for a process that is gone writes nothing it cannot record
		fail("run log append", error);
		record = ended;
		recorded = false;
	}
	await delayRestart(row, record, deps).catch((error) => fail("restart delay or notice", error));
	const jobId = record.jobId;
	let job: LoopJob | undefined;
	try { job = deps.stores.book().jobs.find((candidate) => candidate.id === jobId); }
	catch (error) { fail("jobs read", error); }
	let history: JobHistory = { ordinal: 0, streak: 0, interrupted: [], spent: new Set<string>() };
	// A run whose record could not be written still counts, as main counts it in its own field.
	try { history = (recorded ? deps.stores.history() : runHistory([...deps.stores.jobs.allRuns(), record])).get(jobId) ?? history; }
	catch (error) { fail("run history read", error); }
	// The row as the lane holds it now: a slot that collapsed onto it while it ran is on this copy only.
	let current = row;
	try { current = (deps.stores.requests.list(row.lane).find((item) => item.id === row.id && item.run?.started_at === row.run.started_at) as ClaimedRow | undefined) ?? row; }
	catch (error) { fail("row read", error); }
	let gate: CloseInput["gate"];
	try { gate = job?.gate ? gateReadingOf(current, deps.events) : undefined; }
	catch (error) { fail("gate reading read", error); }
	// The close's writes, each in its own try: a store that cannot be written now is logged, and
	// the rest of the close carries on — the row's own write is the fate, never skipped.
	const applySteps = async (): Promise<{ outcome: ClosedLoopRun["outcome"]; closedJob: LoopJob | undefined }> => {
		let outcome: ClosedLoopRun["outcome"] = "waiting";
		let closedJob = job;
		for (const step of closeSteps({ row: current, job, record, history, self: deps.engine().self(), now, ...(gate ? { gate } : {}) })) {
			if (step.write === "row") {
				outcome = await applyFate(deps.stores.requests, deps.engine(), row, step.fate, now);
				continue;
			}
			try {
				switch (step.write) {
					case "run-end": deps.sinks.finished(step.record); break;
					case "clock": deps.stores.clock.closeRun(step.job, step.close); break;
					case "disable":
						closedJob = (await deps.stores.jobs.disable(step.job, step.disabled)) as LoopJob | undefined;
						if (step.disabled.code === "interrupted" && job) deps.sinks.log(`cron ${job.name ?? job.id}: parked after ${row.attempts + 1} interrupted runs`, undefined, job);
						break;
					case "successor": deps.stores.requests.appendIfAbsent(step.row); break;
				}
			} catch (error) {
				fail(step.write, error);
			}
		}
		return { outcome, closedJob };
	};
	// A one-shot that is done retires here: finished, or failed its second time — with its person
	// told which. True when it retired, so nothing below still names the job.
	const retireOnce = async (): Promise<boolean> => {
		if (job?.schedule.kind !== "once") return false;
		let current: LoopJob | undefined;
		try { current = deps.stores.book().jobs.find((candidate) => candidate.id === jobId); }
		catch (error) { fail("jobs read", error); }
		if (!current) return false;
		const history = deps.stores.history().get(jobId) ?? { ordinal: 0, streak: 0, spent: new Set<string>() };
		const queued = deps.stores.requests.list(row.lane).some((candidate) => jobOf(candidate.source) === jobId);
		if (!oneShotDoneV3(current, { running: undefined, queued: queued || undefined, runs: runCount(true, deps.stores.clock.read().jobs[jobId], history), ...(history.streak ? { error: { streak: history.streak } } : {}) })) return false;
		await deps.stores.jobs.remove(jobId);
		deps.sinks.retired?.(current, history.streak >= 2 ? "one-shot failed twice" : "one-shot finished");
		return true;
	};
	const { outcome, closedJob: afterSteps } = await applySteps();
	const closedJob = (await retireOnce()) ? undefined : afterSteps;
	return { end: runEnd(record), outcome, ...(closedJob ? { job: closedJob } : {}) };
}
