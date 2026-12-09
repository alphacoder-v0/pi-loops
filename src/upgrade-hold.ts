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
const PRESENCE_STALE_MS = 90_000;
const PRESENCE_MAX_BYTES = 16 * 1024;

export const HOLD_FIRST = "pi-loops is paused after the upgrade, so that a pi that still runs an older pi-loops does not run your loops and rules a second time.";
const ENDS_BY_ITSELF = "The pause ends by itself once no older pi-loops is seen here.";
export const HOLD_ENDED = "the pause after the upgrade ended: no older pi-loops runs here; loops, plain jobs and rules run again";

export function holdLine(pids: readonly number[]): string {
	if (!pids.length) return `${HOLD_FIRST} None is seen here now, so the pause ends by itself within about a minute.`;
	const line = olderRunningLine(pids);
	return `${HOLD_FIRST} ${line[0]!.toUpperCase()}${line.slice(1)}`;
}

export function upgradeHeld(dir: string): boolean {
	try { return fs.lstatSync(path.join(dir, HOLD_FILE)).isFile(); }
	catch { return false; }
}

export function holdLineForNoUi(dir: string, hasUI: boolean): string | undefined {
	if (hasUI) return undefined;
	const line = holdSaid(dir);
	return line === undefined ? undefined : `[pi-loops] ${line}\n`;
}

export function holdUpgrade(dir: string, now = Date.now()): void {
	writeFileAtomic(path.join(dir, HOLD_FILE), `${JSON.stringify({ at: stamp(now) })}\n`);
}

export type Resumed = { readonly resumed: true; readonly held: boolean } | { readonly resumed: false; readonly olderPids: readonly number[] };

export function resumeUpgrade(dir: string, now = Date.now(), alive: (pid: number) => boolean = pidAlive): Resumed {
	if (!upgradeHeld(dir)) return { resumed: true, held: false };
	const pids = olderPids(dir, now, alive);
	if (pids.length) return { resumed: false, olderPids: pids };
	endHold(dir);
	return { resumed: true, held: true };
}

export function holdSaid(dir: string, now = Date.now(), alive: (pid: number) => boolean = pidAlive): string | undefined {
	const r = resumeUpgrade(dir, now, alive);
	return r.resumed ? undefined : holdLine(r.olderPids);
}

export function olderPids(dir: string, now = Date.now(), alive: (pid: number) => boolean = pidAlive): number[] {
	const background = olderBackground(dir, alive);
	return [...new Set([...olderStillRunning(dir, now, alive), ...(background === undefined ? [] : [background])])].sort((a, b) => a - b);
}

function endHold(dir: string): void {
	fs.rmSync(path.join(dir, HOLD_FILE), { force: true });
}

export interface HoldWatch {
	readonly held?: true;
	readonly clearAt?: number;
	readonly said?: string;
}
export interface HoldStep {
	readonly watch: HoldWatch;
	readonly say?: string;
	readonly ended: boolean;
}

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

const TICK_SLACK_MS = 1_000;

export function holdGapMs(tickMs: number): number {
	return tickMs - Math.min(TICK_SLACK_MS, tickMs / 10);
}

export interface HoldRider {
	tick(now: number, tickMs: number): void;
	shown(): void;
	told(): void;
}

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

export function olderRunningLine(pids: readonly number[]): string {
	return `an older pi-loops still runs here (pid ${pids.join(", ")}): close that pi, or end it (kill ${pids.join(" ")}). ${ENDS_BY_ITSELF}`;
}

export function olderBackground(dir: string, alive: (pid: number) => boolean = pidAlive, startTime: (pid: number) => string | undefined = procStart): number | undefined {
	const rec = readHostService(dir);
	if (!rec || !Number.isInteger(rec.pid) || rec.pid <= 0 || typeof rec.version !== "string") return undefined;
	if (compareVersions(rec.version, PI_LOOPS_VERSION) >= 0) return undefined;
	return writerAlive(rec.pid, rec.procStart, rec.startedAt, { ...systemProbe, alive, startTime }) ? rec.pid : undefined;
}

function runsPi(pid: number): boolean | undefined {
	try {
		return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").includes("pi");
	} catch {
		/* no /proc: ask ps */
	}
	const name = psName(pid);
	return name === undefined ? undefined : name === "pi";
}

export function olderStillRunning(dir: string, now: number, alive: (pid: number) => boolean = pidAlive, isPi: (pid: number) => boolean | undefined = runsPi, startedAt: (pid: number) => number | undefined = procStartedAt): number[] {
	const root = path.join(dir, "presence");
	let names: string[];
	try { names = fs.readdirSync(root); }
	catch { return []; }
	const pids = new Set<number>();
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		const file = path.join(root, name);
		let raw: unknown;
		try {
			const st = fs.lstatSync(file);
			if (!st.isFile() || st.size > PRESENCE_MAX_BYTES) continue;
			raw = JSON.parse(fs.readFileSync(file, "utf8"));
		} catch { continue; }
		if (!raw || typeof raw !== "object") continue;
		const e = raw as Record<string, unknown>;
		if (e.leases !== undefined || !Number.isInteger(e.pid) || (e.pid as number) <= 0 || e.host !== os.hostname() || typeof e.heartbeatAt !== "string") continue;
		const pid = e.pid as number;
		if (!alive(pid)) continue;
		const beat = Date.parse(e.heartbeatAt);
		if (!(Math.abs(now - beat) <= PRESENCE_STALE_MS)) {
			if (!isPi(pid)) continue;
			const started = startedAt(pid);
			if (started === undefined || !(started < beat)) continue;
		}
		pids.add(pid);
	}
	return [...pids].sort((a, b) => a - b);
}
