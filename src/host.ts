/**
 * The always-on host — pi-loops with no pi window, one per loops directory. A pi window starts it
 * when there is automation to run (`ensure` in src/pi-loops.ts) and it never yields to one: it runs
 * every loop, checks every rule and evaluates MCP pushes, with the same stores, the same in-process
 * sub-agent runner (pi's SDK) and its own MCP client instances. A rule's result goes to the window
 * holding the conversation that created the rule, or to the inbox marked for it. After a reboot it
 * starts again when a pi opens, or when a service manager the person set up runs
 * `pi-loops start --foreground`. It serves the browser page (src/page-server.ts): one pi per open
 * conversation (src/page-children.ts), and the Background view of what it is doing.
 *
 *   node --import <pkg>/src/register-pi.mjs <pkg>/src/host-entry.mjs   (env: PI_LOOPS_DIR, PI_LOOPS_PI_PACKAGE)
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { ModelRuntime, SettingsManager, VERSION as PI_VERSION, getAgentDir, readStoredCredential, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import { loadConfig, pageLocalUrl, pageOnLoopback, defaultLoopsDir, pagePortOf } from "./config.ts";
import { scheduleWords, stamp } from "./schedule.ts";
import { healHostChannel, hostSocketPath, recentRun, requestQueues, serveHostChannel, stopRunFrom, type HandoverAnswer, type HostChannelHandlers } from "./host-control-channel.ts";
import { HOST_LOG, claimHostService, explainAuthFailure, crashPaused, crashPauseText, hostServiceNames, leavesWithWindows, makeWay, openWindows, stopWaitsForPage, waitForPageTurns, readSpawnLog, recordCrash, recordSpawn, recordUpgrader, removeHostService, spawnHost, updateHostService, type HostServiceRecord } from "./host-control.ts";
import { ChildPool } from "./page-children.ts";
import { piCommand } from "./platform.ts";
import { type HostStatus, lanAddresses, openForLaunch, type PageServer, ring as ringChild, type RuleRow, sessionRows, startPageServer, unsentPersonRows, webToken } from "./page-server.ts";
import { piPackage } from "./pi-resolver.mjs";
import { RequestStore } from "./requests.ts";
import { pruneSeen, readSeen, projectsSince } from "./seen.ts";
import { LeaseStore, holderAlive, openWindowPids, procStart } from "./lease.ts";
import { waitingLanes } from "./ask.ts";
import { sessionTitle, shortSessionId } from "./session-head.ts";
import { openStores } from "./stores.ts";
import { THINKING_LEVELS, thinkingLevelOrUndefined } from "./thinking.ts";
import { logText, rotateInPlace } from "./log.ts";
import { createHostRuntime } from "./host-runtime.ts";
import { Ticker, HOST_RIDERS, HANDOVER_RIDER, BACKGROUND_RIDERS, type Riders } from "./ticker.ts";
import { McpPool } from "./mcp-pool.ts";
import { deliveryOf } from "./push.ts";
import { ruleLook } from "./check-tick.ts";
import { McpSource, droppedNotificationMessage, loadMcpConfigFiles, mcpTaken, mcpToolDefinitions, mcpTokenResolver, type McpNotification, type McpServerConfig } from "./mcp.ts";
import { failingJobs } from "./job-health.ts";
import { jobRuns, listedJobs, listedNextRun, nextDue } from "./job-status.ts";
import { loopLabel } from "./job-lines.ts";
import { previewRedacted, redact } from "./redact.ts";
import { parentRuntimeFlags, type SubagentRunner } from "./runner.ts";
import type { SessionSnapshot } from "./job-owner.ts";
import type { HostSnapshot, PageOpened, PageOpenRequest } from "./host-control-channel.ts";
import { GuardSeats } from "./guard.ts";
import { createInProcessRunner, releaseLoadedResources } from "./sdk-runner.ts";
import { sessionExists } from "./store.ts";
import { realpathish, sameProject } from "./paths.ts";
import { isExactlyTrusted, isTrustedByPi } from "./trust.ts";
import { PI_LOOPS_VERSION } from "./version.ts";
import { readUiPrefs, writeUiPref } from "./ui-prefs.ts";
import { lastChecks } from "./check-run.ts";
import { holdRider } from "./upgrade-hold.ts";
import { HANDOVER_EXIT, HANDOVER_WHY, SUCCESSOR_KILL_MS, SUCCESSOR_START_MS, askingLine, clockTime, decideHandover, endingLine, failedLine, followsCopy, handedLine, handoverAnswer, handoverFailed, handoverLine, handoverStatus, holdsRuns, leavingForLine, lookAtCopy, notLeftLine, readyLine, refusesLeave, retryAt, stayingLine, stopsLateSuccessor, succeedsPid, successorStep, successorWhy, tookOverLine, type HandoverAction, type HandoverState } from "./handover.ts";
import { piTooOld } from "./pi-floor.ts";
import { errorText } from "./error-text.ts";

// The oldest pi this code runs with, as the extension checks it before it loads (src/extension-entry.ts).
// Thrown before anything is read or written: src/host-entry.mjs prints the sentence and leaves with
// 78, and a process that was started to replace another has then asked nothing of it.
const tooOld = piTooOld(PI_VERSION);
if (tooOld) throw new Error(tooOld);
/**
 * The pid this process was started to replace (src/handover.ts), from `PI_LOOPS_SUCCEEDS`. Removed
 * from the environment at once: no child of this process (a page's pi, and what that pi starts)
 * inherits it.
 */
const succeeds = succeedsPid(process.env.PI_LOOPS_SUCCEEDS);
delete process.env.PI_LOOPS_SUCCEEDS;

const agentDir = getAgentDir();
const dir = defaultLoopsDir(agentDir);
const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
fs.mkdirSync(dir, { recursive: true });
const logFile = path.join(dir, HOST_LOG);
// Run by `pi-loops start --foreground` (a service manager the person set up), or spawned by a pi window.
const managed: HostServiceRecord["managed"] = process.env.PI_LOOPS_HOST_MANAGED === "foreground" ? "foreground" : "spawned";
// Who started this process, as the one that spawned it wrote it.
const startedBy = process.env.PI_LOOPS_STARTED_BY;
// Run with `pi-loops start --foreground`, a line also goes to the terminal, or the service manager's journal.
const logToStdout = managed === "foreground";
const log = (msg: string) => {
	const line = `${stamp()} ${logText(msg)}\n`;
	if (logToStdout) process.stdout.write(line);
	try {
		fs.appendFileSync(logFile, line);
		// The process's own stdout and stderr are this file too (host-control.ts): what an extension
		// prints there arrives as written, not through this function's redaction. MCP servers' stderr
		// does not (src/mcp.ts pipes it). It is the one file a user is told to read; keep it readable,
		// by the same rule as every other log in this project, which lives in src/log.ts.
		rotateInPlace(logFile);
	} catch {
		process.stderr.write(line);
	}
};

let config = loadConfig(dir);
/**
 * Every config error this host has already said, so the 60-second re-read below can say a *new* one
 * without repeating the old ones every minute. An error introduced by editing `config.toml` while
 * the host is up was silently ignored for the rest of its life: the setting fell back to its
 * default, and the only record of why was in a file nobody re-read.
 */
const saidConfigErrors = new Set<string>();
/** `say` is given on a re-read: an error an edit made reaches the open windows too, which read config.toml only at their start. */
function logConfigErrors(say?: (text: string) => void): void {
	for (const e of config.errors) {
		if (saidConfigErrors.has(e)) continue;
		saidConfigErrors.add(e);
		log(`config: ${e}`);
		say?.(`config: ${e}`);
	}
}
logConfigErrors();

// The session the host "is": no chat, no project; for unpinned work, `PI_LOOPS_HOST_MODEL` and
// `PI_LOOPS_HOST_THINKING` when set, else the settings' defaults. Never "some available model".
const settings = SettingsManager.create(os.homedir(), agentDir, { projectTrusted: false });
const settingsModel = settings.getDefaultProvider() && settings.getDefaultModel() ? `${settings.getDefaultProvider()}/${settings.getDefaultModel()}` : undefined;
// The environment is a boundary: `PI_LOOPS_HOST_THINKING` is whatever the process that spawned this
// one had, and it goes straight into every model call. An unknown level is dropped out loud rather
// than cast to one, so a provider rejecting "hgih" is not the first anyone hears of it.
const envThinking = process.env.PI_LOOPS_HOST_THINKING;
const handedThinking = thinkingLevelOrUndefined(envThinking);
if (envThinking && !handedThinking) log(`ignoring PI_LOOPS_HOST_THINKING=${envThinking}: not a thinking level (${THINKING_LEVELS.join(", ")})`);
const session: SessionSnapshot = { cwd: "", model: process.env.PI_LOOPS_HOST_MODEL || settingsModel, thinking: handedThinking || settings.getDefaultThinkingLevel(), trusted: false };
async function defaultModel(): Promise<Model<any> | undefined> {
	if (!session.model) return undefined;
	const rt = await ModelRuntime.create();
	const [provider, ...rest] = session.model.split("/");
	return rt.getModel(provider, rest.join("/")) ?? undefined;
}
let parentModel: Model<any> | undefined;


let mcpLoaded = loadMcpConfigFiles({ dir, projectTrusted: false });
/** mcp.toml's diagnostics already said, so a re-read tells the windows only what an edit added. */
const saidMcpDiagnostics = new Set(mcpLoaded.diagnostics);
for (const d of mcpLoaded.diagnostics) log(`mcp: ${d}`);
/** mcp.toml's size and modification time when it was last read, as every other stamp here; "" when there is none. */
const mcpConfigStamp = (): string => {
	try {
		const stat = fs.statSync(path.join(dir, "mcp.toml"));
		return `${stat.size}:${stat.mtimeMs}`;
	} catch {
		return ""; // no mcp.toml: no servers of the user's own
	}
};
let mcpReadAt = mcpConfigStamp();
const mcpSources: McpSource[] = [];
const mcpToolDefs = new Map<string, ToolDefinition<any, any>[]>();
const mcpToolNames = new Map<string, string[]>();
const resolveMcpToken = mcpTokenResolver((ref) => readStoredCredential(ref));


const leases = new LeaseStore(dir);
const requests = new RequestStore(dir);
/**
 * An injecting push is the holder's to put in its chat; the host files it only when no window has
 * that server. A project's server is that project's: a window elsewhere with a server of the same name
 * does not count.
 */
const someWindowInjects = (server: string, cwd?: string): boolean => leases.list().some((l) => !!l.holder && l.holder.pushServers.includes(server) && holderAlive(l.holder) && (!cwd || (!!l.cwd && sameProject(l.cwd, cwd))));

/** The seats of this process's guard: the runner seats its runs, and a held turn's `confirmTool` reads them. */
const guardSeats = new GuardSeats();
const inProcessRunner = createInProcessRunner({
	agentDir,
	parentFlags: parentRuntimeFlags([]),
	getParentModel: () => parentModel,
	getParentThinking: () => session.thinking,
	customTools: (req) => host.customTools(req),
	// Only projects the user trusted before (pi's saved decisions); the host never trusts on its own.
	// Exact trust only (src/trust.ts): nobody is watching what a job's cwd points at.
	isTrusted: (cwd) => isExactlyTrusted(agentDir, cwd),
	ownDir: PACKAGE_DIR,
	allowCommands: () => config.allowCommands,
	// One set of seats for this process. The inbox is read at call time: the stores open after the runner.
	guard: {
		seats: guardSeats,
		deps: { inbox: { list: () => stores.inbox.list(), fileOnce: (entry, id) => stores.inbox.fileOnce(entry, id) }, allowCommands: () => config.allowCommands, now: Date.now, log: (msg) => log(`sub-agent: ${msg}`), controlTarget: (tool, input, cwd) => host.controlTarget(tool, input, cwd) },
	},
	// The daily cap, read while a run is in flight and not only before it is dispatched. Lazy: the
	// host owns the scheduler and is built with this runner, so it can only be asked at run time.
	budget: () => host.budget(),
	log: (msg) => log(`sub-agent: ${msg}`),
	notice: (text, cwd) => host.notice(text, cwd),
});
const runner: SubagentRunner = async (req) => explainAuthFailure(await inProcessRunner(req), { managed, startedBy });
/**
 * The browser page's pis, one per open conversation. Built before the claim: what it does at once is
 * stop the children of a pi-loops that is gone, which a second process losing the claim may do too.
 */
const pool = new ChildPool({
	dir,
	command: () => piCommand(process.env, piPackage),
	env: process.env,
	version: PI_LOOPS_VERSION,
	log,
	ring: (child) => ringChild(child),
	unsent: (child) => unsentPersonRows(requests, child),
	onExit: (child, code, signal) => log(`page: conversation ${(child.sessionId ? shortSessionId(child.sessionId) : undefined) ?? `not yet named (pid ${child.pid})`} pi exited (${signal ?? code})`),
});
/** Project-level MCP servers, connected on demand: the host itself has no project. */
const mcpPool = new McpPool({ isTrusted: (cwd) => isExactlyTrusted(agentDir, cwd), resolveToken: resolveMcpToken, log: (msg) => log(`mcp pool: ${msg}`), onNotification: (cwd, cfg, n, source) => onPush(cfg, n, source, cwd) });
const stores = openStores(dir, log);
// The hand-over's two facts that hold runs back (src/handover.ts `holdsRuns`). They are declared
// here, before the runtime, because a push drains a lane at any moment from its start on; "the newer
// copy on disk" below sets them.
/** The copy started to take over, until it has ended; this process keeps running meanwhile. */
let successor: { version: string; pid: number; logFrom: number; timer: NodeJS.Timeout; timedOut: boolean } | undefined;
/** Under `pi-loops start --foreground`: the copy said it is ready and has ended, and this process leaves so that the command starts it. */
let leavingForCopy = false;
const host = createHostRuntime({
	dir,
	stores,
	guardSeats,
	config: () => config,
	queueConfig: () => loadConfig(dir),
	session: () => session,
	runner,
	mcpTools: () => [...mcpToolDefs.values()].flat(),
	projectMcpTools: (cwd, taken, trusted) => mcpPool.toolsFor(cwd, taken, trusted),
	// Project-local hooks.toml: the same exact-trust rule as a project's MCP servers and tools.
	isProjectTrusted: (cwd) => isExactlyTrusted(agentDir, cwd),
	ownerTrusts: (cwd) => isTrustedByPi(agentDir, cwd),
	log,
	// A conversation a window holds is alive whatever the disk says (--session-dir, another root).
	// Its file where a window last saw it counts too: `--session-dir` keeps conversations elsewhere.
	sessionExists: (id) => {
		const lease = leases.read(id);
		if (lease?.holder && holderAlive(lease.holder)) return true;
		if (lease?.sessionFile && fs.existsSync(lease.sessionFile)) return true;
		return sessionExists(path.join(agentDir, "sessions"), id);
	},
	sessionsRoot: path.join(agentDir, "sessions"),
	// Open in the page, its pi writes the file: a plain job's turn there would be a second writer.
	pageHolds: (id) => pool.has(id),
	// While a newer copy takes over, no run starts here: this process would cut it on its way out.
	heldWhy: () => (holdsRuns({ successor: successor !== undefined, leavingForIt: leavingForCopy }) ? HANDOVER_WHY : undefined),
});

/**
 * One push, from a user-level server or a project's (then `cwd` is that project, and only its rules
 * are evaluated). An injecting push is the holder's to put in its chat; the host files it only when no
 * window has that server.
 */
function onPush(cfg: McpServerConfig, n: McpNotification, source: McpSource, cwd?: string): void {
	const delivery = deliveryOf(cfg);
	// Stored first whatever becomes of it (design 3.4); a push that maps to no trigger stays in the log only.
	if (!host.receivePush(cfg.name, delivery, n, cwd, delivery === "sub_agent" || !someWindowInjects(cfg.name, cwd))) {
		source.status.droppedCount++;
		source.status.lastError = droppedNotificationMessage(n.method);
	}
}

/** Every minute: the trusted projects with enabled rules keep their push servers connected. */
function watchProjectPushServers(): void {
	const cwds = [...new Set(host.stores.rules.load().filter((r) => r.enabled).map((r) => r.cwd))];
	mcpPool.watch(cwds);
}

function startMcpSources(): void {
	for (const cfg of mcpLoaded.servers) startMcpSource(cfg);
}

/**
 * This process lives for days, and mcp.toml is edited meanwhile: a window reads it at every start,
 * and so must this, or a server added there never reaches a loop until a restart. Only the servers
 * that changed are stopped or started.
 */
function reloadMcpIfChanged(): void {
	const at = mcpConfigStamp();
	if (at === mcpReadAt) return;
	mcpReadAt = at;
	const next = loadMcpConfigFiles({ dir, projectTrusted: false });
	for (const d of next.diagnostics) {
		log(`mcp: ${d}`);
		if (saidMcpDiagnostics.has(d)) continue;
		saidMcpDiagnostics.add(d);
		host.notice(`mcp: ${d}`);
	}
	const same = (a: McpServerConfig, b: McpServerConfig) => JSON.stringify(a) === JSON.stringify(b);
	let stopped = 0;
	for (const source of [...mcpSources]) {
		if (next.servers.some((cfg) => same(cfg, source.config))) continue;
		mcpSources.splice(mcpSources.indexOf(source), 1);
		mcpToolDefs.delete(source.config.name);
		mcpToolNames.delete(source.config.name);
		source.stop().catch((err: any) => log(`mcp ${source.config.name}: stop failed: ${errorText(err)}`));
		stopped++;
	}
	const fresh = next.servers.filter((cfg) => !mcpSources.some((source) => same(cfg, source.config)));
	mcpLoaded = next;
	for (const cfg of fresh) startMcpSource(cfg);
	log(`mcp.toml changed: ${fresh.length} server(s) started, ${stopped} stopped`);
}

function startMcpSource(cfg: McpServerConfig): void {
	const source = new McpSource(cfg, {
		onConnected: async (src) => {
			let tools;
			try {
				tools = await src.listTools();
			} catch (err: any) {
				src.status.lastError = `tools/list failed: ${errorText(err)}`;
				return;
			}
			const already = mcpToolNames.get(cfg.name) ?? [];
			const defs = mcpToolDefs.get(cfg.name) ?? [];
			const taken = mcpTaken([...mcpToolDefs.values()].flat().map((d) => d.name));
			for (const { def } of mcpToolDefinitions(src, tools, taken, already)) defs.push(def);
			mcpToolNames.set(cfg.name, already);
			mcpToolDefs.set(cfg.name, defs);
			log(`mcp ${cfg.name}: connected, ${already.length} tool(s)`);
		},
		onNotification: (n) => onPush(cfg, n, source),
		resolveToken: resolveMcpToken,
		log: (msg) => log(`mcp ${cfg.name}: ${previewRedacted(msg, 200)}`),
	});
	mcpSources.push(source);
	source.start();
}


let stopping = false;
/**
 * Whether this process holds the record (`host-service.json`). Until it does it is not the
 * background: another process may be, with its control socket at the same path. A process that was
 * started to replace that one waits before its claim for as long as that one takes to leave, and
 * may be stopped there. So what belongs to the background alone, the socket's removal and the crash
 * count, waits for the claim.
 */
let claimed = false;
let ticker: Ticker<(typeof BACKGROUND_RIDERS)[number]> | undefined;
let page: PageServer | undefined;
let channel: ReturnType<typeof serveHostChannelSafely>;
/**
 * A clean exit removes the record; a crash leaves it so the next pi can say the host died. Leaving for
 * the copy on disk (`HANDOVER_EXIT`) is a clean exit too. Only a record that still names this
 * process goes: a host that lost its claim must not remove the winner's.
 */
function releaseRecord(code: number): void {
	if (code !== 0 && code !== HANDOVER_EXIT) return;
	try {
		// `pi-loops start --foreground` starts the copy next: a start is in progress, so a window that
		// looks in the gap starts none of its own.
		if (code === HANDOVER_EXIT) recordSpawn(dir, { kind: "attempt", by: process.pid });
		removeHostService(dir, process.pid);
	} catch (err: any) {
		log(`could not remove the pi-loops record: ${errorText(err)}`);
	}
}
async function shutdown(code: number): Promise<void> {
	if (stopping) return;
	stopping = true;
	// Whatever hangs (a lock, an MCP server that will not die), the process leaves.
	setTimeout(() => {
		// A clean stop that ran out of time is still a clean stop: its record goes, so the next window
		// does not count it as a crash.
		releaseRecord(code);
		process.exit(code);
	}, 10_000).unref();
	try {
		await ticker?.stop();
		// The page's pis first: each is a conversation someone has open, and it quits as /quit does.
		await pool.stopAll();
		await host.stop();
		// Loaded sets' extensions get their session_shutdown before the process goes.
		await Promise.race([releaseLoadedResources({ idleMs: 0, keep: 0 }), new Promise((r) => setTimeout(r, 3000).unref())]);
		await mcpPool.stopAll();
		await Promise.all(mcpSources.map((s) => s.stop()));
	} catch (err: any) {
		log(`shutdown: ${errorText(err)}`);
	}
	// The socket at that path is this process's only after its claim; before, it is the background's.
	if (claimed) {
		try {
			page?.close();
			channel?.close();
			// A named pipe goes with its process; there is no file to remove.
			if (process.platform !== "win32") fs.rmSync(hostSocketPath(dir), { force: true });
		} catch {
			/* going away anyway */
		}
	}
	releaseRecord(code);
	log(claimed ? `pi-loops stopped (exit ${code})` : `a start that had not taken over left (pid ${process.pid}, exit ${code})`);
	process.exit(code);
}
// `shutdown` stops stores, MCP servers and the scheduler; any of them can reject, and the process
// is on its way out — so the exit does not depend on the shutdown succeeding.
const leave = (code: number) => void shutdown(code).catch((err: any) => {
	log(`shutdown failed: ${errorText(err)}`);
	process.exit(code);
});
process.on("SIGTERM", () => leave(0));
process.on("SIGINT", () => leave(0));
// The terminal `pi-loops start --foreground` runs in was closed: a stop like any other, not a crash.
process.on("SIGHUP", () => leave(0));
// No catch-and-continue inside the process: its state after an uncaught error cannot be trusted.
// The log lands first (the error, its stack and what was in flight), then the crash is counted
// (three within five minutes pause the host instead of a restart loop) and the record cleared, and
// the process exits for whatever started it to judge.
process.on("uncaughtException", (err) => {
	// Already leaving: an error thrown on the way out is logged, not counted as another crash.
	if (stopping) {
		log(`uncaught while stopping: ${redact(String(err?.stack ?? err))}`);
		return;
	}
	const inFlight = host.runs.all().map((r) => `${r.label} (${r.runId.slice(0, 12)})`);
	log(`uncaught: ${redact(String(err?.stack ?? err))}${inFlight.length ? `\n  in flight: ${inFlight.join(", ")}` : ""}`);
	// Counted only for the process that is the background: one that has not claimed left nothing running.
	if (claimed) {
		try {
			recordCrash(dir, `pi-loops crashed: ${previewRedacted(errorText(err), 160)}; see ${HOST_LOG}`);
			removeHostService(dir, process.pid);
		} catch (e: any) {
			log(`could not record the crash: ${errorText(e)}`);
		}
	}
	leave(1);
});
process.on("unhandledRejection", (err: any) => log(`unhandled rejection: ${redact(String(err?.stack ?? err))}`));

// After the crash budget paused it, a service manager would restart it at once after each failure:
// it waits the pause out instead, as a window does, and goes on early when /pi-loops start ends it.
// A stop while it waits is a clean stop (the signal handlers above).
if (managed === "foreground" && crashPaused(readSpawnLog(dir), Date.now())) {
	log(`paused: ${crashPauseText(readSpawnLog(dir), "/pi-loops start")}`);
	await new Promise<void>((resolve) => {
		const wait = setInterval(() => {
			if (crashPaused(readSpawnLog(dir), Date.now())) return;
			clearInterval(wait);
			resolve();
		}, 15_000);
	});
}

// One host per loops directory: two windows opening together may both spawn one, and the second
// to get here leaves before it opens the socket or any MCP connection. The claim, not the socket,
// is the single-instance argument (src/host-control.ts).
let startedAt = stamp();
/** The copy this process hands over to by itself (src/handover.ts followsCopy), as a real path: a newer window from it leaves the hand-over to this process. */
const followed = followsCopy(PACKAGE_DIR) ? realpathish(PACKAGE_DIR) : undefined;
const claimToken = webToken(dir, (message) => {
	log(message);
	process.exit(1);
});
const claimNow = () =>
	claimHostService(dir, {
		v: 1,
		pid: process.pid,
		procStart: procStart(process.pid),
		startedAt,
		version: PI_LOOPS_VERSION,
		piVersion: PI_VERSION,
		entry: process.argv[1] ?? "",
		node: process.execPath,
		dir,
		socket: hostSocketPath(dir),
		token: claimToken,
		managed,
		...(followed ? { follows: followed } : {}),
	});
let claim = claimNow();
/** The older process this one asked to make way and then replaced (src/handover.ts). */
let tookOverFrom: HostServiceRecord | undefined;
if (!claim.claimed) {
	// Everything a start does before its claim is done: a process started to replace the one that
	// holds the record asks only now, so one that could not get here has asked nothing.
	const old = claim.other;
	const step = successorStep({ succeeds, other: old, mine: PI_LOOPS_VERSION, parent: process.ppid });
	if (step === "ready") {
		log(readyLine(old, PI_LOOPS_VERSION));
		process.exit(HANDOVER_EXIT);
	}
	if (step === "take") {
		log(askingLine(old, PI_LOOPS_VERSION));
		await makeWay(dir, old, { myVersion: PI_LOOPS_VERSION });
		startedAt = stamp();
		claim = claimNow();
		if (claim.claimed) tookOverFrom = old;
		else if (claim.other.pid === old.pid) {
			log(notLeftLine(old));
			process.exit(0);
		}
	}
	if (!claim.claimed) {
		log(`pi-loops is already running (pid ${claim.other.pid}); exiting`);
		process.exit(0);
	}
}
claimed = true;
// A `pi-loops stop` that landed while a window was starting this process: every start by a person
// clears the mark first, so a mark here is the stop, said after the window looked.
if (readUiPrefs(dir).host === "stopped") {
	log("pi-loops was stopped by hand while it started; leaving");
	removeHostService(dir, process.pid);
	process.exit(0);
}
log(`pi-loops ${PI_LOOPS_VERSION} started (pid ${process.pid}, dir ${dir})`);
if (tookOverFrom) {
	log(tookOverLine(tookOverFrom));
	// This version runs: the mark that held older clients back while the old process left has done its job.
	recordUpgrader(dir, undefined);
	// The pool was built while the old process lived, when its children were its own to stop.
	void pool.reapLeft().catch((err: any) => log(`page: ${errorText(err)}`));
}
// Said once, to every window: also one whose code is older than the hand-over, which shows notices.
if (succeeds !== undefined) host.notice(handedLine(PI_LOOPS_VERSION, tookOverFrom?.version));
// The status page's token, from before the page moved here: `web-token` is the one token now.
try {
	fs.unlinkSync(path.join(dir, "host-page-token"));
	log("removed host-page-token: the page uses web-token now");
} catch (err: any) {
	if (err?.code !== "ENOENT") log(`host-page-token: ${errorText(err)}`);
}

/**
 * Every ten minutes: forget conversations nothing refers to any more. A lease is written for every
 * conversation a window opens; one that nobody holds and that has no plain job, rule, queued request,
 * open question or open answer (`waitingLanes`) is deleted (a window opening it again writes it again),
 * and so is its since-you-looked cursor.
 */
let sweptAt = 0;
function sweepConversations(now: number): void {
	if (now - sweptAt < 10 * 60_000) return;
	sweptAt = now;
	// A loop's runs count for the conversation that created it (since-you-looked), so that one stays too.
	const working = new Set<string>([...host.stores.jobs.load().flatMap((j) => [j.sessionId, j.createdBy?.sessionId].filter((id): id is string => !!id)), ...host.stores.rules.load().flatMap((r) => (r.createdBy?.sessionId ? [r.createdBy.sessionId] : [])), ...requests.sessions(), ...waitingLanes(host.stores.inbox.list())]);
	// The page's last conversation keeps its lease, which names its project: `GET /` opens a new
	// conversation there when that one was never saved (src/page-server.ts rootPage).
	const lastPage = readUiPrefs(dir).lastPage;
	if (lastPage) working.add(lastPage);
	let removed = 0;
	for (const lease of leases.list()) if (!working.has(lease.sessionId) && leases.removeIfFree(lease.sessionId)) removed++;
	const pruned = pruneSeen(dir, (id) => working.has(id) || !!leases.read(id));
	if (removed || pruned) log(`swept ${removed} idle conversation lease(s) and ${pruned} since-you-looked cursor(s)`);
}

/** The upgrade's pause as this process last looked at it (src/upgrade-hold.ts holdRider). In memory only. */
const holdWatch = holdRider(dir, { log });
const hostRiders: Riders<(typeof HOST_RIDERS)[number] | typeof HANDOVER_RIDER> = {
	// The upgrade's pause ends by itself on the second clear look in a row, a tick apart at least, so
	// a tick that runs early (a restarted ticker) is not the second look.
	"hold": (now, facts) => holdWatch.tick(now, facts.tickMs),
	/** Every tick: am I still the host the record names (a stale lock break can let two claim). */
	"still-named": () => {
		if (hostServiceNames(dir, process.pid, startedAt)) return;
		log("host-service.json no longer names this process; leaving");
		leave(0);
	},
	"auto-leave": (now) => {
		if (!leavesWithWindows({ auto: config.hostAuto, managed, windows: openWindows({ terminalPids: openWindowPids(leases), pageChildPids: pool.list().map((c) => c.pid), tabs: page?.clients() ?? 0 }), upForMs: now - Date.parse(startedAt), asked: process.env.PI_LOOPS_HOST_ASKED === "1" || readUiPrefs(dir).host === "started" })) return;
		log("[host] auto = false and no pi window is open; leaving (the next window starts pi-loops again)");
		leave(0);
	},
	"conversation-sweep": (now) => {
		try { sweepConversations(now); }
		catch (err: any) { log(`conversation sweep: ${errorText(err)}`); }
	},
	"page-sweep": (now) => { void pool.sweep(now).catch((err: any) => log(`page: idle sweep: ${errorText(err)}`)); },
	"page-bind": () => {
		if (!page && pageWaiting?.reason === "older-page" && !pageBinding) void bindPageAndSay().catch((err: any) => log(`page: ${errorText(err)}`));
	},
	"heartbeat": (now) => {
		try { updateHostService(dir, process.pid, { tickAt: stamp(now) }); }
		catch (err: any) { log(`heartbeat: ${errorText(err)}`); }
	},
	"channel-heal": () => {
		try { channel = healHostChannel(dir, channel, channelHandlers, log); }
		catch (err: any) { log(`control channel heal: ${errorText(err)}`); }
	},
	// The last rider of the tick, after the runtime's (src/ticker.ts): a run this tick started is in flight when the look counts the runs.
	"newer-copy": (now) => { considerHandover(now, false); },
};


/** What this process remembers of its copy on disk between looks (src/handover.ts). In memory only. */
let handover: HandoverState = {};
/** The last decision: what `pi-loops status` says of a hand-over that waits or failed. */
let handoverAction: HandoverAction = { kind: "none" };
/** The last line a look wrote, so that a look that decides the same says nothing. */
let handoverSaid: string | undefined;
/** This process was asked to leave, or decided to: it starts no successor, and one that ends is not a failed hand-over. */
let leaving = false;

/** pi's package directory, for the look: a pi replaced beside the copy changes the print too. */
function piDir(): string | undefined {
	try {
		return piPackage();
	} catch {
		return undefined; // not found now: the look goes without pi's version
	}
}

function logSize(): number {
	try {
		return fs.statSync(logFile).size;
	} catch {
		return 0; // no log yet
	}
}

/** What `host.log` gained since `from`, its last 64 KiB at most; all of it when the log was rotated meanwhile. */
function logSince(from: number): string {
	try {
		const size = fs.statSync(logFile).size;
		const start = Math.max(size < from ? 0 : from, size - 64 * 1024);
		const buf = Buffer.alloc(size - start);
		const fd = fs.openSync(logFile, "r");
		try {
			fs.readSync(fd, buf, 0, buf.length, start);
		} finally {
			fs.closeSync(fd);
		}
		return buf.toString("utf8");
	} catch {
		return ""; // the log cannot be read: the reason is then how the process ended
	}
}

/**
 * One look at the copy this process was loaded from, on every tick, and at once when an installer
 * that has finished asks (`asked`). A newer version is started as a successor, and this process
 * keeps running: it leaves only when that successor asks it to (the `leaves` and `stop` handlers below). A newer
 * version in a copy that is not followed (a checkout) is said once, and nothing is started.
 */
function considerHandover(now: number, asked: boolean): HandoverAnswer {
	if (stopping || leaving) return "none";
	if (successor) return "under way";
	const step = decideHandover(handover, { running: PI_LOOPS_VERSION, look: lookAtCopy(PACKAGE_DIR, piDir()), follows: followsCopy(PACKAGE_DIR), busy: host.runs.all().length + pool.views().filter((c) => c.busy).length, now, asked });
	handover = step.state;
	handoverAction = step.action;
	const line = handoverLine(step.action, PI_LOOPS_VERSION, process.pid);
	if (line && line !== handoverSaid) log(line);
	handoverSaid = line;
	const answer = handoverAnswer(step.action);
	if (step.action.kind === "go") startSuccessor(step.action.version, now);
	return answer;
}

/** The newer version did not take over: this process stays, says why everywhere, and tries again later. */
function handoverDidNotStart(version: string, why: string, now: number): void {
	handover = handoverFailed(handover, version, why, now);
	const failed = handover.failed!;
	handoverAction = { kind: "retry-later", version, at: retryAt(failed), why };
	handoverSaid = undefined;
	const line = failedLine(version, PI_LOOPS_VERSION, why, clockTime(retryAt(failed)));
	log(line);
	host.notice(line);
}

function startSuccessor(version: string, now: number): void {
	// What the log gains from here on is what the successor says, beside this process's own lines.
	const logFrom = logSize();
	let pid: number;
	try {
		pid = spawnHost({ dir, packageDir: PACKAGE_DIR, piPackage: process.env.PI_LOOPS_PI_PACKAGE, startedBy, succeeds: process.pid, onExit: (code, signal) => successorEnded(code, signal) });
	} catch (err: any) {
		handoverDidNotStart(version, previewRedacted(errorText(err), 200), now);
		return;
	}
	const signal = (name: "SIGTERM" | "SIGKILL") => {
		try {
			process.kill(pid, name);
		} catch (err: any) {
			if (err?.code !== "ESRCH") log(`could not stop pid ${pid}: ${errorText(err)}`);
		}
	};
	const started = { version, pid, logFrom, timedOut: false, timer: setTimeout(() => {
		if (!stopsLateSuccessor({ leaving: stopping || leaving, ended: successor !== started })) return;
		// It has neither asked nor ended: it hangs somewhere before its claim. It is stopped, and this process stays.
		started.timedOut = true;
		signal("SIGTERM");
		// A copy whose event loop is held up runs no handler for that signal. While it lives, every later
		// hand-over is "under way": it is ended, and its end is recorded as every other one (`successorEnded`).
		started.timer = setTimeout(() => {
			if (successor !== started) return;
			log(endingLine(pid));
			signal("SIGKILL");
		}, SUCCESSOR_KILL_MS);
		started.timer.unref();
	}, SUCCESSOR_START_MS) };
	started.timer.unref();
	successor = started;
}

function successorEnded(code: number | null, signal: NodeJS.Signals | null): void {
	const ended = successor;
	if (!ended) return;
	successor = undefined;
	clearTimeout(ended.timer);
	// Asked to leave meanwhile, by the successor or by anyone: that leave goes on, and this is no failure.
	if (stopping || leaving) return;
	if (code === HANDOVER_EXIT && managed === "foreground") {
		// The copy is ready and this process is `pi-loops start --foreground`'s: that command starts the copy
		// again when this process leaves with the same status, so the process stays the service manager's.
		leaving = true;
		leavingForCopy = true;
		log(leavingForLine(ended.version));
		waitForPageTurns({ busy: () => pool.views().filter((c) => c.busy).length, log })
			.catch((err: any) => log(`waiting for the page: ${errorText(err)}`))
			.finally(() => leave(HANDOVER_EXIT))
			.catch((err: any) => log(`leaving: ${errorText(err)}`));
		return;
	}
	handoverDidNotStart(ended.version, successorWhy({ code, signal, timedOut: ended.timedOut }, logSince(ended.logFrom)), Date.now());
}
ticker = new Ticker({ names: BACKGROUND_RIDERS, riders: { ...hostRiders, ...host.riders }, log });

/**
 * A control channel that cannot be opened is a degraded host, not a dead one: `pi-loops host
 * status` falls back to the recorded pid, and the loops keep running. This is the top level of the
 * process, so a throw here would take the host down at startup instead.
 */
function serveHostChannelSafely(...args: Parameters<typeof serveHostChannel>): ReturnType<typeof serveHostChannel> | undefined {
	try {
		return serveHostChannel(...args);
	} catch (err: any) {
		log(`control channel unavailable: ${errorText(err)}`);
		return undefined;
	}
}

/** The rules, or none when triggers.json cannot be read: a status must not fail with the file it reports on. */
function rulesOrNone(): ReturnType<typeof host.stores.rules.load> {
	try {
		return host.stores.rules.load();
	} catch (err: any) {
		log(`rules: ${errorText(err)}`);
		return [];
	}
}

function snapshot(): HostSnapshot & { slots: { inUse: number; limit: number } } {
	// One read of each store for the whole snapshot. jobs.json was read four times and
	// triggers.json twice, so a tick landing in between could have `enabled` counted against
	// one version of the file and `total` against another — a status line contradicting itself.
	const jobs = listedJobs(host.stores);
	const rules = rulesOrNone();
	let runQueue: HostSnapshot["runQueue"];
	try {
		runQueue = host.runQueue();
	} catch (err: any) {
		log(`run queue unavailable: ${errorText(err)}`);
	}
	return {
		pid: process.pid,
		host: os.hostname(),
		startedAt,
		startedBy: startedBy || undefined,
		model: session.model,
		version: PI_LOOPS_VERSION,
		handover: handoverStatus(handoverAction, PI_LOOPS_VERSION),
		sessions: leases.list().flatMap((l) => {
			if (!l.holder || !holderAlive(l.holder)) return [];
			const pid = l.holder.pid;
			const child = pool.list().find((c) => c.pid === pid);
			const title = l.sessionFile ? sessionTitle(l.sessionFile) : undefined;
			return [{ sessionId: l.sessionId, pid, mode: l.holder.mode, ...(child ? { page: { tabs: child.clients.size, idleMs: Date.now() - child.lastClientAt } } : {}), ...(title ? { title } : {}) }];
		}),
		runs: host.runs.all().filter((r) => !r.check).map(({ runId, label, jobId, startedAt, promptPreview, sessionFile }) => ({ runId, label, jobId, startedAt, promptPreview, sessionFile })),
		// A check lane's runs (src/background-executor.ts `createCheckLanes`): a check's run id is its row id.
		checks: host.runs.all().flatMap((r) => (r.check ? [{ traceId: r.runId, sourceLabel: r.check.sourceLabel, eventLabel: r.check.eventLabel, startedAt: r.startedAt, cwd: r.check.cwd }] : [])),
		slots: host.slotCount(),
		...(runQueue ? { runQueue } : { runQueueUnavailable: true as const }),
		jobs: { enabled: jobs.filter((j) => j.enabled).length, total: jobs.length },
		rules: { enabled: rules.filter((r) => r.enabled).length, total: rules.length },
		inboxNew: host.stores.inbox.newCount(),
		// Without these a host that has failed every run for six hours reads exactly like one
		// that succeeded an hour ago: "nothing running right now".
		recent: jobRuns(host.stores.jobs.allRuns(), undefined, 5)
			.reverse()
			.map(recentRun),
		// The three-in-a-row rule `/cron` and the badge use: one missed run is not a failing loop.
		failing: failingJobs(jobs).map((j) => ({ job: loopLabel(j), error: previewRedacted(j.status.error ?? "", 120) })),
		nextDue: (() => {
			const next = nextDue(jobs, Date.now());
			return next ? stamp(next) : undefined;
		})(),
		budget: (() => {
			const b = host.budget();
			return b.cap > 0 ? { spent: b.spent, cap: b.cap } : undefined;
		})(),
		mcp: mcpSources.map((s) => ({ name: s.config.name, state: s.status.state, lastError: s.status.lastError ? previewRedacted(s.status.lastError, 120) : undefined })),
		page: pageUrl,
		pageOpen: pool.list().length,
		pageWaiting: pageWaiting && pageWaitingLine(pageWaiting.reason),
		lastPolls: lastChecks(host.stores.jobs.allRuns()),
		notices: host.notices(),
		requests: requestQueues(requests, leases),
	};
}


/**
 * What the Background view shows: the snapshot, and every conversation that has a lease, a plain job, a
 * rule or a queued request, with who holds it. Built per request; the page refreshes every 15 s.
 */
function hostStatus(): HostStatus {
	const allJobs = host.stores.jobs.load();
	const jobs = allJobs.filter((j) => j.enabled && !j.stateful && j.sessionId);
	const allRules = rulesOrNone();
	const rules = allRules.filter((r) => r.enabled && r.createdBy?.sessionId);
	// Only conversations someone holds or that have work: one lease per conversation ever opened
	// would otherwise make the page a list of every closed chat, each reading "nobody".
	const working = new Set([...jobs.map((j) => j.sessionId!), ...rules.map((r) => r.createdBy!.sessionId!), ...requests.sessions()]);
	const leaseList = leases.list().filter((l) => working.has(l.sessionId) || (l.holder && holderAlive(l.holder)));
	const ids = new Set([...leaseList.map((l) => l.sessionId), ...jobs.map((j) => j.sessionId!), ...rules.map((r) => r.createdBy!.sessionId!)]);
	const queued = new Map<string, number>();
	for (const id of ids) {
		const n = requests.list(id).length;
		if (n) queued.set(id, n);
	}
	const seen = readSeen(dir);
	const runs = host.stores.jobs.allRuns();
	const findings = host.stores.inbox.list();
	const now = Date.now();
	// Each project's activity since the latest look, counted per project: the Background view's
	// Since you last looked line. A project is anything with a session, a job, a rule, a run or a
	// finding here.
	const since = projectsSince({
		seen,
		runs,
		findings,
		now,
		projects: [
			...leaseList.flatMap((l) => (l.cwd ? [l.cwd] : [])),
			...allJobs.map((j) => j.cwd),
			...allRules.map((r) => r.cwd),
			...runs.map((r) => (typeof r.cwd === "string" ? r.cwd : "")),
			...findings.map((f) => (typeof f.cwd === "string" ? f.cwd : "")),
		].filter((cwd) => cwd),
	});
	// Every loop of every project, with its newest run as the Recent runs list says it.
	const lastRun = new Map(runs.map((r) => [r.jobId, r] as const));
	const loops = listedJobs(host.stores).filter((j) => j.stateful).map((j) => {
		const nextAt = j.enabled ? listedNextRun(j, now) : undefined;
		const next = nextAt === undefined ? undefined : stamp(nextAt);
		const last = lastRun.get(j.id);
		return { id: j.id, label: loopLabel(j), cwd: j.cwd, schedule: scheduleWords(j.schedule), enabled: j.enabled, proposed: !!j.proposed, ...(next ? { next } : {}), ...(last ? { last: recentRun(last) } : {}) };
	}).sort((a, b) => a.cwd.localeCompare(b.cwd) || a.label.localeCompare(b.label));
	// Every rule of every project, as the loops are every loop: the view answers "what is pi-loops
	// watching for?", and a project that watches only by rules has no loops to say it. Condition and
	// action are redacted here, as /state's are, because the rows outlive the rule in a saved page.
	const ruleRows: RuleRow[] = allRules.map((r) => ({ id: r.id, condition: redact(r.condition), action: redact(r.action), cwd: r.cwd, enabled: r.enabled, proposed: !!r.proposed, fireOnce: r.fireOnce, ...(r.firedAt ? { firedAt: r.firedAt } : {}) })).sort((a, b) => a.cwd.localeCompare(b.cwd) || a.id.localeCompare(b.id));
	return {
		snapshot: snapshot(),
		managed,
		loops,
		rules: ruleRows,
		sinceYouLooked: since,
		sessions: sessionRows({
			leases: leaseList,
			plainJobSessions: jobs.map((j) => j.sessionId!),
			ruleSessions: rules.map((r) => r.createdBy!.sessionId!),
			mailbox: queued,
			alive: (h) => holderAlive(h),
			title: sessionTitle,
			jobName: (id) => allJobs.find((j) => j.id === id)?.name,
		}),
	};
}

/** What src/host-control-channel.ts stopRunFrom needs of this process. */
const stopHost = {
	runs: host.runs,
	heldTurn: (sessionId: string) => host.heldTurn(sessionId),
	ring: (sessionId: string) => host.ring(sessionId),
	leases: () => leases.list(),
	append: (row: Parameters<typeof requests.append>[0]) => void requests.append(row),
	createdBy: () => ({ pid: process.pid, instance: "host", procStart: procStart(process.pid), version: PI_LOOPS_VERSION }),
};


/** The browser page, on the port `pageBindPort` picks. A taken port costs the page, never the loops. */
const pageBind = {
	host: config.pageHost,
	port: pagePortOf(config, dir, agentDir),
};
const pageWhere = `${pageBind.host}:${pageBind.port}`;
/** The port asked for: with none configured, the one the page got last, so a page left open finds this host again. */
let pagePortTried = pageBind.port === 0 ? (readUiPrefs(dir).pagePort ?? 0) : pageBind.port;
const pageLocal = pageOnLoopback(pageBind.host);
let pageUrl: string | undefined;
/** Why the page is not served yet. An older page's port is tried again every tick; another program's only after a restart. */
let pageWaiting: { reason: "older-page" | "other-program"; since: string } | undefined;
/** The bind under way, if one is: the first at start, then one per tick while an older page holds the port. */
let pageBinding: Promise<void> | undefined;

function pageWaitingLine(reason: "older-page" | "other-program"): string {
	return reason === "older-page" ? `waiting for ${pageWhere} (an older pi-loops page holds it)` : `not served: ${pageWhere} is used by another program (set [page] port in config.toml, then pi-loops restart)`;
}

/** Bind the page once: the server, or why not. `startPageServer` settles only on a bind, so a failed one is answered here. */
function bindPage(): Promise<PageServer | NodeJS.ErrnoException> {
	return new Promise((resolve) => {
		let bound = false;
		startPageServer({
			dir,
			bind: { host: pageBind.host, port: pagePortTried },
			allowHosts: config.pageAllowHosts,
			token: claimToken,
			version: PI_LOOPS_VERSION,
			pool,
			sessions: { known: (id) => leases.read(id) ?? undefined },
			sessionsRoot: path.join(agentDir, "sessions"),
			heldTurn: (id) => host.heldTurn(id),
			stopRun: stopRunFrom("person", false, stopHost),
			ruleLook: (id) => ruleLook(host.stores.clock, id, config.triggerPollIntervalSecs),
			lastPage: () => readUiPrefs(dir).lastPage,
			rememberPage: (id) => writeUiPref(dir, "lastPage", id),
			background: hostStatus,
			budget: () => host.budget(),
			wakeAutomation: () => host.wake(),
			log,
			onListenError: (err) => {
				if (bound) log(`page: ${errorText(err)}`);
				else resolve(err);
			},
		}).then(
			(server) => {
				bound = true;
				resolve(server);
			},
			(err: any) => resolve(err instanceof Error ? err : new Error(String(err))),
		);
	});
}

/**
 * Whatever holds the port answers a plain GET. An older pi-loops page says `x-pi-loops-web: 1` and
 * leaves when its terminal closes, so this waits for it; anything else is another program's port.
 * No credential is sent to find out.
 */
async function whoHoldsThePort(): Promise<"older-page" | "other-program"> {
	try {
		// Asked at the name it was bound to when that is localhost: it may stand for ::1 here.
		const answer = await fetch(pageBind.host === "localhost" ? `http://localhost:${pageBind.port}/` : pageLocalUrl(pageBind.host, pageBind.port), { signal: AbortSignal.timeout(2000), redirect: "manual" });
		return answer.headers.get("x-pi-loops-web") === "1" ? "older-page" : "other-program";
	} catch {
		return "other-program"; // it took the port and answers no HTTP: not a page of ours
	}
}

async function bindPageOnce(): Promise<void> {
	const got = await bindPage();
	if (!(got instanceof Error)) {
		page = got;
		pageUrl = got.url();
		pageWaiting = undefined;
		try {
			updateHostService(dir, process.pid, { url: pageUrl, pageWaiting: undefined });
		} catch (err: any) {
			log(`could not record the page: ${errorText(err)}`);
		}
		log(`page: ${pageUrl}`);
		if (pageBind.port === 0) {
			try {
				writeUiPref(dir, "pagePort", got.port());
			} catch (err: any) {
				log(`could not remember the page's port: ${errorText(err)}`);
			}
		}
		if (!pageLocal) log(`page on the local network, unencrypted: ${lanAddresses(got.port())[0]?.url ?? `http://${pageBind.host}:${got.port()}/`}`);
		return;
	}
	if (got.code !== "EADDRINUSE") {
		log(`page unavailable: ${got.message}`);
		return;
	}
	if (pagePortTried !== pageBind.port) {
		// The remembered port is someone else's now: any free one, as when none was remembered.
		log(`page: port ${pagePortTried} is taken; another one is chosen`);
		pagePortTried = pageBind.port;
		return bindPageOnce();
	}
	const reason = await whoHoldsThePort();
	if (pageWaiting?.reason === reason) return;
	pageWaiting = { reason, since: stamp() };
	log(reason === "older-page" ? `page: ${pageWhere} is held by a pi-loops page from before 0.24; it is served here once that page exits` : `page unavailable: ${pageWhere} is used by another program; set [page] port in config.toml, then pi-loops restart`);
	try {
		updateHostService(dir, process.pid, { pageWaiting });
	} catch (err: any) {
		log(`could not record the page: ${errorText(err)}`);
	}
}

/** One bind at a time: the first at start, then one per tick while an older page holds the port. */
function bindPageAndSay(): Promise<void> {
	pageBinding = bindPageOnce()
		.catch((err: any) => log(`page: ${errorText(err)}`))
		.finally(() => {
			pageBinding = undefined;
		});
	return pageBinding;
}

/**
 * `page-open` over the socket (`openForLaunch`). One that arrives during the first bind starts its
 * pi at once and answers when the bind settles; one that arrives while the port is held is refused.
 */
async function pageOpen(req: Omit<PageOpenRequest, "op">): Promise<PageOpened> {
	const notServed = () => (pageWaiting ? `the page is ${pageWaitingLine(pageWaiting.reason)}` : "the page is not served");
	const server = page ? Promise.resolve(page) : !pageWaiting && pageBinding ? pageBinding.then(() => page) : undefined;
	if (!server) return { error: notServed() };
	return openForLaunch(req, {
		pool,
		server,
		notServed,
		heldTurn: (id) => host.heldTurn(id),
		lease: (id) => leases.read(id) ?? undefined,
	});
}

// The page binds while the socket already takes `page-open`: a launch's pi starts beside the bind.
const firstBind = bindPageAndSay();
const channelHandlers: HostChannelHandlers = {
	status: () => snapshot(),
	stopRun: stopRunFrom("cli", true, stopHost),
	abortCheck: (traceId) => {
		const match = host.runs.all().find((r) => r.check && (r.runId === traceId || r.runId.startsWith(traceId)));
		return match ? host.runs.stop(match.runId) : false;
	},
	leaves: (reason) => {
		if (successor && refusesLeave({ reason, successorTimedOut: successor.timedOut })) {
			log(stayingLine(successor.pid));
			return false;
		}
		// From here on this process starts no successor, and does not stop the one it started for being
		// slow (`startSuccessor`). Set at the request, not in `stop` 50 ms later: the successor's time to
		// get ready may be over in between.
		leaving = true;
		return true;
	},
	// Called once, or twice when a plain stop cuts a restart's or an upgrade's wait short: that
	// `stop` leaves at once, and the wait's own leave later finds the shutdown under way. A restart
	// or an upgrade first lets a turn in the page finish, up to PAGE_TURN_WAIT_MS; a signal still
	// leaves at once.
	stop: (reason) => {
		log(reason === "upgrade" ? "a newer pi-loops asked this process to make way; leaving" : reason === "restart" ? "asked to restart; leaving" : "asked to stop; leaving");
		if (!stopWaitsForPage(reason)) return leave(0);
		waitForPageTurns({ busy: () => pool.views().filter((c) => c.busy).length, log })
			.catch((err: any) => log(`waiting for the page: ${errorText(err)}`))
			.finally(() => leave(0))
			.catch((err: any) => log(`leaving: ${errorText(err)}`));
	},
	handover: () => considerHandover(Date.now(), true),
	run: (jobId, requestedBy) => host.loops.runNow(jobId, requestedBy),
	ring: (sessionId) => host.ring(sessionId),
	wake: () => host.wake(),
	pageOpen,
	pair: () => (page ? { code: page.newPairCode(), addresses: pageLocal ? [] : lanAddresses(page.port()).map((a) => a.url) } : { error: "the page is not served" }),
};
channel = serveHostChannelSafely(dir, channelHandlers, log);
await firstBind;
parentModel = await defaultModel().catch((err) => {
	log(`default model: ${errorText(err)}`);
	return undefined;
});
log(`default model: ${parentModel ? `${parentModel.provider}/${parentModel.id}` : "none (jobs must pin one)"}`);
startMcpSources();
host.start();
// A push stored just before a crash, whose rows were not written yet: written now (a row there already is left).
// A rules file that cannot be read costs those pushes, not a start: they stay stored for the next start or a replay.
try {
	const lanes = host.rederivePushes((server) => mcpLoaded.servers.some((cfg) => cfg.name === server && deliveryOf(cfg) === "sub_agent"));
	if (lanes) log(`pushes: ${lanes} row(s) written again for pushes stored before a stop`);
} catch (err: any) {
	log(`pushes stored before a stop: their rows could not be written (${errorText(err)})`);
}
ticker.start();
// As in the minute timer below: a rules file that cannot be read must cost its rules, not every loop.
try {
	watchProjectPushServers();
} catch (err: any) {
	log(`project push servers: ${errorText(err)}`);
}
// The scheduler's timer is unref'd (an extension must never keep pi alive); the host wants to live,
// and re-reads config.toml so edits take effect without a restart.
setInterval(() => {
	try {
		watchProjectPushServers();
	} catch (err: any) {
		log(`project push servers: ${errorText(err)}`);
	}
	config = loadConfig(dir);
	logConfigErrors((text) => host.notice(text));
	try {
		reloadMcpIfChanged();
	} catch (err: any) {
		log(`mcp.toml: ${errorText(err)}`);
	}
	// And the model, on the same minute. This process can live for days: a credential added with
	// `/login` in a pi that opened after this host started, or a provider that started resolving, would
	// otherwise never reach it — `parentModel` was resolved once, at startup. Only an improvement is
	// taken: a model that stops resolving leaves the one the host already has in place.
	void defaultModel()
		.then((model) => {
			if (!model || (parentModel && parentModel.provider === model.provider && parentModel.id === model.id)) return;
			parentModel = model;
			log(`default model: ${model.provider}/${model.id}`);
		})
		.catch((err: any) => log(`default model: ${errorText(err)}`));
}, 60_000);
