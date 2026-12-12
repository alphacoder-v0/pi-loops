/**
 * The background follows its own copy on disk. `pi update --extensions` and `pi-loops upgrade`
 * replace the package in place and run no pi-loops code, so the process in memory would run the old
 * version until someone restarted it.
 *
 * The old process looks at the directory it was loaded from (`lookAtCopy`) and decides
 * (`decideHandover`). It follows only a copy that an installer put there (`followsCopy`); of a newer
 * version in a checkout it says once that a restart runs it. On "go" it starts that copy as a
 * successor and keeps running. The successor
 * does everything a start does before its claim, and only then asks the old process to make way
 * (`successorStep`), with the request a newer window sends. A successor that cannot start asks
 * nothing, so the old process stays, says why, and tries again later (`RETRY_MS`). One that is
 * stopped for being late and asks all the same is refused (`refusesLeave`). Under `pi-loops
 * start --foreground` the successor only reports that it is ready (`HANDOVER_EXIT`), and the waiting
 * command starts the copy again, so the process stays the service manager's.
 *
 * `pi-loops upgrade` asks for the hand-over at once after its install, and says the result
 * (`afterUpgrade`, `upgradeReport`). A window that runs an older pi-loops than the background says so
 * once (`olderWindowLine`).
 *
 * Everything here is a decision or a line: state goes in and comes out, and nothing is module state.
 * The process that acts on them is src/host.ts, src/cli.ts for the upgrade, src/pi-loops.ts for the window.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { HandoverAnswer, StopReason } from "./host-control-channel.ts";
import { compareVersions } from "./pi-floor.ts";
import { plural } from "./plural.ts";
import { previewRedacted } from "./redact.ts";
import type { HostServiceRecord } from "./host-control.ts";

/** A copy of pi-loops on disk, as one look reads it. */
export interface CopyLook {
	readonly version: string;
	/** Changes when a file of the copy, or the pi beside it, changes: path, size and time of each file, never its content. */
	readonly print: string;
}

/** A package.json larger than this is not one of ours. */
const MANIFEST_MAX_BYTES = 1024 * 1024;

/** The version a package.json states, or undefined: not there, not a regular file, torn, or no version string. */
function manifestVersion(file: string): string | undefined {
	try {
		const st = fs.statSync(file);
		if (!st.isFile() || st.size > MANIFEST_MAX_BYTES) return undefined;
		const version: unknown = JSON.parse(fs.readFileSync(file, "utf8"))?.version;
		return typeof version === "string" && version ? version : undefined;
	} catch {
		return undefined; // not there, or caught in the middle of a write
	}
}

/** The version the copy in `packageDir` states now, or undefined. Reads only its `package.json`. */
export function copyVersion(packageDir: string): string | undefined {
	return manifestVersion(path.join(packageDir, "package.json"));
}

/**
 * One look at the copy in `packageDir`: its version, and a print of `package.json` and every file
 * under `src/` (path, size, modification time) plus the version of the pi in `piDir`. Undefined when
 * there is no `package.json`, it does not parse, it states no version, or `src/` cannot be read.
 * Reads no file's content but the two manifests.
 */
export function lookAtCopy(packageDir: string, piDir?: string): CopyLook | undefined {
	const manifest = path.join(packageDir, "package.json");
	const version = manifestVersion(manifest);
	if (version === undefined) return undefined;
	const lines: string[] = [];
	const note = (rel: string, file: string) => {
		const st = fs.lstatSync(file);
		lines.push(`${rel}\t${st.size}\t${st.mtimeMs}`);
	};
	const walk = (rel: string) => {
		for (const entry of fs.readdirSync(path.join(packageDir, rel), { withFileTypes: true })) {
			const at = `${rel}/${entry.name}`;
			if (entry.isDirectory()) walk(at);
			else note(at, path.join(packageDir, at));
		}
	};
	try {
		note("package.json", manifest);
		walk("src");
	} catch {
		return undefined; // src/ is not there, or a file went away between the listing and the look
	}
	lines.sort();
	lines.push(`pi\t${piDir ? (manifestVersion(path.join(piDir, "package.json")) ?? "") : ""}`);
	return { version, print: createHash("sha256").update(lines.join("\n")).digest("hex") };
}

/**
 * Whether the background starts a newer version of the copy in `packageDir` by itself: only where an
 * installer put the copy, under a `node_modules` directory and with no `.git` entry. `git checkout`
 * of any branch changes a checkout or a git install, and that branch's code would then run
 * unattended, with the person's environment, when nobody started a pi or a pi-loops.
 */
export function followsCopy(packageDir: string): boolean {
	if (!path.resolve(packageDir).split(path.sep).includes("node_modules")) return false;
	try {
		fs.lstatSync(path.join(packageDir, ".git"));
		return false;
	} catch (err: any) {
		return err?.code === "ENOENT"; // no `.git`; when that cannot be told, the copy is not followed
	}
}

/** What the background remembers between looks. Passed in and returned; kept in memory only. */
export interface HandoverState {
	/** The print last seen, and since when it has been the same. */
	readonly seen?: { readonly print: string; readonly since: number };
	/** The last version that was started and did not take over: when, how many times in a row, and why. */
	readonly failed?: { readonly version: string; readonly at: number; readonly times: number; readonly why: string };
	/** An installer asked for this version (`pi-loops upgrade`), and when: the looks after it keep its deadline and skip the wait for quiet files. */
	readonly asked?: { readonly version: string; readonly at: number };
}

export interface HandoverFacts {
	/** The version this process runs. */
	readonly running: string;
	readonly look: CopyLook | undefined;
	/** The copy is one this process follows (`followsCopy`). */
	readonly follows: boolean;
	/** Runs in flight plus conversations of the page in a turn. */
	readonly busy: number;
	readonly now: number;
	/** An installer that has finished asks (`pi-loops upgrade`): no wait for quiet files or for a backoff. Runs in flight are still waited for, 30 minutes at most from the ask. */
	readonly asked?: boolean;
}

export type HandoverAction =
	| { readonly kind: "none" }
	/** A newer version is on disk in a copy that is not followed: a restart runs it, and nothing is started. */
	| { readonly kind: "not-followed"; readonly version: string }
	| { readonly kind: "settling"; readonly version: string }
	| { readonly kind: "retry-later"; readonly version: string; readonly at: number; readonly why: string }
	| { readonly kind: "waiting"; readonly version: string; readonly busy: number; readonly latest: number }
	| { readonly kind: "go"; readonly version: string };

/** How long the copy's print must stay the same before it is started: under one tick, so two ticks. */
export const QUIET_MS = 25_000;
/** How long runs in flight delay a hand-over: from the ask of `pi-loops upgrade`, else from when the copy became quiet. */
export const DEFER_MAX_MS = 30 * 60_000;
/** The wait after the first, the second and every later start of one version that did not take over. */
export const RETRY_MS = [5 * 60_000, 30 * 60_000, 6 * 60 * 60_000] as const;
/** How long a successor has to ask, or to say that it is ready, before the old process stops it. */
export const SUCCESSOR_START_MS = 60_000;
/** How long a successor that was stopped for being late has to end, before the old process ends it with SIGKILL. */
export const SUCCESSOR_KILL_MS = 10_000;
/** EX_TEMPFAIL: "the copy on disk is ready; start it again". */
export const HANDOVER_EXIT = 75;
/** A child of `pi-loops start --foreground` that leaves with `HANDOVER_EXIT` sooner than this is not started again. */
export const FOREGROUND_MIN_MS = 10_000;

/** When a version that did not take over is tried again. */
export function retryAt(failed: NonNullable<HandoverState["failed"]>): number {
	return failed.at + RETRY_MS[Math.min(Math.max(failed.times, 1), RETRY_MS.length) - 1];
}

function handoverSeen(state: HandoverState, print: string, now: number): NonNullable<HandoverState["seen"]> {
	return state.seen?.print === print ? state.seen : { print, since: now };
}

function handoverAsked(facts: HandoverFacts, state: HandoverState, version: string, now: number): HandoverState["asked"] {
	return facts.asked ? { version, at: now } : state.asked?.version === version ? state.asked : undefined;
}

/** The action the folded state comes to: the settling/retry/waiting ladder, else `go`. */
function handoverLadder(facts: HandoverFacts, next: HandoverState, version: string, now: number): HandoverAction {
	const { seen, failed, asked } = next;
	if (!asked && now - seen!.since < QUIET_MS) return { kind: "settling", version };
	if (!asked && failed && now < retryAt(failed)) return { kind: "retry-later", version, at: retryAt(failed), why: failed.why };
	// What is in flight may end first, whoever asked; `pi-loops restart` is the way to cut it.
	const latest = asked ? asked.at + DEFER_MAX_MS : seen!.since + QUIET_MS + DEFER_MAX_MS;
	if (facts.busy > 0 && now < latest) return { kind: "waiting", version, busy: facts.busy, latest };
	return { kind: "go", version };
}

/**
 * Pure. What the background does about the copy it was loaded from, and what it remembers. Only a
 * higher version counts: the same version with other files, a lower one and one that cannot be read
 * are left alone, whoever asks. A higher version in a copy that is not followed is said and never
 * started, whoever asks.
 */
export function decideHandover(state: HandoverState, facts: HandoverFacts): { state: HandoverState; action: HandoverAction } {
	const { look, now } = facts;
	if (!look || compareVersions(look.version, facts.running) <= 0) return { state: state.failed ? { failed: state.failed } : {}, action: { kind: "none" } };
	const version = look.version;
	if (!facts.follows) return { state: {}, action: { kind: "not-followed", version } };
	const seen = handoverSeen(state, look.print, now);
	const failed = state.failed?.version === version ? state.failed : undefined;
	const asked = handoverAsked(facts, state, version, now);
	const next: HandoverState = { seen, ...(failed ? { failed } : {}), ...(asked ? { asked } : {}) };
	return { state: next, action: handoverLadder(facts, next, version, now) };
}

/** Pure. What the `handover` op answers for a look's action, when that action did not start a copy already under way. */
export function handoverAnswer(action: HandoverAction): Exclude<HandoverAnswer, "under way"> {
	return action.kind === "go" ? "go" : action.kind === "waiting" ? "waiting" : "none";
}

/** Pure. The state after `version` was started and did not take over; a failure of another version starts the count again. */
export function handoverFailed(state: HandoverState, version: string, why: string, now: number): HandoverState {
	const times = (state.failed?.version === version ? state.failed.times : 0) + 1;
	// The ask was answered by this start; the next try waits for the backoff.
	return { ...(state.seen ? { seen: state.seen } : {}), failed: { version, at: now, times, why } };
}

/** Why a row or an answer waits in the old process while a newer copy takes over from it (`holdsRuns`). */
export const HANDOVER_WHY = "pi-loops in the background is handing over to a newer version, which runs this";

/**
 * Pure. Whether the old process starts no run of a loop, a check, a plain job or an answer. A run
 * that starts while a newer copy takes over is cut when the old process leaves, and the newer one
 * runs it a second time. So none starts from the start of that copy (`successor`) until the copy has
 * ended without taking over, and none while the old process leaves for a copy that said it is ready
 * (`leavingForIt`: under `pi-loops start --foreground` the copy has ended by then). A run in flight
 * goes on. The rows wait as they do in the upgrade's pause (src/run-list.ts): none fails, and no
 * attempt is counted.
 */
export function holdsRuns(input: { readonly successor: boolean; readonly leavingForIt: boolean }): boolean {
	return input.successor || input.leavingForIt;
}

/** `PI_LOOPS_SUCCEEDS` as a pid, or undefined for anything that is not one written in decimal digits. */
export function succeedsPid(value: string | undefined): number | undefined {
	return value !== undefined && /^[1-9]\d*$/.test(value) ? Number(value) : undefined;
}

/**
 * Pure. What a start does about its claim. `claimed`: it holds the record, and goes on as every
 * start does. `leave`: another process holds it and this one was not started to replace it, or that
 * process is not older. `ready`: the process it replaces runs under `pi-loops start --foreground`
 * and is its parent, so it leaves with `HANDOVER_EXIT` and that command starts this copy. `take`:
 * it asks that process to make way, waits, and claims again.
 */
export function successorStep(input: {
	/** `PI_LOOPS_SUCCEEDS`: the pid this process was started to replace. */
	readonly succeeds: number | undefined;
	/** The live process that holds the record, when the claim was refused. */
	readonly other: { readonly pid: number; readonly version: string; readonly managed: HostServiceRecord["managed"] } | undefined;
	readonly mine: string;
	/** `process.ppid`. */
	readonly parent: number;
}): "claimed" | "leave" | "ready" | "take" {
	const { other } = input;
	if (!other) return "claimed";
	if (input.succeeds === undefined || other.pid !== input.succeeds || compareVersions(other.version, input.mine) >= 0) return "leave";
	return other.managed === "foreground" && input.parent === other.pid ? "ready" : "take";
}

/**
 * Pure. Whether the old process stops the copy it started, when that copy's time to get ready
 * (`SUCCESSOR_START_MS`) is over. Not one that has ended. And not once the old process is leaving:
 * the copy is then the one that asked it to, or it finds the record free, and it may wait longer
 * than this for a turn in the page to finish. Stopping it there would leave no background at all.
 */
export function stopsLateSuccessor(input: { readonly leaving: boolean; readonly ended: boolean }): boolean {
	return !input.leaving && !input.ended;
}

/**
 * Pure. Whether the old process refuses a request to leave. It refuses a request to make way while
 * the copy it started is being stopped for being late (`successorTimedOut`): that copy sent the
 * request just before the stop reached it, and it ends. Nothing would run once the old process has
 * left. A person's stop or restart is never refused.
 */
export function refusesLeave(input: { readonly reason: StopReason; readonly successorTimedOut: boolean }): boolean {
	return input.reason === "upgrade" && input.successorTimedOut;
}

/** Pure. Whether `pi-loops start --foreground` starts its child again: it left with `HANDOVER_EXIT`, and not at once. */
export function foregroundRestarts(code: number | null, livedMs: number): boolean {
	return code === HANDOVER_EXIT && livedMs >= FOREGROUND_MIN_MS;
}

/** A local time of day, `HH:MM`: every time these lines name is less than a day away. */
export function clockTime(ms: number): string {
	const d = new Date(ms);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** "the run or turn in flight ends", "the 3 runs and turns in flight end". */
function inFlightEnds(busy: number): string {
	return busy === 1 ? "the run or turn in flight ends" : `the ${busy} runs and turns in flight end`;
}

/** What the old process writes in `host.log` for an action, or nothing; `at` puts a time in words. */
export function handoverLine(action: HandoverAction, running: string, pid: number, at: (ms: number) => string = clockTime): string | undefined {
	if (action.kind === "not-followed") return `pi-loops ${action.version} is on disk, but this process (${running}) starts a newer copy by itself only from an install under node_modules, and its copy is a checkout or a git install; pi-loops restart runs ${action.version}`;
	if (action.kind === "settling") return `pi-loops ${action.version} is being installed over this copy (${running}); waiting until its files stop changing`;
	if (action.kind === "waiting") return `pi-loops ${action.version} is installed; this process (${running}) hands over when ${inFlightEnds(action.busy)}, at ${at(action.latest)} at the latest`;
	if (action.kind === "go") return `pi-loops ${action.version} is installed; starting it to take over from this process (${running}, pid ${pid})`;
	return undefined;
}

/**
 * What `pi-loops status` and the Background view say of a hand-over that waits or failed, or nothing.
 * `failed`: the newer version was started and did not take over; the line then goes after a `!`, and
 * `why` is the reason alone, which `pi-loops upgrade` says in its own words.
 */
export function handoverStatus(action: HandoverAction, running: string, at: (ms: number) => string = clockTime): { line: string; failed?: true; why?: string } | undefined {
	if (action.kind === "waiting") return { line: `pi-loops ${action.version} is installed; taking over when ${inFlightEnds(action.busy)}, at ${at(action.latest)} at the latest` };
	if (action.kind === "retry-later") return { line: `pi-loops ${action.version} is installed but did not start (${action.why}); ${running} keeps running; next try ${at(action.at)}`, failed: true, why: action.why };
	return undefined;
}

/** How long the reason of a failed start may be, in characters. */
const WHY_MAX = 200;

/**
 * Pure. Why a successor did not take over, for the lines that say it. When it left with an error,
 * that is its own last error line in `added`, the text `host.log` gained while it ran: the line
 * src/host-entry.mjs writes before exit 78 (`pi-loops: …`), or its uncaught error. Redacted and cut.
 * Otherwise how it ended.
 */
export function successorWhy(end: { readonly code: number | null; readonly signal: string | null; readonly timedOut?: boolean }, added: string): string {
	if (end.timedOut) return `not ready within ${SUCCESSOR_START_MS / 1000} s`;
	if (end.code === 0) return "it left without taking over";
	const said = added
		.split("\n")
		.map((l) => /^(?:pi-loops|\S+ uncaught): (.*\S)/.exec(l)?.[1])
		.filter((l): l is string => !!l)
		.pop();
	if (said) return previewRedacted(said, WHY_MAX);
	return end.signal ? `signal ${end.signal}` : `exit ${end.code ?? "?"}`;
}

/** The old process, in `host.log` and to every window: the newer version did not start, this one stays, and when it tries again. */
export function failedLine(version: string, running: string, why: string, next: string): string {
	return `pi-loops ${version} is installed but did not start (${why}); pi-loops ${running} keeps running in the background and tries it again at ${next}. See host.log; \`pi-loops upgrade\` tries it again at once`;
}

/** The old process, when the copy it stopped for being late has not ended after `SUCCESSOR_KILL_MS`. */
export function endingLine(pid: number): string {
	return `the newer copy (pid ${pid}) did not end within ${SUCCESSOR_KILL_MS / 1000} s of being stopped; ending it with SIGKILL`;
}

/** The old process, when it refuses a request to make way (`refusesLeave`). */
export function stayingLine(pid: number): string {
	return `asked to make way while the newer copy (pid ${pid}) is being stopped for not being ready in time; staying, so that pi-loops keeps running in the background`;
}

/** The old process under `pi-loops start --foreground`, when its successor said it is ready. */
export function leavingForLine(version: string): string {
	return `pi-loops ${version} is ready; leaving so that pi-loops start --foreground starts it`;
}

/** The successor, before it asks. */
export function askingLine(old: { readonly pid: number; readonly version: string }, mine: string): string {
	return `asking pi-loops ${old.version} (pid ${old.pid}) to make way for ${mine}`;
}

/** The successor of a process that `pi-loops start --foreground` runs, before it leaves with `HANDOVER_EXIT`. */
export function readyLine(old: { readonly pid: number }, mine: string): string {
	return `pi-loops ${mine} is ready to replace pid ${old.pid}, which pi-loops start --foreground runs; it starts this version`;
}

/** The successor, when the old process is still there after the wait. */
export function notLeftLine(old: { readonly pid: number; readonly version: string }): string {
	return `pi-loops ${old.version} (pid ${old.pid}) has not left; leaving it in place`;
}

/** The successor, after its claim. */
export function tookOverLine(old: { readonly pid: number; readonly version: string }): string {
	return `took over from pi-loops ${old.version} (pid ${old.pid})`;
}

/**
 * The new background, once, to every window, also one whose code is older than this change. It says
 * what runs in the background and nothing of the window's own version. `ran` is the version it
 * replaced, when it knows it.
 */
export function handedLine(mine: string, ran?: string): string {
	return `pi-loops in the background now runs ${mine}${ran ? ` (it ran ${ran})` : ""}: the installed copy changed`;
}


/** What `pi-loops upgrade` found after `pi install` exited 0, or after it asked again with nothing to install. `old` is the version that ran in the background. */
export type UpgradeOutcome =
	/** The copy on disk is not higher than the one this command runs: `found` is what it says, when it can be read. */
	| { readonly kind: "unchanged"; readonly packageDir: string; readonly found?: string }
	| { readonly kind: "not-running"; readonly version: string }
	| { readonly kind: "handed-over"; readonly version: string; readonly pid: number }
	/** The new version was started, did not take over, and the old one keeps running. */
	| { readonly kind: "did-not-start"; readonly version: string; readonly old: string; readonly why: string }
	/** A background from before the hand-over made way, and the new version did not start after it. */
	| { readonly kind: "made-way"; readonly version: string; readonly old: string; readonly why: string }
	/** The background did not start the new version: it is leaving, it was loaded from another copy, or it does not follow its copy (`followsCopy`). */
	| { readonly kind: "declined"; readonly version: string; readonly old: string; readonly pid: number }
	/** The background waits for its runs in flight, then hands over by itself. */
	| { readonly kind: "waiting"; readonly version: string; readonly old: string; readonly pid: number }
	/** No answer, or no result within the wait. */
	| { readonly kind: "not-yet"; readonly version: string; readonly pid: number };

/** What `afterUpgrade` does to the world, passed in so that a test drives it without a process. */
export interface UpgradeWorld {
	/** The version the copy on disk must be higher than: the one this command runs, from before the install. With nothing to install (`handoverOwed`), the one the background runs. */
	readonly running: string;
	readonly packageDir: string;
	/** The version the copy in `packageDir` states now. */
	copy(): string | undefined;
	/** The live background's record, or undefined. */
	record(): { readonly pid: number; readonly version: string } | undefined;
	/** The `handover` op. `unknown op`: a background from before it. undefined: no answer, or another error. */
	ask(): Promise<HandoverAnswer | "unknown op" | undefined>;
	/** The reason of a failed hand-over that the background's status shows, or undefined. */
	failure(): Promise<string | undefined>;
	/**
	 * A background from before the hand-over: ask it to make way and start `version`, as a newer window
	 * does. `declined`: nothing was asked; `stayed`: it did not leave in time.
	 */
	replaceOlder(version: string): Promise<{ readonly kind: "declined" | "stayed" } | { readonly kind: "up"; readonly pid: number } | { readonly kind: "failed"; readonly why: string }>;
	/** A line said at once, before the result. */
	say(line: string): void;
	/** A line said once when the result has not come after `UPGRADE_SLOW_MS`. */
	slow(line: string): void;
	now(): number;
	sleep(ms: number): Promise<void>;
}

export const UPGRADE_POLL_MS = 250;
export const UPGRADE_SLOW_MS = 2_000;

/**
 * What `pi-loops upgrade` says while the background's answer is "go" and no result has come: the new
 * copy is starting, which is most of the wait. The old process waits for a turn in the page only
 * after that copy has asked it to make way.
 */
function startWaitLine(version: string): string {
	return `waiting for pi-loops ${version} to start in the background…`;
}

/** The first line of a background from before the hand-over, before it is asked to make way. */
export function olderBackgroundLine(old: { readonly pid: number; readonly version: string }, version: string): string {
	return `pi-loops in the background (${old.version}, pid ${old.pid}) cannot restart itself; asking it to make way for ${version}`;
}

/** A background from before the hand-over cannot restart itself: it is asked to make way instead. */
async function replaceOlderOutcome(w: UpgradeWorld, old: { readonly pid: number; readonly version: string }, version: string): Promise<UpgradeOutcome> {
	w.say(olderBackgroundLine(old, version));
	const r = await w.replaceOlder(version);
	if (r.kind === "up") return { kind: "handed-over", version, pid: r.pid };
	if (r.kind === "failed") return { kind: "made-way", version, old: old.version, why: r.why };
	if (r.kind === "declined") return { kind: "declined", version, old: old.version, pid: old.pid };
	return { kind: "not-yet", version, pid: old.pid };
}

/** One look at the record during the wait: the outcome it settles, or undefined to wait on. */
async function pollOnce(w: UpgradeWorld, old: { readonly pid: number; readonly version: string }, version: string, answer: string, first: boolean): Promise<UpgradeOutcome | undefined> {
	const rec = w.record();
	if (rec && rec.pid !== old.pid && compareVersions(rec.version, version) >= 0) return { kind: "handed-over", version, pid: rec.pid };
	if (rec?.pid === old.pid) {
		const why = await w.failure();
		if (why !== undefined) return { kind: "did-not-start", version, old: old.version, why };
		// It started nothing and is not leaving: no result is coming.
		if (answer === "none" && first) return { kind: "declined", version, old: old.version, pid: old.pid };
	}
	return undefined;
}

/** The wait for the new copy's record once the background said go, up to `waitMs`. */
async function pollHandover(w: UpgradeWorld, old: { readonly pid: number; readonly version: string }, version: string, answer: string, waitMs: number): Promise<UpgradeOutcome> {
	const began = w.now();
	let told = false;
	for (let first = true; first || w.now() - began < waitMs; first = false) {
		const settled = await pollOnce(w, old, version, answer, first);
		if (settled) return settled;
		if (!told && w.now() - began >= UPGRADE_SLOW_MS) {
			told = true;
			w.slow(startWaitLine(version));
		}
		await w.sleep(UPGRADE_POLL_MS);
	}
	return { kind: "not-yet", version, pid: old.pid };
}

/**
 * After `pi install` exited 0, and with nothing to install when the background is behind the copy
 * on disk (`handoverOwed`): the result is read from the copy on disk, not from pi's exit status.
 * A background of this version or later is asked to hand over now, and the result is waited for, up
 * to `waitMs`: a live record of another pid at the new version is success, a failure its status shows
 * is failure. A background with runs in flight answers that it waits for them (`waiting`), and that is
 * the result. Once it hands over, the old process waits for a turn in the page. One from before the
 * hand-over is asked to make way through `replaceOlder`. No background: none is started.
 */
export async function afterUpgrade(w: UpgradeWorld, waitMs: number): Promise<UpgradeOutcome> {
	const version = w.copy();
	if (version === undefined || compareVersions(version, w.running) <= 0) return { kind: "unchanged", packageDir: w.packageDir, ...(version === undefined ? {} : { found: version }) };
	const old = w.record();
	if (!old) return { kind: "not-running", version };
	if (compareVersions(old.version, version) >= 0) return { kind: "handed-over", version, pid: old.pid };
	const answer = await w.ask();
	if (answer === "unknown op") return replaceOlderOutcome(w, old, version);
	if (answer === undefined) return { kind: "not-yet", version, pid: old.pid };
	if (answer === "waiting") return { kind: "waiting", version, old: old.version, pid: old.pid };
	return pollHandover(w, old, version, answer, waitMs);
}

/**
 * Pure. Whether `pi-loops upgrade`, with no newer release to install, still asks the background to
 * hand over: a live background states a lower version than the copy on disk. It started that copy
 * and the copy did not take over, so it waits for its next try (`RETRY_MS`), or `pi update
 * --extensions` put the copy there and it has not looked yet.
 */
export function handoverOwed(input: { readonly copy: string | undefined; readonly background: string | undefined }): boolean {
	return input.copy !== undefined && input.background !== undefined && compareVersions(input.background, input.copy) < 0;
}

/** The report line or lines of one upgrade outcome, `upgraded` first for the kinds the install completes. */
function outcomeLines(o: Exclude<UpgradeOutcome, { kind: "unchanged" }>, log: string, upgraded: string[], itDidNot: string): string[] {
	if (o.kind === "handed-over") return [...upgraded, `pi-loops in the background restarted as ${o.version} (pid ${o.pid})`];
	if (o.kind === "not-running") return [...upgraded, `pi-loops is not running in the background; it runs ${o.version} when it starts again`];
	if (o.kind === "did-not-start") return [`${itDidNot} start in the background (${o.why}); pi-loops ${o.old} keeps running there. See ${log}`];
	if (o.kind === "made-way") return [`${itDidNot} start in the background (${o.why}) after pi-loops ${o.old} made way for it. See ${log}; pi-loops start tries again`];
	if (o.kind === "waiting") return [...upgraded, `pi-loops in the background (pid ${o.pid}) runs ${o.old} until its runs and page turns in flight end, ${DEFER_MAX_MS / 60_000} min at the latest, then restarts as ${o.version} by itself; pi-loops status says what it waits for, and pi-loops restart restarts it now and cuts them`];
	if (o.kind === "declined") return [...upgraded, `pi-loops in the background (pid ${o.pid}) still runs ${o.old} and did not start ${o.version}; see ${log}, or run pi-loops restart`];
	return [...upgraded, `pi-loops in the background (pid ${o.pid}) has not restarted yet; see ${log}`];
}

/**
 * What `pi-loops upgrade` prints for an outcome, and its exit status. `log` is the path of
 * `host.log`; `windows` is how many pi windows are open, which keep the pi-loops they loaded.
 * `installed` is false when this run installed nothing (`handoverOwed`): no line then says that it
 * upgraded, and nothing is said of the windows, which may have been opened since the install.
 */
export function upgradeReport(o: UpgradeOutcome, log: string, windows: number, installed = true): { code: 0 | 1; lines: string[] } {
	if (o.kind === "unchanged") return { code: 1, lines: [o.found === undefined ? `pi install finished, but the package.json in ${o.packageDir} cannot be read: see pi's output above` : `pi install finished, but ${o.packageDir} still says ${o.found}: nothing was upgraded`] };
	const upgraded = installed ? [`upgraded to ${o.version}`] : [];
	const itDidNot = installed ? `upgraded to ${o.version}, but it did not` : `pi-loops ${o.version} did not`;
	const lines = outcomeLines(o, log, upgraded, itDidNot);
	if (installed && windows > 0) lines.push(`${plural(windows, "open pi window")} still ${windows === 1 ? "runs the pi-loops it" : "run the pi-loops they"} loaded; restart ${windows === 1 ? "it" : "them"} to load ${o.version}`);
	return { code: o.kind === "handed-over" || o.kind === "not-running" || o.kind === "waiting" ? 0 : 1, lines };
}


/**
 * Pure. What a window says, once per version of the background, when the background runs a higher
 * version than the window. It says what runs where, and how to load the newer one only when the
 * window's own copy on disk (`onDisk`) has it, since a window loaded from another copy loads that
 * copy again. Nothing about what pi does with extensions short of a restart.
 */
export function olderWindowLine(input: { readonly background: string | undefined; readonly mine: string; readonly onDisk: string | undefined }): string | undefined {
	const { background, mine, onDisk } = input;
	if (background === undefined || compareVersions(background, mine) <= 0) return undefined;
	if (onDisk !== undefined && compareVersions(onDisk, mine) > 0) return `[pi-loops] pi-loops in the background runs ${background}, and this window still runs ${mine}: restart this pi to load ${onDisk}`;
	return `[pi-loops] pi-loops in the background runs ${background}, and this window runs ${mine}`;
}
