import { HOLD_FILE } from "./upgrade-hold.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { type ResolvedCap, isAnswerRow, resolveCap } from "./ask.ts";
import { type EngineSinks, type Executor, type ExecutorView, type FileMark, type Proof, type QuietMark, DEAD_AFTER_ATTEMPTS, bury, changesSomething, claimAlive, closeRun, conversationHas, decideDrain, drain, jobQueued, laneClaimLive, loopRunRow, plainRunId, proofOf, quietMark, sessionFileEntries, stillQuiet, jobOf } from "./engine.ts";
import { proposedWaits } from "./clock.ts";
import { type ConversationId, parseLane } from "./lane.ts";
import { DELIVERY_JOB_ID, type LeaseHolder, type LeaseStore, liveHolderPid, hostMayHold } from "./lease.ts";
import { markDetails, markFor } from "./mark.ts";
import { previewRedacted, redact } from "./redact.ts";
import type { ClaimedRow, RequestStore, Row, UnclaimedRow } from "./requests.ts";
import { type RunList, STOPPED_BY_PERSON } from "./run-list.ts";
import { type RunnerResult, type SubagentRunner, failedRun } from "./runner.ts";
import { formatLocal, stamp } from "./schedule.ts";
import { shortSessionId } from "./session-head.ts";
import { oneShotDoneV3 } from "./settle.ts";
import type { SubagentSlot, SubagentSlots } from "./slots.ts";
import { JOBS_FILE, type JobStore, type LoopJob, type RunRecord } from "./store.ts";
import { loopLane, type LaneId } from "./lane.ts";
import { type CheckDeps, type GateLet, envelopeOf, runCheck } from "./check-run.ts";
import type { EventLog } from "./events.ts";
import { withinProject } from "./paths.ts";
import { pushTrigger } from "./push.ts";
import { type DynamicTriggerRule, type Trigger, type TriggerStore, buildPeriodicCheckTrigger } from "./triggers.ts";
import { runLoop, closeLoopRun, type LoopRunDeps } from "./loop-run.ts";
import { budgetState, loopWait } from "./job-status.ts";
import { errorText } from "./error-text.ts";

export interface Held {
	readonly sessionId: ConversationId;
	readonly epoch: number;
	readonly sessionFile: string;
	readonly cwd?: string;
	readonly mtimeMs?: number;
}

export interface BackgroundDeps {
	dir: string;
	requests: RequestStore;
	leases: LeaseStore;
	jobs: Pick<JobStore, "load" | "allRuns" | "remove">;
	runsOf: (jobId: string) => number;
	runs: RunList;
	runner: SubagentRunner;
	sinks: () => EngineSinks;
	holder: (busy?: LeaseHolder["busy"]) => LeaseHolder;
	pageHolds?: (sessionId: string) => boolean;
	ownerTrusts?: (cwd: string) => boolean;
	turnTimeoutMs?: number;
	appended: (row: UnclaimedRow, into: Held) => void;
	deliveryFailed: (sessionId: string) => void;
	failing?: (job: LoopJob) => void;
	answers?: (sessionId: ConversationId) => Promise<unknown>;
	log: (message: string, level?: "info" | "warning") => void;
}

export interface BackgroundExecutor {
	fire(job: LoopJob, due: string | undefined, permit: SubagentSlot, clock: () => Promise<"fired" | "collapsed" | "lost">, now: number): Promise<void>;
	owes(job: Pick<LoopJob, "id" | "sessionId" | "stateful">, now: number): boolean;
	manualOwed(job: Pick<LoopJob, "id" | "sessionId" | "stateful">, now: number): boolean;
	deliverSession(sessionId: string): Promise<void>;
	deliverQueued(sessionId: string, traceId?: string): Promise<boolean>;
	readonly conversations: HeldConversations;
}

export interface HeldConversations {
	closed(sessionId: ConversationId): boolean;
	hold(sessionId: ConversationId, runId: string, now: number): Held | { refused: string };
	release(held: Held, wrote: boolean): void;
	holds(held: Held): boolean;
	trusts(held: Held): boolean;
}

export function heldCap(job: Pick<LoopJob, "tools" | "builtinTools" | "timeoutMs"> | undefined, cwd: string, defaultTimeoutMs?: number): ResolvedCap {
	return resolveCap({ cwd, tools: job?.tools, builtinTools: job?.builtinTools, timeoutMs: job?.timeoutMs }, defaultTimeoutMs);
}

const slotJobOf = (row: Row): string | undefined => (row.source.startsWith("cron:") ? row.source.slice("cron:".length) : undefined);
const turnJobOf = (row: Row): string | undefined => slotJobOf(row) ?? (row.source.startsWith("cron-run:") ? row.source.slice("cron-run:".length) : undefined);

function turnOwed(rows: readonly Row[], jobId: string, now: number): UnclaimedRow | undefined {
	return rows.find((r): r is UnclaimedRow => r.kind === "input" && r.wake === "turn" && turnJobOf(r) === jobId && !r.run && r.attempts < DEAD_AFTER_ATTEMPTS && !(r.not_before !== undefined && Date.parse(r.not_before) > now));
}

export function createBackgroundExecutor(deps: BackgroundDeps): BackgroundExecutor {
	const { requests, leases, runs, log } = deps;
	const quiet = new Map<string, QuietMark>();
	const fileMark = (file: string): FileMark => {
		try {
			const { size, mtimeMs } = fs.statSync(file);
			return { size, mtimeMs };
		} catch {
			return undefined;
		}
	};
	const canHold = (sessionId: string): boolean => hostMayHold(leases, sessionId, deps.pageHolds);
	const closed = (sessionId: ConversationId): boolean => !deps.pageHolds?.(sessionId) && liveHolderPid(leases, sessionId) === undefined;

	function take(sessionId: ConversationId, busy: NonNullable<LeaseHolder["busy"]>): Held | undefined {
		const got = takeOrWhy(sessionId, busy);
		return "refused" in got ? undefined : got;
	}

	function takeOrWhy(sessionId: ConversationId, busy: NonNullable<LeaseHolder["busy"]>): Held | { refused: string } {
		if (deps.pageHolds?.(sessionId)) return { refused: "the page has it open" };
		const before = leases.read(sessionId)?.sessionFile;
		const mtimeMs = before === undefined ? undefined : fileMark(before)?.mtimeMs;
		const got = leases.acquireForHost(sessionId, deps.holder(busy));
		if (!("lease" in got)) return got;
		if (!got.lease.sessionFile) return { refused: "no known session file" };
		return { sessionId, epoch: got.lease.epoch, sessionFile: got.lease.sessionFile, cwd: got.lease.cwd, ...(got.lease.sessionFile === before && mtimeMs !== undefined ? { mtimeMs } : {}) };
	}

	function release(held: Held, wrote: boolean): void {
		const now = fileMark(held.sessionFile)?.mtimeMs;
		const fileMtimeMs = wrote || (now !== undefined && now === held.mtimeMs) ? now : undefined;
		try {
			leases.release(held.sessionId, deps.holder(), { epoch: held.epoch, fileMtimeMs });
		} catch (err: any) {
			log(`lease ${shortSessionId(held.sessionId)}: ${errorText(err)}`);
		}
	}

	function fileProof(lane: string, sessionFile: string): Proof {
		let read: { mark: string; entries: unknown[] } | undefined;
		const entries = (): unknown[] => {
			const mark = JSON.stringify(fileMark(sessionFile) ?? null);
			if (read?.mark !== mark) read = { mark, entries: sessionFileEntries(sessionFile) };
			return read.entries;
		};
		return proofOf(lane, entries, () => deps.jobs.allRuns());
	}

	function viewOf(sessionId: string, job: LoopJob | undefined, manualRun?: UnclaimedRow): ExecutorView {
		const turn = runs.turnIn(sessionId);
		return {
			kind: manualRun ? "window" : "held",
			blocked: (row) => {
				if (runs.turnIn(sessionId)) return "a turn of pi-loops is writing this conversation";
				if (manualRun && row.mode === "attended" && row.id !== manualRun.id) return "turn rows wait for a window";
				if (row.wake !== "turn") return undefined;
				if (turnJobOf(row) === undefined) return "turn rows wait for a window";
				return job !== undefined && turnJobOf(row) === job.id ? undefined : "its turn starts at its job's next tick";
			},
			claimLive: (row) => claimAlive(row),
			idle: turn === undefined,
			running: turn && { requestId: turn.runId, startedAt: turn.startedAt },
			inFlight: new Set(),
			producerAlive: () => true,
			mine: () => false,
		};
	}

	function executorFor(held: Held, job: LoopJob | undefined, manualRun?: UnclaimedRow): Executor & { started(): Promise<void> | undefined; wrote(): boolean } {
		let sm: SessionManager | undefined;
		let started: Promise<void> | undefined;
		let wrote = false;
		const proof = fileProof(held.sessionId, held.sessionFile);
		return {
			holds: (sessionId) => leases.holds(sessionId, deps.holder(), held.epoch),
			proof: () => proof,
			view: () => viewOf(held.sessionId, job, manualRun),
			append: (row) => {
				wrote = true;
				sm ??= SessionManager.open(held.sessionFile);
				sm.appendCustomMessageEntry("pi-loops:trigger", row.payload?.text ?? "", true, markDetails(markFor(row)));
				deps.appended(row, held);
				return "sent";
			},
			turn: (row, now) => {
				if (!job) throw new Error("a delivery starts no turn");
				const { pid, procStart } = deps.holder();
				const label = job.name ?? row.id.slice(0, 12);
				const claimed = runs.claim(requests, row, { pid, procStart }, { jobId: job.id, label: job.name ?? job.id, promptPreview: previewRedacted(job.prompt, 120), ctrl: new AbortController(), turn: { ...held, label } }, now);
				if (!claimed) return "sent";
				wrote = true;
				started = runTurn(claimed, held, job);
				return "sent";
			},
			abort: () => {
				const turn = runs.turnIn(held.sessionId);
				if (turn) runs.stop(turn.runId);
			},
			abortWhenStarted: () => undefined,
			refused: () => undefined,
			started: () => started,
			wrote: () => wrote,
		};
	}

	async function runTurn(row: ClaimedRow, held: Held, job: LoopJob): Promise<void> {
		const runId = row.run.id;
		const name = job.name ?? job.id;
		const run = runs.get(runId);
		const signal = run?.ctrl.signal ?? AbortSignal.abort();
		const stillHolds = () => leases.holds(held.sessionId, deps.holder(), held.epoch);
		log(`cron ${name}: turn ${runId.slice(0, 12)} in session ${shortSessionId(held.sessionId)}`);
		let result: RunnerResult;
		try {
			try {
				await drain(held.sessionId, requests, executorFor(held, undefined), Date.now(), deps.sinks());
			} catch (err: any) {
				log(`requests for session ${shortSessionId(held.sessionId)}: ${errorText(err)}`);
			}
			if (signal.aborted || !stillHolds()) {
				log(`cron ${name}: turn ${runId.slice(0, 12)} stopped before it began`);
				result = failedRun("aborted", { stopReason: "aborted" });
			} else {
				const cwd = held.cwd ?? job.cwd;
				const guard = { lane: held.sessionId, origin: { source: `cron:${name}`, run_id: runId, cwd, job_id: job.id, session_id: held.sessionId, who: name }, cap: heldCap(job, cwd, deps.turnTimeoutMs) };
				result = await deps.runner({ cwd, prompt: row.payload?.text ?? "", tools: job.tools, builtinTools: job.builtinTools, trusted: held.cwd ? !!deps.ownerTrusts?.(held.cwd) : false, timeoutMs: job.timeoutMs ?? deps.turnTimeoutMs, signal, hop: 1, kind: "held", jobId: job.id, runId, sessionFile: held.sessionFile, sessionId: held.sessionId, stillHolds, parentSessionId: held.sessionId, parentCwd: cwd, guard });
			}
		} catch (err: any) {
			result = failedRun(errorText(err));
		}
		const preempted = !result.ok && !stillHolds();
		const budgetStopped = !result.ok && (result.errorMessage ?? "").startsWith("stopped by today's");
		const stopped = !result.ok && signal.aborted && signal.reason === STOPPED_BY_PERSON;
		const handedBack = !result.ok && !stopped && (preempted || signal.aborted || budgetStopped);
		const stoppedFrom = run?.stoppedFrom ?? "cli";
		log(`cron ${name}: ${preempted ? "a window took the session back; its turn stopped" : result.ok ? "turn done" : stopped ? `turn stopped by you (from ${stoppedFrom === "page" ? "the page" : "a terminal"})` : `turn FAILED (${redact(result.errorMessage ?? "unknown error")})`}`);
		const record: RunRecord = {
			runId,
			row: row.id,
			jobId: job.id,
			jobName: job.name,
			stateful: false,
			cwd: held.cwd ?? job.cwd,
			pid: process.pid,
			startedAt: row.run.started_at,
			finishedAt: stamp(),
			ok: result.ok,
			exitCode: result.exitCode,
			error: result.ok ? undefined : stopped ? STOPPED_BY_PERSON : redact(result.errorMessage ?? "unknown error"),
			findings: 0,
			droppedFindings: 0,
			stateUpdated: false,
			model: result.model ?? job.model,
			usage: result.usage,
			warning: result.warning,
			retries: result.retries,
			compactions: result.compactions,
			summary: previewRedacted(result.text, 400) || undefined,
			sessionId: held.sessionId,
			sessionFile: held.sessionFile,
			forSession: job.createdBy?.sessionId ?? held.sessionId,
			...(stopped || handedBack ? { aborted: true as const } : {}),
			...(stopped ? { stoppedBy: "person" as const, stoppedFrom } : {}),
		};
		try {
			const closed = await closeRun(requests, deps.sinks(), row, fileProof(held.sessionId, held.sessionFile), Date.now(), record);
			const fate = closed.settlement.row;
			if (handedBack) log(`cron ${name}: ${preempted ? `a window opened session ${shortSessionId(held.sessionId)} during its turn; that window runs it` : `turn stopped (${record.error}); ${fate.do === "leave" ? "a fresh prompt is queued for it" : "its slot is owed"}`}`);
			if (stopped) log(`cron ${name}: turn stopped; it is done`, "info");
			const streak = closed.job ? deps.sinks().counts(closed.job.id).streak : 0;
			if (closed.job && closed.end.how === "failed") deps.failing?.(closed.job);
			if (closed.job && oneShotDoneV3(closed.job, { queued: jobQueued(closed.job.id, requests.list(held.sessionId)) || undefined, runs: deps.runsOf(closed.job.id), ...(streak ? { error: { streak } } : {}) })) await deps.jobs.remove(closed.job.id);
		} catch (err: any) {
			log(`cron ${job.id}: could not close its turn (${errorText(err)})`);
		} finally {
			runs.remove(runId);
		}
	}

	async function fire(job: LoopJob, due: string | undefined, _permit: SubagentSlot, clock: () => Promise<"fired" | "collapsed" | "lost">, now: number): Promise<void> {
		const lane = parseLane(job.sessionId ?? "");
		if (lane?.kind !== "conversation") return;
		try {
			const rows = requests.list(lane.id);
			const owed = turnOwed(rows, job.id, now);
			if (!owed && (due === undefined || rows.some((r) => r.kind === "input" && r.wake === "turn" && turnJobOf(r) === job.id && !r.run))) return;
			const manualRun = owed?.source === `cron-run:${job.id}` ? owed : undefined;
			const held = take(lane.id, { runId: owed?.id ?? plainRunId(job.id, due ?? ""), jobId: job.id, since: stamp(now) });
			if (!held) return;
			let executor: ReturnType<typeof executorFor> | undefined;
			try {
				if (due !== undefined && (await clock()) === "lost") return;
				executor = executorFor(held, job, manualRun);
				await drain(lane.id, requests, executor, now, deps.sinks());
				await executor.started();
			} finally {
				release(held, executor?.wrote() ?? false);
			}
		} catch (err: any) {
			log(`cron ${job.name ?? job.id}: ${errorText(err)}`);
		}
	}

	async function deliverQueued(sessionId: string, traceId?: string): Promise<boolean> {
		const lane = parseLane(sessionId);
		if (lane?.kind !== "conversation") return false;
		const held = take(lane.id, { runId: traceId ?? "requests", jobId: DELIVERY_JOB_ID, since: stamp() });
		if (!held) return false;
		const executor = executorFor(held, undefined);
		try {
			await drain(sessionId, requests, executor, Date.now(), deps.sinks());
			if (traceId === undefined) return true;
			const delivered = conversationHas(sessionFileEntries(held.sessionFile), traceId);
			if (delivered) log(`trigger ${traceId.slice(0, 8)}: appended to session ${shortSessionId(sessionId)}`);
			return delivered;
		} catch (err: any) {
			log(`requests for session ${shortSessionId(sessionId)}: ${errorText(err)}`);
			deps.deliveryFailed(sessionId);
			return false;
		} finally {
			release(held, executor.wrote());
		}
	}

	async function deliverSession(sessionId: string): Promise<void> {
		const conversation = parseLane(sessionId);
		if (conversation?.kind !== "conversation") return;
		const rows = requests.list(sessionId);
		if (!rows.length) {
			quiet.delete(sessionId);
			return;
		}
		const turn = runs.turnIn(sessionId);
		const own = turn && runs.get(turn.runId)?.turn;
		if (own) {
			await drain(sessionId, requests, executorFor(own, undefined), Date.now(), deps.sinks());
			return;
		}
		if (deps.answers && closed(conversation.id) && rows.some(isAnswerRow)) {
			try {
				await deps.answers(conversation.id);
			} catch (err: any) {
				log(`answers in session ${shortSessionId(sessionId)}: ${errorText(err)}`);
			}
		}
		const lease = leases.read(sessionId);
		const self = deps.holder();
		if (lease?.sessionFile) {
			for (const row of rows) {
				if (row.run && !isAnswerRow(row) && row.run.pid === self.pid && row.run.procStart === self.procStart && runs.get(row.run.id) === undefined) await closeRun(requests, deps.sinks(), row, fileProof(sessionId, lease.sessionFile), Date.now());
			}
		}
		if (!canHold(sessionId)) {
			if (liveHolderPid(leases, sessionId) !== undefined || deps.pageHolds?.(sessionId)) return;
			const file = lease?.sessionFile;
			if (file && fs.existsSync(file)) return;
			const buried = await bury(conversation.id, requests, deps.sinks(), "its conversation is gone");
			if (buried.length) log(`${buried.length} queued request(s) for session ${shortSessionId(sessionId)} went to the inbox: its conversation is gone`);
			return;
		}
		const file = lease?.sessionFile;
		if (!file) return;
		const holdFile = fileMark(path.join(deps.dir, HOLD_FILE));
		const files = [fileMark(file), fileMark(path.join(deps.dir, JOBS_FILE)), holdFile];
		const now = Date.now();
		const queued = requests.list(sessionId);
		if (stillQuiet(quiet.get(sessionId), files, queued, now)) return;
		quiet.delete(sessionId);
		if (!changesSomething(decideDrain("conversation", queued, fileProof(sessionId, file), deps.sinks().jobs, viewOf(sessionId, undefined), now))) {
			if (runs.held() === undefined || holdFile !== undefined) quiet.set(sessionId, quietMark(files, queued, now));
			return;
		}
		await deliverQueued(sessionId);
	}

	return {
		fire,
		owes: (job, now) => !job.stateful && job.sessionId !== undefined && turnOwed(requests.list(job.sessionId), job.id, now) !== undefined,
		manualOwed: (job, now) => !job.stateful && job.sessionId !== undefined && turnOwed(requests.list(job.sessionId), job.id, now)?.source === `cron-run:${job.id}`,
		deliverSession,
		deliverQueued,
		conversations: {
			closed,
			hold: (sessionId, runId, now) => takeOrWhy(sessionId, { runId, since: stamp(now) }),
			release,
			holds: (held) => leases.holds(held.sessionId, deps.holder(), held.epoch),
			trusts: (held) => (held.cwd ? !!deps.ownerTrusts?.(held.cwd) : false),
		},
	};
}

export interface LoopLaneDeps extends LoopRunDeps {
	slots: SubagentSlots;
	budgetCap(): number | undefined;
	cwdExists(cwd: string): boolean;
}

const CWD_GRACE_MS = 30 * 60_000;


export interface LoopLanes {
	drainAll(now: number): Promise<void>;
	drain(lane: Extract<ReturnType<typeof parseLane>, { kind: "loop" }>, now: number): ReturnType<typeof drain>;
	runNow(jobId: string, requestedBy?: { sessionId: string }): Promise<true | string>;
	stop(drainMs: number): Promise<void>;
	settle(ms: number): Promise<void>;
}

export function abortRemovedJobs(runs: Pick<RunList, "all">, exists: (jobId: string) => boolean, log: (line: string) => void): number {
	let aborted = 0;
	for (const run of runs.all()) {
		if (run.answer && parseLane(run.answer.lane)?.kind !== "loop") continue;
		if (parseLane(run.jobId)?.kind === "check") continue;
		if (exists(run.jobId) || run.ctrl.signal.aborted) continue;
		run.ctrl.abort();
		log(`cron ${run.label}: removed while it ran; stopped run ${run.runId}`);
		aborted++;
	}
	return aborted;
}

export function spentOwnClaim(row: Row, self: { readonly pid: number; readonly procStart: string | undefined }, listed: (runId: string) => boolean): boolean {
	return !isAnswerRow(row) && row.run !== undefined && row.run.pid === self.pid && row.run.procStart === self.procStart && !listed(row.run.id);
}

export function createLoopLanes(deps: LoopLaneDeps): LoopLanes {
	const { stores, runs, slots } = deps;
	let stopped = false;
	const inFlight = new Set<Promise<void>>();
	const baseSinks = deps.engine;
	const proof = (lane: LaneId): Proof => proofOf(lane, () => [], () => stores.jobs.allRuns());
	const missingSince = (jobId: string): string | undefined => stores.clock.read().jobs[jobId]?.cwdMissing;
	const laneJobs = (): Map<string, LoopJob> => {
		const result = new Map<string, LoopJob>();
		for (const job of stores.book().jobs) {
			const lane = job.stateful ? loopLane(job.id) : undefined;
			if (lane) result.set(lane, job);
		}
		return result;
	};

	async function drainLane(lane: Extract<ReturnType<typeof parseLane>, { kind: "loop" }>, now: number): ReturnType<typeof drain> {
		const jobId = lane.id.slice("@".length);
		const current = laneJobs().get(lane.id);
		const jobs = stores.book().jobs;
		const sinks = baseSinks();
		const self = deps.holder();
		const live = (row: ClaimedRow): boolean => laneClaimLive(row, self, (runId) => runs.get(runId) !== undefined);
		const gateOf = (row: UnclaimedRow): string | undefined => {
			const job = jobs.find((item) => item.id === jobId);
			if (!job || !job.enabled || row.source.startsWith("cron-run:")) return undefined;
			const backingOff = row.not_before !== undefined && Date.parse(row.not_before) > now;
			return loopWait({ cwd: job.cwd }, missingSince(jobId), {
				cwdExists: deps.cwdExists,
				budget: () => budgetState(stores.jobs, deps.budgetCap(), now),
				...(backingOff ? {} : { slots: () => ({ inUse: slots.inUseCount, free: slots.free, limit: slots.limit }) }),
			}, now);
		};
		const executor: Executor = {
			holds: () => true,
			proof: () => proof(lane.id),
			view: () => ({
				kind: "held", idle: !runs.all().some((run) => run.jobId === jobId),
				running: undefined, inFlight: new Set(), producerAlive: () => true,
				mine: () => false, claimLive: live,
				blocked: (row) => {
					if (row.source.startsWith("cron-run:")) return undefined;
					const job = jobs.find((item) => item.id === jobId);
					if (!job) return undefined;
					if (!job.enabled) return "its job is disabled";
					return gateOf(row);
				},
			}),
			turn: (row) => {
				if (stopped) return "no-slot";
				const permit = row.source.startsWith("cron-run:") ? slots.occupy() : slots.acquire();
				if (!permit) return "no-slot";
				const job = laneJobs().get(lane.id);
				if (!job) { permit.release(); return "sent"; }
				const claimed = runs.claim(stores.requests, row, deps.holder(), { jobId, label: job.name ?? job.id, promptPreview: previewRedacted(job.prompt, 120), ctrl: new AbortController() }, now);
				if (!claimed) { permit.release(); return "sent"; }
				const task = runLoop(claimed, job, deps).finally(() => { permit.release(); inFlight.delete(task); }).catch((error) => deps.sinks.log(`loop ${jobId}: ${errorText(error)}`));
				inFlight.add(task);
				return "sent";
			},
			append: () => "sent", abort: () => { const run = runs.all().find((item) => item.jobId === jobId); if (run) runs.stop(run.runId); },
			abortWhenStarted: () => undefined, refused: () => undefined,
			close: (row, at) => closeLoopRun(row, deps, at),
		};
		for (const row of stores.requests.list(lane.id)) {
			if (!spentOwnClaim(row, self, (runId) => runs.get(runId) !== undefined)) continue;
			stores.requests.remove(lane.id, [row.id]);
			deps.sinks.log(`loop ${jobId}: run ${row.run!.id.slice(0, 12)} ended without its closing; its slot is spent`, "info", current);
		}
		if (current) {
			const row = stores.requests.list(lane.id).find((item) => item.kind === "input" && !item.run && (item.source.startsWith("cron:") || item.source.startsWith("wake:")));
			if (row && current.enabled && !deps.cwdExists(current.cwd)) {
				const marked = missingSince(current.id);
				const since = Date.parse(marked ?? "") || now;
				if (now - since >= CWD_GRACE_MS) {
					await stores.jobs.disable(current.id, { code: "cwd-missing", at: stamp(now), why: `disabled: cwd ${current.cwd} has been missing since ${formatLocal(since)} (/cron set ${current.name ?? current.id} --cwd <dir> moves it, then /cron enable ${current.name ?? current.id}; or restore the directory)` });
					stores.requests.remove(lane.id, [row.id]);
					deps.sinks.log(`cron ${current.name ?? current.id}: disabled, cwd ${current.cwd} missing since ${formatLocal(since)}`, undefined, current);
				} else if (!marked) stores.clock.cwdMissing(current.id, stamp(since));
			} else if (missingSince(current.id) && deps.cwdExists(current.cwd)) stores.clock.cwdMissing(current.id, undefined);
		}
		const result = await drain(lane.id, stores.requests, executor, now, sinks);
		try {
			const rows = stores.requests.list(lane.id);
			const going = rows.find((row): row is ClaimedRow => row.run !== undefined && live(row as ClaimedRow) && (isAnswerRow(row) || Date.parse(row.run.started_at) < now));
			const overlapped = going && current?.enabled ? rows.filter((row) => !row.run && row.kind === "input" && slotJobOf(row) === jobId) : [];
			for (const row of overlapped) {
				const slot = row.collapsed_slot ?? row.payload?.slot ?? row.created_at;
				if (stores.requests.collapse(lane.id, going!.id, slot, true) === "counted") stores.clock.countCollapse(jobId);
				stores.requests.remove(lane.id, [row.id]);
				deps.sinks.log(`cron ${current?.name ?? jobId}: skipped: previous run still active (its ${slot} slot)`, "info", current);
			}
		} catch (error) {
			deps.sinks.log(`loop ${jobId}: could not count an overlap: ${errorText(error)}`, undefined, current);
		}
		try {
			for (const row of stores.requests.list(lane.id)) {
				if (row.run || row.kind !== "input" || isAnswerRow(row)) continue;
				const why = gateOf(row);
				if (why !== row.waiting) stores.requests.update(lane.id, row.id, { waiting: why });
			}
		} catch (error) {
			deps.sinks.log(`loop ${jobId}: could not note why its row waits: ${errorText(error)}`, undefined, current);
		}
		return result;
	}

	return {
		async drainAll(now) {
			for (const lane of stores.requests.lanes()) if (lane.kind === "loop") {
				const jobId = lane.id.slice("@".length);
				if (!stores.book().jobs.some((job) => job.id === jobId && job.stateful)) {
					const removed = stores.requests.list(lane.id).some((row) => jobOf(row.source) !== undefined);
					if (!removed) continue;
				}
				try { await drainLane(lane, now); }
				catch (error) { deps.sinks.log(`loop lane ${lane.id}: ${errorText(error)}`); }
			}
		},
		drain: drainLane,
		async runNow(jobId, requestedBy) {
			const job = stores.book().jobs.find((item) => item.id === jobId);
			if (!job) return "is no longer in the store";
			if (!job.stateful) return "cannot run: its id is not a loop id";
			if (job.proposed) return proposedWaits(job.name ?? job.id);
			const lane = loopLane(job.id);
			if (runs.all().some((run) => run.jobId === jobId) || (lane !== undefined && stores.requests.list(lane).some((row) => !!row.run))) return "is already running";
			if (stopped) return "cannot run: pi-loops is stopping";
			if (!lane) return "cannot run: its id is not a loop id";
			const id = plainRunId(job.id, stamp());
			const base = loopRunRow(job, lane, id, deps.engine().self(), Date.now());
			const row: UnclaimedRow = { ...base, payload: { ...base.payload!, ...(requestedBy ? { requested_by: requestedBy.sessionId } : {}) } };
			stores.requests.appendIfAbsent(row);
			if (job.schedule.kind === "every" || job.schedule.kind === "once") {
				const owed = stores.requests.list(lane).filter((item) => !item.run && item.kind === "input" && slotJobOf(item) === job.id);
				if (owed.length) {
					stores.requests.remove(lane, owed.map((item) => item.id));
					deps.sinks.log(`cron ${job.name ?? job.id}: /cron run spends its waiting slot${owed.length === 1 ? "" : "s"} (${owed.map((item) => item.payload?.slot ?? item.created_at).join(", ")})`, "info", job as LoopJob);
				}
			}
			try { await drainLane(parseLane(lane) as Extract<ReturnType<typeof parseLane>, { kind: "loop" }>, Date.now()); }
			catch (error) { deps.sinks.log(`loop lane ${lane}: ${errorText(error)}`); }
			return true;
		},
		async stop(drainMs) {
			stopped = true;
			for (const run of runs.all()) if (!run.turn) run.ctrl.abort();
			const deadline = Date.now() + drainMs;
			while (inFlight.size && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
		},
		async settle(ms) {
			const deadline = Date.now() + ms;
			while (inFlight.size && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
		},
	};
}

export interface CheckLaneDeps {
	readonly requests: RequestStore;
	readonly runs: RunList;
	readonly slots: SubagentSlots;
	readonly allRuns: () => readonly RunRecord[];
	readonly events: Pick<EventLog, "get">;
	readonly rules: Pick<TriggerStore, "load" | "appendAudit">;
	readonly budget: () => { spent: number; cap: number; over: boolean };
	readonly check: () => CheckDeps;
	readonly engine: () => EngineSinks;
	readonly holder: () => { readonly pid: number; readonly procStart: string | undefined };
	readonly log: (message: string) => void;
}

export interface CheckLanes {
	drainAll(now: number): Promise<void>;
	drain(lane: LaneId, now: number): ReturnType<typeof drain>;
	stop(drainMs: number): Promise<void>;
	settle(ms: number): Promise<void>;
}

const checkRow = (row: Row): boolean => !isAnswerRow(row) && (row.source.startsWith("push:") || row.source.startsWith("check:"));

export function createCheckLanes(deps: CheckLaneDeps): CheckLanes {
	const { requests, runs, slots } = deps;
	let stopped = false;
	const inFlight = new Set<Promise<void>>();
	const rulesOf = (cwd: string): DynamicTriggerRule[] => deps.rules.load().filter((r) => r.enabled && !r.proposed && withinProject(r.cwd, cwd));

	async function drainLane(lane: LaneId, now: number): ReturnType<typeof drain> {
		const sinks = deps.engine();
		const self = deps.holder();
		const live = (row: ClaimedRow): boolean => laneClaimLive(row, self, (runId) => runs.get(runId) !== undefined);
		const proof = proofOf(lane, () => [], deps.allRuns);
		const leave = (row: UnclaimedRow, state: string, why: string, details: Record<string, unknown> = {}): "sent" => {
			requests.remove(lane, [row.id]);
			deps.rules.appendAudit({ cwd: row.payload?.cwd ?? "", type: "trigger", traceId: row.id, state, sourceLabel: row.source.slice(row.source.indexOf(":") + 1), summary: row.payload?.text, details: { row: row.id, reason: why, ...details } });
			deps.log(`trigger ${row.id.slice(0, 12)} ${state}: ${why}`);
			return "sent";
		};
		const executor: Executor = {
			holds: () => true,
			proof: () => proof,
			view: () => ({
				kind: "held", idle: true,
				running: undefined, inFlight: new Set(), producerAlive: () => true,
				mine: () => false, claimLive: live,
				blocked: (row) => {
					if (stopped) return "pi-loops is stopping";
					if (deps.budget().over) return undefined;
					if (slots.free <= 0) return `${slots.inUseCount} sub-agent(s) already in flight (max ${slots.limit})`;
					return undefined;
				},
			}),
			turn: (row) => {
				if (stopped) return "no-slot";
				const budget = deps.budget();
				if (budget.over) return leave(row, "budget_exceeded", `today's automation has cost $${budget.spent.toFixed(2)} of the $${budget.cap.toFixed(2)} budget`, { spent_usd: budget.spent, cap_usd: budget.cap });
				const cwd = row.payload?.cwd ?? "";
				const periodic = row.source.startsWith("check:");
				let trigger: Trigger;
				let rules: DynamicTriggerRule[];
				let gates: GateLet | undefined;
				if (periodic) {
					const named = new Set(row.payload?.rules ?? []);
					rules = rulesOf(cwd).filter((r) => named.has(r.id));
					trigger = { ...buildPeriodicCheckTrigger(cwd, rules.length, new Date(Date.parse(row.created_at) || now), String(process.pid)), traceId: row.id };
					const p = row.payload;
					gates = { ...(p?.prechecked?.length ? { prechecked: p.prechecked } : {}), ...(p?.events?.length ? { events: p.events } : {}), ...(p?.seen?.length ? { seen: p.seen } : {}) };
				} else {
					const eventId = row.payload?.events?.[0];
					const event = eventId === undefined ? undefined : deps.events.get(eventId);
					const stored = event === undefined ? undefined : pushTrigger(event);
					if (!stored) return leave(row, "dead", eventId === undefined ? "the row names no stored event" : `its stored event ${eventId} is gone or is not a push`);
					const waited = now - Date.parse(event!.received_at);
					trigger = { ...stored, traceId: row.id, cwd, ...(waited >= 30_000 ? { deferredMs: waited } : {}) };
					rules = rulesOf(cwd);
				}
				if (!rules.length) {
					requests.remove(lane, [row.id]);
					deps.rules.appendAudit({ cwd, type: "trigger_result", traceId: row.id, state: "no_rules", sourceLabel: trigger.sourceLabel, eventLabel: trigger.eventLabel, summary: trigger.payloadSummary, details: { delivery: "sub_agent", row: row.id, ...envelopeOf(trigger) } });
					return "sent";
				}
				const permit = slots.acquire();
				if (!permit) return "no-slot";
				const claimed = runs.claim(requests, row, self, { jobId: lane, label: `the check of ${path.basename(cwd) || cwd}`, promptPreview: previewRedacted(row.payload?.text ?? "", 120), ctrl: new AbortController(), check: { cwd, sourceLabel: trigger.sourceLabel, eventLabel: trigger.eventLabel } }, now);
				if (!claimed) { permit.release(); return "sent"; }
				if (periodic) deps.rules.appendAudit({ cwd, type: "trigger", traceId: row.id, state: "accepted", sourceLabel: trigger.sourceLabel, eventLabel: trigger.eventLabel, summary: trigger.payloadSummary, details: { delivery: "sub_agent", evaluator_decision: { outcome: "accept", permission: "allow" }, row: row.id, ...envelopeOf(trigger) } });
				const signal = runs.get(claimed.run.id)?.ctrl.signal ?? new AbortController().signal;
				const task = runCheck(deps.check(), { trigger, rules, ...(gates ? { gates } : {}), signal, run: { id: claimed.run.id, row: row.id, cause: periodic ? "check" : "push", since: claimed.run.started_at } })
					.then(async () => { await closeRun(requests, deps.engine(), claimed, proofOf(lane, () => [], deps.allRuns), Date.now()); })
					.finally(() => { runs.remove(claimed.run.id); permit.release(); inFlight.delete(task); })
					.catch((error) => deps.log(`check lane ${lane}: ${errorText(error)}`));
				inFlight.add(task);
				return "sent";
			},
			append: () => "sent",
			abort: () => { for (const run of runs.all()) if (run.jobId === lane) runs.stop(run.runId); },
			abortWhenStarted: () => undefined, refused: () => undefined,
			close: async (row, at) => {
				const closed = await closeRun(requests, sinks, row, proof, at);
				return { end: closed.end, outcome: closed.outcome };
			},
		};
		return drain(lane, requests, executor, now, sinks);
	}

	return {
		async drainAll(now) {
			for (const lane of requests.lanes()) if (lane.kind === "check") {
				if (!requests.list(lane.id).some(checkRow)) continue;
				try { await drainLane(lane.id, now); }
				catch (error) { deps.log(`check lane ${lane.id}: ${errorText(error)}`); }
			}
		},
		drain: drainLane,
		async stop(drainMs) {
			stopped = true;
			for (const run of runs.all()) if (parseLane(run.jobId)?.kind === "check") run.ctrl.abort();
			const deadline = Date.now() + drainMs;
			while (inFlight.size && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
		},
		async settle(ms) {
			const deadline = Date.now() + ms;
			while (inFlight.size && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
		},
	};
}
