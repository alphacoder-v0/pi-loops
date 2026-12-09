import * as path from "node:path";
import { type AskOrigin, type ResolvedCap, answerPrompt, isAnswerRow, limitNames, narrowCap, resolveCap } from "./ask.ts";
import type { AnswerExecutor, AnswerStart, Answers, MeetOutcome } from "./answers.ts";
import { type Held, type HeldConversations, heldCap } from "./background-executor.ts";
import { answerClaimLive } from "./engine.ts";
import { budgetState, loopWait } from "./job-status.ts";
import type { SessionSnapshot } from "./job-owner.ts";
import { type Lane, parseLane } from "./lane.ts";
import { parseRunOutput, stripProtocolTags } from "./protocol.ts";
import { previewRedacted, redact } from "./redact.ts";
import { shortSessionId } from "./session-head.ts";
import type { ClaimedRow } from "./requests.ts";
import { type RunList, STOPPED_BY_PERSON } from "./run-list.ts";
import { type RunnerResult, type SubagentRequest, type SubagentRunner, failedRun } from "./runner.ts";
import { stamp } from "./schedule.ts";
import type { SubagentSlot, SubagentSlots } from "./slots.ts";
import type { LoopJob, RunRecord } from "./store.ts";
import type { Stores } from "./stores.ts";
import { errorText } from "./error-text.ts";

export interface AnswerLaneDeps {
	readonly answers: Answers;
	readonly stores: Pick<Stores, "jobs" | "inbox" | "requests" | "book">;
	readonly runs: RunList;
	readonly runner: SubagentRunner;
	readonly slots: SubagentSlots;
	session(): SessionSnapshot;
	readonly hop: number;
	holder(): { readonly pid: number; readonly procStart: string | undefined };
	budgetCap(): number | undefined;
	cwdExists(cwd: string): boolean;
	transcriptHeld(sessionId: string): boolean;
	checkSessionDir(cwd: string): string;
	checkCap(cwd: string): ResolvedCap;
	readonly conversations: HeldConversations;
	started(job: LoopJob, row: ClaimedRow): void;
	log(message: string, level?: "info" | "warning", job?: Pick<LoopJob, "cwd">): void;
	readonly now?: () => number;
}

type AnswerSeat =
	| { readonly lane: "loop"; readonly job: LoopJob; readonly cap: ResolvedCap; readonly sessionDir: string }
	| { readonly lane: "check"; readonly cwd: string; readonly cap: ResolvedCap; readonly sessionDir: string }
	| { readonly lane: "conversation"; readonly held: Held; readonly job?: LoopJob; readonly cap: ResolvedCap }
	| { readonly lane: "refused"; readonly job?: LoopJob; readonly why: string };

const NOT_TAKEN = "its conversation cannot be taken now";

export interface AnswerLanes {
	tick(now: number): Promise<void>;
	drain(lane: Lane, now: number): Promise<MeetOutcome[]>;
	stop(drainMs: number): Promise<void>;
	settle(ms: number): Promise<void>;
}

const loopOf = (jobs: readonly LoopJob[], lane: Lane): LoopJob | undefined => (lane.kind === "loop" ? jobs.find((job) => job.stateful && `@${job.id}` === lane.id) : undefined);
export const plainOf = (jobs: readonly LoopJob[], lane: Lane, jobId: string | undefined): LoopJob | undefined => (lane.kind === "conversation" && jobId !== undefined ? jobs.find((job) => !job.stateful && job.id === jobId && job.sessionId === lane.id) : undefined);

export function createAnswerLanes(deps: AnswerLaneDeps): AnswerLanes {
	const { answers, stores, runs, slots } = deps;
	const now = deps.now ?? Date.now;
	let stopped = false;
	const inFlight = new Map<string, Promise<void>>();
	const permits = new Map<string, SubagentSlot>();
	const listed = (runId: string): boolean => runs.get(runId) !== undefined;

	function executorFor(lane: Lane, held?: Held, notTaken?: string): AnswerExecutor {
		const self = deps.holder();
		const live = (row: ClaimedRow): boolean => answerClaimLive(row, self, listed);
		const busy = (job: LoopJob | undefined): string | undefined => {
			const rows = stores.requests.list(lane.id);
			if (lane.kind === "check" && rows.some((row) => row.run !== undefined && !isAnswerRow(row) && live(row as ClaimedRow))) return "a check of this project is running";
			const going = runs.all().some((run) => (job !== undefined && run.jobId === job.id) || run.answer?.lane === lane.id || run.turn?.sessionId === lane.id) || rows.some((row) => row.run !== undefined && live(row as ClaimedRow));
			if (going) return lane.kind === "loop" ? "another run of the loop is going" : lane.kind === "conversation" ? "another run of pi-loops is writing the conversation" : "another answer of this project is running";
			return undefined;
		};
		return {
			blocked: (_lane, finding, transcript) => {
				if (stopped) return "pi-loops is stopping";
				const noRun = runs.held();
				if (noRun !== undefined) return noRun;
				const job = loopOf(stores.book().jobs, lane);
				if (lane.kind === "loop" && !job) return undefined;
				if (job && !job.enabled) return "its job is disabled";
				if (lane.kind === "conversation" && !held && !deps.conversations.closed(lane.id)) return "a window holds the conversation";
				const cwd = job?.cwd ?? finding?.cwd ?? "";
				const gate = loopWait({ cwd }, undefined, { cwdExists: deps.cwdExists, budget: () => budgetState(stores.jobs, deps.budgetCap(), now()), slots: () => ({ inUse: slots.inUseCount, free: slots.free, limit: slots.limit }) }, now());
				if (gate !== undefined) return gate;
				const busyWhy = busy(job);
				if (busyWhy !== undefined) return busyWhy;
				if (transcript !== undefined && deps.transcriptHeld(transcript)) return "a pi has its transcript open";
				return notTaken;
			},
			live,
			claim: (row, finding, lock, at) => {
				if (stopped) return undefined;
				if (lane.kind === "conversation" && !held) return undefined;
				const jobs = stores.book().jobs;
				if (busy(loopOf(jobs, lane)) !== undefined) return undefined;
				const permit = slots.acquire();
				if (!permit) return undefined;
				const job = loopOf(jobs, lane) ?? plainOf(jobs, lane, finding.job_id);
				const label = job ? (job.name ?? job.id) : lane.kind === "conversation" ? `an answer in conversation ${shortSessionId(lane.id)}` : `the check of ${path.basename(finding.cwd) || finding.cwd}`;
				let claimed: ClaimedRow | undefined;
				try {
					claimed = runs.claim(stores.requests, row, self, { jobId: job?.id ?? lane.id, label, promptPreview: previewRedacted(finding.text, 120), ctrl: new AbortController(), answer: { lane: lane.id, finding: finding.id }, ...(held ? { turn: { ...held, label } } : {}) }, at, lock);
				} finally {
					if (!claimed) permit.release();
				}
				if (claimed) permits.set(claimed.run.id, permit);
				return claimed;
			},
			release: (runId) => {
				runs.remove(runId);
				permits.get(runId)?.release();
				permits.delete(runId);
			},
		};
	}

	function seatOf(lane: Lane, start: AnswerStart, held: Held | undefined): AnswerSeat | undefined {
		const asked = start.finding.ask?.run;
		if (lane.kind === "conversation") {
			if (!held) return undefined;
			const plain = plainOf(stores.book().jobs, lane, start.finding.job_id);
			const capped = narrowCap(heldCap(plain, held.cwd ?? plain?.cwd ?? start.finding.cwd), asked);
			if ("refused" in capped) return { lane: "refused", ...(plain ? { job: plain } : {}), why: `the question was asked in ${capped.asked}, and this run would be in ${capped.cwd}` };
			return { lane: "conversation", held, ...(plain ? { job: plain } : {}), cap: capped };
		}
		const job = lane.kind === "loop" ? loopOf(stores.book().jobs, lane) : undefined;
		if (lane.kind === "loop" && !job) return undefined;
		const cwd = job?.cwd ?? start.finding.cwd;
		const cap = narrowCap(job ? resolveCap(job) : deps.checkCap(cwd), asked);
		if ("refused" in cap) return { lane: "refused", ...(job ? { job } : {}), why: `the question was asked in ${cap.asked}, and this run would be in ${cap.cwd}` };
		return job ? { lane: "loop", job, cap, sessionDir: stores.jobs.sessionDirFor(job.id) } : { lane: "check", cwd, cap, sessionDir: deps.checkSessionDir(cwd) };
	}

	const draining = new Set<string>();

	async function drain(lane: Lane, at: number): Promise<MeetOutcome[]> {
		if (lane.kind === "conversation" && !deps.conversations.closed(lane.id)) return [];
		if (draining.has(lane.id)) return [];
		draining.add(lane.id);
		try {
			return await drainRows(lane, at);
		} finally {
			draining.delete(lane.id);
		}
	}

	async function drainRows(lane: Lane, at: number): Promise<MeetOutcome[]> {
		const rows = stores.requests.list(lane.id).filter(isAnswerRow).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
		const out: MeetOutcome[] = [];
		for (const row of rows) {
			let met: MeetOutcome;
			let held: Held | undefined;
			try {
				let executor = lane.kind === "conversation" ? executorFor(lane, undefined, NOT_TAKEN) : executorFor(lane);
				if (lane.kind === "conversation" && answers.foresee(lane, row.id, executorFor(lane), at) === "E4") {
					const got = deps.conversations.hold(lane.id, row.id, at);
					if ("refused" in got) executor = executorFor(lane, undefined, `${NOT_TAKEN} (${got.refused})`);
					else {
						held = got;
						executor = executorFor(lane, held);
					}
				}
				met = await answers.meet(lane, row.id, executor, at);
			} catch (error) {
				if (held) deps.conversations.release(held, false);
				deps.log(`answer ${row.id.slice(0, 12)} in ${lane.id}: ${errorText(error)}`);
				continue;
			}
			out.push(met);
			if (met.met !== "E4") {
				if (held) deps.conversations.release(held, false);
				continue;
			}
			const runId = met.start.row.run.id;
			const lease = held;
			let asked = false;
			const task = runAnswer(met.start, seatOf(lane, met.start, lease), deps)
				.then((ran) => {
					asked = ran;
				})
				.finally(() => {
					permits.get(runId)?.release();
					permits.delete(runId);
					if (lease) deps.conversations.release(lease, asked);
					inFlight.delete(runId);
				});
			inFlight.set(runId, task);
		}
		return out;
	}

	async function meetOrphans(at: number): Promise<void> {
		const self = deps.holder();
		for (const sessionId of stores.requests.sessions()) {
			const lane = parseLane(sessionId);
			if (lane?.kind !== "conversation" || deps.conversations.closed(lane.id)) continue;
			const orphans = stores.requests.list(lane.id).filter((row) => isAnswerRow(row) && row.run !== undefined && row.run.pid === self.pid && row.run.procStart === self.procStart && !listed(row.run.id));
			for (const row of orphans) {
				try {
					await answers.meet(lane, row.id, executorFor(lane), at);
				} catch (error) {
					deps.log(`answer ${row.id.slice(0, 12)} in ${lane.id}: ${errorText(error)}`);
				}
			}
		}
	}

	const wait = async (ms: number): Promise<void> => {
		const deadline = Date.now() + ms;
		while (inFlight.size && Date.now() < deadline) await Promise.race([Promise.allSettled([...inFlight.values()]), new Promise((resolve) => setTimeout(resolve, 25))]);
	};

	return {
		async tick(at) {
			try {
				await answers.repair((lane) => lane.kind === "loop" || lane.kind === "check" || deps.conversations.closed(lane.id), at);
			} catch (error) {
				deps.log(`answers: the rows of open answers could not be checked: ${errorText(error)}`);
			}
			for (const lane of stores.requests.lanes()) {
				try {
					if (stores.requests.list(lane.id).some(isAnswerRow)) await drain(lane, at);
				} catch (error) {
					deps.log(`answers in ${lane.id}: ${errorText(error)}`);
				}
			}
			await meetOrphans(at);
		},
		drain,
		async stop(drainMs) {
			stopped = true;
			for (const runId of inFlight.keys()) runs.get(runId)?.ctrl.abort();
			await wait(drainMs);
		},
		settle: wait,
	};
}

function requestOf(start: AnswerStart, seat: Extract<AnswerSeat, { lane: "loop" | "check" | "conversation" }>, origin: AskOrigin, signal: AbortSignal, onSessionFile: (file: string) => void, deps: AnswerLaneDeps): SubagentRequest {
	const now = deps.now ?? Date.now;
	const { row, finding } = start;
	const cap = seat.cap;
	const tools = { ...(limitNames(cap.tools) ? { tools: [...limitNames(cap.tools)!] } : {}), ...(limitNames(cap.builtinTools) ? { builtinTools: [...limitNames(cap.builtinTools)!] } : {}) };
	const guard = { lane: row.lane, origin, cap, ...(start.grant ? { grant: start.grant } : {}) };
	const prompt = answerPrompt(finding, row.id, now());
	if (seat.lane === "conversation") {
		const { held } = seat;
		return {
			cwd: cap.cwd, prompt, ...tools, trusted: deps.conversations.trusts(held), timeoutMs: cap.timeoutMs, signal, hop: 1,
			parentSessionId: held.sessionId, parentCwd: cap.cwd, kind: "held", jobId: start.jobId, runId: row.run.id,
			sessionFile: held.sessionFile, sessionId: held.sessionId, stillHolds: () => deps.conversations.holds(held), guard, onSessionFile,
		};
	}
	const session = deps.session();
	return {
		cwd: cap.cwd, prompt, model: cap.model ?? session.model, thinking: cap.thinking ?? session.thinking, ...tools,
		timeoutMs: cap.timeoutMs, signal, hop: deps.hop + 1, parentSessionId: session.sessionId, parentCwd: session.cwd,
		kind: seat.lane === "loop" ? "loop" : "trigger", jobId: start.jobId, runId: row.run.id,
		...(start.resume !== undefined ? { resume: start.resume } : { sessionDir: seat.sessionDir }),
		guard, onSessionFile,
	};
}

function originOf(start: AnswerStart, seat: Extract<AnswerSeat, { lane: "loop" | "check" | "conversation" }>): AskOrigin {
	const runId = start.row.run.id;
	const cwd = seat.cap.cwd;
	if (seat.lane === "loop") {
		const job = seat.job;
		return { source: `cron:${job.name ?? job.id.slice(0, "cron-".length + 8)}`, run_id: runId, cwd: job.cwd, job_id: job.id, ...(job.createdBy?.sessionId ? { session_id: job.createdBy.sessionId } : {}), who: job.name ?? job.id };
	}
	if (seat.lane === "conversation") return conversationOrigin(start, seat.held.sessionId, cwd, seat.job);
	return { source: start.finding.source, run_id: runId, cwd, who: `the check of ${path.basename(cwd) || cwd}` };
}

export function conversationOrigin(start: AnswerStart, sessionId: string, cwd: string, job: LoopJob | undefined): AskOrigin {
	const runId = start.row.run.id;
	return job ? { source: `cron:${job.name ?? job.id}`, run_id: runId, cwd, job_id: job.id, session_id: sessionId, who: job.name ?? job.id } : { source: start.finding.source, run_id: runId, cwd, session_id: sessionId, who: `conversation ${shortSessionId(sessionId)}` };
}
async function runAnswer(start: AnswerStart, seat: AnswerSeat | undefined, deps: AnswerLaneDeps): Promise<boolean> {
	const now = deps.now ?? Date.now;
	const { row, finding } = start;
	const runId = row.run.id;
	const running = deps.runs.get(runId);
	const signal = running?.ctrl.signal ?? AbortSignal.abort();
	const lane = parseLane(row.lane);
	const job = seat && "job" in seat ? seat.job : undefined;
	const loop = lane?.kind === "loop" ? job : undefined;
	const held = seat?.lane === "conversation" ? seat.held : undefined;
	const capOf = seat && seat.lane !== "refused" ? seat.cap : undefined;
	const takenBack = (): boolean => held !== undefined && !deps.conversations.holds(held);
	let asked = false;
	try {
		let result: RunnerResult;
		if (seat?.lane === "refused") {
			result = failedRun(`refused: ${seat.why}`);
		} else if (!seat || signal.aborted || takenBack()) {
			result = failedRun("aborted", { stopReason: "aborted" });
		} else if (held && start.resume !== undefined && path.resolve(start.resume.file) !== path.resolve(held.sessionFile)) {
			result = failedRun(`refused: the question's transcript ${start.resume.file} is not the conversation's file ${held.sessionFile}`);
		} else {
			if (loop) {
				try { deps.started(loop, row); }
				catch (error) { deps.log(`loop ${loop.id}: start notification failed: ${errorText(error)}`, undefined, loop); }
			}
			try {
				asked = true;
				result = await deps.runner(requestOf(start, seat, originOf(start, seat), signal, (file) => { if (running) running.sessionFile = file; }, deps));
			} catch (error) {
				result = failedRun(errorText(error));
			}
		}

		const parsed = parseRunOutput(result.text);
		const stillThere = !job || deps.stores.book().jobs.some((candidate) => candidate.id === job.id);
		const filed: string[] = [];
		let repeats = 0;
		if (result.ok && stillThere && capOf && !held) {
			for (const { text, kind } of parsed.findings) {
				try {
					const entry = {
						source: loop ? `cron:${loop.name ?? loop.id.slice(0, "cron-".length + 8)}` : finding.source,
						text, run_id: runId, job_id: loop?.id ?? finding.job_id, cwd: capOf.cwd, kind: loop ? kind : "news" as const,
						session_id: loop ? loop.createdBy?.sessionId : finding.session_id, transcript: result.sessionFile, transcript_id: result.sessionId, lane: row.lane,
					};
					const added = loop ? await deps.stores.inbox.append(entry, { unlessRepeat: true }) : await deps.stores.inbox.append(entry);
					if (added) filed.push(text);
					else repeats++;
				} catch (error) { deps.log(`answer ${runId.slice(0, 12)}: inbox append failed: ${errorText(error)}`, undefined, job); }
			}
		}
		const aborted = !result.ok && (result.stopReason === "aborted" || signal.aborted || takenBack());
		const byPerson = aborted && signal.reason === STOPPED_BY_PERSON;
		const requestedBy = row.payload?.requested_by ?? finding.claimed_by;
		const record: RunRecord = {
			runId, row: row.id, jobId: start.jobId, jobName: job?.name, stateful: lane?.kind === "loop", cwd: capOf?.cwd ?? finding.cwd,
			pid: row.run.pid, startedAt: row.run.started_at, finishedAt: stamp(now()), ok: result.ok, exitCode: result.exitCode,
			error: result.ok ? undefined : byPerson ? STOPPED_BY_PERSON : redact(result.errorMessage ?? "unknown error"),
			findings: filed.length, droppedFindings: parsed.droppedFindings, stateUpdated: false,
			...(repeats ? { repeats } : {}),
			model: result.model ?? capOf?.model ?? undefined, usage: result.usage, warning: result.warning, retries: result.retries, compactions: result.compactions,
			summary: previewRedacted(filed[0] ?? stripProtocolTags(result.text), 400) || undefined,
			sessionId: result.sessionId ?? held?.sessionId, sessionFile: result.sessionFile ?? held?.sessionFile,
			forSession: held ? (job?.createdBy?.sessionId ?? held.sessionId) : loop ? loop.createdBy?.sessionId : finding.session_id,
			cause: "answer",
			...(held ? { resumed: held.sessionFile } : start.resume !== undefined ? { resumed: start.resume.file } : {}),
			...(result.guard?.grant_used !== undefined ? { grant_used: result.guard.grant_used } : {}),
			...(requestedBy ? { requestedBy: { sessionId: requestedBy } } : {}),
			...(aborted ? { aborted: true as const } : {}),
			...(byPerson ? { stoppedBy: "person" as const, stoppedFrom: running?.stoppedFrom ?? "cli" } : {}),
		};
		const closed = await deps.answers.close(row, now(), record);
		deps.log(`answer ${runId.slice(0, 12)} in ${row.lane}: ${closed.state}${result.ok ? "" : ` (${record.error})`}`, "info", job);
	} catch (error) {
		deps.log(`answer ${runId.slice(0, 12)} in ${row.lane}: could not close (${errorText(error)})`, undefined, job);
	} finally {
		deps.runs.remove(runId);
	}
	return asked;
}
