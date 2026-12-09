import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { HandoverAnswer, StopReason } from "./host-control-channel.ts";
import { compareVersions } from "./pi-floor.ts";
import { plural } from "./plural.ts";
import { previewRedacted } from "./redact.ts";
import type { HostServiceRecord } from "./host-control.ts";

export interface CopyLook {
	readonly version: string;
	readonly print: string;
}

const MANIFEST_MAX_BYTES = 1024 * 1024;

function manifestVersion(file: string): string | undefined {
	try {
		const st = fs.statSync(file);
		if (!st.isFile() || st.size > MANIFEST_MAX_BYTES) return undefined;
		const version: unknown = JSON.parse(fs.readFileSync(file, "utf8"))?.version;
		return typeof version === "string" && version ? version : undefined;
	} catch {
		return undefined;
	}
}

export function copyVersion(packageDir: string): string | undefined {
	return manifestVersion(path.join(packageDir, "package.json"));
}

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
		return undefined;
	}
	lines.sort();
	lines.push(`pi\t${piDir ? (manifestVersion(path.join(piDir, "package.json")) ?? "") : ""}`);
	return { version, print: createHash("sha256").update(lines.join("\n")).digest("hex") };
}

export function followsCopy(packageDir: string): boolean {
	if (!path.resolve(packageDir).split(path.sep).includes("node_modules")) return false;
	try {
		fs.lstatSync(path.join(packageDir, ".git"));
		return false;
	} catch (err: any) {
		return err?.code === "ENOENT";
	}
}

export interface HandoverState {
	readonly seen?: { readonly print: string; readonly since: number };
	readonly failed?: { readonly version: string; readonly at: number; readonly times: number; readonly why: string };
	readonly asked?: { readonly version: string; readonly at: number };
}

export interface HandoverFacts {
	readonly running: string;
	readonly look: CopyLook | undefined;
	readonly follows: boolean;
	readonly busy: number;
	readonly now: number;
	readonly asked?: boolean;
}

export type HandoverAction =
	| { readonly kind: "none" }
	| { readonly kind: "not-followed"; readonly version: string }
	| { readonly kind: "settling"; readonly version: string }
	| { readonly kind: "retry-later"; readonly version: string; readonly at: number; readonly why: string }
	| { readonly kind: "waiting"; readonly version: string; readonly busy: number; readonly latest: number }
	| { readonly kind: "go"; readonly version: string };

export const QUIET_MS = 25_000;
export const DEFER_MAX_MS = 30 * 60_000;
export const RETRY_MS = [5 * 60_000, 30 * 60_000, 6 * 60 * 60_000] as const;
export const SUCCESSOR_START_MS = 60_000;
export const SUCCESSOR_KILL_MS = 10_000;
export const HANDOVER_EXIT = 75;
export const FOREGROUND_MIN_MS = 10_000;

export function retryAt(failed: NonNullable<HandoverState["failed"]>): number {
	return failed.at + RETRY_MS[Math.min(Math.max(failed.times, 1), RETRY_MS.length) - 1];
}

export function decideHandover(state: HandoverState, facts: HandoverFacts): { state: HandoverState; action: HandoverAction } {
	const { look, now } = facts;
	if (!look || compareVersions(look.version, facts.running) <= 0) return { state: state.failed ? { failed: state.failed } : {}, action: { kind: "none" } };
	const version = look.version;
	if (!facts.follows) return { state: {}, action: { kind: "not-followed", version } };
	const seen = state.seen?.print === look.print ? state.seen : { print: look.print, since: now };
	const failed = state.failed?.version === version ? state.failed : undefined;
	const asked = facts.asked ? { version, at: now } : state.asked?.version === version ? state.asked : undefined;
	const next: HandoverState = { seen, ...(failed ? { failed } : {}), ...(asked ? { asked } : {}) };
	if (!asked && now - seen.since < QUIET_MS) return { state: next, action: { kind: "settling", version } };
	if (!asked && failed && now < retryAt(failed)) return { state: next, action: { kind: "retry-later", version, at: retryAt(failed), why: failed.why } };
	const latest = asked ? asked.at + DEFER_MAX_MS : seen.since + QUIET_MS + DEFER_MAX_MS;
	if (facts.busy > 0 && now < latest) return { state: next, action: { kind: "waiting", version, busy: facts.busy, latest } };
	return { state: next, action: { kind: "go", version } };
}

export function handoverAnswer(action: HandoverAction): Exclude<HandoverAnswer, "under way"> {
	return action.kind === "go" ? "go" : action.kind === "waiting" ? "waiting" : "none";
}

export function handoverFailed(state: HandoverState, version: string, why: string, now: number): HandoverState {
	const times = (state.failed?.version === version ? state.failed.times : 0) + 1;
	return { ...(state.seen ? { seen: state.seen } : {}), failed: { version, at: now, times, why } };
}

export const HANDOVER_WHY = "pi-loops in the background is handing over to a newer version, which runs this";

export function holdsRuns(input: { readonly successor: boolean; readonly leavingForIt: boolean }): boolean {
	return input.successor || input.leavingForIt;
}

export function succeedsPid(value: string | undefined): number | undefined {
	return value !== undefined && /^[1-9]\d*$/.test(value) ? Number(value) : undefined;
}

export function successorStep(input: {
	readonly succeeds: number | undefined;
	readonly other: { readonly pid: number; readonly version: string; readonly managed: HostServiceRecord["managed"] } | undefined;
	readonly mine: string;
	readonly parent: number;
}): "claimed" | "leave" | "ready" | "take" {
	const { other } = input;
	if (!other) return "claimed";
	if (input.succeeds === undefined || other.pid !== input.succeeds || compareVersions(other.version, input.mine) >= 0) return "leave";
	return other.managed === "foreground" && input.parent === other.pid ? "ready" : "take";
}

export function stopsLateSuccessor(input: { readonly leaving: boolean; readonly ended: boolean }): boolean {
	return !input.leaving && !input.ended;
}

export function refusesLeave(input: { readonly reason: StopReason; readonly successorTimedOut: boolean }): boolean {
	return input.reason === "upgrade" && input.successorTimedOut;
}

export function foregroundRestarts(code: number | null, livedMs: number): boolean {
	return code === HANDOVER_EXIT && livedMs >= FOREGROUND_MIN_MS;
}

export function clockTime(ms: number): string {
	const d = new Date(ms);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function inFlightEnds(busy: number): string {
	return busy === 1 ? "the run or turn in flight ends" : `the ${busy} runs and turns in flight end`;
}

export function handoverLine(action: HandoverAction, running: string, pid: number, at: (ms: number) => string = clockTime): string | undefined {
	if (action.kind === "not-followed") return `pi-loops ${action.version} is on disk, but this process (${running}) starts a newer copy by itself only from an install under node_modules, and its copy is a checkout or a git install; pi-loops restart runs ${action.version}`;
	if (action.kind === "settling") return `pi-loops ${action.version} is being installed over this copy (${running}); waiting until its files stop changing`;
	if (action.kind === "waiting") return `pi-loops ${action.version} is installed; this process (${running}) hands over when ${inFlightEnds(action.busy)}, at ${at(action.latest)} at the latest`;
	if (action.kind === "go") return `pi-loops ${action.version} is installed; starting it to take over from this process (${running}, pid ${pid})`;
	return undefined;
}

export function handoverStatus(action: HandoverAction, running: string, at: (ms: number) => string = clockTime): { line: string; failed?: true; why?: string } | undefined {
	if (action.kind === "waiting") return { line: `pi-loops ${action.version} is installed; taking over when ${inFlightEnds(action.busy)}, at ${at(action.latest)} at the latest` };
	if (action.kind === "retry-later") return { line: `pi-loops ${action.version} is installed but did not start (${action.why}); ${running} keeps running; next try ${at(action.at)}`, failed: true, why: action.why };
	return undefined;
}

const WHY_MAX = 200;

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

export function failedLine(version: string, running: string, why: string, next: string): string {
	return `pi-loops ${version} is installed but did not start (${why}); pi-loops ${running} keeps running in the background and tries it again at ${next}. See host.log; \`pi-loops upgrade\` tries it again at once`;
}

export function endingLine(pid: number): string {
	return `the newer copy (pid ${pid}) did not end within ${SUCCESSOR_KILL_MS / 1000} s of being stopped; ending it with SIGKILL`;
}

export function stayingLine(pid: number): string {
	return `asked to make way while the newer copy (pid ${pid}) is being stopped for not being ready in time; staying, so that pi-loops keeps running in the background`;
}

export function leavingForLine(version: string): string {
	return `pi-loops ${version} is ready; leaving so that pi-loops start --foreground starts it`;
}

export function askingLine(old: { readonly pid: number; readonly version: string }, mine: string): string {
	return `asking pi-loops ${old.version} (pid ${old.pid}) to make way for ${mine}`;
}

export function readyLine(old: { readonly pid: number }, mine: string): string {
	return `pi-loops ${mine} is ready to replace pid ${old.pid}, which pi-loops start --foreground runs; it starts this version`;
}

export function notLeftLine(old: { readonly pid: number; readonly version: string }): string {
	return `pi-loops ${old.version} (pid ${old.pid}) has not left; leaving it in place`;
}

export function tookOverLine(old: { readonly pid: number; readonly version: string }): string {
	return `took over from pi-loops ${old.version} (pid ${old.pid})`;
}

export function handedLine(mine: string, ran?: string): string {
	return `pi-loops in the background now runs ${mine}${ran ? ` (it ran ${ran})` : ""}: the installed copy changed`;
}


export type UpgradeOutcome =
	| { readonly kind: "unchanged"; readonly packageDir: string; readonly found?: string }
	| { readonly kind: "not-running"; readonly version: string }
	| { readonly kind: "handed-over"; readonly version: string; readonly pid: number }
	| { readonly kind: "did-not-start"; readonly version: string; readonly old: string; readonly why: string }
	| { readonly kind: "made-way"; readonly version: string; readonly old: string; readonly why: string }
	| { readonly kind: "declined"; readonly version: string; readonly old: string; readonly pid: number }
	| { readonly kind: "waiting"; readonly version: string; readonly old: string; readonly pid: number }
	| { readonly kind: "not-yet"; readonly version: string; readonly pid: number };

export interface UpgradeWorld {
	readonly running: string;
	readonly packageDir: string;
	copy(): string | undefined;
	record(): { readonly pid: number; readonly version: string } | undefined;
	ask(): Promise<HandoverAnswer | "unknown op" | undefined>;
	failure(): Promise<string | undefined>;
	replaceOlder(version: string): Promise<{ readonly kind: "declined" | "stayed" } | { readonly kind: "up"; readonly pid: number } | { readonly kind: "failed"; readonly why: string }>;
	say(line: string): void;
	slow(line: string): void;
	now(): number;
	sleep(ms: number): Promise<void>;
}

export const UPGRADE_POLL_MS = 250;
export const UPGRADE_SLOW_MS = 2_000;

function startWaitLine(version: string): string {
	return `waiting for pi-loops ${version} to start in the background…`;
}

export function olderBackgroundLine(old: { readonly pid: number; readonly version: string }, version: string): string {
	return `pi-loops in the background (${old.version}, pid ${old.pid}) cannot restart itself; asking it to make way for ${version}`;
}

export async function afterUpgrade(w: UpgradeWorld, waitMs: number): Promise<UpgradeOutcome> {
	const version = w.copy();
	if (version === undefined || compareVersions(version, w.running) <= 0) return { kind: "unchanged", packageDir: w.packageDir, ...(version === undefined ? {} : { found: version }) };
	const old = w.record();
	if (!old) return { kind: "not-running", version };
	if (compareVersions(old.version, version) >= 0) return { kind: "handed-over", version, pid: old.pid };
	const answer = await w.ask();
	if (answer === "unknown op") {
		w.say(olderBackgroundLine(old, version));
		const r = await w.replaceOlder(version);
		if (r.kind === "up") return { kind: "handed-over", version, pid: r.pid };
		if (r.kind === "failed") return { kind: "made-way", version, old: old.version, why: r.why };
		if (r.kind === "declined") return { kind: "declined", version, old: old.version, pid: old.pid };
		return { kind: "not-yet", version, pid: old.pid };
	}
	if (answer === undefined) return { kind: "not-yet", version, pid: old.pid };
	if (answer === "waiting") return { kind: "waiting", version, old: old.version, pid: old.pid };
	const began = w.now();
	let told = false;
	for (let first = true; first || w.now() - began < waitMs; first = false) {
		const rec = w.record();
		if (rec && rec.pid !== old.pid && compareVersions(rec.version, version) >= 0) return { kind: "handed-over", version, pid: rec.pid };
		if (rec?.pid === old.pid) {
			const why = await w.failure();
			if (why !== undefined) return { kind: "did-not-start", version, old: old.version, why };
			if (answer === "none" && first) return { kind: "declined", version, old: old.version, pid: old.pid };
		}
		if (!told && w.now() - began >= UPGRADE_SLOW_MS) {
			told = true;
			w.slow(startWaitLine(version));
		}
		await w.sleep(UPGRADE_POLL_MS);
	}
	return { kind: "not-yet", version, pid: old.pid };
}

export function handoverOwed(input: { readonly copy: string | undefined; readonly background: string | undefined }): boolean {
	return input.copy !== undefined && input.background !== undefined && compareVersions(input.background, input.copy) < 0;
}

export function upgradeReport(o: UpgradeOutcome, log: string, windows: number, installed = true): { code: 0 | 1; lines: string[] } {
	if (o.kind === "unchanged") return { code: 1, lines: [o.found === undefined ? `pi install finished, but the package.json in ${o.packageDir} cannot be read: see pi's output above` : `pi install finished, but ${o.packageDir} still says ${o.found}: nothing was upgraded`] };
	const upgraded = installed ? [`upgraded to ${o.version}`] : [];
	const itDidNot = installed ? `upgraded to ${o.version}, but it did not` : `pi-loops ${o.version} did not`;
	const lines =
		o.kind === "handed-over" ? [...upgraded, `pi-loops in the background restarted as ${o.version} (pid ${o.pid})`]
		: o.kind === "not-running" ? [...upgraded, `pi-loops is not running in the background; it runs ${o.version} when it starts again`]
		: o.kind === "did-not-start" ? [`${itDidNot} start in the background (${o.why}); pi-loops ${o.old} keeps running there. See ${log}`]
		: o.kind === "made-way" ? [`${itDidNot} start in the background (${o.why}) after pi-loops ${o.old} made way for it. See ${log}; pi-loops start tries again`]
		: o.kind === "waiting" ? [...upgraded, `pi-loops in the background (pid ${o.pid}) runs ${o.old} until its runs and page turns in flight end, ${DEFER_MAX_MS / 60_000} min at the latest, then restarts as ${o.version} by itself; pi-loops status says what it waits for, and pi-loops restart restarts it now and cuts them`]
		: o.kind === "declined" ? [...upgraded, `pi-loops in the background (pid ${o.pid}) still runs ${o.old} and did not start ${o.version}; see ${log}, or run pi-loops restart`]
		: [...upgraded, `pi-loops in the background (pid ${o.pid}) has not restarted yet; see ${log}`];
	if (installed && windows > 0) lines.push(`${plural(windows, "open pi window")} still ${windows === 1 ? "runs the pi-loops it" : "run the pi-loops they"} loaded; restart ${windows === 1 ? "it" : "them"} to load ${o.version}`);
	return { code: o.kind === "handed-over" || o.kind === "not-running" || o.kind === "waiting" ? 0 : 1, lines };
}


export function olderWindowLine(input: { readonly background: string | undefined; readonly mine: string; readonly onDisk: string | undefined }): string | undefined {
	const { background, mine, onDisk } = input;
	if (background === undefined || compareVersions(background, mine) <= 0) return undefined;
	if (onDisk !== undefined && compareVersions(onDisk, mine) > 0) return `[pi-loops] pi-loops in the background runs ${background}, and this window still runs ${mine}: restart this pi to load ${onDisk}`;
	return `[pi-loops] pi-loops in the background runs ${background}, and this window runs ${mine}`;
}
