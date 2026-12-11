/**
 * The upgrade's pause. The first start of this version in a loops directory an older pi-loops worked
 * in converts it and writes `upgrade-hold.json` before the version 3 `jobs.json` (src/convert-v2.ts).
 * While the file is there, nothing automated runs: no loop, plain job, rule check, push check or
 * answer; a person's own messages do. Each job and rule keeps the on or off it had: archives, a
 * downgrade and the lists see them as they were.
 *
 * The pause ends by itself (owner decision of 2026-11-29, which reverses the one of 2026-11-26): the
 * file is removed once no older pi-loops runs here. The start that converted, a command a person runs
 * (`pi-loops status`, `pi-loops resume`, the page's Resume pi-loops, ...) and the start of a window
 * end it on one clear look (`holdSaid`, `resumeUpgrade`). A tick of a window or of the background ends
 * it only on the second clear look in a row (`watchHold`): a laptop that just woke can show a 0.22
 * heartbeat as stale for a moment, and a tick runs in that moment on every wake.
 *
 * An older pi-loops that runs here. pi-loops 0.22: its `presence/` entry names a live pid on this
 * machine and has no `leases` field, and it is fresh or that process is the pi that wrote it (`olderStillRunning`);
 * a window of 0.22 checks its project's rules itself, so this
 * version's checks beside it would run each rule twice. An older pi-loops in the background:
 * `host-service.json` names a live process of a lower version; 0.24.2 in the background checks every
 * rule that is on until the first window of this version replaces it.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { psName, readHostService } from "./host-control.ts";
import { procStart, procStartedAt, systemProbe, writerAlive } from "./lease.ts";
import { pidAlive, writeFileAtomic } from "./lock.ts";
import { compareVersions } from "./pi-floor.ts";
import { stamp } from "./schedule.ts";
import { PI_LOOPS_VERSION } from "./version.ts";

export const HOLD_FILE = "upgrade-hold.json";
/** pi-loops 0.22 prunes a presence entry whose heartbeat is further than this from now (v0.22.8 src/presence.ts). */
const PRESENCE_STALE_MS = 90_000;
/** An entry 0.22.8 writes is under 200 bytes: a bigger file, or one that is not a regular file, is not read. */
const PRESENCE_MAX_BYTES = 16 * 1024;

/** The first sentence of the line every surface shows while the upgrade's pause holds; people and scripts match it. */
export const HOLD_FIRST = "pi-loops is paused after the upgrade, so that a pi that still runs an older pi-loops does not run your loops and rules a second time.";
/** How the pause ends, the end of each line that says it. */
const ENDS_BY_ITSELF = "The pause ends by itself once no older pi-loops is seen here.";
/** What every surface logs or shows when the pause ends. */
export const HOLD_ENDED = "the pause after the upgrade ended: no older pi-loops runs here; loops, plain jobs and rules run again";

/** The line every surface shows while the upgrade's pause holds, with the pids of the older pi-loops it sees. */
export function holdLine(pids: readonly number[]): string {
	if (!pids.length) return `${HOLD_FIRST} None is seen here now, so the pause ends by itself within about a minute.`;
	const line = olderRunningLine(pids);
	return `${HOLD_FIRST} ${line[0]!.toUpperCase()}${line.slice(1)}`;
}

/** Whether the upgrade's pause holds in `dir`. Only a regular file counts: a read of anything else could wait for ever. */
export function upgradeHeld(dir: string): boolean {
	try { return fs.lstatSync(path.join(dir, HOLD_FILE)).isFile(); }
	catch { return false; /* no file: nothing holds */ }
}

/**
 * What a pi with no UI (`pi -p`, `--mode json`) says of the pause: the line once on stderr, so that
 * stdout stays the answer. It can be the first process after an upgrade, and so the one that paused.
 * As every start, it first ends a pause that nothing holds (`holdSaid`).
 */
export function holdLineForNoUi(dir: string, hasUI: boolean): string | undefined {
	if (hasUI) return undefined;
	const line = holdSaid(dir);
	return line === undefined ? undefined : `[pi-loops] ${line}\n`;
}

/** Writes the pause. The conversion calls it before its commit point, so a start that stops between the two holds anyway. */
export function holdUpgrade(dir: string, now = Date.now()): void {
	writeFileAtomic(path.join(dir, HOLD_FILE), `${JSON.stringify({ at: stamp(now) })}\n`);
}

export type Resumed = { readonly resumed: true; readonly held: boolean } | { readonly resumed: false; readonly olderPids: readonly number[] };

/** Ends the pause, unless an older pi-loops still runs here: one look. Idempotent: with no pause it says so and changes nothing. */
export function resumeUpgrade(dir: string, now = Date.now(), alive: (pid: number) => boolean = pidAlive): Resumed {
	if (!upgradeHeld(dir)) return { resumed: true, held: false };
	const pids = olderPids(dir, now, alive);
	if (pids.length) return { resumed: false, olderPids: pids };
	endHold(dir);
	return { resumed: true, held: true };
}

/**
 * What a surface that a person reads says of the pause now. It first ends a pause that nothing holds
 * (one look, as `resumeUpgrade`), so a person is never told of a pause that has no reason.
 * undefined: not paused (any more).
 */
export function holdSaid(dir: string, now = Date.now(), alive: (pid: number) => boolean = pidAlive): string | undefined {
	const r = resumeUpgrade(dir, now, alive);
	return r.resumed ? undefined : holdLine(r.olderPids);
}

/** The pids of an older pi-loops that runs in `dir` now, by both checks, sorted. Reads only. */
export function olderPids(dir: string, now = Date.now(), alive: (pid: number) => boolean = pidAlive): number[] {
	const background = olderBackground(dir, alive);
	return [...new Set([...olderStillRunning(dir, now, alive), ...(background === undefined ? [] : [background])])].sort((a, b) => a - b);
}

function endHold(dir: string): void {
	fs.rmSync(path.join(dir, HOLD_FILE), { force: true });
}

/** What a ticking process remembers between its looks at the pause. In memory only: a new process starts from `{}`. */
export interface HoldWatch {
	/** The pause was there at the last look. */
	readonly held?: true;
	/** When the first of the clear looks in a row was. */
	readonly clearAt?: number;
	/** The line this process last said of the pause, so a line is said once for each set of pids. */
	readonly said?: string;
}
export interface HoldStep {
	readonly watch: HoldWatch;
	/** A line to log, when there is a new one. */
	readonly say?: string;
	/** The pause was there at the last look and is gone now, ended by this look or by another process. */
	readonly ended: boolean;
}

/**
 * One tick's look at the pause (a rider of the background and of a window). It ends the pause only on
 * the second clear look in a row, at least `gapMs` after the first, so that a 0.22 heartbeat that is
 * stale only because the machine just woke does not end it. A look that sees an older pi-loops starts
 * the count again.
 */
export function watchHold(dir: string, last: HoldWatch, now: number, gapMs: number, alive: (pid: number) => boolean = pidAlive): HoldStep {
	if (!upgradeHeld(dir)) return last.held ? { watch: {}, say: HOLD_ENDED, ended: true } : { watch: {}, ended: false };
	const pids = olderPids(dir, now, alive);
	if (pids.length) {
		const line = holdLine(pids);
		return { watch: { held: true, said: line }, ...(line === last.said ? {} : { say: line }), ended: false };
	}
	if (last.held && last.clearAt !== undefined && now - last.clearAt >= gapMs) {
		endHold(dir);
		return { watch: {}, say: HOLD_ENDED, ended: true };
	}
	return { watch: { held: true, clearAt: last.clearAt ?? now, ...(last.said === undefined ? {} : { said: last.said }) }, ended: false };
}

/** How early a tick may fire and still count as a tick after the last look: timers are not exact. */
const TICK_SLACK_MS = 1_000;

/** The least time between the two clear looks of a ticking process: one tick, less a little slack for timer jitter. */
export function holdGapMs(tickMs: number): number {
	return tickMs - Math.min(TICK_SLACK_MS, tickMs / 10);
}

/** The `hold` rider of a ticking process (the background, a window), with what it remembers between ticks. */
export interface HoldRider {
	/** One tick's look at the pause (`watchHold`, one tick apart at least). */
	tick(now: number, tickMs: number): void;
	/** This process showed a person the pause: when the pause ends, whichever process ends it, tell them once. */
	shown(): void;
	/** This process told the person that the pause ended (a resume): the tick does not tell them again. */
	told(): void;
}

/**
 * The `hold` rider. Each line a look says goes to `out.log`; `out.ended`, when given, gets the line
 * that tells a person the pause ended, once, and only after `shown`. State in memory only.
 */
export function holdRider(dir: string, out: { log(line: string): void; ended?(line: string): void }, alive: (pid: number) => boolean = pidAlive): HoldRider {
	let watch: HoldWatch = {};
	let shown = false;
	return {
		tick(now, tickMs) {
			const step = watchHold(dir, watch, now, holdGapMs(tickMs), alive);
			watch = step.watch;
			if (step.say) out.log(step.say);
			if (step.ended && shown) {
				shown = false;
				out.ended?.(`[pi-loops] ${HOLD_ENDED}`);
			}
		},
		shown() { shown = true; },
		told() { shown = false; },
	};
}

/** What `resume` says when it refuses. */
export function olderRunningLine(pids: readonly number[]): string {
	return `an older pi-loops still runs here (pid ${pids.join(", ")}): close that pi, or end it (kill ${pids.join(" ")}). ${ENDS_BY_ITSELF}`;
}

/** The pid of an older pi-loops in the background of `dir`, by `host-service.json`: a live process, the one the record names (its start time), of a lower version. */
export function olderBackground(dir: string, alive: (pid: number) => boolean = pidAlive, startTime: (pid: number) => string | undefined = procStart): number | undefined {
	const rec = readHostService(dir);
	if (!rec || !Number.isInteger(rec.pid) || rec.pid <= 0 || typeof rec.version !== "string") return undefined;
	if (compareVersions(rec.version, PI_LOOPS_VERSION) >= 0) return undefined;
	// A recycled pid is not that process: the record's start time must match when it has one, and a
	// record from before this boot names another process (`writerAlive`, as `hostServiceAlive` asks it).
	return writerAlive(rec.pid, rec.procStart, rec.startedAt, { ...systemProbe, alive, startTime }) ? rec.pid : undefined;
}

/**
 * Whether the process `pid` is a pi, by the name pi gives its process (`process.title`); undefined
 * when that cannot be read. With no `/proc` (macOS), `ps` is asked for the name alone: a word of the
 * command line would also be the `pi` of `ssh pi`.
 */
function runsPi(pid: number): boolean | undefined {
	try {
		return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").includes("pi");
	} catch {
		/* no /proc: ask ps */
	}
	const name = psName(pid);
	return name === undefined ? undefined : name === "pi";
}

/**
 * The pids of pi-loops 0.22 that run in `dir` now, on this machine, by the presence entries 0.22.8
 * writes every 30 s. The pi that wrote an entry counts however old its heartbeat is: one that is
 * stopped (Ctrl-Z), or whose event loop is held up, writes none, and checks its rules again when it
 * goes on. It is that pi when the process is a pi and started before the heartbeat. A process that
 * started after it got the number later: an entry stays when its window ends without its cleanup,
 * and the next process with that pid can be a pi too, the person's new window. A start time that
 * cannot be read leaves the heartbeat's age to decide.
 */
export function olderStillRunning(dir: string, now: number, alive: (pid: number) => boolean = pidAlive, isPi: (pid: number) => boolean | undefined = runsPi, startedAt: (pid: number) => number | undefined = procStartedAt): number[] {
	const root = path.join(dir, "presence");
	let names: string[];
	try { names = fs.readdirSync(root); }
	catch { return []; /* no presence directory: no 0.22 runs here */ }
	const pids = new Set<number>();
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		const e = readPresenceEntry(path.join(root, name));
		if (e === undefined) continue;
		const pid = e.pid as number;
		if (countsAsRunning(e, pid, now, alive, isPi, startedAt)) pids.add(pid);
	}
	return [...pids].sort((a, b) => a - b);
}

/** The entry one presence file holds, or undefined when it is unreadable, torn, or not this machine's 0.22 shape. */
function readPresenceEntry(file: string): Record<string, unknown> | undefined {
	let raw: unknown;
	try {
		const st = fs.lstatSync(file);
		if (!st.isFile() || st.size > PRESENCE_MAX_BYTES) return undefined;
		raw = JSON.parse(fs.readFileSync(file, "utf8"));
	} catch { return undefined; /* gone since the listing, or torn mid-write */ }
	if (!raw || typeof raw !== "object") return undefined;
	const e = raw as Record<string, unknown>;
	if (e.leases !== undefined || !Number.isInteger(e.pid) || (e.pid as number) <= 0 || e.host !== os.hostname() || typeof e.heartbeatAt !== "string") return undefined;
	return e;
}

/**
 * Whether the pi that wrote entry `e` counts as running: its heartbeat fresh, or (one stopped or
 * held up writes none) the process is a pi that started before the heartbeat.
 */
function countsAsRunning(e: Record<string, unknown>, pid: number, now: number, alive: (pid: number) => boolean, isPi: (pid: number) => boolean | undefined, startedAt: (pid: number) => number | undefined): boolean {
	if (!alive(pid)) return false;
	const beat = Date.parse(e.heartbeatAt as string);
	if (Math.abs(now - beat) <= PRESENCE_STALE_MS) return true;
	if (!isPi(pid)) return false;
	const started = startedAt(pid);
	return started !== undefined && started < beat;
}
