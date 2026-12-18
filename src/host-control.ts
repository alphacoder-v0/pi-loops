/**
 * The always-on host: a `node` process running `src/host.ts` that runs every loop, rule check and
 * MCP push for one loops directory. A pi window starts it when there is automation to run
 * (`ensureHost`), and it never yields to one. `host-service.json` names the running host;
 * `host.log` is its output.
 */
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
import { copyVersion } from "./handover.ts";
import { DEFAULT_TICK_MS } from "./ticker.ts";
import { NOT_LEAVING, askHost, hostSocketPath, ownedSocket, type StopReason } from "./host-control-channel.ts";
import { formatLocal, stamp } from "./schedule.ts";
import { previewRedacted } from "./redact.ts";
import { readUiPrefs } from "./ui-prefs.ts";
import { realpathish } from "./paths.ts";
import { errorText } from "./error-text.ts";

export const HOST_LOG = "host.log";

/**
 * MCP servers the host can do something with: a push either injects (inbox) or is evaluated
 * against rules — a tool-only server with no rules is nothing to stay up for.
 */
export function hostPushWork(servers: Array<{ injectSummary?: boolean; injectAndRun?: boolean }>, enabledRules: number): number {
	return servers.filter((s) => s.injectSummary || s.injectAndRun || enabledRules > 0).length;
}

/**
 * `node [--experimental-strip-types] --import <register> <host-entry.mjs>`: TypeScript needs the flag
 * before Node 23.6. The entry is the `.mjs` and not `host.ts` on purpose — under an npm install this
 * package sits below node_modules, where Node refuses to strip types at all and only the jiti route
 * inside src/ts-entry.mjs can open the file.
 *
 * `--import` takes a module specifier, not a filesystem path: on Windows a `C:\…` path parses as the
 * URL scheme `c:` and Node refuses it, so the register file is a `file://` URL on every platform.
 */
export function hostSpawnArgs(nodeVersion: string, registerPath: string, entryPath: string): string[] {
	const [major, minor] = nodeVersion.replace(/^v/, "").split(".").map(Number);
	const strip = major < 23 || (major === 23 && minor < 6) ? ["--experimental-strip-types"] : [];
	return [...strip, "--import", pathToFileURL(registerPath).href, entryPath];
}

/** Where pi itself lives, for the host's module resolver: `<pi package>/dist/bundle/cli.js` is what runs us. */
export function piPackageDir(argv1 = process.argv[1]): string | undefined {
	if (!argv1) return undefined;
	try {
		argv1 = fs.realpathSync(argv1); // `pi` is usually a bin symlink into the package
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
	/** Who starts it, said by `pi-loops status`: its environment is theirs. Default: this process. */
	startedBy?: string;
	/** The handing-off pi's model and thinking level: the host's defaults for unpinned work. */
	model?: string;
	thinking?: string;
	node?: string;
	nodeVersion?: string;
	/** The runtime to find node for, when not this process's (a test). */
	runtime?: Runtime;
	/** A person started it by name: with `[host] auto = false` it stays until stopped, not only while a window is open. */
	asked?: boolean;
	/**
	 * The pid of the process this one is started to replace (src/handover.ts): while that process
	 * runs, this one asks it to make way once it is ready to claim. `spawnHost` starts it detached,
	 * so it is not a service manager's, whatever started the one it replaces.
	 */
	succeeds?: number;
	/** `spawnHost` only: called when the started process has ended. */
	onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
}

/** An executable `node` in one of `pathEnv`'s directories, for a pi that is not running under node itself. */
export function nodeOnPath(pathEnv: string = process.env.PATH ?? "", isExecutable: (file: string) => boolean = (file) => {
	try {
		fs.accessSync(file, fs.constants.X_OK);
		return fs.statSync(file).isFile();
	} catch {
		return false; // not there, or not ours to run
	}
}, cwd: string = process.cwd()): string | undefined {
	// Absolute entries only: a relative one (`.`, `node_modules/.bin`) resolves against the project pi
	// was opened in, and would run a binary from an untrusted checkout. So would an absolute one that
	// `bun run`, `npx` or direnv put there: anything inside that project, or under a node_modules.
	// The project is the repository around cwd (its nearest `.git` below home), compared by real path so
	// a symlink into it counts. Not when pi was opened in the home directory or at the root: that is
	// no project, and node itself (nvm, fnm, a local prefix) lives under home.
	const real = (p: string): string => {
		try {
			return fs.realpathSync(p);
		} catch {
			return path.resolve(p); // not there: compared as written
		}
	};
	const project = projectRoot(real(cwd), real(os.homedir()));
	const projects = (d: string) => d.split(path.sep).includes("node_modules") || (project !== undefined && (d === project || d.startsWith(project + path.sep)));
	const names = process.platform === "win32" ? ["node.exe", "node"] : ["node"];
	return pathEnv
		.split(path.delimiter)
		.filter((d) => d && path.isAbsolute(d) && !projects(real(d)))
		.flatMap((d) => names.map((name) => path.join(d, name)))
		.find(isExecutable);
}

/** The repository `dir` is in (its nearest ancestor with `.git`, below home), else `dir`; none for home or the root. */
function projectRoot(dir: string, home: string): string | undefined {
	if (dir === home || dir === path.parse(dir).root) return undefined;
	for (let at = dir; at !== home && at !== path.parse(at).root; at = path.dirname(at)) {
		if (fs.existsSync(path.join(at, ".git"))) return at;
	}
	return dir;
}

/**
 * The process pi runs in: its binary, its node version, and what it is when that binary does not run a
 * script it is given. Under bun it is not node; in a single executable application that embeds node
 * (Raft's agent runner is one) it runs only its own script, so `<binary> <entry>` fails.
 */
export interface Runtime {
	execPath: string;
	version: string;
	notNode?: "bun" | "a single executable application";
}

/** This process's runtime: `versions` and `sea` are this process's own unless a test gives others. */
export function thisRuntime(versions: { bun?: string } = process.versions as { bun?: string }, sea: boolean = isSea()): Runtime {
	const notNode = versions.bun ? "bun" : sea ? "a single executable application" : undefined;
	return { execPath: process.execPath, version: process.version, ...(notNode ? { notNode } : {}) };
}

/** What `node --version` prints for `file`. */
function nodeVersionOf(file: string): string {
	return execFileSync(file, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000, cwd: os.homedir(), windowsHide: true }).trim();
}

/**
 * The node that runs a script for this process (the background, the launcher): its own binary, or,
 * when that binary is not one that runs a script, the node on PATH, resolved once so the file that is
 * probed is the file that is started.
 */
export function scriptNode(runtime: Runtime = thisRuntime(), find: () => string | undefined = () => nodeOnPath(), probe: (file: string) => string = nodeVersionOf): { node: string; version: string } {
	if (!runtime.notNode) return { node: runtime.execPath, version: runtime.version };
	const onPath = find();
	if (!onPath) throw new Error(`pi-loops needs node in the background, and pi is running under ${runtime.notNode} with no node on PATH`);
	const found = fs.existsSync(onPath) ? fs.realpathSync(onPath) : onPath;
	const version = probe(found);
	if (!/^v\d+\./.test(version)) throw new Error(`pi-loops needs node in the background, and ${onPath} does not answer like node (${previewRedacted(version, 40)})`);
	return { node: found, version };
}

/**
 * The command line that runs the host: node (`scriptNode`), pi's module resolver, the
 * entry, and the environment it needs. `spawnHost` starts it detached; `pi-loops start --foreground`
 * runs it in the terminal, for a service manager the person set up.
 */
export function hostCommand(opts: SpawnHostOptions): { node: string; args: string[]; env: NodeJS.ProcessEnv } {
	const { node, version: nodeVersion } = opts.node ? { node: opts.node, version: opts.nodeVersion ?? process.version } : scriptNode(opts.runtime);
	const env: NodeJS.ProcessEnv = { ...process.env, PI_LOOPS_STARTED_BY: opts.startedBy ?? `pid ${process.pid}`, PI_LOOPS_DIR: path.resolve(opts.dir), ...(opts.piPackage ? { PI_LOOPS_PI_PACKAGE: opts.piPackage } : {}), ...(opts.model ? { PI_LOOPS_HOST_MODEL: opts.model } : {}), ...(opts.thinking ? { PI_LOOPS_HOST_THINKING: opts.thinking } : {}), ...(opts.asked ? { PI_LOOPS_HOST_ASKED: "1" } : {}) };
	// Only the process that is started to replace another is told so, never one that merely inherits
	// the environment of such a process. And it is not a service manager's because the one it replaces
	// is: `pi-loops start --foreground` says so itself for the process it runs.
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

/** Start the host detached, logging to `host.log`; returns its pid. */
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
	// A spawn failure surfaces on the next tick; without a listener it would crash the quitting pi.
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
	// The host writes host.json itself, under a lock, once it knows no other host is running.
	return child.pid;
}

/**
 * Wait briefly for a spawned host to record itself. `spawn` returns a pid the instant it is called,
 * so a host that dies during module resolution (a `PI_LOOPS_PI_PACKAGE` pointing at the wrong pi,
 * a missing dependency) used to be announced as a successful hand-off, leaving all automation off
 * with nothing but a line in `host.log`.
 */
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
/** A background that cannot start waits the first steps of the one table (src/backoff.ts), then the last of them again. */
const SPAWN_BACKOFF_STEPS = 3;

export interface HostServiceRecord {
	v: 1;
	pid: number;
	/** OS process start time (src/lease.ts procStart), against pid recycling. */
	procStart?: string;
	startedAt: string;
	/** PI_LOOPS_VERSION of the running host. */
	version: string;
	piVersion?: string;
	/** argv entry, for the command-line match hostProcessMatches already does. */
	entry: string;
	node: string;
	/** The loops directory this host serves. */
	dir: string;
	socket: string;
	/** The browser page's address, without its token, once its port is bound. */
	url?: string;
	/** The page's token (`web-token`): `pi-loops status --url` prints the address with it. */
	token: string;
	/** Why the page is not served yet: an older pi-loops page holds the port, or another program does. */
	pageWaiting?: { reason: "older-page" | "other-program"; since: string };
	/** Written by the host on every tick: its loop is turning, whatever its socket says (see decideEviction). */
	tickAt?: string;
	/** "foreground": `pi-loops start --foreground`, under a service manager the person set up. */
	managed: "spawned" | "foreground";
	/** The copy this host hands over to by itself when it is newer (src/handover.ts followsCopy), as a real path. Absent: it follows none, or it is from before the hand-over. */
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

/** Whether `word` is one of the arguments of the process `pid`, its name included; undefined when its command line cannot be read. */
function commandHas(pid: number, word: string): boolean | undefined {
	try {
		return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").includes(word);
	} catch {
		/* no /proc (macOS): ask ps */
	}
	if (process.platform === "win32") return undefined; // no ps: Git's takes no -o, and it would open a console window
	try {
		// ps joins argv with spaces, so an install path with a space in it cannot be split back out:
		// look for the word as a whole word of the line instead.
		const command = ` ${execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).trim()} `;
		return command.includes(` ${word} `);
	} catch {
		return undefined; // gone since the caller looked, or this system shows no command line
	}
}

/** The name of the process `pid` as `ps` gives it, without its arguments; undefined when `ps` cannot say. */
export function psName(pid: number): string | undefined {
	if (process.platform === "win32") return undefined; // no ps: Git's takes no -o, and it would open a console window
	try {
		return execFileSync("ps", ["-o", "comm=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).trim() || undefined;
	} catch {
		return undefined; // gone since the caller looked, or this system has no such `ps`
	}
}

function commandMatches(pid: number, entry: string): boolean {
	return commandHas(pid, entry) ?? true; // liveness is all we can check
}

export function hostServiceAlive(rec: HostServiceRecord): boolean {
	// A start time that cannot be read now (a `ps` that failed to start) is unknown, not a different
	// process (`writerAlive`). Read as a mismatch, one failed `ps` had a window remove a healthy host's
	// record and count a crash; trusted alone, a pid reused since a reboot could be sent SIGKILL.
	return writerAlive(rec.pid, rec.procStart, rec.startedAt) && commandMatches(rec.pid, rec.entry);
}

/** What a failed run's error says when it failed on authentication. */
const AUTH_FAILURE = /\b(401|403|unauthori[sz]ed|authentication|api[ _-]?key|invalid[ _-]?key|no credentials|not logged in)\b/i;

/**
 * A host started by a service manager has its environment, not a shell's: a provider key that is
 * only exported in `.bashrc` is not there. When a run fails on authentication, the error says so, so
 * the failure in `/cron` points at its cause instead of at the job.
 */
export function explainAuthFailure(result: RunnerResult, how: { managed: HostServiceRecord["managed"]; startedBy: string | undefined }): RunnerResult {
	if (result.ok || !AUTH_FAILURE.test(result.errorMessage ?? "")) return result;
	// Started by a window, it has that window's environment, for days: a key exported in another shell
	// since, or in the window's shell after it started, never reached it.
	const whose = how.managed === "foreground" ? "pi-loops was started with --foreground by a service manager, so keys exported only in your shell do not reach it" : `pi-loops in the background has the environment of ${how.startedBy || "the window that started it"}; pi-loops restart from a shell gives it that shell's`;
	return { ...result, errorMessage: `${result.errorMessage} (${whose}; keys saved with pi's /login always reach it)` };
}

/**
 * The record of pi-loops in the background of `dir` while its process runs (`hostServiceAlive`: its
 * pid, start time and command line), else undefined. `self` is for code that runs inside the
 * background (the page): a record naming this process is then this process, and needs no look at the
 * process table. Any other process asks without it: a record naming its own pid there is a stale one
 * whose pid came back to it, and must not read as a live background (a stop would signal itself).
 */
export function liveHostService(dir: string, opts: { self?: boolean } = {}): HostServiceRecord | undefined {
	const rec = readHostService(dir);
	return rec && hostRecordLive(rec, opts) ? rec : undefined;
}

/** Whether `rec` names pi-loops running in the background, by `liveHostService`'s rule, for a caller that holds the record already. */
export function hostRecordLive(rec: HostServiceRecord, opts: { self?: boolean } = {}): boolean {
	if (rec.pid === process.pid) return opts.self === true;
	return hostServiceAlive(rec);
}

export function claimHostService(dir: string, rec: HostServiceRecord, alive: (r: HostServiceRecord) => boolean = hostServiceAlive): { claimed: true } | { claimed: false; other: HostServiceRecord } {
	return withFileLockSync(path.join(dir, HOST_SERVICE_LOCK), () => {
		const other = readHostService(dir);
		if (other && other.pid !== rec.pid && alive(other)) return { claimed: false, other };
		// A record naming a dead host is one that never got to its clean exit: counted here when the new
		// host is the first to find it (a window that found it first removed it and counted it).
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

/**
 * Add what the host learns after its claim (the page's URL, why it waits for its port, the heartbeat)
 * to its own record, and only to its own. A key given as `undefined` is removed.
 */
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
	/**
	 * When a host that had started went away without a clean exit: it crashed (and said so first), a
	 * window found its record naming a dead pid, or a window evicted it. The crash budget: three within
	 * `CRASH_BUDGET.windowMs` pause the host (`pauseEndsAt`), instead of a restart every tick that
	 * aborts every run in flight each time.
	 */
	crashes?: string[];
	/** Set when the crash budget ran out. The pause ends on its own (`pauseEndsAt`), or when a person starts the host (`clearCrashes`). */
	pausedAt?: string;
	/** Pauses in a row, each twice as long as the one before: a host that crashes again as soon as it is back waits longer. */
	pauses?: number;
	/** The last pid a window evicted, so several windows evicting it count one crash. */
	evictedPid?: number;
	/** A newer pi-loops asked the host to make way: older clients do not start their own while it lives. */
	upgradedBy?: { pid: number; version: string; procStart?: string };
}

/**
 * Crashes inside this window that pause the host. Sized to the respawn cadence: a pi window restarts
 * a dead host on its 30 s tick, so three back-to-back crashes take about 90 s, and a 60 s window
 * could never catch them.
 */
export const CRASH_BUDGET = { count: 3, windowMs: 5 * 60_000 };

/**
 * How long a crash-pause lasts: half an hour, doubled for each pause in a row, a day at most. A pause
 * that lasted until a person came back stopped every project's loops for one bad one, overnight; a
 * pause that ends lets them run again between the crashes.
 */
export const CRASH_PAUSE = { firstMs: 30 * 60_000, maxMs: 24 * 60 * 60_000 };

/** When the pause in `log` ends, if it is paused. */
export function pauseEndsAt(log: Pick<HostSpawnLog, "pausedAt" | "pauses">): number | undefined {
	if (!log.pausedAt) return undefined;
	const n = Math.max(1, log.pauses ?? 1);
	return Date.parse(log.pausedAt) + Math.min(CRASH_PAUSE.firstMs * 2 ** (n - 1), CRASH_PAUSE.maxMs);
}

/** What a crash-pause is, in the words every surface uses for it; `start` is how that surface spells the start command. */
export function crashPauseText(log: Pick<HostSpawnLog, "pausedAt" | "pauses">, start: "/pi-loops start" | "pi-loops start"): string {
	const ends = pauseEndsAt(log);
	return `pi-loops stopped unexpectedly ${CRASH_BUDGET.count} times within ${CRASH_BUDGET.windowMs / 60_000} minutes — see ${HOST_LOG}; it tries again at ${ends === undefined ? "?" : formatLocal(ends)}, or ${start} resumes it now`;
}

/** Whether the host is paused at `now` by its crash budget. */
export function crashPaused(log: Pick<HostSpawnLog, "pausedAt" | "pauses">, now: number): boolean {
	const ends = pauseEndsAt(log);
	return ends !== undefined && now < ends;
}

/** How many crashes count against the budget at `now`; the host is paused when that reaches the count. */
export function recentCrashes(log: HostSpawnLog, now: number): number {
	return (log.crashes ?? []).filter((at) => now - Date.parse(at) < CRASH_BUDGET.windowMs).length;
}

/** How long after a crash `pi-loops status` still says its reason (`recentCrashReason`). */
export const CRASH_SAID_MS = 60 * 60_000;

/**
 * Pure. Why pi-loops last went away, when its newest crash is under an hour old: what `pi-loops
 * status` adds when pi-loops is not running and nothing else says why. A version that crashes after
 * it took over leaves no background until a pi opens, and with no window open this is the one word
 * of it. A start that came up since has cleared the reason (`recordSpawn`).
 */
export function recentCrashReason(log: Pick<HostSpawnLog, "crashes" | "lastError">, now: number): string | undefined {
	const newest = log.crashes?.at(-1);
	if (!log.lastError || newest === undefined) return undefined;
	const age = now - Date.parse(newest);
	return age >= 0 && age < CRASH_SAID_MS ? log.lastError : undefined;
}

/** Record a host going away uncleanly, with why. Synchronous and locked: the crashing host calls it on its way out. */
export function recordCrash(dir: string, reason: string, now = Date.now()): HostSpawnLog {
	return withSpawnLog(dir, (log, save) => {
		log.crashes = [...(log.crashes ?? []), stamp(now)].slice(-10);
		log.lastError = reason;
		const ended = pauseEndsAt(log);
		if (recentCrashes(log, now) >= CRASH_BUDGET.count && (ended === undefined || now >= ended)) {
			// In a row: the last pause ended within a day. Later than that, this is a new run of crashes.
			log.pauses = ended !== undefined && now - ended < CRASH_PAUSE.maxMs ? (log.pauses ?? 1) + 1 : 1;
			log.pausedAt = stamp(now);
		}
		save();
		return log;
	});
}

/** True for the first caller to evict `pid`: the eviction is counted once, however many windows made it. */
function claimEviction(dir: string, pid: number): boolean {
	return withSpawnLog(dir, (log, save) => {
		if (log.evictedPid === pid) return false;
		log.evictedPid = pid;
		save();
		return true;
	});
}

/** A person started the host by name: the crash budget and any upgrade claim start over. */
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

/** Record which newer pi-loops asked the host to make way (see `HostSpawnLog.upgradedBy`). */
export function recordUpgrader(dir: string, upgrader: { pid: number; version: string; procStart?: string } | undefined): void {
	withSpawnLog(dir, (log, save) => {
		if (upgrader) log.upgradedBy = upgrader;
		else if (!log.upgradedBy) return;
		else delete log.upgradedBy;
		save();
	});
}

/** `change` the spawn log under its lock; it calls `save` when it changed the log. */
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

/** The consecutive failures at the attempts' tail: a died or no-node counts, an eviction is skipped
 * (it was this process's own doing, not the spawn's), anything else ends the count. */
function tailFailures(attempts: HostSpawnLog["attempts"]): number {
	let failures = 0;
	for (const a of [...attempts].reverse()) {
		if (a.outcome === "evicted") continue;
		if (a.outcome === "died" || a.outcome === "no-node") failures++;
		else break;
	}
	return failures;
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
			const failures = tailFailures(log.attempts);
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

/**
 * What waits on pi-loops in the background. `closedSessionJobs`: enabled plain jobs of conversations
 * no window holds, which it fires. `closedMailboxes`: closed conversations with rows waiting.
 * `openAnswers`: a person's yes that waits to run or runs, which only it runs.
 */
export interface HostWork { loops: number; rules: number; pushServers: number; closedSessionJobs?: number; closedMailboxes?: number; openAnswers?: number }

/** Whether anything waits on pi-loops in the background: what starts it, and what makes a pause news. */
export function hasHostWork(work: HostWork): boolean {
	return !!(work.loops || work.rules || work.pushServers || work.closedSessionJobs || work.closedMailboxes || work.openAnswers);
}

/** `HostWork` counted from what a window reads: enabled jobs and rules, the push servers' work, closed conversations (`closed`), their mailboxes and the inbox's open answers. */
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
	/** `followsMine`: the host hands over by itself to the copy this caller was loaded from. */
	host?: { version: string; piVersion?: string; followsMine?: boolean };
	myVersion: string;
	/** The window's runtime version, only if the window can pass that installation to the background. */
	myPiVersion?: string;
	/** A person asked for the host by name (`/cron host start`, `pi-loops host start`): start it even with nothing to run, `[host] auto = false` or a backoff pending. */
	asked?: boolean;
	/** `pi-loops` opening the browser page: the page is work to start for, and nothing more (no `asked`, so `[host] auto = false` still ends it with the last window). */
	page?: true;
	/** The newer pi-loops that last asked a host to make way, and whether its process is alive. */
	upgrader?: { pid: number; version: string; alive: boolean };
}

/** Why a newer window leaves an older background alone (`decideEnsure`): it hands over to the window's copy by itself. */
export const HANDS_OVER_ITSELF = "pi-loops in the background hands over to this version by itself";

/**
 * Why a window starts nothing, as a word every reader switches on, beside the line a person reads
 * (`reason`). A crash pause also carries its own words (`pause`), which the badge shows.
 */
export type EnsureNone =
	| { kind: "none"; why: "env-off" | "hands-over" | "running" | "nothing" | "newer" | "stopped" | "backing-off" | "starting"; reason: string }
	| { kind: "none"; why: "paused"; reason: string; pause: string };
export type EnsureAction = EnsureNone | { kind: "spawn" } | { kind: "upgrade" };

/** The decision when a host process answers: leave it, hand over to it, or upgrade it. */
function ensureWithHost(input: EnsureInput): EnsureAction {
	const host = input.host!;
	const cmp = compareVersions(input.myVersion, host.version);
	// It looks at that copy every tick and waits for its runs in flight; making way now would cut them (#299).
	if (cmp > 0 && host.followsMine && !input.asked) return { kind: "none", why: "hands-over", reason: HANDS_OVER_ITSELF };
	if (cmp > 0 || (cmp === 0 && input.myPiVersion !== undefined && host.piVersion !== undefined && compareVersions(input.myPiVersion, host.piVersion) > 0)) return { kind: "upgrade" };
	return { kind: "none", why: "running", reason: "running" };
}

/** `nothing to run`: an unasked start with no work and no page. */
function ensureNothing(input: EnsureInput): EnsureAction | undefined {
	return !input.asked && !input.page && !hasHostWork(input.automation) ? { kind: "none", why: "nothing", reason: "nothing to run" } : undefined;
}

/** `newer`: a newer client that asked the old host to make way starts its own. */
function ensureNewer(input: EnsureInput): EnsureAction | undefined {
	// The newer client that asked the old host to make way starts its own; an older one starting the
	// old code in the gap is how two versions traded the host back and forth, aborting runs each time.
	return input.upgrader?.alive && compareVersions(input.myVersion, input.upgrader.version) < 0 ? { kind: "none", why: "newer", reason: `a newer pi-loops (pid ${input.upgrader.pid}) is already running` } : undefined;
}

/** `paused`: an unasked start inside the crash pause. */
function ensurePaused(input: EnsureInput): EnsureAction | undefined {
	if (input.asked || !crashPaused(input.spawns, input.now)) return undefined;
	const pause = crashPauseText(input.spawns, "/pi-loops start");
	return { kind: "none", why: "paused", reason: `paused: ${pause}`, pause };
}

/** `stopped`: a person's stop, which even an asked start reads first. */
function ensureStopped(input: EnsureInput): EnsureAction | undefined {
	// `[host] auto = false` does not keep a window from starting it: it makes the process leave once
	// no window is open (`leavesWithWindows`), as 0.22.8 ran loops only while a pi was open.
	return input.stopped ? { kind: "none", why: "stopped", reason: "stopped (/pi-loops start resumes it)" } : undefined;
}

/** `backing-off`: an unasked start inside the spawn backoff. */
function ensureBackingOff(input: EnsureInput): EnsureAction | undefined {
	return !input.asked && !input.page && input.spawns.notBefore && input.now < Date.parse(input.spawns.notBefore) ? { kind: "none", why: "backing-off", reason: `backing off until ${input.spawns.notBefore}` } : undefined;
}

/** `starting`: a start already in flight, whoever asked. */
function ensureStarting(input: EnsureInput): EnsureAction | undefined {
	return input.spawns.attempts.some((a) => a.outcome === undefined && input.now - Date.parse(a.at) < 10_000 && input.now >= Date.parse(a.at)) ? { kind: "none", why: "starting", reason: "a start is in progress" } : undefined;
}

/** The no-host gates in their reading order: the first that answers is the answer. */
const ENSURE_GATES: readonly ((input: EnsureInput) => EnsureAction | undefined)[] = [ensureNothing, ensureNewer, ensurePaused, ensureStopped, ensureBackingOff, ensureStarting];

export function decideEnsure(input: EnsureInput): EnsureAction {
	if (input.envOff) return { kind: "none", why: "env-off", reason: "PI_LOOPS_HOST=off" };
	if (input.host) return ensureWithHost(input);
	for (const gate of ENSURE_GATES) {
		const action = gate(input);
		if (action) return action;
	}
	return { kind: "spawn" };
}

/** How long a window-started process waits for the window that started it to announce itself before it may leave for want of one. */
export const WINDOWS_GRACE_MS = 60_000;

/**
 * Pure. Whether the background process leaves because no pi window is open: `[host] auto = false`
 * means what it meant in 0.22.8, loops run only while a window is open. The first window starts the
 * process (as `auto = true` does) and the last one closing ends it; nothing runs with none open. One a
 * service manager runs (`pi-loops start --foreground`) is the person's to stop and stays. `windows`
 * is the live pi windows that hold a lease on this machine; `upForMs` gives the window that started the
 * process its first tick to be listed.
 */
export function leavesWithWindows(input: { auto: boolean; managed: HostServiceRecord["managed"]; windows: number; upForMs: number; asked?: boolean }): boolean {
	return !input.auto && !input.asked && input.managed !== "foreground" && input.windows === 0 && input.upForMs >= WINDOWS_GRACE_MS;
}

/**
 * Pure. The windows `[host] auto = false` waits for: terminal windows that hold a lease, the page's
 * pis, and tabs on the page. A page pi still starting, or one a terminal took its conversation from,
 * holds no lease, so the pool lists it; one that holds a lease is counted once.
 */
export function openWindows(input: { terminalPids: Iterable<number>; pageChildPids: Iterable<number>; tabs: number }): number {
	return new Set([...input.terminalPids, ...input.pageChildPids]).size + input.tabs;
}

/**
 * Whether three unanswered probes mean a wedged host. Only with a second signal: the host writes a
 * heartbeat into its record every tick, so a socket that does not answer while the heartbeat is
 * fresh is a host that runs with a broken control channel (a removed socket, a temp-dir cleaner) —
 * killing that one only to start another with the same broken channel looped every ~100 s.
 */
export function decideEviction(input: { failures: number; probeOk: boolean; fromTick: boolean; pidMatches: boolean; heartbeatFresh?: boolean }): { failures: number; evict: boolean; channelBroken?: boolean } {
	if (input.probeOk) return { failures: 0, evict: false };
	if (!input.fromTick) return { failures: input.failures, evict: false };
	const failures = input.failures + 1;
	if (failures < 3 || !input.pidMatches) return { failures, evict: false };
	if (input.heartbeatFresh) return { failures, evict: false, channelBroken: true };
	return { failures: 0, evict: true };
}

/** A heartbeat younger than three ticks is a host whose loop still turns. */
export function heartbeatFresh(rec: Pick<HostServiceRecord, "tickAt">, now: number, tickMs = DEFAULT_TICK_MS): boolean {
	return !!rec.tickAt && now - Date.parse(rec.tickAt) < 3 * tickMs;
}

/** SIGTERM, then SIGKILL after the grace, and the record removed. Records nothing: the caller says what this was. */
async function terminateHost(dir: string, pid: number, opts: { graceMs?: number; kill?: (pid: number, signal: NodeJS.Signals) => void; alive?: (pid: number) => boolean } = {}): Promise<void> {
	const kill = opts.kill ?? ((target, signal) => process.kill(target, signal));
	const alive = opts.alive ?? pidAlive;
	try {
		kill(pid, "SIGTERM");
	} catch (err: any) {
		if (err?.code !== "ESRCH") throw err;
		/* ESRCH means it exited before the signal arrived. */
	}
	const deadline = Date.now() + (opts.graceMs ?? 10_000);
	while (alive(pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
	if (alive(pid)) {
		try {
			kill(pid, "SIGKILL");
		} catch (err: any) {
			if (err?.code !== "ESRCH") throw err;
			/* ESRCH means it exited before the signal arrived. */
		}
	}
	removeHostService(dir, pid);
}

export async function evictHost(dir: string, pid: number, opts: Parameters<typeof terminateHost>[2] = {}): Promise<void> {
	await terminateHost(dir, pid, opts);
	// Every window counts its own unanswered probes, so several evict one wedged process together:
	// the first to get here counts the crash, once per pid. Who removed the record says nothing, since
	// a process that still turns removes its own on SIGTERM.
	if (!claimEviction(dir, pid)) return;
	recordSpawn(dir, { kind: "outcome", by: process.pid, outcome: "evicted" });
	recordCrash(dir, `pi-loops (pid ${pid}) stopped answering and its heartbeat stopped; it was replaced`);
}

/**
 * Pure. Whether an upgrade that got no answer stops the old process with a signal. Only when its
 * control socket is not there as ours, so the request can never arrive, and the process has ticked.
 * A process with no tick yet is still starting: it binds its socket before its first tick. A socket
 * that is there but did not answer is a busy process, and the next tick asks again.
 */
export function upgradeNeedsSignal(input: { answered: boolean; socketOurs: boolean; ticked: boolean }): boolean {
	return !input.answered && !input.socketOurs && input.ticked;
}

/**
 * How long a restart or an upgrade lets a turn in the browser page finish before the process leaves
 * anyway (`waitForPageTurns`). A plain stop and a signal do not wait.
 */
export const PAGE_TURN_WAIT_MS = 120_000;

/**
 * How long the side that asked for a restart or an upgrade waits for the old process to go: the
 * page's turns, then the shutdown, which gives up on its own after 10 s, and room to spare. A
 * restart that gives up sends SIGKILL, so this must outlast `PAGE_TURN_WAIT_MS`.
 */
export const LEAVE_WAIT_MS = PAGE_TURN_WAIT_MS + 60_000;

/** What `pi-loops restart` and `/pi-loops restart` say before they wait. */
export const RESTART_WAIT_LINE = `waiting up to ${PAGE_TURN_WAIT_MS / 60_000} min for a turn in the browser page to finish…`;

/** Whether a stop waits for the page's turns: a restart and an upgrade do, a person's plain stop does not. */
export function stopWaitsForPage(reason: StopReason): boolean {
	return reason === "restart" || reason === "upgrade";
}

/**
 * Wait until no conversation in the page is busy (a turn or a compaction), at most `boundMs`. Says
 * once that it waits and once if it gives up; "idle" when nothing was busy or everything finished.
 */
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
	/** The version of the process that asks. */
	myVersion: string;
	/** How long to wait for the old process to leave; `LEAVE_WAIT_MS` unless a test says. */
	leaveWaitMs?: number;
	/**
	 * Called once when the old process is still there after `leaveNoticeMs` (2 s): it is letting a
	 * turn in the page finish, and a person waiting on this call is told why.
	 */
	onLeaveWait?: () => void;
	leaveNoticeMs?: number;
	/** false: ask and return at once, with false. */
	wait?: boolean;
}

/**
 * Ask the older process that `old` names to make way for this one, and wait until it has left.
 * True when no live process holds the record afterwards. This process is recorded as the one that
 * asked first, which holds older clients back from starting their own in the gap (`upgradedBy`).
 * The old process may first let a turn in the page finish. One that refuses the request
 * (`NOT_LEAVING`) is not waited for. One whose control socket is gone, so
 * that the request can never arrive, is stopped with a signal (`upgradeNeedsSignal`).
 */
export async function makeWay(dir: string, old: HostServiceRecord, opts: MakeWayOptions): Promise<boolean> {
	recordUpgrader(dir, { pid: process.pid, version: opts.myVersion, procStart: procStart(process.pid) });
	const upgradeAnswered = await askHost(dir, { op: "upgrade" });
	// Refused: the old process stays, so there is no leave to wait for.
	if (upgradeAnswered?.ok && upgradeAnswered.note === NOT_LEAVING) return false;
	// A quitting window asks and goes. The claim above holds older windows back; the next window,
	// or the next `pi-loops`, starts this version once the old process has left.
	if (opts.wait === false) return false;
	// SIGTERM needs no socket. Without it, each tick waits the whole bound for a process that never
	// got the request. Not a crash: the process was working, so the crash budget is not touched.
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
	/**
	 * Whether a start waits for the process to record itself (up to 10 s). Every caller waits but a
	 * window that is quitting: it has nothing to do with the answer, and waiting made quitting slow.
	 * Not waiting leaves the spawn log's attempt open, which the next window reads as a start in
	 * progress for 10 s, and `up` undefined.
	 */
	wait?: boolean;
}

/**
 * Why no page is coming after `ensureHost` answered `out`, or undefined when one is: pi-loops runs,
 * hands over to this version by itself, was started, or a window is starting it right now. Each of
 * those is worth waiting for; any other answer is said at once.
 */
export function noPageComing(out: { action: EnsureAction; error?: string }): string | undefined {
	if (out.error !== undefined) return out.error;
	const a = out.action;
	return a.kind === "none" && a.why !== "running" && a.why !== "hands-over" && a.why !== "starting" ? a.reason : undefined;
}

/** Why a window's loops are not running in the background right now, when it knows: it could not start, it keeps crashing and is paused, or it runs but its control socket does not answer. */
export interface HostState { readonly kind: "start-failed" | "crash-paused" | "channel-broken"; readonly detail: string }

/** A host state's words on the badge. */
export const HOST_STATE_BADGE = { "start-failed": "loops paused: pi-loops could not start", "crash-paused": "loops paused: pi-loops keeps crashing", "channel-broken": "pi-loops is not answering" } as const;

/** A host state as one line, where a line has room for its reason. */
export function hostProblemLine(state: HostState | undefined): string | undefined {
	return state ? `${HOST_STATE_BADGE[state.kind]} — ${state.detail}` : undefined;
}

/**
 * Why loops, checks and the plain jobs of closed conversations will not run right now, or undefined
 * while pi-loops runs in the background or is about to. One answer for the badge, the `/cron`
 * listing, the session-start line and `/cron host`: a stop by hand, `PI_LOOPS_HOST=off`, a crash
 * pause and a start that failed each pause everything, and each used to leave a surface saying it
 * would run. `[host] auto = false` pauses nothing while a window is open: the window starts the
 * process, and it leaves with the last window (`leavesWithWindows`).
 */
export function hostPauseReason(f: { live: boolean; stopped: boolean; envOff: boolean; spawns: Pick<HostSpawnLog, "pausedAt" | "pauses">; state: HostState | undefined; now: number }): string | undefined {
	if (f.live) return undefined;
	if (f.stopped) return "pi-loops is stopped — /pi-loops start";
	if (f.envOff) return "PI_LOOPS_HOST=off in this pi's environment";
	if (crashPaused(f.spawns, f.now)) return crashPauseText(f.spawns, "/pi-loops start");
	if (f.state?.kind === "start-failed") return `pi-loops could not start — ${f.state.detail}`;
	return undefined;
}

/** Whether a new problem line (`hostProblemLine`) is a warning of its own: a start that failed and a crash pause are said by the pause line, in the same words, once. */
export function problemIsNews(before: string | undefined, now: string | undefined, state: HostState | undefined): boolean {
	return !!now && now !== before && state?.kind !== "start-failed" && state?.kind !== "crash-paused";
}

/**
 * A window's next `HostState` after `ensureHost` answered `out`. A start it waited on clears it or
 * says why it failed; one it did not wait on is the next window's to see. A background that runs,
 * hands over to this version by itself, has nothing to run or is newer clears it; a backoff is a
 * start that failed (`startError` says why), a crash pause is a pause. Every other answer leaves it.
 */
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

/** The upgrader of record as decideEnsure reads it, with whether its process is still there: this
 * one, or a live pid whose start stamp is the recorded one. */
function upgraderOf(spawns: HostSpawnLog): (NonNullable<HostSpawnLog["upgradedBy"]> & { alive: boolean }) | undefined {
	if (!spawns.upgradedBy) return undefined;
	const up = spawns.upgradedBy;
	return { ...up, alive: up.pid === process.pid || (pidAlive(up.pid) && (up.procStart === undefined || procStart(up.pid) === up.procStart)) };
}

/** An embedded runtime can be newer than the package that every replacement would load. */
function upgradeRuntime(opts: EnsureHostOptions, running?: string): string | undefined {
	const { myPiVersion, piPackage } = opts;
	if (!running || !myPiVersion || !piPackage || compareVersions(myPiVersion, running) <= 0) return undefined;
	if (copyVersion(piPackage) !== myPiVersion) return undefined;
	try {
		return fs.statSync(path.join(piPackage, "dist", "index.js")).isFile() ? myPiVersion : undefined;
	} catch {
		return undefined; // An installer can remove the entry file between checks.
	}
}

/**
 * Make sure the host is running when there is automation for it: start it, ask an older one to make
 * way for this version, or leave it alone (src/host-control.ts decideEnsure decides which). Never
 * throws: a host that cannot start is a result, recorded in the spawn log with its backoff.
 */
export async function ensureHost(opts: EnsureHostOptions): Promise<{ action: EnsureAction; pid?: number; up?: boolean; error?: string }> {
	let rec = readHostService(opts.dir);
	// A clean exit removes the record, so one naming a dead process is a host that crashed, was killed
	// (SIGKILL, OOM) or lost power: counted against the crash budget once, then cleared.
	if (rec && !hostRecordLive(rec)) {
		// Only the caller that removes it counts it: several windows find the same dead record at once.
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
		myPiVersion: upgradeRuntime(opts, rec?.piVersion),
		asked: opts.asked,
		page: opts.page,
		upgrader: upgraderOf(spawns),
	});
	if (action.kind === "upgrade") {
		// Start this version at once after the old process has gone: the gap until the next tick is
		// where an older window used to start the old code again.
		if (!(await makeWay(opts.dir, rec!, opts))) return { action };
		const started = await startHost(opts, action);
		// This version's host is up: the claim that held older clients back has done its job. Only then:
		// the one that answers can still be the old host, slow to leave, and the claim must outlive it.
		const now = readHostService(opts.dir);
		if (started.up && now && compareVersions(now.version, opts.myVersion) >= 0) recordUpgrader(opts.dir, undefined);
		return started;
	}
	if (action.kind !== "spawn") return { action };
	if (opts.asked) clearCrashes(opts.dir);
	return startHost(opts, action);
}

/** Start the host and, unless `opts.wait` is false, wait for it to record itself. */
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
	// A second host that lost the claim exits 0 at once: it is not a failed start, the winner is up.
	const ok = up || !!liveHostService(opts.dir);
	// One that found the stop mark a person set meanwhile left as asked (src/host.ts): not a failure to back off from.
	if (!ok && readUiPrefs(opts.dir).host === "stopped") {
		recordSpawn(opts.dir, { kind: "outcome", by: process.pid, outcome: "stopped" });
		return { action, pid, up: false, error: "pi-loops was stopped by hand while it started" };
	}
	recordSpawn(opts.dir, { kind: "outcome", by: process.pid, outcome: ok ? "up" : "died", error: ok ? undefined : `pi-loops (pid ${pid}) exited during startup; see ${HOST_LOG}` });
	return { action, pid, up: ok };
}
