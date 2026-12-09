import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { isSea } from "node:sea";
import { pidAlive, withFileLockSync, writeFileAtomic } from "./lock.ts";
import { backoffFor } from "./backoff.ts";
import type { RunnerResult } from "./runner.ts";
import { logText } from "./log.ts";
import { hostEnv } from "./config.ts";
import { procStart, writerAlive } from "./lease.ts";
import { compareVersions } from "./pi-floor.ts";
import { DEFAULT_TICK_MS } from "./ticker.ts";
import { NOT_LEAVING, askHost, hostSocketPath, ownedSocket, type StopReason } from "./host-control-channel.ts";
import { formatLocal, stamp } from "./schedule.ts";
import { previewRedacted } from "./redact.ts";
import { readUiPrefs } from "./ui-prefs.ts";
import { realpathish } from "./paths.ts";
import { errorText } from "./error-text.ts";

export const HOST_LOG = "host.log";

export function hostPushWork(servers: Array<{ injectSummary?: boolean; injectAndRun?: boolean }>, enabledRules: number): number {
	return servers.filter((s) => s.injectSummary || s.injectAndRun || enabledRules > 0).length;
}

export function hostSpawnArgs(nodeVersion: string, registerPath: string, entryPath: string): string[] {
	const [major, minor] = nodeVersion.replace(/^v/, "").split(".").map(Number);
	const strip = major < 23 || (major === 23 && minor < 6) ? ["--experimental-strip-types"] : [];
	return [...strip, "--import", pathToFileURL(registerPath).href, entryPath];
}

export function piPackageDir(argv1 = process.argv[1]): string | undefined {
	if (!argv1) return undefined;
	try {
		argv1 = fs.realpathSync(argv1);
	} catch {
		/* keep as is */
	}
	let dir = path.dirname(argv1);
	for (let i = 0; i < 4; i++) {
		if (fs.existsSync(path.join(dir, "package.json")) && /pi-coding-agent/.test(dir)) return dir;
		dir = path.dirname(dir);
	}
	return undefined;
}

export interface SpawnHostOptions {
	dir: string;
	packageDir: string;
	piPackage?: string;
	startedBy?: string;
	model?: string;
	thinking?: string;
	node?: string;
	nodeVersion?: string;
	runtime?: Runtime;
	asked?: boolean;
	succeeds?: number;
	onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
}

export function nodeOnPath(pathEnv: string = process.env.PATH ?? "", isExecutable: (file: string) => boolean = (file) => {
	try {
		fs.accessSync(file, fs.constants.X_OK);
		return fs.statSync(file).isFile();
	} catch {
		return false;
	}
}, cwd: string = process.cwd()): string | undefined {
	const real = (p: string): string => {
		try {
			return fs.realpathSync(p);
		} catch {
			return path.resolve(p);
		}
	};
	const project = projectRoot(real(cwd), real(os.homedir()));
	const projects = (d: string) => d.split(path.sep).includes("node_modules") || (project !== undefined && (d === project || d.startsWith(project + path.sep)));
	return pathEnv.split(path.delimiter).filter((d) => d && path.isAbsolute(d) && !projects(real(d))).map((d) => path.join(d, "node")).find(isExecutable);
}

function projectRoot(dir: string, home: string): string | undefined {
	if (dir === home || dir === path.parse(dir).root) return undefined;
	for (let at = dir; at !== home && at !== path.parse(at).root; at = path.dirname(at)) {
		if (fs.existsSync(path.join(at, ".git"))) return at;
	}
	return dir;
}

export interface Runtime {
	execPath: string;
	version: string;
	notNode?: "bun" | "a single executable application";
}

export function thisRuntime(versions: { bun?: string } = process.versions as { bun?: string }, sea: boolean = isSea()): Runtime {
	const notNode = versions.bun ? "bun" : sea ? "a single executable application" : undefined;
	return { execPath: process.execPath, version: process.version, ...(notNode ? { notNode } : {}) };
}

function nodeVersionOf(file: string): string {
	return execFileSync(file, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000, cwd: os.homedir(), windowsHide: true }).trim();
}

export function scriptNode(runtime: Runtime = thisRuntime(), find: () => string | undefined = () => nodeOnPath(), probe: (file: string) => string = nodeVersionOf): { node: string; version: string } {
	if (!runtime.notNode) return { node: runtime.execPath, version: runtime.version };
	const onPath = find();
	if (!onPath) throw new Error(`pi-loops needs node in the background, and pi is running under ${runtime.notNode} with no node on PATH`);
	const found = fs.existsSync(onPath) ? fs.realpathSync(onPath) : onPath;
	const version = probe(found);
	if (!/^v\d+\./.test(version)) throw new Error(`pi-loops needs node in the background, and ${onPath} does not answer like node (${previewRedacted(version, 40)})`);
	return { node: found, version };
}

export function hostCommand(opts: SpawnHostOptions): { node: string; args: string[]; env: NodeJS.ProcessEnv } {
	const { node, version: nodeVersion } = opts.node ? { node: opts.node, version: opts.nodeVersion ?? process.version } : scriptNode(opts.runtime);
	const env: NodeJS.ProcessEnv = { ...process.env, PI_LOOPS_STARTED_BY: opts.startedBy ?? `pid ${process.pid}`, PI_LOOPS_DIR: path.resolve(opts.dir), ...(opts.piPackage ? { PI_LOOPS_PI_PACKAGE: opts.piPackage } : {}), ...(opts.model ? { PI_LOOPS_HOST_MODEL: opts.model } : {}), ...(opts.thinking ? { PI_LOOPS_HOST_THINKING: opts.thinking } : {}), ...(opts.asked ? { PI_LOOPS_HOST_ASKED: "1" } : {}) };
	delete env.PI_LOOPS_SUCCEEDS;
	if (opts.succeeds !== undefined) {
		env.PI_LOOPS_SUCCEEDS = String(opts.succeeds);
		delete env.PI_LOOPS_HOST_MANAGED;
	}
	return {
		node,
		args: hostSpawnArgs(nodeVersion, path.join(opts.packageDir, "src", "register-pi.mjs"), path.join(opts.packageDir, "src", "host-entry.mjs")),
		env,
	};
}

export function spawnHost(opts: SpawnHostOptions): number {
	const { node, args, env } = hostCommand(opts);
	fs.mkdirSync(opts.dir, { recursive: true });
	const log = fs.openSync(path.join(opts.dir, HOST_LOG), "a");
	const child = spawn(node, args, {
		detached: true,
		windowsHide: true,
		stdio: ["ignore", log, log],
		cwd: os.homedir(),
		env,
	});
	fs.closeSync(log);
	child.once("error", (err) => {
		try {
			fs.appendFileSync(path.join(opts.dir, HOST_LOG), `${stamp()} ${logText(`could not start the host: ${errorText(err)}`)}\n`);
		} catch {
			/* nothing left to tell */
		}
	});
	child.unref();
	if (!child.pid) throw new Error("could not start pi-loops");
	if (opts.onExit) child.once("exit", opts.onExit);
	return child.pid;
}

export async function waitForHost(dir: string, pid: number, timeoutMs = 3000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (readHostService(dir)?.pid === pid) return true;
		if (!pidAlive(pid)) return false;
		await new Promise((r) => setTimeout(r, 100));
	}
	return readHostService(dir)?.pid === pid;
}

export const HOST_SERVICE_FILE = "host-service.json";
export const HOST_SERVICE_LOCK = "host-service.lock";
export const HOST_SPAWNS_FILE = "host-spawns.json";
const HOST_SPAWNS_LOCK = "host-spawns.lock";
const SPAWN_BACKOFF_STEPS = 3;

export interface HostServiceRecord {
	v: 1;
	pid: number;
	procStart?: string;
	startedAt: string;
	version: string;
	piVersion?: string;
	entry: string;
	node: string;
	dir: string;
	socket: string;
	url?: string;
	token: string;
	pageWaiting?: { reason: "older-page" | "other-program"; since: string };
	tickAt?: string;
	managed: "spawned" | "foreground";
	follows?: string;
}

export function readHostService(dir: string): HostServiceRecord | undefined {
	try {
		const value: unknown = JSON.parse(fs.readFileSync(path.join(dir, HOST_SERVICE_FILE), "utf8"));
		if (!value || typeof value !== "object") return undefined;
		const rec = value as HostServiceRecord;
		return rec.v === 1 && typeof rec.pid === "number" ? rec : undefined;
	} catch {
		return undefined;
	}
}

function commandHas(pid: number, word: string): boolean | undefined {
	try {
		return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").includes(word);
	} catch {
		/* no /proc (macOS): ask ps */
	}
	if (process.platform === "win32") return undefined; // no ps: Git's takes no -o, and it would open a console window
	try {
		const command = ` ${execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).trim()} `;
		return command.includes(` ${word} `);
	} catch {
		return undefined;
	}
}

export function psName(pid: number): string | undefined {
	if (process.platform === "win32") return undefined; // no ps: Git's takes no -o, and it would open a console window
	try {
		return execFileSync("ps", ["-o", "comm=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).trim() || undefined;
	} catch {
		return undefined;
	}
}

function commandMatches(pid: number, entry: string): boolean {
	return commandHas(pid, entry) ?? true;
}

export function hostServiceAlive(rec: HostServiceRecord): boolean {
	return writerAlive(rec.pid, rec.procStart, rec.startedAt) && commandMatches(rec.pid, rec.entry);
}

const AUTH_FAILURE = /\b(401|403|unauthori[sz]ed|authentication|api[ _-]?key|invalid[ _-]?key|no credentials|not logged in)\b/i;

export function explainAuthFailure(result: RunnerResult, how: { managed: HostServiceRecord["managed"]; startedBy: string | undefined }): RunnerResult {
	if (result.ok || !AUTH_FAILURE.test(result.errorMessage ?? "")) return result;
	const whose = how.managed === "foreground" ? "pi-loops was started with --foreground by a service manager, so keys exported only in your shell do not reach it" : `pi-loops in the background has the environment of ${how.startedBy || "the window that started it"}; pi-loops restart from a shell gives it that shell's`;
	return { ...result, errorMessage: `${result.errorMessage} (${whose}; keys saved with pi's /login always reach it)` };
}

export function liveHostService(dir: string, opts: { self?: boolean } = {}): HostServiceRecord | undefined {
	const rec = readHostService(dir);
	return rec && hostRecordLive(rec, opts) ? rec : undefined;
}

export function hostRecordLive(rec: HostServiceRecord, opts: { self?: boolean } = {}): boolean {
	if (rec.pid === process.pid) return opts.self === true;
	return hostServiceAlive(rec);
}

export function claimHostService(dir: string, rec: HostServiceRecord, alive: (r: HostServiceRecord) => boolean = hostServiceAlive): { claimed: true } | { claimed: false; other: HostServiceRecord } {
	return withFileLockSync(path.join(dir, HOST_SERVICE_LOCK), () => {
		const other = readHostService(dir);
		if (other && other.pid !== rec.pid && alive(other)) return { claimed: false, other };
		if (other && other.pid !== rec.pid) recordCrash(dir, `pi-loops (pid ${other.pid}) went away without a clean exit; see ${HOST_LOG}`);
		const file = path.join(dir, HOST_SERVICE_FILE);
		writeFileAtomic(file, `${JSON.stringify(rec, null, 2)}\n`, 0o600);
		fs.chmodSync(file, 0o600);
		return { claimed: true };
	});
}

export function removeHostService(dir: string, pid: number): boolean {
	return withFileLockSync(path.join(dir, HOST_SERVICE_LOCK), () => {
		if (readHostService(dir)?.pid !== pid) return false;
		fs.rmSync(path.join(dir, HOST_SERVICE_FILE), { force: true });
		return true;
	});
}

export function updateHostService(dir: string, pid: number, patch: Partial<Pick<HostServiceRecord, "url" | "tickAt" | "pageWaiting">>): boolean {
	return withFileLockSync(path.join(dir, HOST_SERVICE_LOCK), () => {
		const rec = readHostService(dir);
		if (rec?.pid !== pid) return false;
		const file = path.join(dir, HOST_SERVICE_FILE);
		writeFileAtomic(file, `${JSON.stringify({ ...rec, ...patch }, null, 2)}\n`, 0o600);
		fs.chmodSync(file, 0o600);
		return true;
	});
}

export function hostServiceNames(dir: string, pid: number, startedAt: string): boolean {
	const rec = readHostService(dir);
	return rec?.pid === pid && rec.startedAt === startedAt;
}

export type SpawnOutcome = "up" | "died" | "no-node" | "evicted" | "stopped";
export interface HostSpawnLog {
	attempts: Array<{ at: string; by: number; outcome?: SpawnOutcome }>;
	notBefore?: string;
	lastError?: string;
	crashes?: string[];
	pausedAt?: string;
	pauses?: number;
	evictedPid?: number;
	upgradedBy?: { pid: number; version: string; procStart?: string };
}

export const CRASH_BUDGET = { count: 3, windowMs: 5 * 60_000 };

export const CRASH_PAUSE = { firstMs: 30 * 60_000, maxMs: 24 * 60 * 60_000 };

export function pauseEndsAt(log: Pick<HostSpawnLog, "pausedAt" | "pauses">): number | undefined {
	if (!log.pausedAt) return undefined;
	const n = Math.max(1, log.pauses ?? 1);
	return Date.parse(log.pausedAt) + Math.min(CRASH_PAUSE.firstMs * 2 ** (n - 1), CRASH_PAUSE.maxMs);
}

export function crashPauseText(log: Pick<HostSpawnLog, "pausedAt" | "pauses">, start: "/pi-loops start" | "pi-loops start"): string {
	const ends = pauseEndsAt(log);
	return `pi-loops stopped unexpectedly ${CRASH_BUDGET.count} times within ${CRASH_BUDGET.windowMs / 60_000} minutes — see ${HOST_LOG}; it tries again at ${ends === undefined ? "?" : formatLocal(ends)}, or ${start} resumes it now`;
}

export function crashPaused(log: Pick<HostSpawnLog, "pausedAt" | "pauses">, now: number): boolean {
	const ends = pauseEndsAt(log);
	return ends !== undefined && now < ends;
}

export function recentCrashes(log: HostSpawnLog, now: number): number {
	return (log.crashes ?? []).filter((at) => now - Date.parse(at) < CRASH_BUDGET.windowMs).length;
}

export const CRASH_SAID_MS = 60 * 60_000;

export function recentCrashReason(log: Pick<HostSpawnLog, "crashes" | "lastError">, now: number): string | undefined {
	const newest = log.crashes?.at(-1);
	if (!log.lastError || newest === undefined) return undefined;
	const age = now - Date.parse(newest);
	return age >= 0 && age < CRASH_SAID_MS ? log.lastError : undefined;
}

export function recordCrash(dir: string, reason: string, now = Date.now()): HostSpawnLog {
	return withSpawnLog(dir, (log, save) => {
		log.crashes = [...(log.crashes ?? []), stamp(now)].slice(-10);
		log.lastError = reason;
		const ended = pauseEndsAt(log);
		if (recentCrashes(log, now) >= CRASH_BUDGET.count && (ended === undefined || now >= ended)) {
			log.pauses = ended !== undefined && now - ended < CRASH_PAUSE.maxMs ? (log.pauses ?? 1) + 1 : 1;
			log.pausedAt = stamp(now);
		}
		save();
		return log;
	});
}

function claimEviction(dir: string, pid: number): boolean {
	return withSpawnLog(dir, (log, save) => {
		if (log.evictedPid === pid) return false;
		log.evictedPid = pid;
		save();
		return true;
	});
}

export function clearCrashes(dir: string): void {
	withSpawnLog(dir, (log, save) => {
		if (!log.crashes?.length && !log.upgradedBy && !log.pausedAt) return;
		delete log.crashes;
		delete log.pausedAt;
		delete log.pauses;
		delete log.upgradedBy;
		save();
	});
}

export function recordUpgrader(dir: string, upgrader: { pid: number; version: string; procStart?: string } | undefined): void {
	withSpawnLog(dir, (log, save) => {
		if (upgrader) log.upgradedBy = upgrader;
		else if (!log.upgradedBy) return;
		else delete log.upgradedBy;
		save();
	});
}

function withSpawnLog<T>(dir: string, change: (log: HostSpawnLog, save: () => void) => T): T {
	return withFileLockSync(path.join(dir, HOST_SPAWNS_LOCK), () => {
		const log = readSpawnLog(dir);
		return change(log, () => writeFileAtomic(path.join(dir, HOST_SPAWNS_FILE), `${JSON.stringify(log, null, 2)}\n`));
	});
}

export function readSpawnLog(dir: string): HostSpawnLog {
	try {
		const value: unknown = JSON.parse(fs.readFileSync(path.join(dir, HOST_SPAWNS_FILE), "utf8"));
		const log = value as HostSpawnLog;
		return log && Array.isArray(log.attempts) ? log : { attempts: [] };
	} catch {
		return { attempts: [] };
	}
}

export function recordSpawn(dir: string, event: { kind: "attempt"; by: number } | { kind: "outcome"; by: number; outcome: SpawnOutcome; error?: string }, now = Date.now()): HostSpawnLog {
	return withSpawnLog(dir, (log, save) => {
		if (event.kind === "attempt") log.attempts.push({ at: stamp(now), by: event.by });
		else {
			let attempt = [...log.attempts].reverse().find((a) => a.by === event.by && a.outcome === undefined);
			if (!attempt) {
				attempt = { at: stamp(now), by: event.by };
				log.attempts.push(attempt);
			}
			attempt.outcome = event.outcome;
			if (event.error !== undefined) log.lastError = event.error;
			let failures = 0;
			for (const a of [...log.attempts].reverse()) {
				if (a.outcome === "evicted") continue;
				if (a.outcome === "died" || a.outcome === "no-node") failures++;
				else break;
			}
			if (!failures) {
				delete log.notBefore;
				if (event.outcome === "up") delete log.lastError;
			} else log.notBefore = stamp(now + backoffFor(Math.min(failures, SPAWN_BACKOFF_STEPS)));
		}
		log.attempts = log.attempts.slice(-20);
		save();
		return log;
	});
}

export interface HostWork { loops: number; rules: number; pushServers: number; closedSessionJobs?: number; closedMailboxes?: number; openAnswers?: number }

export function hasHostWork(work: HostWork): boolean {
	return !!(work.loops || work.rules || work.pushServers || work.closedSessionJobs || work.closedMailboxes || work.openAnswers);
}

export function hostWorkOf(f: { jobs: readonly { readonly enabled: boolean; readonly stateful: boolean; readonly sessionId?: string }[]; enabledRules: number; pushServers: number; closed: (sessionId: string | undefined) => boolean; mailboxes: readonly string[]; openAnswers: number }): Required<HostWork> {
	const jobs = f.jobs.filter((j) => j.enabled);
	return {
		loops: jobs.filter((j) => j.stateful).length,
		rules: f.enabledRules,
		pushServers: f.pushServers,
		closedSessionJobs: jobs.filter((j) => !j.stateful && f.closed(j.sessionId)).length,
		closedMailboxes: f.mailboxes.filter((id) => f.closed(id)).length,
		openAnswers: f.openAnswers,
	};
}

export interface EnsureInput {
	automation: HostWork;
	auto: boolean;
	stopped: boolean;
	envOff: boolean;
	now: number;
	spawns: HostSpawnLog;
	host?: { version: string; piVersion?: string; followsMine?: boolean };
	myVersion: string;
	myPiVersion?: string;
	asked?: boolean;
	page?: true;
	upgrader?: { pid: number; version: string; alive: boolean };
}

export const HANDS_OVER_ITSELF = "pi-loops in the background hands over to this version by itself";

export type EnsureNone =
	| { kind: "none"; why: "env-off" | "hands-over" | "running" | "nothing" | "newer" | "stopped" | "backing-off" | "starting"; reason: string }
	| { kind: "none"; why: "paused"; reason: string; pause: string };
export type EnsureAction = EnsureNone | { kind: "spawn" } | { kind: "upgrade" };

export function decideEnsure(input: EnsureInput): EnsureAction {
	if (input.envOff) return { kind: "none", why: "env-off", reason: "PI_LOOPS_HOST=off" };
	if (input.host) {
		const cmp = compareVersions(input.myVersion, input.host.version);
		if (cmp > 0 && input.host.followsMine && !input.asked) return { kind: "none", why: "hands-over", reason: HANDS_OVER_ITSELF };
		if (cmp > 0 || (cmp === 0 && input.myPiVersion !== undefined && input.host.piVersion !== undefined && compareVersions(input.myPiVersion, input.host.piVersion) > 0)) return { kind: "upgrade" };
		return { kind: "none", why: "running", reason: "running" };
	}
	const work = input.automation;
	if (!input.asked && !input.page && !hasHostWork(work)) return { kind: "none", why: "nothing", reason: "nothing to run" };
	if (input.upgrader?.alive && compareVersions(input.myVersion, input.upgrader.version) < 0) return { kind: "none", why: "newer", reason: `a newer pi-loops (pid ${input.upgrader.pid}) is already running` };
	if (!input.asked && crashPaused(input.spawns, input.now)) {
		const pause = crashPauseText(input.spawns, "/pi-loops start");
		return { kind: "none", why: "paused", reason: `paused: ${pause}`, pause };
	}
	if (input.stopped) return { kind: "none", why: "stopped", reason: "stopped (/pi-loops start resumes it)" };
	if (!input.asked && !input.page && input.spawns.notBefore && input.now < Date.parse(input.spawns.notBefore)) return { kind: "none", why: "backing-off", reason: `backing off until ${input.spawns.notBefore}` };
	if (input.spawns.attempts.some((a) => a.outcome === undefined && input.now - Date.parse(a.at) < 10_000 && input.now >= Date.parse(a.at))) return { kind: "none", why: "starting", reason: "a start is in progress" };
	return { kind: "spawn" };
}

export const WINDOWS_GRACE_MS = 60_000;

export function leavesWithWindows(input: { auto: boolean; managed: HostServiceRecord["managed"]; windows: number; upForMs: number; asked?: boolean }): boolean {
	return !input.auto && !input.asked && input.managed !== "foreground" && input.windows === 0 && input.upForMs >= WINDOWS_GRACE_MS;
}

export function openWindows(input: { terminalPids: Iterable<number>; pageChildPids: Iterable<number>; tabs: number }): number {
	return new Set([...input.terminalPids, ...input.pageChildPids]).size + input.tabs;
}

export function decideEviction(input: { failures: number; probeOk: boolean; fromTick: boolean; pidMatches: boolean; heartbeatFresh?: boolean }): { failures: number; evict: boolean; channelBroken?: boolean } {
	if (input.probeOk) return { failures: 0, evict: false };
	if (!input.fromTick) return { failures: input.failures, evict: false };
	const failures = input.failures + 1;
	if (failures < 3 || !input.pidMatches) return { failures, evict: false };
	if (input.heartbeatFresh) return { failures, evict: false, channelBroken: true };
	return { failures: 0, evict: true };
}

export function heartbeatFresh(rec: Pick<HostServiceRecord, "tickAt">, now: number, tickMs = DEFAULT_TICK_MS): boolean {
	return !!rec.tickAt && now - Date.parse(rec.tickAt) < 3 * tickMs;
}

async function terminateHost(dir: string, pid: number, opts: { graceMs?: number; kill?: (pid: number, signal: NodeJS.Signals) => void; alive?: (pid: number) => boolean } = {}): Promise<void> {
	const kill = opts.kill ?? ((target, signal) => process.kill(target, signal));
	const alive = opts.alive ?? pidAlive;
	try {
		kill(pid, "SIGTERM");
	} catch (err: any) {
		if (err?.code !== "ESRCH") throw err;
	}
	const deadline = Date.now() + (opts.graceMs ?? 10_000);
	while (alive(pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
	if (alive(pid)) {
		try {
			kill(pid, "SIGKILL");
		} catch (err: any) {
			if (err?.code !== "ESRCH") throw err;
		}
	}
	removeHostService(dir, pid);
}

export async function evictHost(dir: string, pid: number, opts: Parameters<typeof terminateHost>[2] = {}): Promise<void> {
	await terminateHost(dir, pid, opts);
	if (!claimEviction(dir, pid)) return;
	recordSpawn(dir, { kind: "outcome", by: process.pid, outcome: "evicted" });
	recordCrash(dir, `pi-loops (pid ${pid}) stopped answering and its heartbeat stopped; it was replaced`);
}

export function upgradeNeedsSignal(input: { answered: boolean; socketOurs: boolean; ticked: boolean }): boolean {
	return !input.answered && !input.socketOurs && input.ticked;
}

export const PAGE_TURN_WAIT_MS = 120_000;

export const LEAVE_WAIT_MS = PAGE_TURN_WAIT_MS + 60_000;

export const RESTART_WAIT_LINE = `waiting up to ${PAGE_TURN_WAIT_MS / 60_000} min for a turn in the browser page to finish…`;

export function stopWaitsForPage(reason: StopReason): boolean {
	return reason === "restart" || reason === "upgrade";
}

export async function waitForPageTurns(opts: { busy: () => number; log: (line: string) => void; boundMs?: number; pollMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void> }): Promise<"idle" | "gave up"> {
	const boundMs = opts.boundMs ?? PAGE_TURN_WAIT_MS;
	const pollMs = opts.pollMs ?? 500;
	const now = opts.now ?? Date.now;
	const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
	let busy = opts.busy();
	if (!busy) return "idle";
	opts.log(`waiting up to ${Math.round(boundMs / 1000)} s for ${busy === 1 ? "a turn" : `${busy} turns`} in the browser page to finish`);
	const deadline = now() + boundMs;
	while (now() < deadline) {
		await sleep(Math.min(pollMs, Math.max(0, deadline - now())));
		busy = opts.busy();
		if (!busy) return "idle";
	}
	opts.log(`gave up waiting: ${busy === 1 ? "a turn" : `${busy} turns`} in the browser page still running after ${Math.round(boundMs / 1000)} s; leaving`);
	return "gave up";
}

export interface MakeWayOptions {
	myVersion: string;
	leaveWaitMs?: number;
	onLeaveWait?: () => void;
	leaveNoticeMs?: number;
	wait?: boolean;
}

export async function makeWay(dir: string, old: HostServiceRecord, opts: MakeWayOptions): Promise<boolean> {
	recordUpgrader(dir, { pid: process.pid, version: opts.myVersion, procStart: procStart(process.pid) });
	const upgradeAnswered = await askHost(dir, { op: "upgrade" });
	if (upgradeAnswered?.ok && upgradeAnswered.note === NOT_LEAVING) return false;
	if (opts.wait === false) return false;
	if (upgradeNeedsSignal({ answered: upgradeAnswered !== undefined, socketOurs: ownedSocket(old.socket || hostSocketPath(dir)), ticked: old.tickAt !== undefined })) await terminateHost(dir, old.pid, { alive: () => hostServiceAlive(old) });
	const began = Date.now();
	const deadline = began + (opts.leaveWaitMs ?? LEAVE_WAIT_MS);
	let told = false;
	while (Date.now() < deadline) {
		const now = readHostService(dir);
		if (!now || now.pid !== old.pid || !hostServiceAlive(now)) break;
		if (!told && Date.now() - began >= (opts.leaveNoticeMs ?? 2_000)) {
			told = true;
			opts.onLeaveWait?.();
		}
		await new Promise((r) => setTimeout(r, 100));
	}
	return !liveHostService(dir);
}

export interface EnsureHostOptions extends SpawnHostOptions, MakeWayOptions {
	automation: EnsureInput["automation"];
	auto: boolean;
	stopped: boolean;
	myPiVersion?: string;
	asked?: boolean;
	page?: true;
	wait?: boolean;
}

export function noPageComing(out: { action: EnsureAction; error?: string }): string | undefined {
	if (out.error !== undefined) return out.error;
	const a = out.action;
	return a.kind === "none" && a.why !== "running" && a.why !== "hands-over" && a.why !== "starting" ? a.reason : undefined;
}

export interface HostState { readonly kind: "start-failed" | "crash-paused" | "channel-broken"; readonly detail: string }

export const HOST_STATE_BADGE = { "start-failed": "loops paused: pi-loops could not start", "crash-paused": "loops paused: pi-loops keeps crashing", "channel-broken": "pi-loops is not answering" } as const;

export function hostProblemLine(state: HostState | undefined): string | undefined {
	return state ? `${HOST_STATE_BADGE[state.kind]} — ${state.detail}` : undefined;
}

export function hostPauseReason(f: { live: boolean; stopped: boolean; envOff: boolean; spawns: Pick<HostSpawnLog, "pausedAt" | "pauses">; state: HostState | undefined; now: number }): string | undefined {
	if (f.live) return undefined;
	if (f.stopped) return "pi-loops is stopped — /pi-loops start";
	if (f.envOff) return "PI_LOOPS_HOST=off in this pi's environment";
	if (crashPaused(f.spawns, f.now)) return crashPauseText(f.spawns, "/pi-loops start");
	if (f.state?.kind === "start-failed") return `pi-loops could not start — ${f.state.detail}`;
	return undefined;
}

export function problemIsNews(before: string | undefined, now: string | undefined, state: HostState | undefined): boolean {
	return !!now && now !== before && state?.kind !== "start-failed" && state?.kind !== "crash-paused";
}

export function nextHostState(current: HostState | undefined, out: { action: EnsureAction; pid?: number; up?: boolean; error?: string }, startError: () => string): HostState | undefined {
	const action = out.action;
	if (action.kind === "spawn") {
		if (out.pid && out.up === undefined && !out.error) return current;
		return out.up ? undefined : { kind: "start-failed", detail: startError() };
	}
	if (action.kind === "upgrade") return current;
	switch (action.why) {
		case "running":
		case "hands-over":
		case "nothing":
		case "newer":
			return undefined;
		case "backing-off":
			return { kind: "start-failed", detail: startError() };
		case "paused":
			return { kind: "crash-paused", detail: action.pause };
		default:
			return current;
	}
}

export async function ensureHost(opts: EnsureHostOptions): Promise<{ action: EnsureAction; pid?: number; up?: boolean; error?: string }> {
	let rec = readHostService(opts.dir);
	if (rec && !hostRecordLive(rec)) {
		if (removeHostService(opts.dir, rec.pid)) recordCrash(opts.dir, `pi-loops (pid ${rec.pid}) went away without a clean exit; see ${HOST_LOG}`);
		rec = undefined;
	}
	const spawns = readSpawnLog(opts.dir);
	const action = decideEnsure({
		automation: opts.automation,
		auto: opts.auto,
		stopped: opts.stopped,
		envOff: hostEnv() === "off",
		now: Date.now(),
		spawns,
		host: rec ? { version: rec.version, piVersion: rec.piVersion, followsMine: rec.follows !== undefined && rec.follows === realpathish(opts.packageDir) } : undefined,
		myVersion: opts.myVersion,
		myPiVersion: opts.myPiVersion,
		asked: opts.asked,
		page: opts.page,
		upgrader: spawns.upgradedBy ? { ...spawns.upgradedBy, alive: spawns.upgradedBy.pid === process.pid || (pidAlive(spawns.upgradedBy.pid) && (spawns.upgradedBy.procStart === undefined || procStart(spawns.upgradedBy.pid) === spawns.upgradedBy.procStart)) } : undefined,
	});
	if (action.kind === "upgrade") {
		if (!(await makeWay(opts.dir, rec!, opts))) return { action };
		const started = await startHost(opts, action);
		const now = readHostService(opts.dir);
		if (started.up && now && compareVersions(now.version, opts.myVersion) >= 0) recordUpgrader(opts.dir, undefined);
		return started;
	}
	if (action.kind !== "spawn") return { action };
	if (opts.asked) clearCrashes(opts.dir);
	return startHost(opts, action);
}

async function startHost(opts: EnsureHostOptions, action: EnsureAction): Promise<{ action: EnsureAction; pid?: number; up?: boolean; error?: string }> {
	recordSpawn(opts.dir, { kind: "attempt", by: process.pid });
	let pid: number;
	try {
		pid = spawnHost(opts);
	} catch (err: any) {
		const error = errorText(err);
		recordSpawn(opts.dir, { kind: "outcome", by: process.pid, outcome: "no-node", error });
		return { action, error };
	}
	if (opts.wait === false) return { action, pid };
	const up = await waitForHost(opts.dir, pid, 10_000);
	const ok = up || !!liveHostService(opts.dir);
	if (!ok && readUiPrefs(opts.dir).host === "stopped") {
		recordSpawn(opts.dir, { kind: "outcome", by: process.pid, outcome: "stopped" });
		return { action, pid, up: false, error: "pi-loops was stopped by hand while it started" };
	}
	recordSpawn(opts.dir, { kind: "outcome", by: process.pid, outcome: ok ? "up" : "died", error: ok ? undefined : `pi-loops (pid ${pid}) exited during startup; see ${HOST_LOG}` });
	return { action, pid, up: ok };
}
