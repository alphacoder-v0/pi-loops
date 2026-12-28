import { hashId } from "./id.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { isFileComparison } from "./file-spec.ts";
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

/** A clock decision that was not a run, for the job's status. */
export interface ClockNote { at: string; text: string }
/** The one follow-up a loop set for itself (design 1.2). */
export interface Followup {
	/** `fu-` and 32 hex of sha256(job | set_by | at): the id of the row it writes. */
	id: string;
	/** The row is written at this time. */
	at: string;
	/** At most 500 characters: what the run wants to look at then. */
	note: string;
	/** The run that set it. */
	set_by: string;
	created_at: string;
}
/** One job's schedule cursor and run floor. */
export interface JobClock {
	slot?: string; fired?: string; runs: number; note?: ClockNote; collapsed?: number; cleared?: string;
	/** When the drain first found the job's `cwd` missing, while it still is. */
	cwdMissing?: string;
	/** At most one: a second request replaces the first. */
	followup?: Followup;
	/** The loop asked for no scheduled run before this, and why. */
	quietUntil?: string; quietWhy?: string;
	/** A gated loop's looks (design 3.3). */
	gate?: GateClock;
}
/** One look at a gate: a path's state, a command's digest, or why the look failed. */
export interface GateLast { at: string; state?: PathState; digest?: string; failed?: string }
/**
 * A rule's or a loop's gate: how many readings held its wake since `seen` changed, its last
 * reading, and `seen`, the digest of the reading the last gated run that did not fail saw, with
 * when that reading was taken. A reading that opened a wake is in `events.jsonl`, not here.
 */
export interface GateClock { looks: number; last?: GateLast; seen?: { digest: string; at: string } }
/** A project's periodic check: when its check lane last got a row (src/check-tick.ts). */
export interface CheckClock { fired: string }
/**
 * The stored pushes pi-loops in the background derived: `derived`, the number (`seq`) of the last
 * event in `events.jsonl` whose rows were written. A start derives only the pushes numbered after it
 * (src/host-runtime.ts `rederivePushes`).
 */
export interface PushClock { derived: number }
/** The versioned clock file. Unknown job keys are preserved by writes; `rules` is there once a rule's gate was looked at. */
export interface ClockFile { v: 1; jobs: Record<string, JobClock>; rules?: Record<string, GateClock>; checks?: Record<string, CheckClock>; pushes?: PushClock }
/** The cursor stamps as this ticker read them. */
export interface CursorRead { readonly slot?: string; readonly fired?: string }
export interface CursorMove {
	readonly job: string;
	readonly read: CursorRead;
	readonly slot?: string;
	readonly fired?: string;
	readonly fires: boolean;
	readonly note?: ClockNote | null;
	readonly collapsed?: true;
	/** The slot was held by the loop's gate: one look more is counted with the cursor. */
	readonly held?: true;
}
export type Advance = "moved" | "lost" | "not-holder";

/** Compare both cursor stamps and move one job, without reading or writing a file. */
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
	/** The last slot that collapsed onto the run's row (`collapsed_slot`): the cursor moves to it when it stands before it. */
	readonly slot?: string;
	/** The follow-ups the run's row carried (`woken_ids`): one still in the clock goes, as the tick's own take would have taken it. */
	readonly followups?: readonly string[];
	/** A gated run that ended without a failure: the reading its row named is the gate's `seen` now. */
	readonly seen?: { readonly digest: string; readonly at: string };
}
export interface Clock {
	read(): ClockFile;
	advance(move: CursorMove, holds?: () => boolean): Advance;
	closeRun(job: string, close: RunClose): void;
	reset(job: string, slot?: string): void;
	/** An enable: failures before `at` are no longer the job's last error, and the clock's note goes with them. */
	clear(job: string, at: string): void;
	/** The first look that found the job's `cwd` missing, or none once it is back. */
	cwdMissing(job: string, since: string | undefined): void;
	/** One skipped overlap more, counted where the drain spends a slot that waited beside a going run. */
	countCollapse(job: string): void;
	/**
	 * The tick's last write for a follow-up whose row is written: the follow-up goes, only while it is
	 * still the one the tick read (the loop meanwhile set a new one), and a quiet whose time has
	 * passed goes with it.
	 */
	takeFollowup(job: string, id: string, now: number): "moved" | "lost";
}
/** Where a rule's gate readings are counted. */
export interface GateClocks {
	/** Record a rule's reading: the last reading always, and one look more when it held the wake. Returns the entry as it was. */
	noteGate(rule: string, last: GateLast, held: boolean): GateClock | undefined;
	readGate(rule: string): GateClock | undefined;
	/** A rule's check that a command gate let through ended without a failure: its reading is `seen` now. */
	seeGate(rule: string, seen: { digest: string; at: string }): void;
}
/** The file belongs to a newer version and must not be replaced. */
export class ClockNewer extends Error {}

/** A non-negative integer count, the shape this build writes for `runs` and `collapsed`. */
function validCount(value: unknown): boolean {
	return Number.isInteger(value) && (value as number) >= 0;
}

/** A stamp field that is present but malformed. */
function badStampField(entry: Record<string, unknown>, key: string): boolean {
	return entry[key] !== undefined && !validStamp(entry[key]);
}

/** The shape this build writes for a clock note. */
function validNoteShape(note: unknown): boolean {
	return !!note && typeof note === "object" && !Array.isArray(note) && validStamp((note as ClockNote).at) && typeof (note as ClockNote).text === "string";
}

/** The fields whose bad shape drops the whole entry: what this build wrote itself. */
function validEntryCore(entry: Record<string, unknown>): boolean {
	if (!validCount(entry.runs)) return false;
	for (const key of ["slot", "fired", "cleared", "cwdMissing"]) if (badStampField(entry, key)) return false;
	if (entry.collapsed !== undefined && !validCount(entry.collapsed)) return false;
	if (entry.note !== undefined && !validNoteShape(entry.note)) return false;
	return true;
}

/** The stored form of a loop follow-up. */
function validFollowupShape(followup: unknown): boolean {
	if (!followup || typeof followup !== "object") return false;
	const f = followup as Record<string, unknown>;
	return typeof f.id === "string" && validStamp(f.at) && typeof f.note === "string" && typeof f.set_by === "string" && validStamp(f.created_at);
}

/** The shape this build writes for a quiet pair. */
function validQuietShape(entry: Record<string, unknown>): boolean {
	return validStamp(entry.quietUntil) && typeof entry.quietWhy === "string";
}

/** Which of the entry's droppable fields are malformed: a bad one leaves alone, the cursor stays. */
function droppedFields(entry: Record<string, unknown>): { badGate: boolean; badFollowup: boolean; badQuiet: boolean } {
	return {
		// A gate entry this build does not read is dropped alone: the next look starts it again.
		badGate: entry.gate !== undefined && validGate(entry.gate) === undefined,
		// A wake that is not the shape this build writes is dropped, and the cursor stays.
		badFollowup: entry.followup !== undefined && !validFollowupShape(entry.followup),
		badQuiet: (entry.quietUntil !== undefined || entry.quietWhy !== undefined) && !validQuietShape(entry),
	};
}

/** Drop malformed entries while preserving the valid jobs in the clock file. */
export function validEntry(value: unknown): JobClock | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const entry = value as Record<string, unknown>;
	if (!validEntryCore(entry)) return undefined;
	const { badGate, badFollowup, badQuiet } = droppedFields(entry);
	if (!badFollowup && !badQuiet && !badGate) return value as JobClock;
	const kept = { ...entry } as unknown as JobClock;
	if (badGate) delete kept.gate;
	if (badFollowup) delete kept.followup;
	if (badQuiet) { delete kept.quietUntil; delete kept.quietWhy; }
	return kept;
}

/** The bounds of a follow-up (design 3.3, decided). */
export const WAKE_MIN_MS = 60_000;
export const WAKE_MAX_MS = 7 * 86_400_000;
const WAKE_RUNS_PER_DAY = 24;
const WAKE_NOTE_MAX = 500;

/** A follow-up's id: derived, so a tick that writes its row twice writes one row. */
export function followupId(job: string, setBy: string, at: string): string {
	return hashId("fu", `${job}|${setBy}|${at}`);
}

/** A time a person or a model reads beside `now`: the clock time on the same day, the weekday and time within a week, else the date and time. */
export function dayTime(at: number, now: number): string {
	const local = formatLocal(at);
	if (local.slice(0, 10) === formatLocal(now).slice(0, 10)) return local.slice(11);
	if (at > now && at - now < 6 * 86_400_000) return `${new Date(at).toLocaleDateString("en-US", { weekday: "short" })} ${local.slice(11)}`;
	return local;
}

/** A single time, a note and whether to skip earlier schedule slots. */
export interface WakeAsk { readonly when: string; readonly note: string; readonly quiet?: boolean }
export interface WakeFacts {
	readonly job: LoopJob;
	readonly clock: JobClock | undefined;
	/** Logged runs and any current wake that has not reached the log. */
	readonly runs: readonly Pick<RunRecord, "jobId" | "startedAt" | "cause">[];
	readonly now: number;
}
export type WakeAnswer = { readonly refused: string } | { readonly at: string; readonly note: string; readonly quiet: boolean };

/** The first scheduled slot after `now`, and after `quietUntil` while the loop is quiet; undefined when the schedule has none. */
export function nextScheduled(job: Pick<LoopJob, "schedule" | "createdAt">, clock: JobClock | undefined, now: number, quietUntil?: string): number | undefined {
	return nextRunAt({ schedule: job.schedule, createdAt: job.createdAt, fired: clock?.fired, quietUntil }, now);
}

function nextScheduledWords(next: number | undefined, now: number): string {
	return next === undefined ? "It has no next scheduled run." : `Its next scheduled run is ${dayTime(next, now)}.`;
}

/** The CLI and the owner of the clock must agree on the time and the note. */
export function parseWake(ask: WakeAsk, now: number): WakeAnswer {
	const refuse = (refused: string): WakeAnswer => ({ refused });
	let at: number;
	try {
		const when = ask.when.trim();
		if (/^(?:at|once)\s+\d{4}-/i.test(when) && !/(?:Z|[+-]\d\d:?\d\d)$/i.test(when)) {
			return refuse("a dated wake needs a UTC offset or Z.");
		}
		const parsed = parseSchedule(when, now);
		if (parsed.kind !== "once") return refuse(`when is one time, "in 20m" or "at 2026-11-16T09:00+08:00", not a schedule.`);
		at = parsed.at;
	} catch {
		return refuse("invalid wake time " + JSON.stringify(ask.when) +
			'. Use "in 20m" or "at <ISO time with its offset>".');
	}
	if (!(at - now >= WAKE_MIN_MS && at - now <= WAKE_MAX_MS)) return refuse("a wake is at least 60 seconds and at most 7 days ahead.");
	const note = ask.note.trim();
	if (!note) return refuse("a wake needs a note: what to look at then.");
	if (Array.from(note).length > WAKE_NOTE_MAX) return refuse(`a note is at most ${WAKE_NOTE_MAX} characters, and this one has ${Array.from(note).length}.`);
	return { at: stamp(at), note, quiet: ask.quiet === true };
}

/** Pure. Whether a loop may set this follow-up, in design 6.6's words when it may not. */
export function decideWake(ask: WakeAsk, facts: WakeFacts): WakeAnswer {
	const { job, clock, now } = facts;
	const quietNow = clock?.quietUntil !== undefined && Date.parse(clock.quietUntil) > now ? clock.quietUntil : undefined;
	const refuse = (why: string): WakeAnswer => ({
		refused: `not set: ${why} ${nextScheduledWords(nextScheduled(job, clock, now, quietNow), now)}`,
	});
	if (job.schedule.kind === "once") return refuse("a one-shot job cannot set a follow-up.");
	const answer = parseWake(ask, now);
	if ("refused" in answer) return refuse(answer.refused);
	const since = now - 86_400_000;
	const woke = facts.runs.filter((run) => run.jobId === job.id && run.cause === "wake" && Date.parse(run.startedAt) > since).length;
	if (woke >= WAKE_RUNS_PER_DAY) return refuse(`this loop has woken itself ${woke} times in the last 24 hours.`);
	return answer;
}

/** What the loop tells the model it set (design 6.6). `replaced` is the follow-up the call replaced. */
export function wakeSetText(job: Pick<LoopJob, "schedule" | "createdAt">, clock: JobClock | undefined, set: { at: string; note: string; quiet: boolean }, replaced: Followup | undefined, now: number): string {
	const at = Date.parse(set.at);
	const replaces = replaced ? ` This replaces the wake you set for ${dayTime(Date.parse(replaced.at), now)}.` : "";
	return `set: this loop wakes at ${formatLocalZoned(at)} ("${set.note}").${replaces} ${nextScheduledWords(nextScheduled(job, clock, now, set.quiet ? set.at : undefined), now)}`;
}

const PATH_STATES: readonly string[] = ["present", "absent", "unknown"];

/** The shape this build writes for a gate's last reading. */
function validGateLast(last: unknown): boolean {
	if (!last || typeof last !== "object") return false;
	const reading = last as Record<string, unknown>;
	if (!validStamp(reading.at)) return false;
	if (reading.state !== undefined && !PATH_STATES.includes(reading.state as string)) return false;
	if (reading.digest !== undefined && typeof reading.digest !== "string") return false;
	if (reading.failed !== undefined && typeof reading.failed !== "string") return false;
	return true;
}

/** The shape this build writes for the digest a gated run saw. */
function validGateSeen(seen: unknown): boolean {
	if (!seen || typeof seen !== "object") return false;
	const reading = seen as Record<string, unknown>;
	return typeof reading.digest === "string" && validStamp(reading.at);
}

/** A rule's gate entry, or undefined when it is not one this build wrote. */
export function validGate(value: unknown): GateClock | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const entry = value as Record<string, unknown>;
	if (!Number.isInteger(entry.looks) || (entry.looks as number) < 0) return undefined;
	if (entry.last !== undefined && !validGateLast(entry.last)) return undefined;
	if (entry.seen !== undefined && !validGateSeen(entry.seen)) return undefined;
	return value as GateClock;
}

/**
 * A gate entry with `seen` written, or undefined when it holds it already. The look count is of
 * readings that held since `seen` changed, so a new digest starts it again; an older reading never
 * replaces a newer one (a run that ended late).
 */
function seenGate(current: GateClock | undefined, seen: { digest: string; at: string }): GateClock | undefined {
	if (current?.seen && Date.parse(current.seen.at) >= Date.parse(seen.at)) return undefined;
	return { ...current, looks: current?.seen?.digest === seen.digest ? current.looks : 0, seen };
}

/** The follow-up goes, and a quiet whose time is not after `at` goes with it. */
function dropFollowup(entry: JobClock, at: number): void {
	delete entry.followup;
	if (entry.quietUntil !== undefined && Date.parse(entry.quietUntil) <= at) { delete entry.quietUntil; delete entry.quietWhy; }
}

/** The valid entries of the file's jobs section, each malformed one dropped alone. */
function validJobsSection(section: unknown): Record<string, JobClock> {
	const jobs: Record<string, JobClock> = {};
	for (const [job, value] of Object.entries(section as Record<string, unknown>)) {
		const entry = validEntry(value);
		if (entry) jobs[job] = entry;
	}
	return jobs;
}

/** The valid entries of the file's rules section, or undefined when the section is not one this build wrote. */
function validRulesSection(section: unknown): Record<string, GateClock> | undefined {
	if (!section || typeof section !== "object" || Array.isArray(section)) return undefined;
	const rules: Record<string, GateClock> = {};
	for (const [rule, value] of Object.entries(section as Record<string, unknown>)) {
		const entry = validGate(value);
		if (entry) rules[rule] = entry;
	}
	return rules;
}

/** The valid entries of the file's checks section, or undefined when the section is not one this build wrote. */
function validChecksSection(section: unknown): Record<string, CheckClock> | undefined {
	if (!section || typeof section !== "object" || Array.isArray(section)) return undefined;
	const checks: Record<string, CheckClock> = {};
	for (const [lane, value] of Object.entries(section as Record<string, unknown>)) {
		const fired = (value as { fired?: unknown } | null)?.fired;
		if (typeof fired === "string" && Number.isFinite(Date.parse(fired))) checks[lane] = { fired };
	}
	return checks;
}

/** The file's push cursor, or undefined when it is not one this build wrote. */
function validPushesSection(section: unknown): { derived: number } | undefined {
	const derived = (section as { derived?: unknown } | undefined)?.derived;
	return typeof derived === "number" && Number.isSafeInteger(derived) && derived >= 0 ? { derived } : undefined;
}

/** The clock file and its lock. Scheduling and lease decisions stay outside this store. */
export class ClockStore implements Clock, GateClocks {
	readonly paths: ClockPaths;
	private readonly io: ClockIo;
	constructor(paths: ClockPaths, io: ClockIo) { this.paths = paths; this.io = io; }
	/** Return the parsed file, or an empty v1 clock when it is missing, torn or has no numeric version. */
	read(): ClockFile {
		let parsed: unknown;
		try { parsed = JSON.parse(fs.readFileSync(this.paths.file, "utf8")); } catch { return { v: 1, jobs: {} }; }
		if (!parsed || typeof parsed !== "object" || typeof (parsed as { v?: unknown }).v !== "number") return { v: 1, jobs: {} };
		const file = parsed as ClockFile;
		if (file.v > 1) throw new ClockNewer(`clock file version ${file.v} is newer than 1`);
		if (file.v !== 1 || !file.jobs || typeof file.jobs !== "object" || Array.isArray(file.jobs)) return { v: 1, jobs: {} };
		const out: ClockFile = { v: 1, jobs: validJobsSection(file.jobs) };
		const rules = validRulesSection(file.rules);
		if (rules) out.rules = rules;
		const checks = validChecksSection(file.checks);
		if (checks) out.checks = checks;
		const pushes = validPushesSection(file.pushes);
		if (pushes) out.pushes = pushes;
		return out;
	}
	/** The last stored push whose rows were written, or undefined when no start of this version wrote one. */
	pushesDerived(): number | undefined {
		return this.read().pushes?.derived;
	}
	/** The stored push numbered `seq` has its rows: written right after them, in the same synchronous step. */
	derivePushed(seq: number): void {
		this.io.locked(this.paths.lock, () => {
			const file = this.read();
			this.io.write(this.paths.file, JSON.stringify({ ...file, pushes: { derived: seq } }));
		});
	}
	/**
	 * A project's poll: true, and the time written, when its check lane's last row is `intervalMs` old
	 * or more. A time in the future (a corrected clock, another machine on a synced home) counts as now,
	 * so it holds one interval and no more.
	 */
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
	/** A loop's look, taken before the tick decides its slot: written first, so a look is never taken twice in a minute, whatever follows it. */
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
			// A tick that collapsed a slot onto this row and did not move the cursor (it died, or its T3 lost to
			// this closing's `fired`): once the row leaves, nothing else holds that the slot was decided.
			if (close.slot !== undefined && (current.slot === undefined || Date.parse(close.slot) > Date.parse(current.slot))) next.slot = close.slot;
			// A tick that joined the follow-up to this row and died before it took it: the run took its place.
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
	/**
	 * Write the follow-up and its quiet when `quiet` (cleared when not), so a
	 * second call replaces everything the first set. Returns the follow-up it replaced.
	 */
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
	/** `/cron set <job> --wake -` and the page's ✕: what the loop set goes. Returns whether there was anything. */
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

/** When a job last fired: a live claim's fire (`firedBy`) wins over the cursor's last closed run. */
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
/** The job's due slot as a number: `failed` when its schedule's arithmetic throws, which excludes the job whole. */
function dueOf(job: LoopJob, clock: JobClock | undefined, now: number): { failed: boolean; due: number | undefined } {
	try {
		return { failed: false, due: computeDue({ schedule: job.schedule, createdAt: Date.parse(job.createdAt), due: clock?.slot === undefined ? undefined : Date.parse(clock.slot), fired: clock?.fired === undefined ? undefined : Date.parse(clock.fired) }, now) };
	} catch {
		return { failed: true, due: undefined };
	}
}

/** A one-shot whose slot has come: its record may still be owed, unless it is a disabled stateful loop that never ran. */
function onceDone(job: LoopJob, clock: JobClock | undefined): boolean {
	return job.schedule.kind === "once" && (clock?.slot !== undefined || clock?.fired !== undefined) && !(job.stateful && !job.enabled && (clock?.runs ?? 0) === 0);
}

/** The loop set itself a follow-up whose time has come. */
function wokenByFollowup(job: LoopJob, clock: JobClock | undefined, now: number): boolean {
	return job.stateful && clock?.followup !== undefined && Date.parse(clock.followup.at) <= now;
}

/** Name only jobs whose lane and run history this tick must read. */
export function wanted(probe: TickProbe): ReadonlyMap<string, LaneId> {
	const result = new Map<string, LaneId>();
	for (const job of probe.jobs) {
		if (!probe.mine.has(job.id)) continue;
		const lane = job.stateful ? loopLane(job.id) : job.sessionId;
		if (!lane || !isValidSchedule(job.schedule)) continue;
		const clock = probe.clock.jobs[job.id];
		const { failed, due } = dueOf(job, clock, probe.now);
		if (failed) continue;
		const woken = wokenByFollowup(job, clock, probe.now);
		if ((job.enabled && !job.proposed && (due !== undefined || woken)) || onceDone(job, clock)) result.set(job.id, lane);
	}
	return result;
}

export interface JobRead { readonly rows: readonly Row[]; readonly history: JobHistory | undefined; readonly cwdMissing: boolean }
/** A loop's gate as this tick looked at it: when, what it read, and the event that stored the reading when it opened the wake. */
export interface TakenLook { readonly at: string; readonly look: Look; readonly event?: string }
export interface TickView {
	readonly queueOverlaps?: boolean;
	readonly now: number; readonly startedAt: number; readonly tickMs: number; readonly catchUp: boolean; readonly kind: "background" | "window"; readonly self: Row["created_by"];
	readonly budgetOver: boolean; readonly mine: ReadonlyMap<string, Mine>; readonly read: ReadonlyMap<string, JobRead>;
	/** The gates the tick looked at since its first pass, by job: a due slot of a gated loop is decided on its look. */
	readonly looks?: ReadonlyMap<string, TakenLook>;
	/** A gate's last look that `clock.json` does not hold (its write failed), by job: it counts for the minute as a written one does. */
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
/** A gated loop's slot came due and its gate was not looked at this tick: the tick looks, then decides the slot again on what it read. */
export interface LookDecision { readonly do: "look"; readonly job: string; readonly command: string; readonly cwd: string; readonly seen?: string }
/**
 * A loop's follow-up that came due: its row, its note added to the loop's queued row (the slot's row
 * this tick writes, or one that waits), or nothing to write when its row is queued or ran already (a
 * tick that crashed before it took the follow-up). Then the follow-up goes (`Clock.takeFollowup`).
 */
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
/** Derive T3's cursor update from the chosen T2 arm and job kind. */
export function cursorMove(decision: SpendDecision): CursorMove {
	const write = T3_WRITES[decision.do][decision.owner.kind];
	return { job: decision.job, read: decision.read, slot: decision.slot, ...(write.fired ? { fired: decision.at } : {}), fires: write.fires, ...(decision.do === "collapse" && decision.overlap ? { collapsed: true } : {}), ...(decision.do === "skip" ? { note: { at: decision.at, text: decision.note } } : decision.do === "row" || decision.do === "cursor" || decision.do === "gated" ? { note: null } : {}), ...(decision.do === "gated" ? { held: true as const } : {}) };
}

const AFTER_OWN_ROW = { loop: ["collapse", "missed"], plain: ["missed", "collapse"] } as const;
/** Make one total, pure decision for every job in input order, and after it the job's follow-up when one came due. */
export function decideTick(input: TickInput): TickDecision[] {
	return input.jobs.flatMap((job): TickDecision[] => {
		const slot = decideSlot(job, input);
		const woken = decideFollowup(job, input, slot);
		return woken ? [slot, woken] : [slot];
	});
}

/** A loop's follow-up whose time came, or undefined. The tick passes over it as over the loop's slot: a disabled or proposed loop's follow-up waits. */
function decideFollowup(job: LoopJob, input: TickInput, slot: TickDecision): FollowupDecision | undefined {
	const { view, clock } = input;
	const followup = clock.jobs[job.id]?.followup;
	if (!followup || Date.parse(followup.at) > view.now) return undefined;
	if (!job.stateful || view.mine.get(job.id)?.kind !== "loop" || job.proposed || !job.enabled) return undefined;
	const lane = loopLane(job.id);
	const data = view.read.get(job.id);
	if (!lane || !data) return undefined;
	const at = { do: "followup" as const, job: job.id, lane, followup };
	// Its row, or the row it joined, is queued or running, or its own row ran and left: the tick before
	// wrote it and died before it took the follow-up (T2). A joined row's closing takes it (`closeRun`).
	if (data.rows.some((row) => row.id === followup.id || row.payload?.woken_ids?.includes(followup.id))) return { ...at, write: "none", why: "own-row" };
	if (data.history?.spent.has(followup.id)) return { ...at, write: "none", why: "spent" };
	// The slot's collapse key: one run then has both reasons. A run that started already read its prompt.
	if (slot.do === "row") return { ...at, write: "onto", onto: slot.row.id };
	const queued = data.rows.find((row) => row.kind === "input" && !row.run && row.lane === lane && row.collapse_key === plainCollapseKey(job.id));
	if (queued) return { ...at, write: "onto", onto: queued.id };
	const pauseEnds = failurePauseEnds(data.history);
	const base = plainJobRow(job, followup.id, `cron:${job.id}`, "", view.self, view.now);
	const row: UnclaimedRow = { ...base, lane, source: `wake:${job.id}`, mode: "unattended", payload: { ...base.payload!, woken: [followup.note], woken_ids: [followup.id] }, ...(pauseEnds !== undefined ? { not_before: stamp(pauseEnds) } : {}) };
	return { ...at, write: "row", row };
}

/**
 * The slot `job` is due for at `now`, or undefined: its schedule from the later of the cursor's
 * `fired` and its rows' claims (`firedOf`), and never a slot the cursor already stands on (an every
 * schedule counts from `fired`, which a loop's collapse and a skip leave as they were, so the same slot
 * comes back). `rows` are its lane's (all of them: the job's are picked here). Throws for a schedule
 * that cannot be computed. The clock decides with it, and pi-loops in the background asks it before
 * it takes a conversation for a plain job's slot.
 */
export function slotDue(job: Pick<LoopJob, "id" | "stateful" | "schedule" | "createdAt">, entry: JobClock | undefined, rows: readonly Row[], now: number): number | undefined {
	const lane = job.stateful ? loopLane(job.id) : undefined;
	const jobRows = rows.filter((row) => job.stateful ? row.lane === lane : row.collapse_key === plainCollapseKey(job.id));
	const liveFired = firedOf(entry, jobRows);
	const slot = computeDue({ schedule: job.schedule, createdAt: Date.parse(job.createdAt), due: entry?.slot === undefined ? undefined : Date.parse(entry.slot), fired: liveFired === undefined ? undefined : Date.parse(liveFired) }, now);
	return slot === undefined || (entry?.slot !== undefined && slot <= Date.parse(entry.slot)) ? undefined : slot;
}

interface SlotSetup {
	readonly mine: Mine;
	readonly entry: JobClock | undefined;
	readonly data: JobRead;
	readonly lane: LaneId;
}

function decideOneShot(job: LoopJob, input: TickInput, entry: JobClock | undefined, data: JobRead | undefined): TickDecision | undefined {
	if (job.schedule.kind !== "once" || (entry?.slot === undefined && entry?.fired === undefined)) return undefined;
	if (!data) return { do: "pass", job: job.id, why: "unread" };
	const status = jobStatus(job, entry, data.rows, data.history, input.view.now);
	return oneShotDoneV3(job, status) ? { do: "retire", job: job.id } : undefined;
}

function decideSlotSetup(job: LoopJob, input: TickInput): SlotSetup | TickDecision {
	const { view, clock } = input;
	const mine = view.mine.get(job.id);
	if (!mine) return { do: "pass", job: job.id, why: "not-mine" };
	const entry = clock.jobs[job.id];
	const data = view.read.get(job.id);
	const oneShot = decideOneShot(job, input, entry, data);
	if (oneShot) return oneShot;
	if (job.stateful && !loopLane(job.id)) return { do: "pass", job: job.id, why: "not-a-loop-id" };
	if (job.proposed) return { do: "pass", job: job.id, why: "proposed" };
	if (!job.enabled) return { do: "pass", job: job.id, why: "disabled" };
	if (!isValidSchedule(job.schedule)) return { do: "disable", job: job.id, disabled: { code: "schedule", why: "disabled: unusable schedule", at: stamp(view.now) } };
	const lane = job.stateful ? loopLane(job.id) : job.sessionId;
	if (!lane) return { do: "pass", job: job.id, why: "no-lane" };
	if (!data) return { do: "pass", job: job.id, why: "unread" };
	return { mine, entry, data, lane };
}

interface SlotContext {
	readonly job: LoopJob;
	readonly view: TickView;
	readonly entry: JobClock | undefined;
	readonly data: JobRead;
	readonly mineKind: Mine["kind"];
	readonly spend: SlotSpend;
	readonly id: string;
	readonly slot: number;
}

interface SlotRows {
	readonly refused: Row | undefined;
	readonly collapseTarget: Row | undefined;
	readonly missed: string | undefined;
}

function slotCursor(entry: JobClock | undefined): CursorRead {
	return { ...(entry?.slot === undefined ? {} : { slot: entry.slot }), ...(entry?.fired === undefined ? {} : { fired: entry.fired }) };
}

function slotOwner(job: LoopJob, mine: Mine): SlotSpend["owner"] {
	return mine.kind === "loop" ? mine : { kind: "plain", session: job.sessionId!, epoch: mine.epoch };
}

function decideBeforeQueued(context: SlotContext): TickDecision | undefined {
	const { job, entry, data, mineKind, spend, id, slot } = context;
	if (mineKind === "plain" && data.rows.some((row) => row.kind === "input" && row.collapse_key === plainCollapseKey(job.id) && row.run)) return { do: "pass", job: job.id, why: "running" };
	if (data.rows.some((row) => row.id === id)) return { ...spend, do: "cursor", why: "own-row" };
	if (data.history?.spent.has(id)) return { ...spend, do: "cursor", why: "spent" };
	// The loop asked for no scheduled run before this time (a quiet follow-up): the slot is decided, and nothing runs.
	if (mineKind === "loop" && entry?.quietUntil !== undefined && slot < Date.parse(entry.quietUntil)) return { ...spend, do: "skip", note: `quiet until ${formatLocal(Date.parse(entry.quietUntil))}, asked by the loop: "${entry.quietWhy ?? ""}"` };
	return undefined;
}

function slotRows(context: SlotContext): SlotRows {
	const { job, view, data, id, slot } = context;
	const queued = data.rows.filter((row) => row.kind === "input" && row.collapse_key === plainCollapseKey(job.id));
	const refused = view.kind === "window" ? queued.find((row) => row.id !== id && row.attempts > 0 && row.source.startsWith("cron:")) : undefined;
	const collapseTarget = queued.find((row) => {
		if (row === refused) return false;
		const manual = row.source.startsWith("cron-run:");
		if (!row.run && manual && row.payload?.events?.length) return false;
		if (view.queueOverlaps && context.mineKind === "loop" && row.run) return false;
		return view.kind !== "background" || row.mode !== "attended" || manual;
	});
	const missed = slot < view.startedAt - view.tickMs ? stamp(slot) : undefined;
	return { refused, collapseTarget, missed };
}

function decideMissedSlot(context: SlotContext, rows: SlotRows): TickDecision | undefined {
	const { job, view, mineKind, spend, slot } = context;
	if (!rows.missed) return undefined;
	if (!(view.catchUp && job.catchUp)) return { ...spend, do: "skip", note: `missed ${formatLocal(slot)} while ${view.kind === "background" ? "pi-loops was not running" : "no pi was running"} (catch-up disabled)` };
	return mineKind === "plain" && view.budgetOver ? { do: "pass", job: job.id, why: "budget" } : undefined;
}

function decideCollapseSlot(context: SlotContext, rows: SlotRows): TickDecision | undefined {
	const { job, view, mineKind, spend } = context;
	if (mineKind === "plain" && view.budgetOver) return { do: "pass", job: job.id, why: "budget" };
	if (!rows.collapseTarget) return undefined;
	return { ...spend, do: "collapse", onto: rows.collapseTarget.id, overlap: mineKind === "plain" || !!rows.collapseTarget.run };
}

function decideAfterOwnRow(context: SlotContext, rows: SlotRows): TickDecision | undefined {
	for (const rule of AFTER_OWN_ROW[context.mineKind]) {
		const decision = rule === "missed" ? decideMissedSlot(context, rows) : decideCollapseSlot(context, rows);
		if (decision) return decision;
	}
	return undefined;
}

interface GateSlot {
	readonly decision?: TickDecision;
	readonly events?: string[];
}

// A loop's gate (design 3.3): looked at before the row, at most once a minute. A reading the run
// saw already holds the slot; one that opens it was stored first, and the row names it.
function decideGate(context: SlotContext): GateSlot {
	const { job, view, entry, mineKind, spend } = context;
	// A malformed stored comparison must fail in the run before any command can start.
	if (mineKind !== "loop" || !job.gate || isFileComparison(job)) return {};
	const taken = view.looks?.get(job.id);
	const seen = entry?.gate?.seen?.digest;
	if (!taken) {
		const last = Math.max(entry?.gate?.last ? Date.parse(entry.gate.last.at) : -Infinity, view.lookedAt?.get(job.id) ?? -Infinity);
		if (view.now - last < GATE_LOOK_EVERY_MS) return { decision: { do: "pass", job: job.id, why: "gate-wait" } };
		return { decision: { do: "look", job: job.id, command: job.gate.command, cwd: job.cwd, ...(seen === undefined ? {} : { seen }) } };
	}
	if (gateDecision(seen, taken.look) === "hold") return { decision: { ...spend, do: "gated" } };
	if (!taken.event) return { decision: { do: "pass", job: job.id, why: "gate-unstored" } };
	return { events: [taken.event] };
}

function decideSlotRow(context: SlotContext, rows: SlotRows, events: string[] | undefined): TickDecision {
	const { job, view, data, mineKind, spend, id, slot } = context;
	const pauseEnds = job.stateful || view.kind === "background" ? failurePauseEnds(data.history) : undefined;
	const not_before = pauseEnds === undefined ? undefined : stamp(pauseEnds);
	const base = plainJobRow(job, id, `cron:${job.id}`, rows.missed && mineKind === "plain" ? `\n(catching up a run due ${formatLocal(slot)})` : "", view.self, view.now);
	const row: UnclaimedRow = { ...base, lane: spend.lane, payload: { ...base.payload!, slot: spend.slot, ...(rows.missed && mineKind === "loop" ? { catch_up: true } : {}), ...(events ? { events } : {}) } as UnclaimedRow["payload"], ...(not_before ? { not_before } : {}) };
	return { ...spend, do: "row", row, ...(rows.refused ? { replaces: rows.refused.id } : {}), ...(rows.missed && view.catchUp && job.catchUp ? { missed: rows.missed } : {}) };
}

function decideSlot(job: LoopJob, input: TickInput): TickDecision {
	const { view } = input;
	const setup = decideSlotSetup(job, input);
	if ("do" in setup) return setup;
	let slot: number | undefined;
	try { slot = slotDue(job, setup.entry, setup.data.rows, view.now); }
	catch (error) { return { do: "disable", job: job.id, disabled: { code: "schedule", why: `disabled: ${errorText(error)}`, at: stamp(view.now) } }; }
	if (slot === undefined) return { do: "pass", job: job.id, why: "not-due" };
	const spend: SlotSpend = { job: job.id, lane: setup.lane, slot: stamp(slot), read: slotCursor(setup.entry), at: stamp(view.now), owner: slotOwner(job, setup.mine) };
	const context: SlotContext = { job, view, entry: setup.entry, data: setup.data, mineKind: setup.mine.kind, spend, id: plainRunId(job.id, spend.slot), slot };
	const rows = slotRows(context);
	const existing = decideBeforeQueued(context) ?? decideAfterOwnRow(context, rows);
	if (existing) return existing;
	const gate = decideGate(context);
	if (gate.decision) return gate.decision;
	return decideSlotRow(context, rows, gate.events);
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
/** Apply T2 under the request store's lane lock. */
export function writeSlot(decision: SpendDecision, stores: Pick<TickStores, "requests">): SlotWritten {
	let t2: T2 = "nothing";
	if (decision.do === "row") {
		if (decision.replaces) stores.requests.remove(decision.lane, [decision.replaces]);
		// A manual wait can land between the clock read and this write. Check it again under the lane lock.
		t2 = stores.requests.appendIfAbsent(decision.row, {
			collapse: true,
			done: (row) => !!row.run || !row.source.startsWith("cron-run:") || !!row.payload?.events?.length,
		}) ? "wrote" : "there";
	}
	else if (decision.do === "collapse") t2 = stores.requests.collapse(decision.lane, decision.onto, decision.slot, decision.overlap);
	return { decision, t2, [written]: true };
}
/** Apply T3 after T2. A lost move leaves every T2 row in place. */
export function commitSlot(slot: SlotWritten, stores: Pick<TickStores, "clock" | "heldEpoch">): TickOutcome {
	const { decision, t2 } = slot;
	// The row the slot collapsed onto left before T2: nothing holds the slot, so the cursor stays and the next tick decides it again.
	if (t2 === "missing") return { job: decision.job, slot: decision.slot, t2, t3: "not-written" };
	const owner = decision.owner;
	const holds = owner.kind === "plain" ? () => stores.heldEpoch(owner.session) === owner.epoch : undefined;
	const t3 = stores.clock.advance(cursorMove(decision), holds);
	return { job: decision.job, slot: decision.slot, t2, t3 };
}
export type FollowupT2 = "wrote" | "there" | "added" | "gone" | "missing" | "nothing";
/**
 * A follow-up's two writes: its row (or its note and id on the loop's queued row) under the lane's
 * lock, then the follow-up taken out of `clock.json`. A crash between leaves the follow-up, and the
 * next tick finds its id on a row, or its own row's run in the log, and only takes it (the T2 case).
 */
export function writeFollowup(decision: FollowupDecision, stores: Pick<TickStores, "requests" | "clock">): FollowupT2 {
	if (decision.write === "none") return "nothing";
	const { job, followup } = decision;
	// Checked under the lane's lock: a tick that read before another tick or a closing took the follow-up writes nothing.
	return stores.requests.addFollowup(decision.lane, followup, decision.write === "row" ? { row: decision.row } : { onto: decision.onto }, () => stores.clock.read().jobs[job]?.followup?.id === followup.id);
}
export function commitFollowup(decision: FollowupDecision, t2: FollowupT2, stores: Pick<TickStores, "clock">, now: number): TickOutcome {
	// The row it was to join left before T2: the follow-up stays, and the next tick decides it again. A follow-up that is gone has nothing to take.
	if (t2 === "missing" || t2 === "gone") return { job: decision.job, followup: decision.followup.id, t2, t3: "not-written" };
	return { job: decision.job, followup: decision.followup.id, t2, t3: stores.clock.takeFollowup(decision.job, decision.followup.id, now) };
}
export function applyFollowup(decision: FollowupDecision, stores: Pick<TickStores, "requests" | "clock">, now: number): TickOutcome {
	return commitFollowup(decision, writeFollowup(decision, stores), stores, now);
}
/** Apply each job's T2 and T3 in order. A failed job does not stop the others. */
export function applyTick(decisions: readonly TickDecision[], stores: TickStores, now = Date.now()): TickOutcome[] {
	return decisions.map((decision) => {
		if (decision.do === "pass" || decision.do === "disable" || decision.do === "retire" || decision.do === "look") return { job: decision.job, decided: decision.do };
		try { return decision.do === "followup" ? applyFollowup(decision, stores, now) : commitSlot(writeSlot(decision, stores), stores); }
		catch (error) { return { job: decision.job, failed: errorText(error) }; }
	});
}

export interface TickScope {
	readonly queueOverlaps?: boolean;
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
	/**
	 * Whether the process that claimed a row still runs it. Absent: every claim is live. A loop's row whose
	 * claim is dead is owed again, so a slot that comes due beside it collapses onto it as onto a queued
	 * row, and counts no skipped overlap: main clears a dead run's marker before it decides the tick.
	 */
	claimLive?(row: import("./requests.ts").ClaimedRow): boolean;
	/** How the background looks at a loop's gate. Absent (a window, which runs no loop): a gated loop's slot waits. */
	readonly gate?: GateSources;
}
/** A loop's gate look, its stored reading and its look time: what the tick does between its two passes. */
export interface GateSources {
	/** `lookCommand` in the job's directory: the policy first, 5 s, 4000 characters. */
	look(command: string, cwd: string): Promise<Reading>;
	/** Append the reading to `events.jsonl`; returns the event's id. */
	store(source: `gate:${string}`, raw: string): string;
	/** The look's time and what it read, in `clock.json` (`ClockStore.noteLook`). */
	noted(job: string, last: GateLast): void;
	/** A look whose time `noted` could not write, while its minute lasts: the limit holds without the file. */
	lookedAt?(job: string): number | undefined;
}

/**
 * The background's gate sources, one for the process. A look's time is written to `clock.json`; when
 * that write fails, the time is held here instead, so the job is not looked at again within the
 * minute (design 3.3: never more often than once a minute).
 */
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

/** Read the due lanes, decide each job, then apply its row and cursor writes synchronously. */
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
	const decisions = decideTick({ jobs, clock, view: {
		now, startedAt: scope.startedAt, tickMs: scope.tickMs, catchUp: scope.catchUp,
		queueOverlaps: scope.queueOverlaps, kind: scope.kind, self: scope.self,
		budgetOver: scope.budgetOver, mine, read, ...(looks ? { looks } : {}), ...lookedAtOf(jobs, sources.gate),
	} });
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

/** The looks whose time is held in memory only, for the jobs this tick reads. */
function lookedAtOf(jobs: readonly LoopJob[], gate: GateSources | undefined): Pick<TickView, "lookedAt"> {
	if (!gate?.lookedAt) return {};
	const held = new Map<string, number>();
	for (const job of jobs) {
		const at = gate.lookedAt(job.id);
		if (at !== undefined) held.set(job.id, at);
	}
	return held.size ? { lookedAt: held } : {};
}

/** What a look read, as `clock.json` keeps it. */
function lastOf(at: string, look: Look): GateLast {
	return look.kind === "command" ? { at, digest: look.digest } : look.kind === "failed" ? { at, failed: look.why } : { at, state: look.state };
}

/**
 * The tick's second pass: each gate the first pass asked for is looked at (in parallel, each with its
 * own timeout), its look time written, a reading that opens the wake stored in `events.jsonl`, and
 * then only those jobs are decided again, on what was read. A reading that was not stored leaves the
 * slot due: nothing runs on a reading that is not in the log.
 */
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

/** The writes a tick's decisions produced, told to whoever listens: a row written, a caught-up slot. */
function notifyClockSinks(ticked: { decision: TickDecision; outcome: TickOutcome }[], jobs: Map<string, LoopJob>, scope: TickScope, sinks: TickSinks): void {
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
}

/** What a tick's decisions do to the store: retire, disable, hold — and each failure logged. */
async function applyClockDecisions(ticked: { decision: TickDecision; outcome: TickOutcome }[], jobs: Map<string, LoopJob>, sinks: TickSinks): Promise<void> {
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

/** Apply the tick's non-clock side effects, continuing after each job's failure. */
export async function runClockTick(scope: TickScope, sources: TickSources, sinks: TickSinks, now: number): Promise<void> {
	const first = clockPass(scope, sources, now);
	const second = await gatePass(scope, sources, sinks, first.ticked, now);
	const ticked = [...first.ticked.filter(({ decision }) => decision.do !== "look"), ...second.ticked];
	const jobs = new Map([...first.jobs, ...second.jobs]);
	notifyClockSinks(ticked, jobs, scope, sinks);
	await applyClockDecisions(ticked, jobs, sinks);
}

/** Why a proposed job does not run now, whoever asks: only the person's yes sets it up (design 2.5). */
export function proposedWaits(name: string): string {
	return `is proposed and waits for your yes: /cron enable ${name} asks again`;
}

export type RunNow =
	| { readonly refused: string }
	| { readonly queued: true }
	| {
		readonly row: UnclaimedRow;
		readonly move: CursorMove;
		readonly session: string;
		readonly epoch: number | undefined;
	};

/** Why the job's placement refuses an immediate run here, or undefined when it can run in `where`. */
function placementRefusal(job: LoopJob, where: ReturnType<typeof whereRuns>): string | undefined {
	if (where.kind === "aside") return "belongs to this conversation, but this window shows an older copy of it — /resume this session to run it";
	if (where.kind === "terminal") return `belongs to session ${ownerSession(job)}, which is ${openWhere(where.page ? "page" : "terminal")} — run it there`;
	if (where.kind === "paused") return `is paused: ${where.reason}`;
	if (where.kind !== "here" && where.kind !== "host") return `belongs to session ${ownerSession(job)}, which is not open here — resume it, or /cron add the job again in this chat`;
	return undefined;
}

/** The rows of a plain job's prompt in this conversation: its collapse key, run or queued. */
function plainPromptRow(rows: readonly Row[], jobId: string, run: boolean): boolean {
	return rows.some((row) => row.kind === "input" && row.collapse_key === plainCollapseKey(jobId) && (run ? Boolean(row.run) : !row.run));
}

/** The row and cursor move an immediate run writes: it fires now and reads its scheduled slot. */
function runNowWrite(job: LoopJob, clock: JobClock | undefined, self: Row["created_by"], now: number): { row: UnclaimedRow; move: CursorMove } {
	const at = stamp(now);
	const id = plainRunId(job.id, at);
	const row = plainJobRow(job, id, `cron-run:${job.id}`, "", self, now);
	const move: CursorMove = { job: job.id, read: { ...(clock?.slot === undefined ? {} : { slot: clock.slot }), ...(clock?.fired === undefined ? {} : { fired: clock.fired }) }, fired: at, fires: true, note: null };
	return { row, move };
}

/** Decide a plain job's immediate run without changing its scheduled slot; a closed conversation writes the row for the background. */
export function decideRunNow(job: LoopJob | undefined, clock: JobClock | undefined, rows: readonly Row[], scope: Pick<TickScope, "kind" | "self"> & { readonly view: OwnerView; readonly epoch: number | undefined }, now: number): RunNow {
	if (!job) return { refused: "is no longer in the store" };
	if (plainPromptRow(rows, job.id, true)) return { refused: "is already running" };
	if (job.proposed) return { refused: proposedWaits(job.name ?? job.id) };
	if (!job.enabled) return { refused: "is disabled (/cron enable it first)" };
	const where = whereRuns(job, scope.view);
	const placed = placementRefusal(job, where);
	if (placed !== undefined) return { refused: placed };
	const session = where.kind === "host" ? job.sessionId : scope.view.sessionId;
	if (!session || (where.kind === "here" && scope.epoch === undefined)) return { refused: "has no chat to run in (pi-loops in the background has no session)" };
	if (plainPromptRow(rows, job.id, false)) return { queued: true };
	const { row, move } = runNowWrite(job, clock, scope.self, now);
	return { row, session, epoch: where.kind === "host" ? undefined : scope.epoch, move };
}

/** The cursors of a loops directory (`clock.json`), for a reader that opens no other store. */
export function clockStore(dir: string): ClockStore {
	return new ClockStore({ file: path.join(dir, "clock.json"), lock: path.join(dir, "clock.lock") }, { locked: withFileLockSync, write: writeFileAtomic });
}
