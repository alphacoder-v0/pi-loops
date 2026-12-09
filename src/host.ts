import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { ModelRuntime, SettingsManager, VERSION as PI_VERSION, getAgentDir, readStoredCredential, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import { loadConfig, pageLocalUrl, pageOnLoopback, defaultLoopsDir, pagePortOf } from "./config.ts";
import { nextRunStamp, scheduleWords, stamp } from "./schedule.ts";
import { healHostChannel, hostSocketPath, recentRun, requestQueues, serveHostChannel, stopRunFrom, type HandoverAnswer, type HostChannelHandlers } from "./host-control-channel.ts";
import { HOST_LOG, claimHostService, explainAuthFailure, crashPaused, crashPauseText, hostServiceNames, leavesWithWindows, makeWay, openWindows, stopWaitsForPage, waitForPageTurns, readSpawnLog, recordCrash, recordSpawn, recordUpgrader, removeHostService, spawnHost, updateHostService, type HostServiceRecord } from "./host-control.ts";
import { ChildPool } from "./page-children.ts";
import { piCommand } from "./platform.ts";
import { type HostStatus, lanAddresses, openForLaunch, type PageServer, ring as ringChild, sessionRows, startPageServer, unsentPersonRows, webToken } from "./page-server.ts";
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
import { jobRuns, listedJobs, nextDue } from "./job-status.ts";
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

const tooOld = piTooOld(PI_VERSION);
if (tooOld) throw new Error(tooOld);
const succeeds = succeedsPid(process.env.PI_LOOPS_SUCCEEDS);
delete process.env.PI_LOOPS_SUCCEEDS;

const agentDir = getAgentDir();
const dir = defaultLoopsDir(agentDir);
const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
fs.mkdirSync(dir, { recursive: true });
const logFile = path.join(dir, HOST_LOG);
const managed: HostServiceRecord["managed"] = process.env.PI_LOOPS_HOST_MANAGED === "foreground" ? "foreground" : "spawned";
const startedBy = process.env.PI_LOOPS_STARTED_BY;
const logToStdout = managed === "foreground";
const log = (msg: string) => {
	const line = `${stamp()} ${logText(msg)}\n`;
	if (logToStdout) process.stdout.write(line);
	try {
		fs.appendFileSync(logFile, line);
		rotateInPlace(logFile);
	} catch {
		process.stderr.write(line);
	}
};

let config = loadConfig(dir);
const saidConfigErrors = new Set<string>();
function logConfigErrors(say?: (text: string) => void): void {
	for (const e of config.errors) {
		if (saidConfigErrors.has(e)) continue;
		saidConfigErrors.add(e);
		log(`config: ${e}`);
		say?.(`config: ${e}`);
	}
}
logConfigErrors();

const settings = SettingsManager.create(os.homedir(), agentDir, { projectTrusted: false });
const settingsModel = settings.getDefaultProvider() && settings.getDefaultModel() ? `${settings.getDefaultProvider()}/${settings.getDefaultModel()}` : undefined;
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
const saidMcpDiagnostics = new Set(mcpLoaded.diagnostics);
for (const d of mcpLoaded.diagnostics) log(`mcp: ${d}`);
const mcpConfigStamp = (): string => {
	try {
		const stat = fs.statSync(path.join(dir, "mcp.toml"));
		return `${stat.size}:${stat.mtimeMs}`;
	} catch {
		return "";
	}
};
let mcpReadAt = mcpConfigStamp();
const mcpSources: McpSource[] = [];
const mcpToolDefs = new Map<string, ToolDefinition<any, any>[]>();
const mcpToolNames = new Map<string, string[]>();
const resolveMcpToken = mcpTokenResolver((ref) => readStoredCredential(ref));


const leases = new LeaseStore(dir);
const requests = new RequestStore(dir);
const someWindowInjects = (server: string, cwd?: string): boolean => leases.list().some((l) => !!l.holder && l.holder.pushServers.includes(server) && holderAlive(l.holder) && (!cwd || (!!l.cwd && sameProject(l.cwd, cwd))));

const guardSeats = new GuardSeats();
const inProcessRunner = createInProcessRunner({
	agentDir,
	parentFlags: parentRuntimeFlags([]),
	getParentModel: () => parentModel,
	getParentThinking: () => session.thinking,
	customTools: (req) => host.customTools(req),
	isTrusted: (cwd) => isExactlyTrusted(agentDir, cwd),
	ownDir: PACKAGE_DIR,
	allowCommands: () => config.allowCommands,
	guard: {
		seats: guardSeats,
		deps: { inbox: { list: () => stores.inbox.list(), fileOnce: (entry, id) => stores.inbox.fileOnce(entry, id) }, allowCommands: () => config.allowCommands, now: Date.now, log: (msg) => log(`sub-agent: ${msg}`), controlTarget: (tool, input, cwd) => host.controlTarget(tool, input, cwd) },
	},
	budget: () => host.budget(),
	log: (msg) => log(`sub-agent: ${msg}`),
	notice: (text, cwd) => host.notice(text, cwd),
});
const runner: SubagentRunner = async (req) => explainAuthFailure(await inProcessRunner(req), { managed, startedBy });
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
const mcpPool = new McpPool({ isTrusted: (cwd) => isExactlyTrusted(agentDir, cwd), resolveToken: resolveMcpToken, log: (msg) => log(`mcp pool: ${msg}`), onNotification: (cwd, cfg, n, source) => onPush(cfg, n, source, cwd) });
const stores = openStores(dir, log);
let successor: { version: string; pid: number; logFrom: number; timer: NodeJS.Timeout; timedOut: boolean } | undefined;
let leavingForCopy = false;
const host = createHostRuntime({
	dir,
	stores,
	guardSeats,
	config: () => config,
	session: () => session,
	runner,
	mcpTools: () => [...mcpToolDefs.values()].flat(),
	projectMcpTools: (cwd, taken, trusted) => mcpPool.toolsFor(cwd, taken, trusted),
	isProjectTrusted: (cwd) => isExactlyTrusted(agentDir, cwd),
	ownerTrusts: (cwd) => isTrustedByPi(agentDir, cwd),
	log,
	sessionExists: (id) => {
		const lease = leases.read(id);
		if (lease?.holder && holderAlive(lease.holder)) return true;
		if (lease?.sessionFile && fs.existsSync(lease.sessionFile)) return true;
		return sessionExists(path.join(agentDir, "sessions"), id);
	},
	sessionsRoot: path.join(agentDir, "sessions"),
	pageHolds: (id) => pool.has(id),
	heldWhy: () => (holdsRuns({ successor: successor !== undefined, leavingForIt: leavingForCopy }) ? HANDOVER_WHY : undefined),
});

function onPush(cfg: McpServerConfig, n: McpNotification, source: McpSource, cwd?: string): void {
	const delivery = deliveryOf(cfg);
	if (!host.receivePush(cfg.name, delivery, n, cwd, delivery === "sub_agent" || !someWindowInjects(cfg.name, cwd))) {
		source.status.droppedCount++;
		source.status.lastError = droppedNotificationMessage(n.method);
	}
}

function watchProjectPushServers(): void {
	const cwds = [...new Set(host.stores.rules.load().filter((r) => r.enabled).map((r) => r.cwd))];
	mcpPool.watch(cwds);
}

function startMcpSources(): void {
	for (const cfg of mcpLoaded.servers) startMcpSource(cfg);
}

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
let claimed = false;
let ticker: Ticker<(typeof BACKGROUND_RIDERS)[number]> | undefined;
let page: PageServer | undefined;
let channel: ReturnType<typeof serveHostChannelSafely>;
function releaseRecord(code: number): void {
	if (code !== 0 && code !== HANDOVER_EXIT) return;
	try {
		if (code === HANDOVER_EXIT) recordSpawn(dir, { kind: "attempt", by: process.pid });
		removeHostService(dir, process.pid);
	} catch (err: any) {
		log(`could not remove the pi-loops record: ${errorText(err)}`);
	}
}
async function shutdown(code: number): Promise<void> {
	if (stopping) return;
	stopping = true;
	setTimeout(() => {
		releaseRecord(code);
		process.exit(code);
	}, 10_000).unref();
	try {
		await ticker?.stop();
		await pool.stopAll();
		await host.stop();
		await Promise.race([releaseLoadedResources({ idleMs: 0, keep: 0 }), new Promise((r) => setTimeout(r, 3000).unref())]);
		await mcpPool.stopAll();
		await Promise.all(mcpSources.map((s) => s.stop()));
	} catch (err: any) {
		log(`shutdown: ${errorText(err)}`);
	}
	if (claimed) {
		try {
			page?.close();
			channel?.close();
			if (process.platform !== "win32") fs.rmSync(hostSocketPath(dir), { force: true });
		} catch {
			/* going away anyway */
		}
	}
	releaseRecord(code);
	log(claimed ? `pi-loops stopped (exit ${code})` : `a start that had not taken over left (pid ${process.pid}, exit ${code})`);
	process.exit(code);
}
const leave = (code: number) => void shutdown(code).catch((err: any) => {
	log(`shutdown failed: ${errorText(err)}`);
	process.exit(code);
});
process.on("SIGTERM", () => leave(0));
process.on("SIGINT", () => leave(0));
process.on("SIGHUP", () => leave(0));
process.on("uncaughtException", (err) => {
	if (stopping) {
		log(`uncaught while stopping: ${redact(String(err?.stack ?? err))}`);
		return;
	}
	const inFlight = host.runs.all().map((r) => `${r.label} (${r.runId.slice(0, 12)})`);
	log(`uncaught: ${redact(String(err?.stack ?? err))}${inFlight.length ? `\n  in flight: ${inFlight.join(", ")}` : ""}`);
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

let startedAt = stamp();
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
let tookOverFrom: HostServiceRecord | undefined;
if (!claim.claimed) {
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
if (readUiPrefs(dir).host === "stopped") {
	log("pi-loops was stopped by hand while it started; leaving");
	removeHostService(dir, process.pid);
	process.exit(0);
}
log(`pi-loops ${PI_LOOPS_VERSION} started (pid ${process.pid}, dir ${dir})`);
if (tookOverFrom) {
	log(tookOverLine(tookOverFrom));
	recordUpgrader(dir, undefined);
	void pool.reapLeft().catch((err: any) => log(`page: ${errorText(err)}`));
}
if (succeeds !== undefined) host.notice(handedLine(PI_LOOPS_VERSION, tookOverFrom?.version));
try {
	fs.unlinkSync(path.join(dir, "host-page-token"));
	log("removed host-page-token: the page uses web-token now");
} catch (err: any) {
	if (err?.code !== "ENOENT") log(`host-page-token: ${errorText(err)}`);
}

let sweptAt = 0;
function sweepConversations(now: number): void {
	if (now - sweptAt < 10 * 60_000) return;
	sweptAt = now;
	const working = new Set<string>([...host.stores.jobs.load().flatMap((j) => [j.sessionId, j.createdBy?.sessionId].filter((id): id is string => !!id)), ...host.stores.rules.load().flatMap((r) => (r.createdBy?.sessionId ? [r.createdBy.sessionId] : [])), ...requests.sessions(), ...waitingLanes(host.stores.inbox.list())]);
	const lastPage = readUiPrefs(dir).lastPage;
	if (lastPage) working.add(lastPage);
	let removed = 0;
	for (const lease of leases.list()) if (!working.has(lease.sessionId) && leases.removeIfFree(lease.sessionId)) removed++;
	const pruned = pruneSeen(dir, (id) => working.has(id) || !!leases.read(id));
	if (removed || pruned) log(`swept ${removed} idle conversation lease(s) and ${pruned} since-you-looked cursor(s)`);
}

const holdWatch = holdRider(dir, { log });
const hostRiders: Riders<(typeof HOST_RIDERS)[number] | typeof HANDOVER_RIDER> = {
	"hold": (now, facts) => holdWatch.tick(now, facts.tickMs),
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
	"newer-copy": (now) => { considerHandover(now, false); },
};


let handover: HandoverState = {};
let handoverAction: HandoverAction = { kind: "none" };
let handoverSaid: string | undefined;
let leaving = false;

function piDir(): string | undefined {
	try {
		return piPackage();
	} catch {
		return undefined;
	}
}

function logSize(): number {
	try {
		return fs.statSync(logFile).size;
	} catch {
		return 0;
	}
}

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
		return "";
	}
}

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
		started.timedOut = true;
		signal("SIGTERM");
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
	if (stopping || leaving) return;
	if (code === HANDOVER_EXIT && managed === "foreground") {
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

function serveHostChannelSafely(...args: Parameters<typeof serveHostChannel>): ReturnType<typeof serveHostChannel> | undefined {
	try {
		return serveHostChannel(...args);
	} catch (err: any) {
		log(`control channel unavailable: ${errorText(err)}`);
		return undefined;
	}
}

function rulesOrNone(): ReturnType<typeof host.stores.rules.load> {
	try {
		return host.stores.rules.load();
	} catch (err: any) {
		log(`rules: ${errorText(err)}`);
		return [];
	}
}

function snapshot(): HostSnapshot & { slots: { inUse: number; limit: number } } {
	const jobs = listedJobs(host.stores);
	const rules = rulesOrNone();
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
		checks: host.runs.all().flatMap((r) => (r.check ? [{ traceId: r.runId, sourceLabel: r.check.sourceLabel, eventLabel: r.check.eventLabel, startedAt: r.startedAt, cwd: r.check.cwd }] : [])),
		slots: host.slotCount(),
		jobs: { enabled: jobs.filter((j) => j.enabled).length, total: jobs.length },
		rules: { enabled: rules.filter((r) => r.enabled).length, total: rules.length },
		inboxNew: host.stores.inbox.newCount(),
		recent: jobRuns(host.stores.jobs.allRuns(), undefined, 5)
			.reverse()
			.map(recentRun),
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


function hostStatus(): HostStatus {
	const allJobs = host.stores.jobs.load();
	const jobs = allJobs.filter((j) => j.enabled && !j.stateful && j.sessionId);
	const allRules = rulesOrNone();
	const rules = allRules.filter((r) => r.enabled && r.createdBy?.sessionId);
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
	const lastRun = new Map(runs.map((r) => [r.jobId, r] as const));
	const loops = listedJobs(host.stores).filter((j) => j.stateful).map((j) => {
		const next = j.enabled ? nextRunStamp({ schedule: j.schedule, createdAt: j.createdAt, fired: j.status.fired, quietUntil: j.status.quiet?.until }, now) : undefined;
		const last = lastRun.get(j.id);
		return { id: j.id, label: loopLabel(j), cwd: j.cwd, schedule: scheduleWords(j.schedule), enabled: j.enabled, proposed: !!j.proposed, ...(next ? { next } : {}), ...(last ? { last: recentRun(last) } : {}) };
	}).sort((a, b) => a.cwd.localeCompare(b.cwd) || a.label.localeCompare(b.label));
	return {
		snapshot: snapshot(),
		managed,
		loops,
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

const stopHost = {
	runs: host.runs,
	heldTurn: (sessionId: string) => host.heldTurn(sessionId),
	ring: (sessionId: string) => host.ring(sessionId),
	leases: () => leases.list(),
	append: (row: Parameters<typeof requests.append>[0]) => void requests.append(row),
	createdBy: () => ({ pid: process.pid, instance: "host", procStart: procStart(process.pid), version: PI_LOOPS_VERSION }),
};


const pageBind = {
	host: config.pageHost,
	port: pagePortOf(config, dir, agentDir),
};
const pageWhere = `${pageBind.host}:${pageBind.port}`;
let pagePortTried = pageBind.port === 0 ? (readUiPrefs(dir).pagePort ?? 0) : pageBind.port;
const pageLocal = pageOnLoopback(pageBind.host);
let pageUrl: string | undefined;
let pageWaiting: { reason: "older-page" | "other-program"; since: string } | undefined;
let pageBinding: Promise<void> | undefined;

function pageWaitingLine(reason: "older-page" | "other-program"): string {
	return reason === "older-page" ? `waiting for ${pageWhere} (an older pi-loops page holds it)` : `not served: ${pageWhere} is used by another program (set [page] port in config.toml, then pi-loops restart)`;
}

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

async function whoHoldsThePort(): Promise<"older-page" | "other-program"> {
	try {
		const answer = await fetch(pageBind.host === "localhost" ? `http://localhost:${pageBind.port}/` : pageLocalUrl(pageBind.host, pageBind.port), { signal: AbortSignal.timeout(2000), redirect: "manual" });
		return answer.headers.get("x-pi-loops-web") === "1" ? "older-page" : "other-program";
	} catch {
		return "other-program";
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

function bindPageAndSay(): Promise<void> {
	pageBinding = bindPageOnce()
		.catch((err: any) => log(`page: ${errorText(err)}`))
		.finally(() => {
			pageBinding = undefined;
		});
	return pageBinding;
}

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
		leaving = true;
		return true;
	},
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
try {
	const lanes = host.rederivePushes((server) => mcpLoaded.servers.some((cfg) => cfg.name === server && deliveryOf(cfg) === "sub_agent"));
	if (lanes) log(`pushes: ${lanes} row(s) written again for pushes stored before a stop`);
} catch (err: any) {
	log(`pushes stored before a stop: their rows could not be written (${errorText(err)})`);
}
ticker.start();
try {
	watchProjectPushServers();
} catch (err: any) {
	log(`project push servers: ${errorText(err)}`);
}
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
	void defaultModel()
		.then((model) => {
			if (!model || (parentModel && parentModel.provider === model.provider && parentModel.id === model.id)) return;
			parentModel = model;
			log(`default model: ${model.provider}/${model.id}`);
		})
		.catch((err: any) => log(`default model: ${errorText(err)}`));
}, 60_000);
