import { hashId } from "./id.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { failurePauseEnds } from "./backoff.ts";
import { landed, plainCollapseKey, plainJobRow, plainRunId } from "./engine.ts";
import { loopLane, type LaneId } from "./lane.ts";
import { openWhere, ownerSession, whereRuns, type OwnerView } from "./job-owner.ts";
import { type LockOptions, withFileLockSync, writeFileAtomic } from "./lock.ts";
import type { RequestStore, Row, UnclaimedRow } from "./requests.ts";

import { computeDue, formatLocal, formatLocalZoned, isValidSchedule, nextRunAt, parseSchedule, stamp, validStamp } from "./schedule.ts";
import type { Disabled, JobStore, LoopJob, RunRecord } from "./store.ts";
import { firedBy, jobStatus, type JobHistory } from "./job-status.ts";
import { oneShotDoneV3 } from "./settle.ts";
import type { Book } from "./stores.ts";
import { GATE_LOOK_EVERY_MS, type Look, type PathState, type Reading, gateDecision } from "./gate.ts";
import { errorText } from "./error-text.ts";

export interface ClockNote { at: string; text: string }
export interface Followup {
	id: string;
	at: string;
	note: string;
	set_by: string;
	created_at: string;
}
export interface JobClock {
	slot?: string; fired?: string; runs: number; note?: ClockNote; collapsed?: number; cleared?: string;
	cwdMissing?: string;
	followup?: Followup;
	quietUntil?: string; quietWhy?: string;
	gate?: GateClock;
}
export interface GateLast { at: string; state?: PathState; digest?: string; failed?: string }
export interface GateClock { looks: number; last?: GateLast; seen?: { digest: string; at: string } }
export interface CheckClock { fired: string }
export interface PushClock { derived: number }
export interface ClockFile { v: 1; jobs: Record<string, JobClock>; rules?: Record<string, GateClock>; checks?: Record<string, CheckClock>; pushes?: PushClock }
export interface CursorRead { readonly slot?: string; readonly fired?: string }
export interface CursorMove {
	readonly job: string;
	readonly read: CursorRead;
	readonly slot?: string;
	readonly fired?: string;
	readonly fires: boolean;
	readonly note?: ClockNote | null;
	readonly collapsed?: true;
	readonly held?: true;
}
export type Advance = "moved" | "lost" | "not-holder";

export function advanceClock(file: ClockFile, move: CursorMove, holds: boolean): { next: ClockFile; result: Advance } {
	if (!holds) return { next: file, result: "not-holder" };
	const current = file.jobs[move.job];
	if (current?.slot !== move.read.slot || current?.fired !== move.read.fired) return { next: file, result: "lost" };
	const entry: JobClock = { ...current, ...(move.slot === undefined ? {} : { slot: move.slot }), runs: (current?.runs ?? 0) + (move.fires ? 1 : 0), ...(move.collapsed ? { collapsed: (current?.collapsed ?? 0) + 1 } : {}) };
	if (move.fired !== undefined) entry.fired = move.fired;
	if (move.note === null) delete entry.note;
	else if (move.note) entry.note = move.note;
	if (move.held) entry.gate = { ...current?.gate, looks: (current?.gate?.looks ?? 0) + 1 };
	return { next: { ...file, jobs: { ...file.jobs, [move.job]: entry } }, result: "moved" };
}

export interface ClockPaths { readonly file: string; readonly lock: string }
export interface ClockIo {
	readonly locked: <T>(lockPath: string, fn: () => T, opts?: LockOptions) => T;
	readonly write: (file: string, data: string) => void;
}
export interface RunClose {
	readonly ordinal?: number; readonly fired?: string;
	readonly slot?: string;
	readonly followups?: readonly string[];
	readonly seen?: { readonly digest: string; readonly at: string };
}
export interface Clock {
	read(): ClockFile;
	advance(move: CursorMove, holds?: () => boolean): Advance;
	closeRun(job: string, close: RunClose): void;
	reset(job: string, slot?: string): void;
	clear(job: string, at: string): void;
	cwdMissing(job: string, since: string | undefined): void;
	countCollapse(job: string): void;
	takeFollowup(job: string, id: string, now: number): "moved" | "lost";
}
export interface GateClocks {
	noteGate(rule: string, last: GateLast, held: boolean): GateClock | undefined;
	readGate(rule: string): GateClock | undefined;
	seeGate(rule: string, seen: { digest: string; at: string }): void;
}
export class ClockNewer extends Error {}

export function validEntry(value: unknown): JobClock | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const entry = value as Record<string, unknown>;
	if (!Number.isInteger(entry.runs) || (entry.runs as number) < 0) return undefined;
	if (entry.slot !== undefined && !validStamp(entry.slot)) return undefined;
	if (entry.fired !== undefined && !validStamp(entry.fired)) return undefined;
	if (entry.cleared !== undefined && !validStamp(entry.cleared)) return undefined;
	if (entry.cwdMissing !== undefined && !validStamp(entry.cwdMissing)) return undefined;
	if (entry.collapsed !== undefined && (!Number.isInteger(entry.collapsed) || (entry.collapsed as number) < 0)) return undefined;
	if (entry.note !== undefined && (!entry.note || typeof entry.note !== "object" || Array.isArray(entry.note) || !validStamp((entry.note as ClockNote).at) || typeof (entry.note as ClockNote).text !== "string")) return undefined;
	const badGate = entry.gate !== undefined && validGate(entry.gate) === undefined;
	const followup = entry.followup as Record<string, unknown> | undefined;
	const badFollowup = followup !== undefined && (!followup || typeof followup !== "object" || typeof followup.id !== "string" || !validStamp(followup.at) || typeof followup.note !== "string" || typeof followup.set_by !== "string" || !validStamp(followup.created_at));
	const badQuiet = (entry.quietUntil !== undefined || entry.quietWhy !== undefined) && (!validStamp(entry.quietUntil) || typeof entry.quietWhy !== "string");
	if (!badFollowup && !badQuiet && !badGate) return value as JobClock;
	const kept = { ...entry } as unknown as JobClock;
	if (badGate) delete kept.gate;
	if (badFollowup) delete kept.followup;
	if (badQuiet) { delete kept.quietUntil; delete kept.quietWhy; }
	return kept;
}

export const WAKE_MIN_MS = 60_000;
export const WAKE_MAX_MS = 7 * 86_400_000;
export const WAKE_RUNS_PER_DAY = 24;
export const WAKE_NOTE_MAX = 500;

export function followupId(job: string, setBy: string, at: string): string {
	return hashId("fu", `${job}|${setBy}|${at}`);
}

export function dayTime(at: number, now: number): string {
	const local = formatLocal(at);
	if (local.slice(0, 10) === formatLocal(now).slice(0, 10)) return local.slice(11);
	if (at > now && at - now < 6 * 86_400_000) return `${new Date(at).toLocaleDateString("en-US", { weekday: "short" })} ${local.slice(11)}`;
	return local;
}

export interface WakeAsk { readonly when: string; readonly note: string; readonly quiet?: boolean }
export interface WakeFacts {
	readonly job: LoopJob;
	readonly clock: JobClock | undefined;
	readonly runs: readonly Pick<RunRecord, "jobId" | "startedAt" | "cause">[];
	readonly now: number;
}
export type WakeAnswer = { readonly refused: string } | { readonly at: string; readonly note: string; readonly quiet: boolean };

export function nextScheduled(job: Pick<LoopJob, "schedule" | "createdAt">, clock: JobClock | undefined, now: number, quietUntil?: string): number | undefined {
	return nextRunAt({ schedule: job.schedule, createdAt: job.createdAt, fired: clock?.fired, quietUntil }, now);
}

function nextScheduledWords(next: number | undefined, now: number): string {
	return next === undefined ? "It has no next scheduled run." : `Its next scheduled run is ${dayTime(next, now)}.`;
}

export function decideWake(ask: WakeAsk, facts: WakeFacts): WakeAnswer {
	const { job, clock, now } = facts;
	const quietNow = clock?.quietUntil !== undefined && Date.parse(clock.quietUntil) > now ? clock.quietUntil : undefined;
	const refuse = (why: string): WakeAnswer => ({ refused: `not set: ${why} ${nextScheduledWords(nextScheduled(job, clock, now, quietNow), now)}` });
	let at: number;
	try {
		const parsed = parseSchedule(ask.when, now);
		if (parsed.kind !== "once") return refuse(`when is one time, "in 20m" or "at 2026-11-16T09:00+08:00", not a schedule.`);
		at = parsed.at;
	} catch (error) {
		return refuse(`when is "in <duration>" or "at <ISO time with its offset>" (${errorText(error)}).`);
	}
	if (!(at - now >= WAKE_MIN_MS && at - now <= WAKE_MAX_MS)) return refuse("a wake is at least 60 seconds and at most 7 days ahead.");
	const note = ask.note.trim();
	if (!note) return refuse("a wake needs a note: what to look at then.");
	if (Array.from(note).length > WAKE_NOTE_MAX) return refuse(`a note is at most ${WAKE_NOTE_MAX} characters, and this one has ${Array.from(note).length}.`);
	const since = now - 86_400_000;
	const woke = facts.runs.filter((run) => run.jobId === job.id && run.cause === "wake" && Date.parse(run.startedAt) > since).length;
	if (woke >= WAKE_RUNS_PER_DAY) return refuse(`this loop has woken itself ${woke} times in the last 24 hours.`);
	return { at: stamp(at), note, quiet: ask.quiet === true };
}

export function wakeSetText(job: Pick<LoopJob, "schedule" | "createdAt">, clock: JobClock | undefined, set: { at: string; note: string; quiet: boolean }, replaced: Followup | undefined, now: number): string {
	const at = Date.parse(set.at);
	const replaces = replaced ? ` This replaces the wake you set for ${dayTime(Date.parse(replaced.at), now)}.` : "";
	return `set: this loop wakes at ${formatLocalZoned(at)} ("${set.note}").${replaces} ${nextScheduledWords(nextScheduled(job, clock, now, set.quiet ? set.at : undefined), now)}`;
}

const PATH_STATES: readonly string[] = ["present", "absent", "unknown"];

export function validGate(value: unknown): GateClock | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const entry = value as Record<string, unknown>;
	if (!Number.isInteger(entry.looks) || (entry.looks as number) < 0) return undefined;
	const last = entry.last as Record<string, unknown> | undefined;
	if (last !== undefined && (!last || typeof last !== "object" || !validStamp(last.at) || (last.state !== undefined && !PATH_STATES.includes(last.state as string)) || (last.digest !== undefined && typeof last.digest !== "string") || (last.failed !== undefined && typeof last.failed !== "string"))) return undefined;
	const seen = entry.seen as Record<string, unknown> | undefined;
	if (seen !== undefined && (!seen || typeof seen !== "object" || typeof seen.digest !== "string" || !validStamp(seen.at))) return undefined;
	return value as GateClock;
}

function seenGate(current: GateClock | undefined, seen: { digest: string; at: string }): GateClock | undefined {
	if (current?.seen && Date.parse(current.seen.at) >= Date.parse(seen.at)) return undefined;
	return { ...current, looks: current?.seen?.digest === seen.digest ? current.looks : 0, seen };
}

function dropFollowup(entry: JobClock, at: number): void {
	delete entry.followup;
	if (entry.quietUntil !== undefined && Date.parse(entry.quietUntil) <= at) { delete entry.quietUntil; delete entry.quietWhy; }
}

export class ClockStore implements Clock, GateClocks {
	readonly paths: ClockPaths;
	private readonly io: ClockIo;
	constructor(paths: ClockPaths, io: ClockIo) { this.paths = paths; this.io = io; }
	read(): ClockFile {
		let parsed: unknown;
		try { parsed = JSON.parse(fs.readFileSync(this.paths.file, "utf8")); } catch { return { v: 1, jobs: {} }; }
		if (!parsed || typeof parsed !== "object" || typeof (parsed as { v?: unknown }).v !== "number") return { v: 1, jobs: {} };
		const file = parsed as ClockFile;
		if (file.v > 1) throw new ClockNewer(`clock file version ${file.v} is newer than 1`);
		if (file.v !== 1 || !file.jobs || typeof file.jobs !== "object" || Array.isArray(file.jobs)) return { v: 1, jobs: {} };
		const jobs: Record<string, JobClock> = {};
		for (const [job, value] of Object.entries(file.jobs)) {
			const entry = validEntry(value);
			if (entry) jobs[job] = entry;
		}
		const out: ClockFile = { v: 1, jobs };
		if (file.rules && typeof file.rules === "object" && !Array.isArray(file.rules)) {
			const rules: Record<string, GateClock> = {};
			for (const [rule, value] of Object.entries(file.rules)) {
				const entry = validGate(value);
				if (entry) rules[rule] = entry;
			}
			out.rules = rules;
		}
		if (file.checks && typeof file.checks === "object" && !Array.isArray(file.checks)) {
			const checks: Record<string, CheckClock> = {};
			for (const [lane, value] of Object.entries(file.checks)) {
				const fired = (value as { fired?: unknown } | null)?.fired;
				if (typeof fired === "string" && Number.isFinite(Date.parse(fired))) checks[lane] = { fired };
			}
			out.checks = checks;
		}
		const derived = (file.pushes as { derived?: unknown } | undefined)?.derived;
		if (typeof derived === "number" && Number.isSafeInteger(derived) && derived >= 0) out.pushes = { derived };
		return out;
	}
	pushesDerived(): number | undefined {
		return this.read().pushes?.derived;
	}
	derivePushed(seq: number): void {
		this.io.locked(this.paths.lock, () => {
			const file = this.read();
			this.io.write(this.paths.file, JSON.stringify({ ...file, pushes: { derived: seq } }));
		});
	}
	claimCheck(lane: string, now: number, intervalMs: number): boolean {
		return this.io.locked(this.paths.lock, () => {
			const file = this.read();
			const last = file.checks?.[lane] ? Math.min(Date.parse(file.checks[lane].fired), now) : undefined;
			if (last !== undefined && now - last < intervalMs) return false;
			this.io.write(this.paths.file, JSON.stringify({ ...file, checks: { ...file.checks, [lane]: { fired: stamp(now) } } }));
			return true;
		});
	}
	noteGate(rule: string, last: GateLast, held: boolean): GateClock | undefined {
		return this.io.locked(this.paths.lock, () => {
			const file = this.read();
			const before = file.rules?.[rule];
			const next: GateClock = { ...before, looks: (before?.looks ?? 0) + (held ? 1 : 0), last };
			this.io.write(this.paths.file, JSON.stringify({ ...file, rules: { ...file.rules, [rule]: next } }));
			return before;
		});
	}
	seeGate(rule: string, seen: { digest: string; at: string }): void {
		this.io.locked(this.paths.lock, () => {
			const file = this.read();
			const next = seenGate(file.rules?.[rule], seen);
			if (next) this.io.write(this.paths.file, JSON.stringify({ ...file, rules: { ...file.rules, [rule]: next } }));
		});
	}
	noteLook(job: string, last: GateLast): void {
		this.io.locked(this.paths.lock, () => {
			const file = this.read();
			const current = file.jobs[job] ?? { runs: 0 };
			this.io.write(this.paths.file, JSON.stringify({ ...file, jobs: { ...file.jobs, [job]: { ...current, gate: { ...current.gate, looks: current.gate?.looks ?? 0, last } } } }));
		});
	}
	readGate(rule: string): GateClock | undefined {
		return this.read().rules?.[rule];
	}
	advance(move: CursorMove, holds?: () => boolean): Advance {
		return this.io.locked(this.paths.lock, () => {
			const file = this.read();
			const result = advanceClock(file, move, holds ? holds() : true);
			if (result.result === "moved") this.io.write(this.paths.file, JSON.stringify(result.next));
			return result.result;
		});
	}
	closeRun(job: string, close: RunClose): void {
		this.io.locked(this.paths.lock, () => {
			const file = this.read();
			const current = file.jobs[job] ?? { runs: 0 };
			const next: JobClock = { ...current, ...(close.ordinal === undefined ? {} : { runs: Math.max(current.runs, close.ordinal) }), ...(close.fired === undefined || (current.fired && Date.parse(current.fired) >= Date.parse(close.fired)) ? {} : { fired: close.fired }) };
			if (close.slot !== undefined && (current.slot === undefined || Date.parse(close.slot) > Date.parse(current.slot))) next.slot = close.slot;
			if (current.followup && close.followups?.includes(current.followup.id)) dropFollowup(next, Date.parse(current.followup.at));
			const seen = close.seen ? seenGate(current.gate, close.seen) : undefined;
			if (seen) next.gate = seen;
			if (JSON.stringify(next) !== JSON.stringify(current)) this.io.write(this.paths.file, JSON.stringify({ ...file, jobs: { ...file.jobs, [job]: next } }));
		});
	}
	reset(job: string, slot?: string): void {
		this.io.locked(this.paths.lock, () => {
			const file = this.read();
			const current = file.jobs[job];
			if (!current && slot === undefined) return;
			const next = { ...(current ?? { runs: 0 }), ...(slot === undefined ? {} : { slot }) };
			if (slot === undefined) delete next.slot;
			this.io.write(this.paths.file, JSON.stringify({ ...file, jobs: { ...file.jobs, [job]: next } }));
		});
	}
	clear(job: string, at: string): void {
		this.io.locked(this.paths.lock, () => {
			const file = this.read();
			const current = file.jobs[job];
			const next: JobClock = { ...(current ?? { runs: 0 }), cleared: at };
			delete next.note;
			this.io.write(this.paths.file, JSON.stringify({ ...file, jobs: { ...file.jobs, [job]: next } }));
		});
	}
	countCollapse(job: string): void {
		this.io.locked(this.paths.lock, () => {
			const file = this.read();
			const current = file.jobs[job] ?? { runs: 0 };
			this.io.write(this.paths.file, JSON.stringify({ ...file, jobs: { ...file.jobs, [job]: { ...current, collapsed: (current.collapsed ?? 0) + 1 } } }));
		});
	}
	cwdMissing(job: string, since: string | undefined): void {
		this.io.locked(this.paths.lock, () => {
			const file = this.read();
			const current = file.jobs[job];
			if (current?.cwdMissing === since) return;
			const next: JobClock = { ...(current ?? { runs: 0 }) };
			if (since === undefined) delete next.cwdMissing; else next.cwdMissing = since;
			this.io.write(this.paths.file, JSON.stringify({ ...file, jobs: { ...file.jobs, [job]: next } }));
		});
	}
	setFollowup(job: string, wake: { readonly at: string; readonly note: string; readonly set_by: string }, quiet: boolean, now: number): Followup | undefined {
		return this.io.locked(this.paths.lock, () => {
			const file = this.read();
			const current = file.jobs[job] ?? { runs: 0 };
			const followup: Followup = { id: followupId(job, wake.set_by, wake.at), at: wake.at, note: wake.note, set_by: wake.set_by, created_at: stamp(now) };
			const next: JobClock = { ...current, followup };
			if (quiet) { next.quietUntil = wake.at; next.quietWhy = wake.note; }
			else { delete next.quietUntil; delete next.quietWhy; }
			this.io.write(this.paths.file, JSON.stringify({ ...file, jobs: { ...file.jobs, [job]: next } }));
			return current.followup;
		});
	}
	clearWake(job: string): boolean {
		return this.io.locked(this.paths.lock, () => {
			const file = this.read();
			const current = file.jobs[job];
			if (!current || (current.followup === undefined && current.quietUntil === undefined)) return false;
			const next: JobClock = { ...current };
			delete next.followup; delete next.quietUntil; delete next.quietWhy;
			this.io.write(this.paths.file, JSON.stringify({ ...file, jobs: { ...file.jobs, [job]: next } }));
			return true;
		});
	}
	takeFollowup(job: string, id: string, now: number): "moved" | "lost" {
		return this.io.locked(this.paths.lock, () => {
			const file = this.read();
			const current = file.jobs[job];
			if (current?.followup?.id !== id) return "lost";
			const next: JobClock = { ...current };
			dropFollowup(next, now);
			this.io.write(this.paths.file, JSON.stringify({ ...file, jobs: { ...file.jobs, [job]: next } }));
			return "moved";
		});
	}
	seed(entries: Readonly<Record<string, JobClock>>): void {
		this.io.locked(this.paths.lock, () => {
			const file = this.read();
			this.io.write(this.paths.file, JSON.stringify({ ...file, jobs: { ...file.jobs, ...entries } }));
		});
	}
}

export interface SimClockSubject { readonly name: "clock.json"; readonly clock: Clock; read(): ClockFile; forget?(): void; newer?(): void }

export function firedOf(clock: JobClock | undefined, rows: readonly Row[]): string | undefined {
	let latest = clock?.fired;
	for (const row of rows) {
		const at = row.run ? firedBy(row) : undefined;
		if (at !== undefined && (latest === undefined || Date.parse(at) > Date.parse(latest))) latest = at;
	}
	return latest;
}

export type Mine = { readonly kind: "loop" } | { readonly kind: "plain"; readonly epoch: number };
export interface TickProbe { readonly jobs: readonly LoopJob[]; readonly clock: ClockFile; readonly now: number; readonly mine: ReadonlySet<string> }
export function wanted(probe: TickProbe): ReadonlyMap<string, LaneId> {
	const result = new Map<string, LaneId>();
	for (const job of probe.jobs) {
		if (!probe.mine.has(job.id)) continue;
		const lane = job.stateful ? loopLane(job.id) : job.sessionId;
		if (!lane || !isValidSchedule(job.schedule)) continue;
		const clock = probe.clock.jobs[job.id];
		let due: number | undefined;
		try { due = computeDue({ schedule: job.schedule, createdAt: Date.parse(job.createdAt), due: clock?.slot === undefined ? undefined : Date.parse(clock.slot), fired: clock?.fired === undefined ? undefined : Date.parse(clock.fired) }, probe.now); } catch { continue; }
		const maybeDone = job.schedule.kind === "once" && (clock?.slot !== undefined || clock?.fired !== undefined) && !(job.stateful && !job.enabled && (clock?.runs ?? 0) === 0);
		const woken = job.stateful && clock?.followup !== undefined && Date.parse(clock.followup.at) <= probe.now;
		if ((job.enabled && !job.proposed && (due !== undefined || woken)) || maybeDone) result.set(job.id, lane);
	}
	return result;
}

export interface JobRead { readonly rows: readonly Row[]; readonly history: JobHistory | undefined; readonly cwdMissing: boolean }
export interface TakenLook { readonly at: string; readonly look: Look; readonly event?: string }
export interface TickView {
	readonly now: number; readonly startedAt: number; readonly tickMs: number; readonly catchUp: boolean; readonly kind: "background" | "window"; readonly self: Row["created_by"];
	readonly budgetOver: boolean; readonly mine: ReadonlyMap<string, Mine>; readonly read: ReadonlyMap<string, JobRead>;
	readonly looks?: ReadonlyMap<string, TakenLook>;
	readonly lookedAt?: ReadonlyMap<string, number>;
}
export interface TickInput { readonly jobs: readonly LoopJob[]; readonly clock: ClockFile; readonly view: TickView }
interface SlotSpend { readonly job: string; readonly lane: LaneId; readonly slot: string; readonly read: CursorRead; readonly at: string; readonly owner: { readonly kind: "loop" } | { readonly kind: "plain"; readonly session: string; readonly epoch: number } }
export type SpendDecision =
	| (SlotSpend & { readonly do: "row"; readonly row: UnclaimedRow; readonly replaces?: string; readonly missed?: string })
	| (SlotSpend & { readonly do: "collapse"; readonly onto: string; readonly overlap: boolean })
	| (SlotSpend & { readonly do: "cursor"; readonly why: "own-row" | "spent" })
	| (SlotSpend & { readonly do: "skip"; readonly note: string })
	| (SlotSpend & { readonly do: "gated" });
export interface LookDecision { readonly do: "look"; readonly job: string; readonly command: string; readonly cwd: string; readonly seen?: string }
export type FollowupDecision = { readonly do: "followup"; readonly job: string; readonly lane: LaneId; readonly followup: Followup } & (
	| { readonly write: "row"; readonly row: UnclaimedRow }
	| { readonly write: "onto"; readonly onto: string }
	| { readonly write: "none"; readonly why: "own-row" | "spent" });
export type Pass = "not-mine" | "disabled" | "proposed" | "no-lane" | "not-due" | "unread" | "running" | "budget" | "not-a-loop-id" | "gate-wait" | "gate-unstored";
export type TickDecision = SpendDecision | FollowupDecision | LookDecision | { readonly do: "disable"; readonly job: string; readonly disabled: Disabled } | { readonly do: "retire"; readonly job: string } | { readonly do: "pass"; readonly job: string; readonly why: Pass };

const T3_WRITES: Record<SpendDecision["do"], Record<"loop" | "plain", { readonly fired: boolean; readonly fires: boolean }>> = {
	row: { loop: { fired: false, fires: false }, plain: { fired: true, fires: true } },
	cursor: { loop: { fired: false, fires: false }, plain: { fired: true, fires: true } },
	collapse: { loop: { fired: false, fires: false }, plain: { fired: true, fires: false } },
	skip: { loop: { fired: false, fires: false }, plain: { fired: false, fires: false } },
	gated: { loop: { fired: false, fires: false }, plain: { fired: false, fires: false } },
};
export function cursorMove(decision: SpendDecision): CursorMove {
	const write = T3_WRITES[decision.do][decision.owner.kind];
	return { job: decision.job, read: decision.read, slot: decision.slot, ...(write.fired ? { fired: decision.at } : {}), fires: write.fires, ...(decision.do === "collapse" && decision.overlap ? { collapsed: true } : {}), ...(decision.do === "skip" ? { note: { at: decision.at, text: decision.note } } : decision.do === "row" || decision.do === "cursor" || decision.do === "gated" ? { note: null } : {}), ...(decision.do === "gated" ? { held: true as const } : {}) };
}

const AFTER_OWN_ROW = { loop: ["collapse", "missed"], plain: ["missed", "collapse"] } as const;
export function decideTick(input: TickInput): TickDecision[] {
	return input.jobs.flatMap((job): TickDecision[] => {
		const slot = decideSlot(job, input);
		const woken = decideFollowup(job, input, slot);
		return woken ? [slot, woken] : [slot];
	});
}

function decideFollowup(job: LoopJob, input: TickInput, slot: TickDecision): FollowupDecision | undefined {
	const { view, clock } = input;
	const followup = clock.jobs[job.id]?.followup;
	if (!followup || Date.parse(followup.at) > view.now) return undefined;
	if (!job.stateful || view.mine.get(job.id)?.kind !== "loop" || job.proposed || !job.enabled) return undefined;
	const lane = loopLane(job.id);
	const data = view.read.get(job.id);
	if (!lane || !data) return undefined;
	const at = { do: "followup" as const, job: job.id, lane, followup };
	if (data.rows.some((row) => row.id === followup.id || row.payload?.woken_ids?.includes(followup.id))) return { ...at, write: "none", why: "own-row" };
	if (data.history?.spent.has(followup.id)) return { ...at, write: "none", why: "spent" };
	if (slot.do === "row") return { ...at, write: "onto", onto: slot.row.id };
	const queued = data.rows.find((row) => row.kind === "input" && !row.run && row.lane === lane && row.collapse_key === plainCollapseKey(job.id));
	if (queued) return { ...at, write: "onto", onto: queued.id };
	const pauseEnds = failurePauseEnds(data.history);
	const base = plainJobRow(job, followup.id, `cron:${job.id}`, "", view.self, view.now);
	const row: UnclaimedRow = { ...base, lane, source: `wake:${job.id}`, mode: "unattended", payload: { ...base.payload!, woken: [followup.note], woken_ids: [followup.id] }, ...(pauseEnds !== undefined ? { not_before: stamp(pauseEnds) } : {}) };
	return { ...at, write: "row", row };
}

export function slotDue(job: Pick<LoopJob, "id" | "stateful" | "schedule" | "createdAt">, entry: JobClock | undefined, rows: readonly Row[], now: number): number | undefined {
	const lane = job.stateful ? loopLane(job.id) : undefined;
	const jobRows = rows.filter((row) => job.stateful ? row.lane === lane : row.collapse_key === plainCollapseKey(job.id));
	const liveFired = firedOf(entry, jobRows);
	const slot = computeDue({ schedule: job.schedule, createdAt: Date.parse(job.createdAt), due: entry?.slot === undefined ? undefined : Date.parse(entry.slot), fired: liveFired === undefined ? undefined : Date.parse(liveFired) }, now);
	return slot === undefined || (entry?.slot !== undefined && slot <= Date.parse(entry.slot)) ? undefined : slot;
}

function decideSlot(job: LoopJob, input: TickInput): TickDecision {
	const { view, clock } = input;
	const mine = view.mine.get(job.id);
	if (!mine) return { do: "pass", job: job.id, why: "not-mine" };
	const entry = clock.jobs[job.id];
	const readCursor = { ...(entry?.slot === undefined ? {} : { slot: entry.slot }), ...(entry?.fired === undefined ? {} : { fired: entry.fired }) };
	const data = view.read.get(job.id);
	if (job.schedule.kind === "once" && (entry?.slot !== undefined || entry?.fired !== undefined)) {
		if (!data) return { do: "pass", job: job.id, why: "unread" };
		const status = jobStatus(job, entry, data.rows, data.history, view.now);
		if (oneShotDoneV3(job, status)) return { do: "retire", job: job.id };
	}
	if (job.stateful && !loopLane(job.id)) return { do: "pass", job: job.id, why: "not-a-loop-id" };
	if (job.proposed) return { do: "pass", job: job.id, why: "proposed" };
	if (!job.enabled) return { do: "pass", job: job.id, why: "disabled" };
	if (!isValidSchedule(job.schedule)) return { do: "disable", job: job.id, disabled: { code: "schedule", why: "disabled: unusable schedule", at: stamp(view.now) } };
	const lane = job.stateful ? loopLane(job.id) : job.sessionId;
	if (!lane) return { do: "pass", job: job.id, why: "no-lane" };
	if (!data) return { do: "pass", job: job.id, why: "unread" };
	let slot: number | undefined;
	try { slot = slotDue(job, entry, data.rows, view.now); }
	catch (error) { return { do: "disable", job: job.id, disabled: { code: "schedule", why: `disabled: ${errorText(error)}`, at: stamp(view.now) } }; }
	if (slot === undefined) return { do: "pass", job: job.id, why: "not-due" };
	const mineKind = mine.kind;
	const owner = mineKind === "loop" ? mine : { kind: "plain" as const, session: job.sessionId!, epoch: mine.epoch };
	const spend: SlotSpend = { job: job.id, lane, slot: stamp(slot), read: readCursor, at: stamp(view.now), owner };
	if (mineKind === "plain" && data.rows.some((row) => row.kind === "input" && row.collapse_key === plainCollapseKey(job.id) && row.run)) return { do: "pass", job: job.id, why: "running" };
	const id = plainRunId(job.id, spend.slot);
	if (data.rows.some((row) => row.id === id)) return { ...spend, do: "cursor", why: "own-row" };
	if (data.history?.spent.has(id)) return { ...spend, do: "cursor", why: "spent" };
	if (mineKind === "loop" && entry?.quietUntil !== undefined && slot < Date.parse(entry.quietUntil)) return { ...spend, do: "skip", note: `quiet until ${formatLocal(Date.parse(entry.quietUntil))}, asked by the loop: "${entry.quietWhy ?? ""}"` };
	const queued = data.rows.filter((row) => row.kind === "input" && row.collapse_key === plainCollapseKey(job.id));
	const refused = view.kind === "window" ? queued.find((row) => row.id !== id && row.attempts > 0 && row.source.startsWith("cron:")) : undefined;
	const collapseTarget = queued.find((row) => row !== refused && !(view.kind === "background" && row.mode === "attended" && !row.source.startsWith("cron-run:")));
	const missed = slot < view.startedAt - view.tickMs ? stamp(slot) : undefined;
	for (const rule of AFTER_OWN_ROW[mineKind]) {
		if (rule === "missed" && missed && !(view.catchUp && job.catchUp)) return { ...spend, do: "skip", note: `missed ${formatLocal(slot)} while ${view.kind === "background" ? "pi-loops was not running" : "no pi was running"} (catch-up disabled)` };
		if (rule === "missed" && missed && mineKind === "plain" && view.budgetOver) return { do: "pass", job: job.id, why: "budget" };
		if (rule === "collapse" && mineKind === "plain" && view.budgetOver) return { do: "pass", job: job.id, why: "budget" };
		if (rule === "collapse" && collapseTarget) return { ...spend, do: "collapse", onto: collapseTarget.id, overlap: mineKind === "plain" || !!collapseTarget.run };
	}
	let events: string[] | undefined;
	if (mineKind === "loop" && job.gate) {
		const taken = view.looks?.get(job.id);
		const seen = entry?.gate?.seen?.digest;
		if (!taken) {
			const last = Math.max(entry?.gate?.last ? Date.parse(entry.gate.last.at) : -Infinity, view.lookedAt?.get(job.id) ?? -Infinity);
			if (view.now - last < GATE_LOOK_EVERY_MS) return { do: "pass", job: job.id, why: "gate-wait" };
			return { do: "look", job: job.id, command: job.gate.command, cwd: job.cwd, ...(seen === undefined ? {} : { seen }) };
		}
		if (gateDecision(seen, taken.look) === "hold") return { ...spend, do: "gated" };
		if (!taken.event) return { do: "pass", job: job.id, why: "gate-unstored" };
		events = [taken.event];
	}
	const pauseEnds = job.stateful || view.kind === "background" ? failurePauseEnds(data.history) : undefined;
	const not_before = pauseEnds === undefined ? undefined : stamp(pauseEnds);
	const base = plainJobRow(job, id, `cron:${job.id}`, missed && mineKind === "plain" ? `\n(catching up a run due ${formatLocal(slot)})` : "", view.self, view.now);
	const row: UnclaimedRow = { ...base, lane, payload: { ...base.payload!, slot: spend.slot, ...(missed && mineKind === "loop" ? { catch_up: true } : {}), ...(events ? { events } : {}) } as UnclaimedRow["payload"], ...(not_before ? { not_before } : {}) };
	return { ...spend, do: "row", row, ...(refused ? { replaces: refused.id } : {}), ...(missed && view.catchUp && job.catchUp ? { missed } : {}) };
}

export interface TickStores { readonly requests: Pick<RequestStore, "appendIfAbsent" | "remove" | "addFollowup"> & { collapse(lane: LaneId, id: string, slot: string, overlap?: boolean): "counted" | "counted-before" | "missing" }; readonly clock: Clock; heldEpoch(sessionId: string): number | undefined }
export type T2 = "wrote" | "there" | "counted" | "counted-before" | "missing" | "nothing";
const written: unique symbol = Symbol("written");
export interface SlotWritten { readonly decision: SpendDecision; readonly t2: T2; readonly [written]: true }
export type TickOutcome =
	| { readonly job: string; readonly slot: string; readonly t2: T2; readonly t3: Advance | "not-written" }
	| { readonly job: string; readonly followup: string; readonly t2: FollowupT2; readonly t3: "moved" | "lost" | "not-written" }
	| { readonly job: string; readonly decided: "disable" | "retire" | "pass" | "look" }
	| { readonly job: string; readonly failed: string };
export function writeSlot(decision: SpendDecision, stores: Pick<TickStores, "requests">): SlotWritten {
	let t2: T2 = "nothing";
	if (decision.do === "row") {
		if (decision.replaces) stores.requests.remove(decision.lane, [decision.replaces]);
		t2 = stores.requests.appendIfAbsent(decision.row) ? "wrote" : "there";
	}
	else if (decision.do === "collapse") t2 = stores.requests.collapse(decision.lane, decision.onto, decision.slot, decision.overlap);
	return { decision, t2, [written]: true };
}
export function commitSlot(slot: SlotWritten, stores: Pick<TickStores, "clock" | "heldEpoch">): TickOutcome {
	const { decision, t2 } = slot;
	if (t2 === "missing") return { job: decision.job, slot: decision.slot, t2, t3: "not-written" };
	const owner = decision.owner;
	const holds = owner.kind === "plain" ? () => stores.heldEpoch(owner.session) === owner.epoch : undefined;
	const t3 = stores.clock.advance(cursorMove(decision), holds);
	return { job: decision.job, slot: decision.slot, t2, t3 };
}
export type FollowupT2 = "wrote" | "there" | "added" | "gone" | "missing" | "nothing";
export function writeFollowup(decision: FollowupDecision, stores: Pick<TickStores, "requests" | "clock">): FollowupT2 {
	if (decision.write === "none") return "nothing";
	const { job, followup } = decision;
	return stores.requests.addFollowup(decision.lane, followup, decision.write === "row" ? { row: decision.row } : { onto: decision.onto }, () => stores.clock.read().jobs[job]?.followup?.id === followup.id);
}
export function commitFollowup(decision: FollowupDecision, t2: FollowupT2, stores: Pick<TickStores, "clock">, now: number): TickOutcome {
	if (t2 === "missing" || t2 === "gone") return { job: decision.job, followup: decision.followup.id, t2, t3: "not-written" };
	return { job: decision.job, followup: decision.followup.id, t2, t3: stores.clock.takeFollowup(decision.job, decision.followup.id, now) };
}
export function applyFollowup(decision: FollowupDecision, stores: Pick<TickStores, "requests" | "clock">, now: number): TickOutcome {
	return commitFollowup(decision, writeFollowup(decision, stores), stores, now);
}
export function applyTick(decisions: readonly TickDecision[], stores: TickStores, now = Date.now()): TickOutcome[] {
	return decisions.map((decision) => {
		if (decision.do === "pass" || decision.do === "disable" || decision.do === "retire" || decision.do === "look") return { job: decision.job, decided: decision.do };
		try { return decision.do === "followup" ? applyFollowup(decision, stores, now) : commitSlot(writeSlot(decision, stores), stores); }
		catch (error) { return { job: decision.job, failed: errorText(error) }; }
	});
}

export interface TickScope {
	readonly kind: "background" | "window";
	readonly self: Row["created_by"];
	readonly startedAt: number;
	readonly tickMs: number;
	readonly catchUp: boolean;
	readonly budgetOver: boolean;
	mine(job: LoopJob): Mine | undefined;
}
export interface TickSources {
	book(): Book;
	history(): ReadonlyMap<string, JobHistory>;
	readonly requests: Pick<RequestStore, "list" | "appendIfAbsent" | "remove" | "collapse" | "addFollowup">;
	readonly clock: Clock;
	proof(lane: LaneId): import("./engine.ts").Proof;
	cwdExists(cwd: string): boolean;
	heldEpoch(sessionId: string): number | undefined;
	claimLive?(row: import("./requests.ts").ClaimedRow): boolean;
	readonly gate?: GateSources;
}
export interface GateSources {
	look(command: string, cwd: string): Promise<Reading>;
	store(source: `gate:${string}`, raw: string): string;
	noted(job: string, last: GateLast): void;
	lookedAt?(job: string): number | undefined;
}

export function gateSources(io: { look: GateSources["look"]; store: GateSources["store"]; write(job: string, last: GateLast): void }): GateSources {
	const unwritten = new Map<string, number>();
	return {
		look: io.look,
		store: io.store,
		noted(job, last) {
			try {
				io.write(job, last);
				unwritten.delete(job);
			} catch (error) {
				unwritten.set(job, Date.parse(last.at));
				throw error;
			}
		},
		lookedAt: (job) => unwritten.get(job),
	};
}
export interface Ticked { readonly decision: TickDecision; readonly outcome: TickOutcome }

function clockPass(scope: TickScope, sources: TickSources, now: number, looks?: ReadonlyMap<string, TakenLook>): { readonly ticked: Ticked[]; readonly jobs: ReadonlyMap<string, LoopJob> } {
	const { jobs, clock } = sources.book();
	const mine = new Map<string, Mine>();
	for (const job of jobs) {
		const owner = scope.mine(job);
		if (owner) mine.set(job.id, owner);
	}
	const byId = new Map(jobs.map((job) => [job.id, job]));
	const lanes = wanted({ jobs, clock, now, mine: new Set(mine.keys()) });
	if (!lanes.size) return { ticked: [], jobs: byId };
	const rowsByLane = new Map<LaneId, readonly Row[]>();
	for (const lane of lanes.values()) {
		if (!rowsByLane.has(lane)) {
			const proof = sources.proof(lane);
			rowsByLane.set(lane, sources.requests.list(lane).filter((row) => !landed(row, proof)));
		}
	}
	const history = sources.history();
	const read = new Map<string, JobRead>();
	for (const [id, lane] of lanes) {
		const job = jobs.find((item) => item.id === id)!;
		const rows = rowsByLane.get(lane) ?? [];
		const live = sources.claimLive;
		read.set(id, { rows: job.stateful && live ? rows.map((row) => row.run && !live(row as import("./requests.ts").ClaimedRow) ? { ...row, run: undefined } : row) : rows, history: history.get(id), cwdMissing: job.stateful && !sources.cwdExists(job.cwd) });
	}
	const decisions = decideTick({ jobs, clock, view: { now, startedAt: scope.startedAt, tickMs: scope.tickMs, catchUp: scope.catchUp, kind: scope.kind, self: scope.self, budgetOver: scope.budgetOver, mine, read, ...(looks ? { looks } : {}), ...lookedAtOf(jobs, sources.gate) } });
	const outcomes = applyTick(decisions, { requests: sources.requests, clock: sources.clock, heldEpoch: sources.heldEpoch }, now);
	return { ticked: decisions.map((decision, i) => ({ decision, outcome: outcomes[i] })), jobs: byId };
}

export function tickClock(scope: TickScope, sources: TickSources, now: number): Ticked[] {
	return clockPass(scope, sources, now).ticked;
}

export interface TickSinks {
	readonly jobs: Pick<JobStore, "remove"> & { disable(id: string, disabled: Disabled): Promise<unknown> };
	rowWritten?(row: UnclaimedRow, job: LoopJob): void;
	caughtUp?(job: LoopJob, slot: string): void;
	retired?(job: LoopJob, reason: string): void;
	budgetHeld?(job: LoopJob): void;
	log(message: string, level?: "info" | "warning", job?: Pick<LoopJob, "cwd">): void;
}

function lookedAtOf(jobs: readonly LoopJob[], gate: GateSources | undefined): Pick<TickView, "lookedAt"> {
	if (!gate?.lookedAt) return {};
	const held = new Map<string, number>();
	for (const job of jobs) {
		const at = gate.lookedAt(job.id);
		if (at !== undefined) held.set(job.id, at);
	}
	return held.size ? { lookedAt: held } : {};
}

function lastOf(at: string, look: Look): GateLast {
	return look.kind === "command" ? { at, digest: look.digest } : look.kind === "failed" ? { at, failed: look.why } : { at, state: look.state };
}

async function gatePass(scope: TickScope, sources: TickSources, sinks: TickSinks, first: readonly Ticked[], now: number): Promise<{ readonly ticked: Ticked[]; readonly jobs: ReadonlyMap<string, LoopJob> }> {
	const gate = sources.gate;
	const asks = first.flatMap(({ decision }) => (decision.do === "look" ? [decision] : []));
	if (!gate || !asks.length) return { ticked: [], jobs: new Map() };
	const looks = new Map<string, TakenLook>();
	await Promise.all(asks.map(async (ask) => {
		const reading = await gate.look(ask.command, ask.cwd);
		const at = stamp(now);
		try { gate.noted(ask.job, lastOf(at, reading.look)); }
		catch (error) { sinks.log(`loop ${ask.job}: its gate look was not written: ${errorText(error)}`, "warning"); }
		let event: string | undefined;
		if (gateDecision(ask.seen, reading.look) === "wake") {
			try { event = gate.store(`gate:${ask.job}`, reading.raw); }
			catch (error) { sinks.log(`loop ${ask.job}: its gate reading was not stored, so it does not run this tick: ${errorText(error)}`, "warning"); }
		}
		looks.set(ask.job, { at, look: reading.look, ...(event ? { event } : {}) });
	}));
	return clockPass({ ...scope, mine: (job) => (looks.has(job.id) ? scope.mine(job) : undefined) }, sources, now, looks);
}

export async function runClockTick(scope: TickScope, sources: TickSources, sinks: TickSinks, now: number): Promise<void> {
	const first = clockPass(scope, sources, now);
	const second = await gatePass(scope, sources, sinks, first.ticked, now);
	const ticked = [...first.ticked.filter(({ decision }) => decision.do !== "look"), ...second.ticked];
	const jobs = new Map([...first.jobs, ...second.jobs]);
	for (const { decision, outcome } of ticked) {
		const job = jobs.get(decision.job);
		if (!job) continue;
		try {
			if ((decision.do === "row" || (decision.do === "followup" && decision.write === "row")) && "t2" in outcome && outcome.t2 === "wrote") sinks.rowWritten?.(decision.row, job);
			if (decision.do === "row" && decision.missed && "t3" in outcome && outcome.t3 === "moved" && scope.kind === "background") sinks.caughtUp?.(job, decision.missed);
		} catch (error) {
			sinks.log(`clock ${job.name ?? job.id} sink failed: ${errorText(error)}`, "warning", job);
		}
	}
	for (const { decision, outcome } of ticked) {
		const job = jobs.get(decision.job);
		if (!job) continue;
		try {
			if (decision.do === "retire") {
				await sinks.jobs.remove(job.id);
				sinks.retired?.(job, "one-shot finished");
			} else if (decision.do === "disable") {
				await sinks.jobs.disable(job.id, decision.disabled);
				sinks.log(`${job.name ?? job.id}: ${decision.disabled.why}`, "warning", job);
			} else if (decision.do === "pass" && decision.why === "budget") sinks.budgetHeld?.(job);
			if ("failed" in outcome) sinks.log(`clock ${job.name ?? job.id}: ${outcome.failed}`, "warning", job);
		} catch (error) {
			sinks.log(`clock ${job.name ?? job.id} failed: ${errorText(error)}`, "warning", job);
		}
	}
}

export function proposedWaits(name: string): string {
	return `is proposed and waits for your yes: /cron enable ${name} asks again`;
}

export type RunNow = { readonly refused: string } | { readonly row: UnclaimedRow; readonly move: CursorMove; readonly session: string; readonly epoch: number | undefined };

export function decideRunNow(job: LoopJob | undefined, clock: JobClock | undefined, rows: readonly Row[], scope: Pick<TickScope, "kind" | "self"> & { readonly view: OwnerView; readonly epoch: number | undefined }, now: number): RunNow {
	if (!job) return { refused: "is no longer in the store" };
	if (rows.some((row) => row.kind === "input" && row.collapse_key === plainCollapseKey(job.id) && row.run)) return { refused: "is already running" };
	if (job.proposed) return { refused: proposedWaits(job.name ?? job.id) };
	if (!job.enabled) return { refused: "is disabled (/cron enable it first)" };
	const where = whereRuns(job, scope.view);
	if (where.kind === "aside") return { refused: "belongs to this conversation, but this window shows an older copy of it — /resume this session to run it" };
	if (where.kind === "terminal") return { refused: `belongs to session ${ownerSession(job)}, which is ${openWhere(where.page ? "page" : "terminal")} — run it there` };
	if (where.kind === "paused") return { refused: `is paused: ${where.reason}` };
	if (where.kind !== "here" && where.kind !== "host") return { refused: `belongs to session ${ownerSession(job)}, which is not open here — resume it, or /cron add the job again in this chat` };
	const session = where.kind === "host" ? job.sessionId : scope.view.sessionId;
	if (!session || (where.kind === "here" && scope.epoch === undefined)) return { refused: "has no chat to run in (pi-loops in the background has no session)" };
	if (rows.some((row) => row.kind === "input" && row.collapse_key === plainCollapseKey(job.id) && !row.run)) return { refused: "already has its prompt queued in this conversation" };
	const at = stamp(now);
	const id = plainRunId(job.id, at);
	const row = plainJobRow(job, id, `cron-run:${job.id}`, "", scope.self, now);
	return { row, session, epoch: where.kind === "host" ? undefined : scope.epoch, move: { job: job.id, read: { ...(clock?.slot === undefined ? {} : { slot: clock.slot }), ...(clock?.fired === undefined ? {} : { fired: clock.fired }) }, fired: at, fires: true, note: null } };
}

export function clockStore(dir: string): ClockStore {
	return new ClockStore({ file: path.join(dir, "clock.json"), lock: path.join(dir, "clock.lock") }, { locked: withFileLockSync, write: writeFileAtomic });
}
