import * as fs from "node:fs";
import {
	type Ask,
	type Answerer,
	type CallCheck,
	type FinalState,
	type Grant,
	type LaneFact,
	type Met,
	type StepRefusal,
	type TranscriptFacts,
	WHY,
	answerRowId,
	answerStep,
	blockedCall,
	canonicalJson,
	closeOutcome,
	decideSay,
	isAnswerRow,
	laneFact,
	laneOf,
	meetAnswerRow,
	noRow,
	repairRows,
} from "./ask.ts";
import { type Inbox, type InboxEntry as Finding, UNDER_INBOX_LOCK, screenFinding } from "./inbox.ts";
import { type ConversationId, type Lane, type LaneId, parseLane } from "./lane.ts";
import type { LeaseStore } from "./lease.ts";
import type { LockOptions } from "./lock.ts";
import { markOn } from "./mark.ts";
import type { ClaimedRow, RequestStore, Row, UnclaimedRow } from "./requests.ts";
import type { Resume } from "./runner.ts";
import { stamp } from "./schedule.ts";
import { laneTranscript, ownTranscript } from "./session-head.ts";
import type { JobStore, RunRecord } from "./store.ts";
import type { TriggerStore } from "./triggers.ts";
import { errorText } from "./error-text.ts";

export type AnswerExit = "stale" | "job-removed" | "refused" | "dead" | "cancelled" | "converted";

export interface AnswersDeps {
	inbox: Pick<Inbox, "file" | "section" | "list">;
	requests: Pick<RequestStore, "appendIfAbsent" | "claim" | "remove" | "update" | "removeIf" | "list">;
	jobs: Pick<JobStore, "load" | "appendRunOnce" | "listRuns" | "sessionDirFor">;
	audit: Pick<TriggerStore, "appendAudit">;
	sessionFile(id: ConversationId): string | undefined;
	entries(file: string): readonly unknown[] | undefined;
	checkSessionDir(cwd: string): string;
	checkLaneOf(cwd: string): LaneId | undefined;
	runEnd(record: RunRecord, lane: LaneId): void;
	self(): Row["created_by"];
	now(): number;
	log(message: string): void;
}

export interface AnswerExecutor {
	blocked(lane: Lane, finding: Finding | undefined, transcript?: string): string | undefined;
	live(row: ClaimedRow): boolean;
	claim(row: UnclaimedRow, finding: Finding, lock: LockOptions, now: number): ClaimedRow | undefined;
	release(runId: string): void;
}

export interface AnswerStart {
	readonly row: ClaimedRow;
	readonly finding: Finding;
	readonly grant?: Grant;
	readonly resume?: Resume;
	readonly jobId: string;
}

export type SayOutcome =
	| { said: "Y1"; finding: Finding; lane: LaneId; queued: boolean }
	| { said: "Y2"; finding: Finding; why: string }
	| { said: "YC"; finding: Finding }
	| { said: "N1"; finding: Finding; told: boolean }
	| { said: "nothing"; refusal: StepRefusal };

export type MeetOutcome =
	| { met: "E1" | "E2" | "E3" | "GONE" | "F1-dead"; exit: AnswerExit }
	| { met: "hold"; why: string }
	| { met: "E4"; start: AnswerStart }
	| { met: "W1" }
	| { met: "F1"; attempts: number }
	| { met: "F2" | "F3"; state: FinalState | "none" }
	| { met: "nothing" };

export interface PersonAnswers {
	say(id: string, word: "yes" | "no", from: Answerer, opts?: { reason?: string }): Promise<SayOutcome>;
	clear(match: ((finding: Finding) => boolean) | undefined, from: Answerer): Promise<Finding[]>;
	cancel(ref: string): Promise<{ cancelled: Finding } | { refusal: StepRefusal }>;
}

export interface PersonAnswersDeps {
	inbox: Pick<Inbox, "section" | "list">;
	requests: Pick<RequestStore, "appendIfAbsent" | "remove">;
	jobs: Pick<JobStore, "load">;
	audit: Pick<TriggerStore, "appendAudit">;
	sessionFile(id: ConversationId): string | undefined;
	self(): Row["created_by"];
	now(): number;
	log(message: string): void;
}

export interface Answers extends PersonAnswers {
	meet(lane: Lane, rowId: string, executor: AnswerExecutor, now: number): Promise<MeetOutcome>;
	foresee(lane: Lane, rowId: string, executor: AnswerExecutor, now: number): Met["case"] | "nothing";
	close(row: ClaimedRow, now: number, ended?: RunRecord): Promise<{ state: FinalState | "none"; record: RunRecord }>;
	repair(executes: (lane: Lane) => boolean, now: number): Promise<string[]>;
}

function holdsPrompt(entries: readonly unknown[], rowId: string): boolean {
	const head = `[Trigger ${rowId}] `;
	return entries.some((entry) => {
		if ((entry as { type?: unknown } | null)?.type === "custom_message") {
			const content = (entry as { content?: unknown }).content;
			return markOn(entry)?.id === rowId || (typeof content === "string" && content.includes(head));
		}
		const message = (entry as { type?: unknown; message?: { role?: unknown; content?: unknown } } | null)?.message;
		if ((entry as { type?: unknown } | null)?.type !== "message" || !message || message.role !== "user") return false;
		const content = message.content;
		if (typeof content === "string") return content.includes(head);
		return Array.isArray(content) && content.some((part) => typeof (part as { text?: unknown })?.text === "string" && (part as { text: string }).text.includes(head));
	});
}

const finalStates: ReadonlySet<string> = new Set<FinalState>(["done", "unfinished", "not_run"]);
const finalOf = (finding: Finding | undefined): FinalState | "none" => {
	const state = finding?.answer?.state;
	return state !== undefined && finalStates.has(state) ? (state as FinalState) : "none";
};

export function conversationFile(leases: Pick<LeaseStore, "read">, index: { byId(id: string): { sessionFile: string } | undefined } | undefined): (id: ConversationId) => string | undefined {
	return (id) => {
		const leased = leases.read(id)?.sessionFile;
		if (leased !== undefined && fs.existsSync(leased)) return leased;
		const found = index?.byId(id)?.sessionFile;
		return found !== undefined && fs.existsSync(found) ? found : leased;
	};
}

const NO_LANE: LaneFact = { there: false, why: WHY.nowhere };

function sessionFileThereOf(deps: Pick<PersonAnswersDeps, "sessionFile">): (id: ConversationId) => boolean {
	return (id) => {
		const file = deps.sessionFile(id);
		return file !== undefined && fs.existsSync(file);
	};
}

function auditExit(deps: Pick<PersonAnswersDeps, "audit">, rowId: string, lane: LaneId, finding: string, exit: AnswerExit, cwd: string, why?: string): void {
	deps.audit.appendAudit({ cwd, type: "request", traceId: rowId, state: exit, sourceLabel: "answer", eventLabel: lane, details: { session_id: lane, kind: "input", finding, ...(why ? { reason: why } : {}) } });
}

function appendAfterLock(deps: Pick<PersonAnswersDeps, "requests" | "log">, row: UnclaimedRow): boolean {
	try {
		deps.requests.appendIfAbsent(row);
		return true;
	} catch (err: unknown) {
		deps.log(`answers: the row ${row.id} could not be appended to ${row.lane}: ${errorText(err)}`);
		return false;
	}
}

export function personAnswers(deps: PersonAnswersDeps): PersonAnswers {
	const { inbox, requests, jobs } = deps;
	const sessionFileThere = sessionFileThereOf(deps);
	return {
		async say(id, word, from, opts = {}) {
			const all = jobs.load();
			const seen = inbox.list().find((f) => f.id === id);
			if (!seen) return { said: "nothing", refusal: { refused: "missing" } };
			const lane = laneFact(seen, all, sessionFileThere);
			const at = stamp(deps.now());
			const done = await inbox.section((tx) => {
				const said = decideSay(tx.find(id), word, from, lane, { at, self: deps.self(), ...(opts.reason === undefined ? {} : { reason: opts.reason }) });
				return { said, finding: said.step === "none" ? undefined : tx.write(said.write) };
			});
			const { said } = done;
			if (said.step === "none" || !done.finding) return { said: "nothing", refusal: said.step === "none" ? said.refusal : { refused: "missing" } };
			switch (said.step) {
				case "Y1":
					return { said: "Y1", finding: done.finding, lane: said.row.lane, queued: appendAfterLock(deps, said.row) };
				case "Y2":
					return { said: "Y2", finding: done.finding, why: said.why };
				case "YC":
					return { said: "YC", finding: done.finding };
				case "N1":
					return { said: "N1", finding: done.finding, told: said.row ? appendAfterLock(deps, said.row) : false };
			}
		},

		async clear(match, from) {
			const at = stamp(deps.now());
			const dismissed = await inbox.section((tx) => {
				const writes = tx.list().flatMap((finding) => {
					if (finding.status !== "new" || finding.ask || (match && !match(finding))) return [];
					const step = answerStep("N1", finding, { to: "none", by: from.by }, { at, lane: undefined });
					return "refused" in step ? [] : [step];
				});
				if (!writes.length) return [];
				tx.write(writes[0], ...writes.slice(1));
				return writes.flatMap((w) => {
					const written = tx.find(w.id);
					return written ? [screenFinding(written)] : [];
				});
			});
			for (const finding of dismissed) {
				const row = noRow(finding, at, deps.self());
				if (row) appendAfterLock(deps, row);
			}
			return dismissed;
		},

		async cancel(ref) {
			const all = jobs.load();
			const seen = inbox.list().find((f) => f.id === ref || answerRowId(f.id) === ref);
			if (!seen) return { refusal: { refused: "missing" } };
			const id = seen.id;
			const lane = laneOf(seen, all);
			const at = stamp(deps.now());
			const out = await inbox.section((tx) => {
				const finding = tx.find(id);
				const step = answerStep("V1", finding, { to: "none" }, { at, lane });
				if ("refused" in step) return { refusal: step };
				const rowLane = finding?.lane ?? lane;
				if (rowLane !== undefined && parseLane(rowLane)) requests.remove(rowLane, [answerRowId(id)], UNDER_INBOX_LOCK);
				return { cancelled: tx.write(step), rowLane };
			});
			if (out.refusal) return { refusal: out.refusal };
			if (out.rowLane !== undefined) auditExit(deps, answerRowId(id), out.rowLane, id, "cancelled", out.cancelled.cwd);
			return { cancelled: out.cancelled };
		},
	};
}

export function createAnswers(deps: AnswersDeps): Answers {
	const { inbox, requests, jobs } = deps;
	const person = personAnswers(deps);
	const sessionFileThere = sessionFileThereOf(deps);

	const laneOwns = (lane: Lane, sessionId: string, finding: Finding): string | undefined => {
		if (lane.kind === "conversation") {
			const own = sessionId === lane.id ? deps.sessionFile(lane.id) : undefined;
			return own === undefined ? undefined : ownTranscript(own, sessionId);
		}
		if (lane.kind === "check" && deps.checkLaneOf(finding.cwd) !== lane.id) return undefined;
		return laneTranscript(lane.kind === "loop" ? jobs.sessionDirFor(lane.id.slice(1)) : deps.checkSessionDir(finding.cwd), sessionId);
	};

	const transcriptIdOf = (finding: Finding): string | undefined => (finding.ask ? finding.ask.session_id : finding.transcript_id);

	const transcriptFacts = (lane: Lane, finding: Finding & { ask: Ask }, rowId: string): TranscriptFacts => {
		const id = finding.ask.session_id;
		if (id === undefined) return { check: "no-call", prompt: false };
		if (lane.kind === "conversation" && id !== lane.id) return { check: "outside", prompt: false };
		const file = laneOwns(lane, id, finding);
		const entries = file === undefined ? undefined : deps.entries(file);
		if (!entries) return { check: "file-gone", prompt: false };
		return { check: blockedCall(entries, finding.ask.call), prompt: holdsPrompt(entries, rowId) };
	};

	const readBefore = (lane: Lane, rowId: string, executor: AnswerExecutor) => {
		const all = jobs.load();
		const before = requests.list(lane.id).find((r) => r.id === rowId);
		if (!before || !isAnswerRow(before)) return undefined;
		const findingId = before.payload?.finding ?? "";
		const seen = inbox.list().find((f) => f.id === findingId);
		const fact = seen ? laneFact(seen, all, sessionFileThere) : NO_LANE;
		const ownProject = lane.kind !== "check" || (seen !== undefined && deps.checkLaneOf(seen.cwd) === lane.id);
		const proof = seen?.ask ? { ask: seen.ask.id, check: transcriptFacts(lane, seen as Finding & { ask: Ask }, rowId).check as CallCheck } : undefined;
		const resumeId = seen ? transcriptIdOf(seen) : undefined;
		const resumeFile = seen && resumeId !== undefined ? laneOwns(lane, resumeId, seen) : undefined;
		const resume: Resume | undefined = resumeFile === undefined || resumeId === undefined ? undefined : { file: resumeFile, sessionId: resumeId };
		const blocked = executor.blocked(lane, seen, resume?.sessionId);
		return { before, findingId, seen, fact, ownProject, proof, resume, blocked };
	};

	const jobIdOf = (lane: Lane, finding: Finding | undefined): string => (lane.kind === "loop" ? lane.id.slice(1) : lane.kind === "check" ? lane.id : (finding?.job_id ?? ""));

	const close: Answers["close"] = async (row, now, ended) => {
		const lane = parseLane(row.lane);
		const findingId = row.payload?.finding ?? "";
		const seen = inbox.list().find((f) => f.id === findingId);
		const claimedAt = Date.parse(row.run.started_at);

		let found: RunRecord | undefined;
		const interrupted: RunRecord = {
			runId: row.run.id,
			jobId: lane ? jobIdOf(lane, seen) : "",
			stateful: lane?.kind === "loop",
			cwd: seen?.cwd ?? row.payload?.cwd ?? "",
			pid: row.run.pid,
			startedAt: row.run.started_at,
			finishedAt: stamp(now),
			ok: false,
			error: WHY.died,
			findings: 0,
			droppedFindings: 0,
			stateUpdated: false,
			interrupted: true,
			row: row.id,
			cause: "answer",
		};
		const fresh: RunRecord = ended ? { ...ended, cause: "answer" } : interrupted;
		let record: RunRecord;
		try {
			const written = jobs.appendRunOnce((records) => {
				found = records.find((r) => r.runId === row.run.id && Date.parse(r.startedAt) >= claimedAt);
				return found ? undefined : fresh;
			});
			record = found ?? written ?? fresh;
		} catch (err: unknown) {
			if (!ended) throw err;
			deps.log(`answers: the record of ${row.run.id} could not be written: ${errorText(err)}`);
			record = fresh;
		}

		if (lane?.kind === "loop") deps.runEnd(record, lane.id);

		const transcript = lane && seen?.ask ? transcriptFacts(lane, seen as Finding & { ask: Ask }, row.id) : undefined;
		const state = await inbox.section((tx): FinalState | "none" => {
			const finding = tx.find(findingId);
			if (!finding) return "none";
			const step = answerStep("C3", finding, closeOutcome(finding, record, transcript), { at: stamp(now), lane: row.lane });
			if ("refused" in step) return finalOf(finding);
			return finalOf(tx.write(step));
		});

		requests.removeIf(row.lane, row.id, (r) => r.run?.id === row.run.id);
		return { state, record };
	};

	return {
		...person,

		foresee(lane, rowId, executor, now) {
			const read = readBefore(lane, rowId, executor);
			if (!read) return "nothing";
			const { before, seen, fact, ownProject, proof, blocked } = read;
			return meetAnswerRow(before, seen, { lane: fact, ownProject, ...(proof ? { proof } : {}), live: before.run ? executor.live(before as ClaimedRow) : false, ...(blocked === undefined ? {} : { blocked }), at: stamp(now) }).case;
		},

		async meet(lane, rowId, executor, now) {
			const read = readBefore(lane, rowId, executor);
			if (!read) return { met: "nothing" };
			const { findingId, fact, ownProject, proof, resume, blocked } = read;
			const at = stamp(now);

			type Inside =
				| { out: MeetOutcome; row?: Row; why?: string; cwd?: string }
				| { close: ClaimedRow }
				| { finish: ClaimedRow; runEnd: boolean; state: FinalState | "none" };
			const inner = await inbox.section((tx): Inside => {
				const row = requests.list(lane.id).find((r) => r.id === rowId);
				if (!row || !isAnswerRow(row) || row.payload?.finding !== findingId) return { out: { met: "nothing" } };
				const finding = tx.find(findingId);
				const live = row.run ? executor.live(row) : false;
				const met = meetAnswerRow(row, finding, { lane: fact, ownProject, ...(proof ? { proof } : {}), live, ...(blocked === undefined ? {} : { blocked }), at });
				const cwd = finding?.cwd ?? row.payload?.cwd ?? "";
				switch (met.case) {
					case "E1": {
						const read = canonicalJson(row);
						const taken = requests.removeIf(lane.id, row.id, (r) => canonicalJson(r) === read, UNDER_INBOX_LOCK);
						if (taken.outcome !== "removed") return { out: { met: "nothing" } };
						return { out: { met: "E1", exit: "stale" }, row, why: met.why, cwd };
					}
					case "E2":
					case "E3":
					case "GONE":
					case "F1-dead": {
						tx.write(met.write);
						requests.remove(lane.id, [row.id], UNDER_INBOX_LOCK);
						const exit: AnswerExit = met.case === "E2" ? "job-removed" : met.case === "E3" ? "refused" : met.case === "F1-dead" ? "dead" : "stale";
						return { out: { met: met.case, exit }, row, why: met.case === "GONE" ? WHY.conversationDeleted : undefined, cwd };
					}
					case "hold":
						return { out: { met: "hold", why: met.why }, row };
					case "E4": {
						const unclaimed = row as UnclaimedRow;
						const seen = screenFinding(finding!);
						const claimed = executor.claim(unclaimed, seen, UNDER_INBOX_LOCK, now);
						if (!claimed) return { out: { met: "hold", why: executor.blocked(lane, seen, resume?.sessionId) ?? "no free slot" }, row };
						try {
							const step = answerStep("E4", finding, { to: "started", run: claimed.run }, { at, lane: lane.id });
							if ("refused" in step) throw new Error(`E4b refused for ${findingId}: ${step.refused}`);
							const written = tx.write(step);
							const start: AnswerStart = { row: claimed, finding: { ...written }, ...(met.grant ? { grant: met.grant } : {}), ...(resume ? { resume } : {}), jobId: jobIdOf(lane, written) };
							return { out: { met: "E4", start } };
						} catch (err) {
							executor.release(claimed.run.id);
							throw err;
						}
					}
					case "W1":
						return { out: { met: "W1" } };
					case "F1":
						requests.update(lane.id, row.id, { run: undefined, attempts: met.attempts, not_before: stamp(now + met.waitMs) }, UNDER_INBOX_LOCK);
						return { out: { met: "F1", attempts: met.attempts } };
					case "F2":
						return { close: row as ClaimedRow };
					case "F3":
						return { finish: row as ClaimedRow, runEnd: met.runEnd, state: finalOf(finding) };
				}
			});

			if ("close" in inner) {
				const { state } = await close(inner.close, now);
				return { met: "F2", state };
			}
			if ("finish" in inner) {
				const claim = inner.finish.run;
				if (inner.runEnd && lane.kind === "loop") {
					const record = jobs.listRuns(undefined, Number.MAX_SAFE_INTEGER).find((r) => r.runId === claim.id);
					if (record) deps.runEnd(record, lane.id);
				}
				requests.removeIf(lane.id, rowId, (r) => r.run?.id === claim.id);
				return { met: "F3", state: inner.state };
			}
			const { out, row } = inner;
			if ((out.met === "E1" || out.met === "E2" || out.met === "E3" || out.met === "GONE" || out.met === "F1-dead") && row) auditExit(deps, row.id, lane.id, findingId, out.exit, inner.cwd ?? "", inner.why);
			if (out.met === "hold" && row && row.waiting !== out.why) {
				try {
					requests.update(lane.id, row.id, { waiting: out.why });
				} catch (err: unknown) {
					deps.log(`answers: why ${row.id} waits could not be written: ${errorText(err)}`);
				}
			}
			return out;
		},

		close,

		repair: (() => {
			let open = new Set<string>();
			let mark: string | undefined;
			return async (executes: (lane: Lane) => boolean, now: number): Promise<string[]> => {
				let seenMark: string;
				try {
					const st = fs.statSync(inbox.file);
					seenMark = `${st.size}:${st.mtimeMs}`;
				} catch {
					seenMark = "none";
				}
				if (seenMark === mark && open.size === 0) return [];
				const at = stamp(now);
				const appended = await inbox.section((tx) => {
					const findings = tx.list();
					const openNow = findings.filter((f) => f.answer?.state === "pending" || f.answer?.state === "started");
					open = new Set(openNow.map((f) => f.id));
					const lanes = new Map<LaneId, readonly Row[]>();
					for (const f of openNow) {
						const parsed = f.lane === undefined ? undefined : parseLane(f.lane);
						if (parsed && !lanes.has(parsed.id) && executes(parsed)) lanes.set(parsed.id, requests.list(parsed.id));
					}
					if (!lanes.size) return [];
					return repairRows(openNow, lanes, { at, self: deps.self() }).flatMap((row) => (requests.appendIfAbsent(row, {}, UNDER_INBOX_LOCK) ? [row.id] : []));
				});
				mark = seenMark;
				return appended;
			};
		})(),
	};
}
