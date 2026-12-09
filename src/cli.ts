import { spawn, spawnSync } from "node:child_process";
import { plural } from "./plural.ts";
import { piPackage } from "./pi-resolver.mjs";
import { piInTerminal } from "./platform.ts";
import { LAUNCH_FLAGS, USAGE_SECTIONS, cliRoute } from "./cli-route.ts";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { fileURLToPath } from "node:url";
import { isRemoteTty, openFileTarget, openUrl, thisMachine } from "./browser-open.ts";
import { GATES_HEAD, applyImport, automationOf, exportSession, defaultExportPath, importSession, importedGateLines, inspectArchive, offerToEnable, parseActivateMode } from "./archive.ts";
import { API_KEY_REFUSAL, CONTROL_TIMEOUT_MS, COPY_KEY_MS, askHost, hostSocketPath, openConversations, renderHostSnapshot, requestLines, requestQueues, ringHost } from "./host-control-channel.ts";
import { heldTurnFor, loopRunRow, plainRunId, stopRow } from "./engine.ts";
import { proposedWaits } from "./clock.ts";
import { EventLog } from "./events.ts";
import { loopLane } from "./lane.ts";
import { LeaseStore, openWindowPids, procStart, sessionFileName } from "./lease.ts";
import { RequestStore } from "./requests.ts";
import { FINDING_FIELDS, Inbox, type InboxEntry, inProject, resolveInboxRef } from "./inbox.ts";
import { BACKGROUND_OFF_WHY, CANCELLED_LINE, answerWho, backgroundOff, cancelRefusal, cardLine, cardOrigin, inboxCard, shellClaimOfQuestion } from "./inbox-card.ts";
import { type PersonAnswers, conversationFile, personAnswers } from "./answers.ts";
import { ConversationIndex } from "./conversation-rows.ts";
import { sameProject } from "./paths.ts";
import { SUCCESSOR_START_MS, afterUpgrade, copyVersion, foregroundRestarts, handoverOwed, upgradeReport } from "./handover.ts";
import { crashPaused, crashPauseText, ensureHost, liveHostService, noPageComing, HOST_LOG, hostCommand, scriptNode, thisRuntime, type Runtime, hostServiceAlive, LEAVE_WAIT_MS, readHostService, recentCrashReason, RESTART_WAIT_LINE, readSpawnLog, removeHostService, type EnsureHostOptions, type HostServiceRecord } from "./host-control.ts";
import { hostEnv, loadConfig, defaultLoopsDir, piAgentDir, pagePortOf, expandHome } from "./config.ts";
import { writeUiPref } from "./ui-prefs.ts";
import { type UiPrefs, clearUiPref, readUiPrefs } from "./ui-prefs.ts";
import { JobStore } from "./store.ts";
import { automationBadge, previewText, readSessionHead, shortSessionId } from "./session-head.ts";
import { readWaitingGoal } from "./session-goal.ts";
import { AUTONOMY_LEVELS, type AutonomyLevel, INSTALL_ROOT, TRACKER_FILE, addLineFor, ensureExcluded, installDirFor, installFiles, installedRecipes, listRecipes, loadRecipe, planInstall, playbookFiles, readRecord, resolveRecipeRef } from "./recipe.ts";
import { TriggerStore } from "./triggers.ts";
import { holdSaid, olderRunningLine, resumeUpgrade } from "./upgrade-hold.ts";
import { openStores } from "./stores.ts";
import { PI_LOOPS_VERSION } from "./version.ts";
import { formatLocal, stamp } from "./schedule.ts";
import { canonicalDir } from "./paths.ts";
import { plainLine, screenText } from "./redact.ts";
import { errorText } from "./error-text.ts";

export type UiMode = "web" | "terminal";

export function resolveUiMode(input: { web: boolean; tui: boolean; interactiveTty: boolean; remoteTty: boolean }): UiMode {
	if (input.web) return "web";
	if (input.tui) return "terminal";
	if (!input.interactiveTty) return "terminal";
	return input.remoteTty ? "terminal" : "web";
}

const PI_NO_TERMINAL_FLAGS = new Set(["-p", "--print", "--mode", "--help", "-h", "--version", "-v", "--list-models", "--export"]);

export function noTerminalRefusal(input: { web: boolean; tui: boolean; interactiveTty: boolean; piArgs: readonly string[] }): string | undefined {
	if (input.web || input.tui || input.interactiveTty) return undefined;
	if (input.piArgs.some((a) => PI_NO_TERMINAL_FLAGS.has(a.split("=")[0]))) return undefined;
	return `pi-loops: there is no terminal here to open pi in; run pi-loops --web to open the page, or pi-loops -- -p "<prompt>" for one answer`;
}

const LAUNCH_FLAGS_WITH_VALUE = new Set(["port", "host", "allow-host", "loops-dir"]);

export function splitLaunchArgs(argv: string[]): { ours: string[]; pi: string[]; misplaced: string[] } {
	const dashdash = argv.indexOf("--");
	const before = dashdash === -1 ? argv : argv.slice(0, dashdash);
	const ours: string[] = [];
	const rest: string[] = [];
	for (let i = 0; i < before.length; i++) {
		const arg = before[i];
		const name = arg.startsWith("--") ? arg.slice(2).split("=")[0] : undefined;
		if (name && LAUNCH_FLAGS.has(name)) {
			ours.push(arg);
			if (!arg.includes("=") && LAUNCH_FLAGS_WITH_VALUE.has(name) && before[i + 1] && !before[i + 1].startsWith("-")) ours.push(before[++i]);
			continue;
		}
		rest.push(arg);
	}
	if (dashdash === -1) return { ours, pi: rest, misplaced: [] };
	return { ours, pi: argv.slice(dashdash + 1), misplaced: rest };
}

export class UsageError extends Error {}

export function shownError(err: unknown): string {
	return screenText(errorText(err));
}

const CLI_USAGE = [
	"pi-loops [--web | --tui] [--no-open] [--loops-dir <dir>] [<pi flags>] [-- <pi flags>]",
	"    Open a conversation: the browser page on a local terminal, pi itself over ssh (pi-loops web and pi-loops tui say which).",
	"",
	"pi-loops open [--cwd <dir>] [--loops-dir <dir>]",
	"    Open the page on this project's newest conversation, with a one-use link that signs a browser in.",
	"",
	"pi-loops upgrade [--check]",
	"    Install the newest release from where this copy came from (npm, or its git repository).",
	"",
	"pi-loops install-launcher [--dir <dir>]",
	"    Put a `pi-loops` launcher on your PATH.",
	"",
	"pi-loops uninstall-launcher [--dir <dir>]",
	"    Remove the `pi-loops` launcher, so no pi session writes it again.",
	"",
	"pi-loops export [--session <id>] [--cwd <dir>] [--output <file>] [--exclude-triggers]",
	"    Bundle a session and its automation into a .pisession archive.",
	"",
	"pi-loops import <file> [--cwd <dir>] [--activate-triggers=off|ask|on]",
	"    Restore an archive into a project.",
	"",
	"pi-loops sessions [--all] [--limit <n>] [--cwd <dir>]",
	"    List sessions, newest first.",
	"",
	"pi-loops inspect <file>",
	"    Show what an archive contains without writing anything.",
	"",
	"pi-loops start | stop | restart | status [--url] | abort <run-id|trace-id|session-id>",
	"    Run, stop or check pi-loops in the background, or stop one run or turn.",
	"",
	"pi-loops resume",
	"    End the pause that the upgrade began now. It ends by itself once no older pi-loops runs here.",
	"",
	"pi-loops pair",
	"    Print a one-use code that signs another device in to the page.",
	"",
	"pi-loops recipe list | show <name|path> | add <name|path> [--cwd <dir>] [--level report|propose|act] [--overwrite]",
	"    List, show or install the packaged recipes.",
	"",
	"pi-loops inbox list [--all] [--cwd <dir>] | claim <id> | dismiss <id> [--reason <text>] | cancel <id>   [--json]",
	"    List, claim or dismiss findings with no pi open.",
	"",
	"pi-loops events list [--limit <n>] | replay <id>",
	"    List the stored pushes and gate readings, or make the rows of one again, so pi-loops in the background runs them once more.",
].join("\n");

interface ListedSession {
	id: string;
	file: string;
	cwd: string;
	mtimeMs: number;
	startedAt?: string;
	title?: string;
}

export function listSessions(sessionsRoot: string): ListedSession[] {
	const out: ListedSession[] = [];
	let projects: string[];
	try {
		projects = fs.readdirSync(sessionsRoot);
	} catch {
		return out;
	}
	for (const project of projects) {
		const dir = path.join(sessionsRoot, project);
		let files: string[];
		try {
			files = fs.readdirSync(dir);
		} catch {
			continue;
		}
		for (const name of files) {
			if (!name.endsWith(".jsonl")) continue;
			const file = path.join(dir, name);
			try {
				const head = readSessionHead(file);
				if (!head) continue;
				out.push({ id: head.id, file, cwd: head.cwd, mtimeMs: fs.statSync(file).mtimeMs, startedAt: head.startedAt, title: head.name ?? head.first });
			} catch {
				/* not a readable session */
			}
		}
	}
	return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

export function pickSession(sessions: ListedSession[], opts: { id?: string; cwd: string }): ListedSession {
	if (opts.id) {
		const exact = sessions.find((s) => s.id === opts.id);
		if (exact) return exact;
		const byPrefix = sessions.filter((s) => s.id.startsWith(opts.id!));
		if (byPrefix.length === 1) return byPrefix[0];
		if (byPrefix.length > 1) throw new Error(`session id ${opts.id} is ambiguous (${byPrefix.length} matches)`);
		throw new Error(`no session with id ${opts.id}`);
	}
	const cwd = canonicalDir(opts.cwd);
	const distance = (dir: string): number => {
		const d = canonicalDir(dir);
		const rel = path.relative(d, cwd) || path.relative(cwd, d);
		return rel ? rel.split(path.sep).length : 0;
	};
	const here = sessions.filter((s) => sameProject(s.cwd, opts.cwd));
	if (!here.length) throw new Error(`no sessions recorded for ${opts.cwd}; pass --session <id>`);
	return [...here].sort((a, b) => distance(a.cwd) - distance(b.cwd))[0];
}

interface Parsed {
	command: string;
	positional: string[];
	flags: Map<string, string | true>;
}

const BOOLEAN_FLAGS = new Set(["all", "json", "check", "overwrite", "exclude-triggers", "help"]);

export function parseCliArgs(argv: string[]): Parsed {
	const [command = "", ...rest] = argv;
	const positional: string[] = [];
	const flags = new Map<string, string | true>();
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i];
		if (!arg.startsWith("--")) {
			positional.push(arg);
			continue;
		}
		const eq = arg.indexOf("=");
		if (eq > 0) flags.set(arg.slice(2, eq), arg.slice(eq + 1));
		else if (!BOOLEAN_FLAGS.has(arg.slice(2)) && rest[i + 1] !== undefined && !rest[i + 1].startsWith("--")) flags.set(arg.slice(2), rest[++i]);
		else flags.set(arg.slice(2), true);
	}
	return { command, positional, flags };
}

async function askYesNo(question: string): Promise<boolean> {
	if (!process.stdin.isTTY) return false;
	const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
	try {
		const answer = await new Promise<string>((r) => rl.question(`${question} [y/N] `, r));
		return /^y(es)?$/i.test(answer.trim());
	} finally {
		rl.close();
	}
}

function runChild(command: string, args: string[], env?: NodeJS.ProcessEnv): Promise<number> {
	return new Promise((resolve) => {
		const child = spawn(command, args, { stdio: "inherit", env: env ?? process.env });
		child.on("error", (err: any) => {
			process.stderr.write(`pi-loops: could not start ${command}: ${errorText(err)}\n`);
			resolve(1);
		});
		child.on("exit", (code, signal) => resolve(signal ? 1 : (code ?? 0)));
	});
}

function piVersionOnDisk(): string {
	try {
		const version: unknown = JSON.parse(fs.readFileSync(path.join(piPackage(), "package.json"), "utf8")).version;
		return typeof version === "string" ? version : "unknown";
	} catch {
		return "unknown";
	}
}

export async function runCli(argv: string[], out: (line: string) => void = console.log): Promise<number> {
	const route = cliRoute(argv);
	if (route === "launch") return launch(argv, out);
	if (route === "version") {
		out(`pi-loops v${PI_LOOPS_VERSION}`);
		return 0;
	}
	if (route === "help") {
		out(usageFor(argv[0]));
		return 0;
	}
	const { command, positional, flags } = parseCliArgs(argv);
	const [verb, words] = command === "host" ? [positional[0] ?? "status", positional.slice(1)] : [command, positional];
	if (!(SERVICE_VERBS.has(verb) && words.includes("help"))) refuseUnread(verb, words, flags);
	const str = (name: string): string | undefined => {
		const v = flags.get(name);
		return typeof v === "string" ? v : undefined;
	};
	const agentDir = piAgentDir();
	const loopsDir = defaultLoopsDir(agentDir);
	const cwd = path.resolve(str("cwd") ?? process.cwd());

	if (command === "web" || command === "tui") return launch(argv, out);
	if (command === "open") {
		const named = str("loops-dir");
		const args = [...(named ? [`--loops-dir=${named}`] : []), ...(listSessions(path.join(agentDir, "sessions")).some((s) => sameProject(s.cwd, cwd)) ? ["--continue"] : [])];
		return launch(["web", ...args], out, cwd, { key: true });
	}
	if (command === "upgrade") return upgrade(flags.has("check"), loopsDir, out);
	if (command === "install-launcher") return installLauncher(launcherDirFlag(flags), out);
	if (command === "uninstall-launcher") return uninstallLauncher(launcherDirFlag(flags), out);
	if (command === "recipe") return recipeCommand(positional, { level: str("level"), overwrite: flags.has("overwrite") }, cwd, loopsDir, out);
	if (command === "inbox") return inboxCommand(positional, { all: flags.has("all"), json: flags.has("json"), reason: flags.get("reason") }, cwd, loopsDir, out);
	if (command === "events") return eventsCommand(positional, { limit: flags.get("limit") }, loopsDir, out);

	if (command === "sessions") {
		const limitFlag = flags.get("limit");
		if (limitFlag !== undefined && (typeof limitFlag !== "string" || !/^\d+$/.test(limitFlag) || Number(limitFlag) < 1))
			throw new UsageError(`--limit takes a whole number of sessions ≥ 1; got ${limitFlag === true ? "nothing" : JSON.stringify(limitFlag)}`);
		const limit = limitFlag === undefined ? 20 : Number(limitFlag);
		const sessions = listSessions(path.join(agentDir, "sessions"));
		const here = flags.has("all") ? sessions : sessions.filter((s) => sameProject(s.cwd, cwd));
		if (!here.length) {
			out(flags.has("all") ? "no sessions recorded" : `no sessions recorded for ${cwd} (use --all)`);
			return 1;
		}
		const jobs = new JobStore(loopsDir).load();
		const rules = new TriggerStore(loopsDir).load();
		for (const s of here.slice(0, limit)) {
			const badge = automationBadge(s.id, jobs, rules);
			const goal = await readWaitingGoal(s.file) ? "  [goal: waiting on you]" : "";
			const started = s.startedAt !== undefined ? Date.parse(s.startedAt) : NaN;
			out(`${s.id.slice(0, 16)}  ${flags.has("all") ? `${s.cwd}  ` : ""}${formatLocal(Number.isFinite(started) ? started : s.mtimeMs)}${badge ? `  [${badge}]` : ""}${goal}  ${s.title ? previewText(s.title) : ""}`.trimEnd());
		}
		return 0;
	}

	if (command === "inspect") {
		const file = positional[0];
		if (!file) throw new UsageError("inspect needs an archive path");
		const info = inspectArchive(path.resolve(file));
		out(`${plainLine(info.schema)}  exported ${plainLine(info.createdAt)}  from ${plainLine(info.sourceCwd)}`);
		out(`entries=${plainLine(String(info.entryCount))} cron=${info.jobs.length} triggers=${info.rules.length} loop-state=${plainLine(String(info.loopStateCount))}`);
		for (const j of info.jobs) out(`  cron  ${j.enabled ? "enabled " : "disabled"} ${plainLine(j.schedule)}  ${plainLine(j.prompt)}${j.gate === undefined ? "" : `  gate: ${j.gate}`}`);
		for (const r of info.rules) out(`  rule  ${r.enabled ? "enabled " : "disabled"} when ${plainLine(r.condition)} -> ${plainLine(r.action)}${r.gate === undefined ? "" : `  gate: ${r.gate}`}`);
		return 0;
	}

	if (command === "export") {
		const sessions = listSessions(path.join(agentDir, "sessions"));
		const picked = pickSession(sessions, { id: str("session"), cwd });
		const stores = openStores(loopsDir);
		const jobStore = stores.jobs;
		const { jobs, rules } = automationOf(jobStore.load(), stores.rules.load(), picked.cwd, picked.id);
		const states: Record<string, string> = {};
		for (const job of jobs) {
			const loopState = job.stateful ? jobStore.readState(job.id) : undefined;
			if (loopState) states[job.id] = loopState;
		}
		const outputPath = path.resolve(str("output") ?? defaultExportPath(process.cwd(), picked.id));
		const summary = exportSession({ sessionFile: picked.file, cwd: picked.cwd, jobs, clock: stores.clock.read(), rules, states, excludeTriggers: flags.has("exclude-triggers"), outputPath, piVersion: piVersionOnDisk(), piLoopsVersion: PI_LOOPS_VERSION });
		out(`exported ${picked.id} → ${outputPath}`);
		out(`entries=${summary.entryCount} cron=${summary.hasCron ? jobs.length : 0} triggers=${summary.hasTriggers ? rules.length : 0} loop-state=${summary.loopStateCount}`);
		sayHold(loopsDir, out);
		return 0;
	}

	if (command === "import") {
		const file = positional[0];
		if (!file) throw new UsageError("import needs an archive path");
		const mode = parseActivateMode(str("activate-triggers"));
		const stores = openStores(loopsDir);
		const jobStore = stores.jobs;
		const triggerStore = stores.rules;
		const { SessionManager } = await import("@earendil-works/pi-coding-agent");
		const sessionDir = SessionManager.create(cwd).getSessionDir();
		const existingJobs = jobStore.load();
		const existingRules = triggerStore.load();
		const summary = importSession({ archivePath: path.resolve(file), sessionDir, targetCwd: cwd, activate: mode === "on", existingJobs, existingRules, existingJobIds: new Set(existingJobs.map((j) => j.id)), existingRuleIds: new Set(existingRules.map((r) => r.id)) });
		const gates = importedGateLines(summary, { jobs: summary.jobs.filter((j) => j.enabled).map((j) => j.id), rules: summary.rules.filter((r) => r.enabled).map((r) => r.id) });
		if (gates.length) for (const line of [GATES_HEAD, ...gates]) out(line);
		await applyImport(summary, jobStore, triggerStore, stores.clock);
		const skipped = (summary.skippedJobs ?? 0) + (summary.skippedRules ?? 0);
		out(`imported ${plainLine(summary.originalSessionId)} → ${summary.sessionId}`);
		out(`entries=${plainLine(String(summary.entryCount))} cron=${summary.jobs.length} triggers=${summary.rules.length} automation=${summary.automationEnabled ? "enabled" : "disabled"}${skipped ? ` skipped=${skipped} (already imported)` : ""}`);
		for (const note of summary.notes ?? []) out(`note: ${plainLine(note)}`);
		out(`session: ${summary.sessionPath}`);
		const enabled = await offerToEnable(summary, jobStore, triggerStore, mode === "ask" ? (question, detail) => {
			if (process.stdin.isTTY) out(detail);
			return askYesNo(question);
		} : undefined);
		if (enabled.jobs || enabled.rules) out(`enabled ${enabled.jobs} ${enabled.jobs === 1 ? "loop" : "loops"} and ${enabled.rules} ${enabled.rules === 1 ? "rule" : "rules"}`);
		else if (!summary.automationEnabled && (summary.jobs.length || summary.rules.length)) out("automation is disabled; enable it with /cron enable <id> or re-import with --activate-triggers=on");
		sayHold(loopsDir, out);
		return 0;
	}

	if (command === "resume") return resumeCommand(loopsDir, out);

	if (SERVICE_VERBS.has(command) || command === "host") {
		const code = await serviceCommand(verb, words, flags, loopsDir, out);
		if (command === "host" && verb === "stop" && code === 0 && !flags.has("help") && !words.includes("help")) out("pi-loops host stop: stopped; nothing runs until `pi-loops start` (every loop, every rule, and the plain jobs of closed conversations)");
		return code;
	}

	const asked = command && command !== "help" && command !== "--help";
	if (asked) {
		out(`unknown command ${JSON.stringify(command)} (this is pi-loops v${PI_LOOPS_VERSION})`);
		const spec = upgradeSpec(packageRoot(), manifest().name ?? "", agentDir, "<newer release>", configuredNpmSource(packageRoot(), manifest().name ?? ""));
		out(`if you expected it, the copy you are running may be older than the command: ${spec ? `pi install ${spec}` : checkoutUpgradeHint()}`);
		out("");
		out("pi-loops --help lists the commands");
		return 2;
	}
	out(CLI_USAGE);
	return 0;
}

const SERVICE_VERBS = new Set(["start", "stop", "restart", "status", "abort", "pair"]);

async function inboxCommand(positional: string[], opts: { all: boolean; json: boolean; reason?: string | true }, cwd: string, loopsDir: string, out: (line: string) => void): Promise<number> {
	const fail = (why: string): number => {
		out(opts.json ? JSON.stringify({ error: why }) : shownError(why));
		return 1;
	};
	try {
		return await inboxCommandBody(positional, opts, cwd, loopsDir, out, fail);
	} catch (err: any) {
		if (err instanceof UsageError && !opts.json) throw err;
		return fail(errorText(err));
	}
}

async function inboxCommandBody(positional: string[], opts: { all: boolean; json: boolean; reason?: string | true }, cwd: string, loopsDir: string, out: (line: string) => void, fail: (why: string) => number): Promise<number> {
	const sub = positional[0] ?? "list";
	const inbox = new Inbox(loopsDir);
	const names = new Map(new JobStore(loopsDir).load().map((j) => [j.id, j.name]));
	const ctx = { loopName: (id: string) => names.get(id) };
	if (sub === "list") {
		const entries = opts.all ? inbox.listNew() : inProject(inbox.listNew(), cwd, sameProject);
		if (opts.json) {
			out(JSON.stringify({ findings: entries.map(findingJson) }));
			return 0;
		}
		if (!entries.length) out(opts.all ? "inbox: nothing new on this machine" : `inbox: nothing new in ${cwd} (--all lists every project)`);
		for (const e of entries) {
			const card = inboxCard(e, ctx);
			if (card) out(plainLine(cardLine(card, `${e.id}  `, `  (${path.basename(e.cwd) || e.cwd || "—"}, ${cardOrigin(card)}, ${formatLocal(Date.parse(e.created_at))})`)));
		}
		return 0;
	}
	if (sub === "cancel") {
		const ref = positional[1];
		if (!ref) throw new UsageError("inbox cancel needs a finding id");
		const named = resolveInboxRef(inbox.list(), ref);
		const taken = await shellAnswers(loopsDir).cancel(named?.id ?? ref.trim());
		if ("refusal" in taken) return fail(taken.refusal.refused === "missing" ? `no inbox entry matching ${JSON.stringify(ref)}` : `inbox entry ${named?.id ?? JSON.stringify(ref)} cannot be cancelled: ${cancelRefusal(taken.refusal)}`);
		if (opts.json) {
			out(JSON.stringify({ finding: findingJson(taken.cancelled) }));
			return 0;
		}
		out(`cancelled ${taken.cancelled.id}. ${CANCELLED_LINE}.`);
		return 0;
	}
	if (sub === "claim" || sub === "dismiss") {
		const ref = positional[1];
		if (!ref) throw new UsageError(`inbox ${sub} needs a finding id`);
		if (opts.reason === true) throw new UsageError("--reason needs a text (--reason=<text> when it starts with --)");
		const entry = resolveInboxRef(inbox.listNew(), ref);
		if (!entry) return fail(/^\d+$/.test(ref.trim()) ? `inbox ${sub} takes a finding id (inb-…) or a prefix of one, not a number` : `no new inbox entry matching ${JSON.stringify(ref)}`);
		const said = await shellAnswers(loopsDir).say(entry.id, sub === "claim" ? "yes" : "no", { by: "cli" }, sub === "dismiss" && opts.reason ? { reason: opts.reason } : {});
		if (said.said === "nothing") {
			const refusal = said.refusal;
			if (refusal.refused === "question" && entry.ask) return fail(shellClaimOfQuestion(entry.id, answerWho(entry, entry.ask.lane, (id) => names.get(id))));
			if (refusal.refused === "already") return fail(`inbox entry ${entry.id} is already ${refusal.status}`);
			return fail(refusal.refused === "missing" ? `inbox entry ${entry.id} is gone` : `inbox entry ${entry.id} is already answered`);
		}
		const updated = said.finding;
		if (opts.json) {
			out(JSON.stringify({ finding: findingJson(updated) }));
			return 0;
		}
		const card = inboxCard(updated, ctx);
		if (card) out(plainLine(cardLine(card, `${updated.status} ${updated.id}  `, `  (${path.basename(updated.cwd) || updated.cwd || "—"}, ${cardOrigin(card)}, ${formatLocal(Date.parse(updated.created_at))})`)));
		else out(`${updated.status} ${updated.id}`);
		return 0;
	}
	throw new UsageError(`unknown inbox command ${JSON.stringify(sub)} (list | claim <id> | dismiss <id> [--reason <text>] | cancel <id>)`);
}

function shellAnswers(loopsDir: string): PersonAnswers {
	const leases = new LeaseStore(loopsDir);
	return personAnswers({
		inbox: new Inbox(loopsDir),
		requests: new RequestStore(loopsDir),
		jobs: new JobStore(loopsDir),
		audit: new TriggerStore(loopsDir),
		sessionFile: conversationFile(leases, new ConversationIndex(path.join(piAgentDir(), "sessions"))),
		self: () => ({ pid: process.pid, instance: "cli", procStart: procStart(process.pid), version: PI_LOOPS_VERSION }),
		now: Date.now,
		log: () => undefined,
	});
}

function findingJson(e: InboxEntry): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const field of FINDING_FIELDS) out[field] = e[field];
	if (e.re !== undefined) out.re = e.re;
	return out;
}

async function eventsCommand(positional: string[], opts: { limit: string | true | undefined }, loopsDir: string, out: (line: string) => void): Promise<number> {
	const [verb, ref] = positional;
	if (verb !== "list" && verb !== "replay") throw new UsageError(verb === undefined ? "events needs a subcommand: list | replay <id>" : `events: unknown subcommand ${JSON.stringify(verb)}`);
	if (opts.limit !== undefined && verb === "replay") throw new UsageError("events replay does not take --limit");
	const events = new EventLog(loopsDir, "background");
	if (verb === "list") {
		if (positional[1] !== undefined) throw new UsageError(`events: unexpected argument ${JSON.stringify(positional[1])}`);
		if (opts.limit !== undefined && (typeof opts.limit !== "string" || !/^\d+$/.test(opts.limit) || Number(opts.limit) < 1))
			throw new UsageError(`--limit takes a whole number of events ≥ 1; got ${opts.limit === true ? "nothing" : JSON.stringify(opts.limit)}`);
		const limit = opts.limit === undefined ? 20 : Number(opts.limit);
		const newest = events.newest();
		if (!newest.length) {
			out("no events in events.jsonl");
			return 0;
		}
		for (const event of newest.slice(0, limit)) out(plainLine(`${event.id}  ${Number.isFinite(Date.parse(event.received_at)) ? formatLocal(Date.parse(event.received_at)) : "?"}  ${event.source}${event.project === undefined ? "" : `  ${event.project}`}`));
		if (newest.length > limit) out(`… ${newest.length - limit} more (--limit ${newest.length} lists them all)`);
		return 0;
	}
	if (!ref?.trim()) throw new UsageError("events replay needs an event id");
	const lookup = ref.trim();
	const newest = events.newest();
	let event = newest.find((candidate) => candidate.id === lookup);
	const refuse = (why: string): number => {
		out(why);
		return 1;
	};
	if (!event) {
		const matches = newest.filter((candidate) => candidate.id.startsWith(lookup));
		if (matches.length > 1) {
			out(`${plainLine(lookup)} is a prefix of ${matches.length} events; give more of the id:`);
			for (const match of matches) out(`  ${plainLine(match.id)}`);
			return 1;
		}
		event = matches[0];
	}
	if (!event) return refuse(`no event ${plainLine(ref)} in events.jsonl`);
	const id = event.id;
	const shown = plainLine(id);
	const [{ pushTrigger, replayPush }, { checkRow }] = await Promise.all([import("./push.ts"), import("./check-tick.ts")]);
	const stores = openStores(loopsDir);
	const by = { pid: process.pid, instance: "cli", procStart: procStart(process.pid), version: PI_LOOPS_VERSION };
	const now = Date.now();
	const at = stamp(now);
	const said = (lanes: readonly string[]): number => {
		out(`replayed ${shown}: ${lanes.length} row(s) in ${lanes.join(", ")}`);
		if (!liveHostService(loopsDir)) out("pi-loops is not running in the background: the rows run after pi-loops start");
		return 0;
	};
	const source = plainLine(event.source);
	if (event.source.startsWith("mcp:")) {
		const trigger = pushTrigger(event);
		if (!trigger) return refuse(`event ${shown} is a push from ${source.slice("mcp:".length)} that maps to no trigger: nothing checks it`);
		const { deliveryOf } = await import("./push.ts");
		const { loadMcpConfigFiles } = await import("./mcp.ts");
		const server = event.source.slice("mcp:".length);
		const cfg = loadMcpConfigFiles({ dir: loopsDir, projectTrusted: false }).servers.find((s) => s.name === server);
		const injected = event.delivery !== undefined ? event.delivery !== "sub_agent" : event.receiver.kind === "window" || (cfg !== undefined && deliveryOf(cfg) !== "sub_agent");
		if (injected) return refuse(`event ${shown} is a push from ${plainLine(server)} that injects into a chat: a replay writes no row for it`);
		const lanes = replayPush({ requests: stores.requests, rules: stores.rules, createdBy: () => by }, event, trigger, now, at);
		if (!lanes.length) return refuse(`event ${shown}: no project has an enabled rule that checks a push`);
		return said(lanes);
	}
	if (!event.source.startsWith("gate:")) return refuse(`event ${shown} is from ${source}: only a push (mcp:) or a gate reading (gate:) is replayed`);
	const owner = event.source.slice("gate:".length);
	const rule = stores.rules.load().find((r) => r.id === owner);
	if (rule) {
		const row = checkRow(rule.cwd, [rule.id], by, now, { events: [event.id] });
		if (!stores.requests.appendIfAbsent(row)) return refuse(`event ${shown}: its replay is already queued`);
		return said([row.lane]);
	}
	const job = stores.jobs.load().find((j) => j.id === owner);
	if (!job) return refuse(`event ${shown}: ${owner.startsWith("cron-") ? "job" : "rule"} ${plainLine(owner)} is gone`);
	const lane = job.stateful ? loopLane(job.id) : undefined;
	if (!lane) return refuse(`event ${shown}: job ${plainLine(owner)} is not a loop`);
	const name = plainLine(job.name ?? job.id);
	if (job.proposed) return refuse(`event ${shown}: ${name} ${proposedWaits(name)}`);
	if (!job.enabled) return refuse(`event ${shown}: ${name} is disabled — /cron enable ${name} first`);
	const base = loopRunRow(job, lane, plainRunId(job.id, `replay ${event.id} ${at}`), by, now);
	const row = { ...base, payload: { ...base.payload!, events: [event.id] } };
	if (!stores.requests.appendIfAbsent(row)) return refuse(`event ${shown}: its replay is already queued`);
	return said([lane]);
}

async function recipeCommand(positional: string[], opts: { level?: string; overwrite: boolean }, cwd: string, loopsDir: string, out: (line: string) => void): Promise<number> {
	const sub = positional[0] ?? "list";
	if (sub === "list") {
		const packaged = listRecipes();
		const installed = new Map(installedRecipes(cwd).map((r) => [r.recipe, r]));
		const jobs = new JobStore(loopsDir).load().filter((j) => j.recipe && sameProject(j.cwd, cwd));
		for (const r of packaged) {
			const rec = installed.get(r.manifest.name);
			const n = jobs.filter((j) => j.recipe === r.manifest.name).length;
			out(`${r.manifest.name.padEnd(17)} ${rec ? `[installed: ${rec.level}, ${plural(n, "loop")}] ` : ""}${r.manifest.line ?? r.manifest.summary}`);
		}
		for (const rec of installed.values()) if (!packaged.some((r) => r.manifest.name === rec.recipe)) out(`${rec.recipe.padEnd(17)} installed from ${rec.source} (${rec.level})`);
		if (!packaged.length && !installed.size) out("no recipes packaged, none installed here");
		return 0;
	}
	if (sub === "show" || sub === "add") {
		const ref = positional[1];
		if (!ref) throw new UsageError(`recipe ${sub} needs a recipe name or a directory`);
		const resolved = resolveRecipeRef(ref, { cwd });
		const recipe = loadRecipe(resolved.dir);
		const m = recipe.manifest;
		const rel = path.join(INSTALL_ROOT, m.name);
		if (sub === "show") {
			out(`${m.name} (${recipe.dir})`);
			out(`  ${m.summary}`);
			out(`  levels: ${m.levels.join(", ")}   tracker: ${m.needsTracker ? "needs docs/agents/issue-tracker.md" : "not needed"}${m.setup ? `   setup: ${m.setup}` : ""}`);
			out(`  files → ${rel}/: ${playbookFiles(m).join(", ")}`);
			for (const j of m.jobs) out(`  /cron add ${addLineFor(j, rel)}`);
			const record = readRecord(installDirFor(cwd, m.name));
			if (record) out(`  installed in ${cwd}: ${record.level}, ${record.installedAt}, pi-loops ${record.version}`);
			return 0;
		}
		let level = m.levels[0];
		if (opts.level) {
			if (!m.levels.includes(opts.level as AutonomyLevel)) throw new Error(`${m.name} supports ${m.levels.join(", ")}, not "${opts.level}" (levels are ${AUTONOMY_LEVELS.join(", ")})`);
			level = opts.level as AutonomyLevel;
		}
		const plan = planInstall(recipe, cwd, level);
		const record = installFiles(recipe, cwd, level, { overwrite: opts.overwrite, source: resolved.source });
		const excluded = ensureExcluded(cwd, rel);
		if (m.needsTracker && fs.existsSync(path.join(cwd, TRACKER_FILE))) ensureExcluded(cwd, TRACKER_FILE, "file");
		out(`copied ${plural(record.files.length, "file")} → ${plan.targetDir}/ (level ${level}${opts.level ? "" : ", the lowest; --level to choose"})`);
		for (const f of plan.changed) out(`  ${f}: ${opts.overwrite ? "overwritten" : "kept as edited (--overwrite replaces it)"}`);
		out(excluded === "no-git" ? "not a git repository: nothing to exclude" : `.git/info/exclude: ${excluded === "added" ? "added" : "already listed"}`);
		if (m.needsTracker && !fs.existsSync(path.join(cwd, TRACKER_FILE))) out(`${m.name} reads docs/agents/issue-tracker.md and this project has none: /recipe add ${m.name} in pi writes it with you first`);
		out(`no jobs created: open pi in ${cwd} and run /recipe add ${m.name} — it shows ${m.setup ? `${m.setup} and ` : ""}these lines, then creates them:`);
		for (const line of plan.addLines) out(`  /cron add ${line}`);
		return 0;
	}
	throw new UsageError(`unknown recipe command ${JSON.stringify(sub)}: pi-loops recipe list | show <name|path> | add <name|path>`);
}

function semver(tag: string): [number, number, number] | undefined {
	const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(tag);
	return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

export function isNewerVersion(candidate: string, current: string): boolean {
	const left = semver(candidate);
	const right = semver(current);
	if (!left || !right) return false;
	for (let i = 0; i < 3; i++) {
		if (left[i] !== right[i]) return left[i] > right[i];
	}
	return false;
}

export function newestReleaseTag(lsRemote: string): string | undefined {
	let best: string | undefined;
	for (const line of lsRemote.split("\n")) {
		const ref = line.split(/\s+/)[1];
		if (!ref?.startsWith("refs/tags/") || ref.endsWith("^{}")) continue;
		const tag = ref.slice("refs/tags/".length);
		if (!semver(tag)) continue;
		if (!best || isNewerVersion(tag, best)) best = tag;
	}
	return best;
}

function packageRoot(): string {
	return path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
}

function manifest(): { name?: string; repositoryUrl?: string; repoPath?: string } {
	try {
		const pkg = JSON.parse(fs.readFileSync(path.join(packageRoot(), "package.json"), "utf8"));
		const url = String(pkg?.repository?.url ?? "").replace(/^git\+/, "").replace(/\.git$/, "");
		const at = /(?:^|@|\/\/)([^/@\s]+\.[a-z]{2,})[/:]([^/\s]+)\/([^/\s]+)$/.exec(url);
		return {
			name: typeof pkg?.name === "string" ? pkg.name : undefined,
			repositoryUrl: url || undefined,
			repoPath: at ? `${at[1]}/${at[2]}/${at[3]}` : undefined,
		};
	} catch {
		return {};
	}
}

export function upgradeSpec(packageDir: string, packageName: string, agentDir: string, tag: string, configuredSource?: string): string | undefined {
	if (npmInstallRoot(packageDir, packageName)) {
		const configured = configuredSource === undefined ? undefined : npmSourceVersion(configuredSource, packageName);
		if (configured !== undefined && !isExactNpmVersion(configured)) return `npm:${packageName}@latest`;
		return `npm:${packageName}@${tag.replace(/^v/, "")}`;
	}
	const rel = path.relative(path.join(agentDir, "git"), path.resolve(packageDir));
	const parts = rel.split(path.sep);
	if (rel && !rel.startsWith("..") && parts.length === 3) return `git:${parts.join("/")}@${tag}`;
	return undefined;
}

function npmInstallRoot(packageDir: string, packageName: string): string | undefined {
	const segments = path.resolve(packageDir).split(path.sep).filter(Boolean);
	const name = packageName.split("/").filter(Boolean);
	if (!name.length || segments.slice(-name.length).join("/") !== name.join("/") || segments[segments.length - name.length - 1] !== "node_modules") return undefined;
	return path.join(path.parse(path.resolve(packageDir)).root, ...segments.slice(0, -name.length - 1));
}

function npmSourceVersion(source: string, packageName: string): string | undefined {
	const spec = source.trim().replace(/^npm:/, "").trim();
	if (!spec.startsWith(packageName)) return undefined;
	const rest = spec.slice(packageName.length);
	if (rest === "") return "";
	return rest.startsWith("@") ? rest.slice(1) : undefined;
}

function isExactNpmVersion(version: string): boolean {
	return /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version);
}

export function configuredNpmSource(packageDir: string, packageName: string): string | undefined {
	const root = npmInstallRoot(packageDir, packageName);
	if (!root) return undefined;
	let packages: unknown;
	try {
		packages = JSON.parse(fs.readFileSync(path.join(path.dirname(root), "settings.json"), "utf8"))?.packages;
	} catch {
		return undefined;
	}
	if (!Array.isArray(packages)) return undefined;
	for (const entry of packages) {
		const source = typeof entry === "string" ? entry : typeof entry?.source === "string" ? entry.source : undefined;
		if (source?.trim().startsWith("npm:") && npmSourceVersion(source, packageName) !== undefined) return source;
	}
	return undefined;
}

export const RELEASE_LOOKUP_TIMEOUT_MS = 20_000;

export interface ReleaseLookup {
	from: string;
	command: string;
	args: string[];
	cwd?: string;
	parse(stdout: string): string | undefined;
	fallback?: ReleaseLookup;
}

export function releaseLookup(packageDir: string, packageName: string, repositoryUrl: string | undefined, platform: NodeJS.Platform = process.platform): ReleaseLookup | undefined {
	const git: ReleaseLookup | undefined = repositoryUrl ? { from: repositoryUrl, command: "git", args: ["ls-remote", "--tags", "--refs", repositoryUrl], parse: newestReleaseTag } : undefined;
	const root = packageName && platform !== "win32" ? npmInstallRoot(packageDir, packageName) : undefined;
	if (root) {
		return {
			from: "npm",
			command: "npm",
			args: ["view", packageName, "version", "--json"],
			cwd: root,
			fallback: git,
			parse: (stdout) => {
				let version: unknown;
				try {
					version = JSON.parse(stdout);
				} catch {
					return undefined;
				}
				const tag = typeof version === "string" ? `v${version}` : "";
				return semver(tag) ? tag : undefined;
			},
		};
	}
	return git;
}

type LookupRun = (command: string, args: string[], opts: { encoding: "utf8"; timeout: number; cwd?: string }) => { status: number | null; stdout?: string | null; stderr?: string | null; error?: NodeJS.ErrnoException };

export function readLatest(lookup: ReleaseLookup, run: LookupRun = spawnSync as unknown as LookupRun): { tag: string } | { error: string } {
	const r = run(lookup.command, lookup.args, { encoding: "utf8", timeout: RELEASE_LOOKUP_TIMEOUT_MS, cwd: lookup.cwd });
	if (r.error?.code === "ETIMEDOUT") return { error: `could not reach ${lookup.from} within ${RELEASE_LOOKUP_TIMEOUT_MS / 1000} s; try again${lookup.from === "npm" ? ", or run pi update --extensions" : ""}` };
	if (r.error?.code === "ENOENT") return lookup.fallback ? readLatest(lookup.fallback, run) : { error: `could not read the newest release from ${lookup.from}: ${lookup.command} is not on PATH` };
	if (r.status !== 0) return { error: `could not read the newest release from ${lookup.from}: ${(r.stderr || "").trim() || r.error?.message || `${lookup.command} exited ${r.status}`}` };
	const tag = lookup.parse(r.stdout ?? "");
	return tag ? { tag } : { error: `no release at ${lookup.from}` };
}

function checkoutUpgradeHint(): string {
	return `git pull in ${packageRoot()}, then restart pi`;
}

async function upgrade(checkOnly: boolean, loopsDir: string, out: (line: string) => void): Promise<number> {
	const { name, repositoryUrl: repo } = manifest();
	const lookup = releaseLookup(packageRoot(), name ?? "", repo);
	if (!lookup) {
		out("cannot tell where this copy came from (no package.json next to it)");
		return 1;
	}
	const found = readLatest(lookup);
	if ("error" in found) {
		out(found.error);
		return 1;
	}
	const latest = found.tag;
	out(`installed: v${PI_LOOPS_VERSION}    latest: ${latest}`);
	if (!isNewerVersion(latest, `v${PI_LOOPS_VERSION}`)) {
		out("already up to date");
		const background = checkOnly ? undefined : liveHostService(loopsDir)?.version;
		if (background === undefined || !handoverOwed({ copy: copyVersion(packageRoot()), background })) return 0;
		return restartAfterUpgrade(loopsDir, out, background);
	}
	const spec = upgradeSpec(packageRoot(), name ?? "", piAgentDir(), latest, configuredNpmSource(packageRoot(), name ?? ""));
	if (!spec) {
		out("this copy is a checkout, not something pi installed");
		out(`upgrade it with: ${checkoutUpgradeHint()}`);
		return 0;
	}
	if (checkOnly) {
		out(`upgrade with: pi install ${spec}`);
		return 0;
	}
	out(`pi install ${spec}`);
	const pi = piInTerminal(process.env, piPackage);
	const code = await runChild(pi.command, [...pi.args, "install", spec]);
	if (code !== 0) return code;
	return restartAfterUpgrade(loopsDir, out);
}

async function restartAfterUpgrade(loopsDir: string, out: (line: string) => void, behind?: string): Promise<number> {
	const log = path.join(loopsDir, HOST_LOG);
	const live = () => liveHostService(loopsDir);
	const outcome = await afterUpgrade(
		{
			running: behind ?? PI_LOOPS_VERSION,
			packageDir: packageRoot(),
			copy: () => copyVersion(packageRoot()),
			record: live,
			ask: async () => {
				const res = await askHost(loopsDir, { op: "handover" });
				if (!res) return undefined;
				if (!res.ok) return res.error.startsWith("unknown op") ? "unknown op" : undefined;
				return res.handover;
			},
			failure: async () => {
				const res = await askHost(loopsDir, { op: "status" });
				const h = res?.ok ? res.snapshot?.handover : undefined;
				return h?.failed ? (h.why ?? `see ${HOST_LOG}`) : undefined;
			},
			replaceOlder: async (version) => {
				const res = await ensureHost({
					dir: loopsDir,
					packageDir: packageRoot(),
					piPackage: process.env.PI_LOOPS_PI_PACKAGE,
					startedBy: "the shell that ran pi-loops upgrade",
					automation: { loops: 0, rules: 0, pushServers: 0 },
					auto: true,
					stopped: false,
					myVersion: version,
					onLeaveWait: () => process.stderr.write(`${RESTART_WAIT_LINE}\n`),
				});
				if (res.action.kind !== "upgrade") return { kind: "declined" };
				if (res.up) return { kind: "up", pid: live()?.pid ?? res.pid! };
				if (res.pid === undefined && !res.error) return { kind: "stayed" };
				return { kind: "failed", why: res.error ?? readSpawnLog(loopsDir).lastError ?? "it exited during startup" };
			},
			say: out,
			slow: (line) => process.stderr.write(`${line}\n`),
			now: Date.now,
			sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
		},
		SUCCESSOR_START_MS + LEAVE_WAIT_MS + 10_000,
	);
	const report = upgradeReport(outcome, log, outcome.kind === "unchanged" ? 0 : openWindowPids(new LeaseStore(loopsDir)).size, behind === undefined);
	for (const line of report.lines) out(line);
	return report.code;
}

const GLOBAL_FLAGS = new Set(["cwd", "help"]);

const VERB_FLAGS: Record<string, readonly string[]> = {
	upgrade: ["check"], "install-launcher": ["dir"], "uninstall-launcher": ["dir"], import: ["activate-triggers"], export: ["session", "output", "exclude-triggers"],
	sessions: ["limit", "all"], recipe: ["level", "overwrite"], inbox: ["all", "json", "reason"], start: ["foreground"], status: ["url"],
	inspect: [], stop: [], restart: [], abort: [], pair: [], open: ["loops-dir"], events: ["limit"], resume: [],
};

const VERB_POSITIONALS: Record<string, number> = {
	upgrade: 0, "install-launcher": 0, "uninstall-launcher": 0, export: 0, sessions: 0, resume: 0, start: 0, stop: 0, restart: 0, status: 0, pair: 0, open: 0,
	import: 1, inspect: 1, abort: 1, recipe: 2, inbox: 2, events: 2,
};

function refuseUnread(verb: string, positional: readonly string[], flags: ReadonlyMap<string, unknown>): void {
	const known = Object.hasOwn(VERB_FLAGS, verb) ? VERB_FLAGS[verb] : undefined;
	if (!known) return;
	for (const flag of flags.keys()) if (!GLOBAL_FLAGS.has(flag) && !known.includes(flag)) throw new UsageError(`${verb} does not take --${flag}`);
	const extra = positional[VERB_POSITIONALS[verb]];
	if (extra !== undefined) throw new UsageError(`${verb}: unexpected argument ${JSON.stringify(extra)}`);
}

export function usageFor(command: string | undefined): string {
	const head = command !== undefined && Object.hasOwn(USAGE_SECTIONS, command) ? USAGE_SECTIONS[command] : undefined;
	if (!head) return CLI_USAGE;
	const lines = CLI_USAGE.split("\n");
	const at = lines.findIndex((line) => line.startsWith(head));
	const end = lines.indexOf("", at);
	return lines.slice(at, end === -1 ? undefined : end).join("\n");
}

export function launcherTarget(dir: string | undefined, pathEnv: string = process.env.PATH ?? "", platform: NodeJS.Platform = process.platform): string | undefined {
	if (dir) return path.resolve(dir);
	return [path.join(os.homedir(), ".local", "bin"), "/usr/local/bin"].find((d) => isOnPath(d, pathEnv, platform));
}

function isOnPath(dir: string, pathEnv: string = process.env.PATH ?? "", platform: NodeJS.Platform = process.platform): boolean {
	return pathEnv.split(path.delimiter).filter(Boolean).some((p) => {
		const a = path.resolve(p);
		const b = path.resolve(dir);
		return platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
	});
}

export async function installLauncherWithConfirm(args: string[], confirm: (title: string, body: string) => Promise<boolean>, out: (line: string) => void): Promise<number | undefined> {
	const target = launcherTarget(slashDir(args));
	if (!target) return installLauncher(undefined, out);
	const reach = isOnPath(target) ? ["Afterwards `pi-loops` starts a session from any directory."] : [`${target} is not on your PATH, so \`pi-loops\` will not be found until it is.`];
	const ok = await confirm("Put `pi-loops` on your PATH?", [`This writes a launcher into ${target}.`, "", "It is a small script that runs this package with this node.", ...reach].join("\n"));
	if (!ok) return undefined;
	return installLauncher(target, out);
}

export function slashDir(args: string[]): string | undefined {
	const dir = launcherDirFlag(parseCliArgs(["install-launcher", ...args]).flags);
	return dir === undefined ? undefined : expandHome(dir);
}

function launcherDirFlag(flags: ReadonlyMap<string, string | true>): string | undefined {
	const dir = flags.get("dir");
	if (dir === undefined) return undefined;
	if (dir === true || dir === "" || dir.startsWith("-")) throw new UsageError(`--dir takes a directory; got ${dir === true || dir === "" ? "nothing" : JSON.stringify(dir)}`);
	return dir;
}

export function uninstallLauncher(dir: string | undefined, out: (line: string) => void, platform: NodeJS.Platform = process.platform): number {
	writeUiPref(defaultLoopsDir(piAgentDir()), "launcher", "declined");
	const target = launcherTarget(dir);
	const again = "no pi session writes it again; `/pi-loops install-launcher` in pi puts it back";
	if (!target) {
		out("no launcher to remove: neither ~/.local/bin nor /usr/local/bin is on your PATH; pass the directory with --dir <dir>");
		out(`  ${again}`);
		return 0;
	}
	const { entryDir, node, agentDir } = launcherSource();
	const { file, state } = launcherState(entryDir, node ?? "", agentDir, target, platform);
	if (state === "foreign") {
		out(`left ${file} as it is: it is not a pi-loops launcher, so it is somebody's own`);
		return 1;
	}
	if (state === "other") {
		out(`left ${file} as it is: it runs another copy of pi-loops, ${launcherRecords(readLauncher(file) ?? "").entries[0]}, so remove it from that copy`);
		return 1;
	}
	if (state === "absent") out(`no launcher at ${file}`);
	else {
		try {
			fs.rmSync(file);
		} catch (err: any) {
			out(`could not remove ${file}: ${errorText(err)}`);
			return 1;
		}
		out(`removed ${file}`);
	}
	out(`  ${again}`);
	return 0;
}

const LAUNCHER_LOST =
	"pi-loops: the package this launcher was written for is not where it was — write the launcher again with `/pi-loops install-launcher` in pi, or `node <the directory pi installed it into>/src/cli-entry.mjs install-launcher`";

function piInstallEntries(agentDir: string): string[] {
	const { name, repoPath } = manifest();
	const entries: string[] = [];
	if (name) entries.push(path.join(agentDir, "npm", "node_modules", ...name.split("/"), "src", "cli-entry.mjs"));
	if (repoPath) entries.push(path.join(agentDir, "git", ...repoPath.split("/"), "src", "cli-entry.mjs"));
	return entries;
}

export async function installLauncher(dir: string | undefined, out: (line: string) => void, platform: NodeJS.Platform = process.platform): Promise<number> {
	const target = launcherTarget(dir);
	if (!target) {
		out("no directory to install into: neither ~/.local/bin nor /usr/local/bin is on your PATH.");
		out("pass one with --dir <dir>, or add ~/.local/bin to PATH and run this again.");
		return 1;
	}
	if (dir && !isOnPath(target)) out(`note: ${target} is not on your PATH, so the command will not be found there yet`);
	const { entryDir, node, why, agentDir } = launcherSource();
	const file = path.join(target, launcherFileName(platform));
	if (node === undefined) {
		out(`could not write ${file}: ${why}`);
		return 1;
	}
	try {
		fs.mkdirSync(target, { recursive: true });
		fs.writeFileSync(file, launcherScript(entryDir, node, agentDir, platform), { mode: 0o755 });
		if (platform !== "win32") fs.chmodSync(file, 0o755);
	} catch (err: any) {
		out(`could not write ${file}: ${errorText(err)}`);
		return 1;
	}
	clearUiPref(defaultLoopsDir(piAgentDir()), "launcher");
	clearUiPref(defaultLoopsDir(piAgentDir()), "launcherFailedIn");
	out(`wrote ${file}`);
	out(`  it runs ${path.join(entryDir, "cli-entry.mjs")}`);
	out("  `pi-loops` now starts a session; `pi-loops --tui` opens the terminal one instead");
	return 0;
}

const LAUNCHER_HEADER = "#!/bin/sh\n# pi-loops launcher, written by `pi-loops install-launcher`.\n";

const LAUNCHER_CMD_LINES = ["@echo off", "@rem pi-loops launcher, written by `pi-loops install-launcher`."];
const LAUNCHER_HEADER_CMD = `${LAUNCHER_CMD_LINES.join("\r\n")}\r\n`;

export function launcherFileName(platform: NodeJS.Platform): string {
	return platform === "win32" ? "pi-loops.cmd" : "pi-loops";
}

export function launcherScript(entryDir: string, node: string, agentDir: string, platform: NodeJS.Platform = process.platform): string {
	return platform === "win32" ? launcherScriptCmd(entryDir, node, agentDir) : launcherScriptSh(entryDir, node, agentDir);
}

function launcherScriptSh(entryDir: string, node: string, agentDir: string): string {
	const entry = path.join(entryDir, "cli-entry.mjs");
	const candidates = [entry, ...piInstallEntries(agentDir).filter((e) => e !== entry)].map((e) => JSON.stringify(e)).join(" ");
	return [
		`${LAUNCHER_HEADER}node=${JSON.stringify(node)}`,
		'[ -x "$node" ] || node=$(command -v node) || node=node',
		`for entry in ${candidates}; do`,
		'\t[ -f "$entry" ] || continue',
		'\texec "$node" "$entry" "$@"',
		"done",
		`echo '${LAUNCHER_LOST}' >&2`,
		"exit 1",
		"",
	].join("\n");
}

function launcherScriptCmd(entryDir: string, node: string, agentDir: string): string {
	const entry = path.join(entryDir, "cli-entry.mjs");
	const candidates = [entry, ...piInstallEntries(agentDir).filter((e) => e !== entry)];
	const lines = [...LAUNCHER_CMD_LINES, `set "PL_NODE=${batchPath(node)}"`, `if not exist "%PL_NODE%" set "PL_NODE=node"`];
	candidates.forEach((candidate, at) => lines.push(`if exist "${batchPath(candidate)}" goto entry${at}`));
	lines.push("goto lost");
	candidates.forEach((candidate, at) => {
		lines.push(`:entry${at}`, `"%PL_NODE%" "${batchPath(candidate)}" %*`, "exit /b %errorlevel%");
	});
	lines.push(":lost", `echo ${batchText(LAUNCHER_LOST.replace(/—/g, "-"))} 1>&2`, "exit /b 1", "");
	return lines.join("\r\n");
}

function batchPath(p: string): string {
	return p.replace(/%/g, "%%");
}

function unbatchPath(p: string): string {
	return p.replace(/%%/g, "%");
}

function batchText(text: string): string {
	return text.replace(/([&<>|^])/g, "^$1");
}

export function launcherSource(runtime: Runtime = thisRuntime()): { entryDir: string; node?: string; why?: string; agentDir: string } {
	const at = { entryDir: path.dirname(fileURLToPath(import.meta.url)), agentDir: piAgentDir() };
	if (runtime.notNode !== "a single executable application") return { ...at, node: runtime.execPath };
	try {
		return { ...at, node: scriptNode(runtime).node };
	} catch (err) {
		return { ...at, why: errorText(err) };
	}
}

export function installedByPi(): boolean {
	return upgradeSpec(packageRoot(), manifest().name ?? "", piAgentDir(), "v0.0.0") !== undefined;
}

export type LauncherState = "absent" | "current" | "stale" | "other" | "foreign";

export function launcherState(entryDir: string, node: string, agentDir: string, target: string, platform: NodeJS.Platform = process.platform): { file: string; state: LauncherState } {
	const file = path.join(target, launcherFileName(platform));
	let found: string;
	try {
		if (!fs.lstatSync(file).isFile()) return { file, state: "foreign" };
		found = fs.readFileSync(file, "utf8");
	} catch (err: any) {
		return { file, state: err?.code === "ENOENT" ? "absent" : "foreign" };
	}
	const header = platform === "win32" ? LAUNCHER_HEADER_CMD : LAUNCHER_HEADER;
	if (!found.startsWith(header)) return { file, state: "foreign" };
	if (found === launcherScript(entryDir, node, agentDir, platform)) return { file, state: "current" };
	return { file, state: oursToRewrite(found, entryDir) ? "stale" : "other" };
}

export function launcherAction(o: { target: string | undefined; state: LauncherState | undefined; hasUI: boolean; declined: boolean; failedIn: string | undefined; installedByPi: boolean }): "write" | "refresh" | "none" {
	if (!o.target) return "none";
	if (o.state === "stale") return "refresh";
	if (o.state !== "absent") return "none";
	if (!o.hasUI || o.declined || !o.installedByPi || o.failedIn === o.target) return "none";
	return "write";
}

function oursToRewrite(script: string, entryDir: string): boolean {
	const recorded = launcherRecords(script).entries[0];
	if (recorded === undefined) return true;
	return recorded === path.join(entryDir, "cli-entry.mjs") || !fs.existsSync(recorded);
}

export function addLauncher(entryDir: string, node: string, agentDir: string, target: string, platform: NodeJS.Platform = process.platform): { kind: "added"; file: string } | { kind: "none" } | { kind: "failed"; message: string } {
	const file = path.join(target, launcherFileName(platform));
	try {
		if (!fs.statSync(target).isDirectory()) return { kind: "none" };
	} catch {
		return { kind: "none" };
	}
	let fd: number;
	try {
		fd = fs.openSync(file, "wx", 0o755);
	} catch (err: any) {
		if (err?.code === "EEXIST") return { kind: "none" };
		return { kind: "failed", message: `could not write ${file}: ${errorText(err)}` };
	}
	try {
		fs.writeSync(fd, launcherScript(entryDir, node, agentDir, platform));
		if (platform !== "win32") fs.fchmodSync(fd, 0o755);
	} catch (err: any) {
		fs.closeSync(fd);
		fs.rmSync(file, { force: true });
		return { kind: "failed", message: `could not write ${file}: ${errorText(err)}` };
	}
	fs.closeSync(fd);
	return { kind: "added", file };
}

function readLauncher(file: string): string | undefined {
	try {
		return fs.readFileSync(file, "utf8");
	} catch {
		return undefined;
	}
}

export function refreshLauncher(entryDir: string, node: string, agentDir: string, target: string, platform: NodeJS.Platform = process.platform): { message: string; ok: boolean } | undefined {
	const { file, state } = launcherState(entryDir, node, agentDir, target, platform);
	if (state !== "stale") return undefined;
	const why = staleReason(readLauncher(file) ?? "", entryDir, node);
	try {
		fs.writeFileSync(file, launcherScript(entryDir, node, agentDir, platform), { mode: 0o755 });
		if (platform !== "win32") fs.chmodSync(file, 0o755);
	} catch (err: any) {
		return { ok: false, message: `could not refresh the \`pi-loops\` launcher at ${file}: ${errorText(err)}` };
	}
	return { ok: true, message: `refreshed the \`pi-loops\` launcher at ${file}: ${why}` };
}

function launcherRecords(script: string): { node?: string; entries: string[] } {
	const text = script.replace(/\r\n/g, "\n");
	if (text.startsWith("@echo off")) {
		const node = /^set "PL_NODE=(.*)"$/m.exec(text)?.[1];
		const entries = [...text.matchAll(/^if exist "(.*)" goto entry\d+$/gm)].map((m) => unbatchPath(m[1]));
		return { node: node === undefined ? undefined : unbatchPath(node), entries };
	}
	const quoted = (s: string): string[] => (s.match(/"(?:[^"\\]|\\.)*"/g) ?? []).map((q) => JSON.parse(q) as string);
	const node = /^node=("(?:[^"\\]|\\.)*")$/m.exec(text)?.[1];
	const list = /^for entry in (.*); do$/m.exec(text)?.[1];
	if (node !== undefined && list !== undefined) return { node: JSON.parse(node) as string, entries: quoted(list) };
	const exec = quoted(/^exec (.*)$/m.exec(text)?.[1] ?? "");
	return { node: exec[0], entries: exec[1] ? [exec[1]] : [] };
}

function staleReason(old: string, entryDir: string, node: string): string {
	const rec = launcherRecords(old);
	if (rec.node === undefined && !rec.entries.length) return "this version of pi-loops writes it differently";
	if (rec.entries[0] !== path.join(entryDir, "cli-entry.mjs")) return "the package moved";
	if (rec.node !== node) return "the node it runs changed";
	return "this version of pi-loops writes it differently";
}

async function launch(argv: string[], out: (line: string) => void, cwd = process.cwd(), opts: { key?: boolean } = {}): Promise<number> {
	const { ours, pi, misplaced } = splitLaunchArgs(argv[0] === "web" || argv[0] === "tui" ? argv.slice(1) : argv);
	const has = (name: string) => ours.some((a) => a === `--${name}` || a.startsWith(`--${name}=`));
	if (has("help")) {
		out(CLI_USAGE);
		return 0;
	}
	if (misplaced.length) {
		out(`pi-loops: ${misplaced[0]} goes to pi, so it belongs after --: ${["pi-loops", ...ours, "--", ...misplaced, ...pi].join(" ")}`);
		return 2;
	}
	const asked = { web: argv[0] === "web" || has("web"), tui: argv[0] === "tui" || has("tui"), interactiveTty: !!process.stdout.isTTY && !!process.stdin.isTTY };
	const noTerminal = noTerminalRefusal({ ...asked, piArgs: pi });
	if (noTerminal) {
		out(noTerminal);
		return 1;
	}
	const mode = resolveUiMode({ ...asked, remoteTty: isRemoteTty() });
	const dir = loopsDir(ours);
	const withDefaults = applyRememberedModel(pi, readUiPrefs(dir));
	if (mode === "terminal") {
		const how = piInTerminal(process.env, piPackage);
		return runChild(how.command, [...how.args, ...withDefaults], has("loops-dir") ? { ...process.env, PI_LOOPS_DIR: dir } : undefined);
	}

	const refused = pageFlagRefusal(ours);
	if (refused) {
		for (const line of refused) out(line);
		return 2;
	}
	if (withDefaults.some((a) => a === "--resume" || a === "-r" || a.startsWith("--resume="))) {
		out("pi-loops: --resume is pi's picker, which the page has as /resume; pi-loops --session <id> opens one by id");
		return 2;
	}
	const target = pageTarget(withDefaults, cwd);
	if ("error" in target) {
		out(`pi-loops: ${target.error}`);
		return 1;
	}

	if (target.piArgs.some((a) => a === "--api-key" || a.startsWith("--api-key="))) {
		out(`pi-loops: ${API_KEY_REFUSAL}`);
		return 1;
	}
	const tty = !!process.stdout.isTTY;
	const browser = !tty || has("no-open") ? "no" : isRemoteTty() ? "remote" : "yes";
	const key = tty || !!opts.key;
	const opened = await openPage(dir, { cwd, sessionId: target.sessionId, sessionFile: target.sessionFile, piArgs: target.piArgs }, { key, browser, host: pageLaunchHost(dir) }, out, () =>
		process.stderr.write("waiting for pi-loops to open the conversation…\n"),
	);
	return opened.code;
}

export type PageBrowser = "yes" | "no" | "remote";

export async function openPage(
	dir: string,
	req: { cwd: string; sessionId?: string; sessionFile?: string; piArgs: string[] },
	how: { key: boolean; browser: PageBrowser; host: EnsureHostOptions },
	out: (line: string) => void,
	slowNote: () => void = () => {},
	onLink: (link: string) => void | Promise<void> = () => {},
): Promise<{ code: number; link?: string }> {
	const liftedStop = readUiPrefs(dir).host === "stopped";
	if (liftedStop) clearUiPref(dir, "host");
	const ensured = await ensureHost({ ...how.host, onLeaveWait: () => process.stderr.write(`${RESTART_WAIT_LINE}\n`) });
	const why = noPageComing(ensured);
	const rec = await waitForSocket(dir, why ? 0 : PAGE_WAIT_MS);
	if (liftedStop) {
		if (rec) out(STOP_LIFTED_LINE);
		else writeUiPref(dir, "host", "stopped");
	}
	if (!rec) {
		out(why ? `pi-loops did not start: ${why}` : `pi-loops: the page did not come up within ${PAGE_WAIT_MS / 1000} s; see ${path.join(dir, HOST_LOG)}`);
		return { code: 1 };
	}
	const waiting = (r: HostServiceRecord | undefined) => (r && !r.url && r.pageWaiting ? pageWaitingLine(r.pageWaiting.reason, pageAddress(dir)) : undefined);
	const held = waiting(rec);
	if (held) {
		out(held);
		return { code: 1 };
	}
	const wantOpen = how.browser === "yes";
	const slow = setTimeout(slowNote, PAGE_OPEN_SLOW_MS);
	const res = await askHost(dir, { op: "page-open", ...req, ...(wantOpen ? { openFile: true } : {}), ...(how.key ? { copyKey: true } : {}) }, PAGE_OPEN_WAIT_MS).finally(() => clearTimeout(slow));
	if (!res) {
		out(`pi-loops (pid ${rec.pid}) is not answering; see ${path.join(dir, HOST_LOG)}`);
		return { code: 1 };
	}
	if (!res.ok) {
		out(waiting(readHostService(dir)) ?? `pi-loops: ${res.error}`);
		return { code: 1 };
	}
	const link = pageLink({ url: res.url!, copyKey: res.copyKey, key: how.key });
	if (ensured.up && ensured.pid === rec.pid) out("started pi-loops in the background");
	out(`pi-loops: ${link}`);
	if (how.key) await onLink(link);
	const openTarget = wantOpen && res.openFile ? openFileTarget(res.openFile, thisMachine()) : undefined;
	const outcome: OpenOutcome = how.browser === "remote" ? "remote" : how.browser === "no" ? "not-asked" : openTarget ? await openOutcome(openTarget, res.openFile!) : "failed";
	for (const line of pageOutcomeLines({ outcome, key: how.key, ignoredArgs: res.ignoredArgs })) out(line);
	return { code: 0, ...(how.key ? { link } : {}) };
}

export function pageLaunchHost(dir: string): EnsureHostOptions {
	return {
		dir,
		packageDir: packageRoot(),
		piPackage: process.env.PI_LOOPS_PI_PACKAGE,
		startedBy: "the shell that ran pi-loops",
		automation: { loops: 0, rules: 0, pushServers: 0 },
		auto: true,
		stopped: false,
		page: true,
		myVersion: PI_LOOPS_VERSION,
	};
}

export const STOP_LIFTED_LINE = "pi-loops was stopped by hand; it runs again now (loops and rules resume)";
const STARTS_AGAIN = "pi-loops start, /pi-loops start or pi-loops opening the page";

export const PAGE_WAIT_MS = 10_000;
const PAGE_OPEN_WAIT_MS = CONTROL_TIMEOUT_MS["page-open"] + 1_000;
const PAGE_OPEN_SLOW_MS = 3_000;
const START_WAIT_MS = 10_000;

async function waitForSocket(dir: string, ms: number): Promise<HostServiceRecord | undefined> {
	const deadline = Date.now() + ms;
	let live: HostServiceRecord | undefined;
	for (;;) {
		const rec = liveHostService(dir);
		if (rec) {
			if (rec.url || rec.pageWaiting || (await socketOpen(hostSocketPath(dir)))) return rec;
			live = rec;
		}
		if (Date.now() >= deadline) return live;
		await new Promise((r) => setTimeout(r, 20));
	}
}

function socketOpen(socketPath: string): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = net.createConnection(socketPath);
		socket.once("connect", () => {
			socket.destroy();
			resolve(true);
		});
		socket.once("error", () => resolve(false));
	});
}

export function pageAddress(dir: string): string {
	const config = loadConfig(dir);
	const port = pagePortOf(config, dir, piAgentDir());
	return port ? `${config.pageHost}:${port}` : `${config.pageHost} (on a free port; pi-loops status names it)`;
}

export function pageWaitingLine(reason: "older-page" | "other-program", where: string): string {
	return reason === "older-page"
		? `pi-loops: an older pi-loops page is still open on ${where}; quit it (Ctrl-C in its terminal) and this page takes its place within 30 seconds`
		: `pi-loops: ${where} is used by another program; set [page] port in config.toml, then pi-loops restart`;
}

export function pageFlagRefusal(ours: string[]): string[] | undefined {
	const valueOf = (name: string): string | undefined => {
		const eq = ours.find((a) => a.startsWith(`--${name}=`));
		if (eq) return eq.slice(name.length + 3);
		const at = ours.indexOf(`--${name}`);
		return at !== -1 && ours[at + 1] && !ours[at + 1].startsWith("-") ? ours[at + 1] : undefined;
	};
	const has = (name: string) => ours.some((a) => a === `--${name}` || a.startsWith(`--${name}=`));
	const keys: string[] = [];
	if (has("port")) {
		const v = valueOf("port");
		keys.push(`port = ${v && /^\d+$/.test(v) ? Number(v) : 4200}`);
	}
	if (has("host")) keys.push(`host = ${JSON.stringify(valueOf("host") ?? "0.0.0.0")}`);
	if (has("allow-host")) {
		const names = (valueOf("allow-host") ?? "name").split(",").map((n) => n.trim()).filter(Boolean);
		keys.push(`allow_host = [${names.map((n) => JSON.stringify(n)).join(", ")}]`);
	}
	const lines: string[] = [];
	if (has("no-auth")) lines.push("pi-loops: --no-auth is gone in 0.24: the page is always on and always behind its token");
	if (keys.length) lines.push("pi-loops: the page outlives this command, so its address is set in config.toml:", "  [page]", ...keys.map((k) => `  ${k}`), "then: pi-loops restart");
	return lines.length ? lines : undefined;
}

export function pageTarget(piArgs: string[], cwd: string, sessionsRoot = path.join(piAgentDir(), "sessions")): { sessionId?: string; sessionFile?: string; piArgs: string[] } | { error: string } {
	const rest: string[] = [];
	let id: string | undefined;
	let latest = false;
	for (let i = 0; i < piArgs.length; i++) {
		const arg = piArgs[i];
		if (arg === "--continue" || arg === "-c") latest = true;
		else if (arg.startsWith("--session=")) id = arg.slice("--session=".length);
		else if (arg === "--session" && piArgs[i + 1] !== undefined) id = piArgs[++i];
		else rest.push(arg);
	}
	if (id === undefined && !latest) return { piArgs: rest };
	try {
		const picked = pickSession(listSessions(sessionsRoot), { id, cwd });
		return { sessionId: picked.id, sessionFile: picked.file, piArgs: rest };
	} catch (err: any) {
		return { error: errorText(err) };
	}
}

export type OpenOutcome = "opened" | "unconfirmed" | "failed" | "remote" | "not-asked";

export function webPageRequest(here: { cwd: string; sessionId?: string; sessionFile?: string }): { cwd: string; sessionId?: string; sessionFile?: string; piArgs: string[] } {
	const saved = here.sessionId && here.sessionFile && fs.existsSync(here.sessionFile);
	return saved ? { cwd: here.cwd, sessionId: here.sessionId, sessionFile: here.sessionFile, piArgs: [] } : { cwd: here.cwd, piArgs: [] };
}

export function pageLink(i: { url: string; copyKey?: string; key: boolean }): string {
	return i.key && i.copyKey ? `${i.url}?open=${i.copyKey}` : i.url;
}

export async function keySpent(file: string, waitMs = OPEN_CONFIRM_MS, stopped: () => boolean = () => false): Promise<boolean> {
	const until = Date.now() + waitMs;
	while (Date.now() < until && !stopped()) {
		if (!fs.existsSync(file)) return true;
		await new Promise((r) => setTimeout(r, 100));
	}
	return !fs.existsSync(file);
}

export async function openOutcome(target: string, file: string, open: (t: string) => Promise<boolean> = openUrl, waitMs = OPEN_CONFIRM_MS): Promise<OpenOutcome> {
	let openerFailed = false;
	const spent = keySpent(file, waitMs, () => openerFailed);
	const opener = open(target).then((ok) => ((openerFailed = !ok), ok));
	const first = await Promise.race([spent.then((s) => (s ? "spent" : "not-spent")), opener.then((ok) => (ok ? "ran" : "failed"))]);
	if (first === "spent") return "opened";
	if (first === "failed") return "failed";
	if (first === "ran") return (await spent) ? "opened" : "unconfirmed";
	return (await opener) ? "unconfirmed" : "failed";
}

const OPEN_CONFIRM_MS = 8_000;

export function pageOutcomeLines(i: { outcome: OpenOutcome; key: boolean; ignoredArgs?: string[] }): string[] {
	const once = `it works once, for ${COPY_KEY_MS / 60_000} minutes`;
	const lines = [
		!i.key
			? "  pi-loops open prints a link that signs a browser in"
			: i.outcome === "opened"
				? "  opened in your browser"
				: i.outcome === "remote"
					? "  open the link above in a browser on this machine"
					: i.outcome === "unconfirmed"
						? `  if no browser opened, open the link above (${once})`
						: i.outcome === "failed"
						? `  could not open a browser here; open the link above (${once})`
						: `  open the link above in a browser (${once})`,
	];
	if (i.ignoredArgs?.length) {
		const flags = i.ignoredArgs.filter((a) => a.startsWith("-"));
		const named = flags.length ? flags : i.ignoredArgs;
		lines.push(`  this conversation was already open; ${named.join(" ")} ${named.length === 1 ? "was" : "were"} not applied`);
	}
	return lines;
}

export function loopsDir(ours: string[]): string {
	const at = ours.indexOf("--loops-dir");
	if (at !== -1 && ours[at + 1]) return ours[at + 1];
	const eq = ours.find((a) => a.startsWith("--loops-dir="));
	if (eq) return eq.slice("--loops-dir=".length);
	return defaultLoopsDir();
}

export function applyRememberedModel(piArgs: string[], prefs: UiPrefs): string[] {
	const said = (name: string) => piArgs.some((a) => a === `--${name}` || a.startsWith(`--${name}=`));
	if (said("continue") || piArgs.includes("-c") || said("resume") || piArgs.includes("-r") || said("session") || said("session-id")) return piArgs;
	const out = [...piArgs];
	if (prefs.model && !said("model")) out.push("--model", prefs.model);
	if (prefs.thinking && !said("thinking")) out.push("--thinking", prefs.thinking);
	return out;
}

export type AbortTarget = { kind: "run"; runId: string } | { kind: "trace"; traceId: string } | { kind: "session"; sessionId: string } | { kind: "ambiguous"; matches: string[] };

export function abortTarget(ref: string, sessions: readonly string[]): AbortTarget {
	if (ref.startsWith("run-")) return { kind: "run", runId: ref };
	sessionFileName(ref);
	if (sessions.includes(ref)) return { kind: "session", sessionId: ref };
	if (ref.length < SESSION_PREFIX_MIN) return { kind: "trace", traceId: ref };
	const matches = [...new Set(sessions.filter((id) => id.startsWith(ref)))].sort();
	if (matches.length === 1) return { kind: "session", sessionId: matches[0] };
	if (matches.length > 1) return { kind: "ambiguous", matches };
	return { kind: "trace", traceId: ref };
}

export const STOP_WAIT_MS = 5000;
export const SESSION_PREFIX_MIN = 8;

export function stopReport(state: string | undefined, sessionId: string): { line: string; code: number } {
	const id8 = shortSessionId(sessionId);
	switch (state) {
		case "done":
			return { line: `stopped the turn in session ${id8}`, code: 0 };
		case "stale":
			return { line: `nothing was running in session ${id8}`, code: 1 };
		case undefined:
			return { line: `stop queued for session ${id8}; it takes effect when that conversation's pi or pi-loops reads it`, code: 0 };
		default:
			return { line: `the stop for session ${id8} ended as ${state}; see /triggers audit`, code: 1 };
	}
}

async function stopThroughRow(loopsDir: string, sessionId: string, target: NonNullable<Parameters<typeof stopRow>[1]>, out: (line: string) => void): Promise<number> {
	const requests = new RequestStore(loopsDir);
	const row = stopRow(sessionId, target, "cli", { pid: process.pid, instance: "cli", procStart: procStart(process.pid), version: PI_LOOPS_VERSION });
	requests.append(row);
	await ringHost(loopsDir, `request:${sessionId}`);
	const deadline = Date.now() + STOP_WAIT_MS;
	while (requests.list(sessionId).some((r) => r.id === row.id) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
	const state = new TriggerStore(loopsDir).listAudit(1, (r) => r.type === "request" && r.traceId === row.id)[0]?.state;
	const report = stopReport(state, sessionId);
	out(report.line);
	return report.code;
}

async function serviceCommand(verb: string, args: string[], flags: Map<string, string | true>, loopsDir: string, out: (line: string) => void): Promise<number> {
	if (flags.has("help") || args.includes("help")) {
		const lines = CLI_USAGE.split("\n");
		const at = lines.findIndex((line) => line.startsWith(verb === "pair" ? "pi-loops pair" : "pi-loops start | stop"));
		for (const line of lines.slice(at, lines.indexOf("", at))) out(line);
		return 0;
	}
	const live = (): HostServiceRecord | undefined => liveHostService(loopsDir);
	if (verb === "status" && flags.has("url")) {
		const rec = live();
		if (!rec) {
			out("pi-loops is not running");
			return 1;
		}
		if (!rec.url) {
			out(`pi-loops (pid ${rec.pid}) has no page: its port could not be bound (see ${path.join(loopsDir, HOST_LOG)})`);
			return 1;
		}
		out(`${rec.url}?token=${rec.token}`);
		return 0;
	}
	if (verb === "pair") {
		const rec = live();
		if (!rec) {
			out("pi-loops is not running; pi-loops start starts it");
			return 1;
		}
		const res = await askHost(loopsDir, { op: "pair" });
		if (!res) {
			out(`pi-loops (pid ${rec.pid}) is not answering; see ${path.join(loopsDir, HOST_LOG)}`);
			return 1;
		}
		if (!res.ok) {
			out(`pi-loops: ${res.error}`);
			return 1;
		}
		out(`pairing code for another device: ${res.code} (10 minutes)`);
		for (const address of res.addresses ?? []) out(`  on that device, open ${address} and type it`);
		if (!res.addresses?.length) out(`  only this machine can reach ${rec.url ?? "the page"}: tailscale serve, or [page] host in config.toml, gives that device an address`);
		return 0;
	}
	if (verb === "start" && flags.has("foreground")) return runInForeground(loopsDir);
	if (verb === "start") {
		writeUiPref(loopsDir, "host", "started");
		const running = live();
		if (running) {
			out("pi-loops is already running");
			sayHold(loopsDir, out);
			return 0;
		}
		const res = await ensureHost({
			dir: loopsDir,
			packageDir: packageRoot(),
			piPackage: process.env.PI_LOOPS_PI_PACKAGE,
			startedBy: "the shell that ran pi-loops start",
			automation: { loops: 0, rules: 0, pushServers: 0 },
			auto: true,
			stopped: false,
			asked: true,
			myVersion: PI_LOOPS_VERSION,
		});
		let rec = live();
		if (!rec && res.action.kind === "none" && res.action.why === "starting") {
			for (const deadline = Date.now() + START_WAIT_MS; !rec && Date.now() < deadline; rec = live()) await new Promise((r) => setTimeout(r, 100));
		}
		if (rec) {
			out("pi-loops is running");
			sayHold(loopsDir, out);
			return 0;
		}
		out(`pi-loops did not start: ${res.error ?? (res.action.kind === "none" ? res.action.reason : `see ${path.join(loopsDir, HOST_LOG)}`)}`);
		return 1;
	}
	if (verb === "restart") {
		const old = live();
		if (old) out(RESTART_WAIT_LINE);
		if (old && !(await stopAndWait(loopsDir, old, () => undefined, { reason: "restart" }))) {
			out(`pi-loops (pid ${old.pid}) has not exited after ${LEAVE_WAIT_MS / 1000} s, and it is marked stopped: run pi-loops start once it has gone (see ${path.join(loopsDir, HOST_LOG)})`);
			return 1;
		}
		return serviceCommand("start", [], new Map(), loopsDir, out);
	}
	if (verb === "status") {
		sayHold(loopsDir, out);
		const res = await askHost(loopsDir, { op: "status" });
		if (!res) {
			const queues = () => requestLines(requestQueues(new RequestStore(loopsDir), new LeaseStore(loopsDir)), Date.now());
			const rec = live();
			if (rec) {
				out(`pi-loops (pid ${rec.pid}) is not answering (started ${formatLocal(Date.parse(rec.startedAt))})`);
				out(`  log: ${path.join(loopsDir, HOST_LOG)}`);
				out("  stop it with: pi-loops stop");
				for (const l of queues()) out(l);
				return 1;
			}
			const spawns = readSpawnLog(loopsDir);
			const off = backgroundOff({ stopped: readUiPrefs(loopsDir).host === "stopped", envOff: hostEnv() === "off", auto: loadConfig(loopsDir).hostAuto });
			const why = off === "stopped" ? `${BACKGROUND_OFF_WHY.stopped}; pi-loops start, or pi-loops opening the page, starts it` : off === "env-off" ? BACKGROUND_OFF_WHY["env-off"] : off === "auto-off" ? `${BACKGROUND_OFF_WHY["auto-off"]}; pi-loops start starts it` : crashPaused(spawns, Date.now()) ? `${crashPauseText(spawns, "pi-loops start")} (last: ${spawns.lastError ?? "?"})` : spawns.notBefore && Date.now() < Date.parse(spawns.notBefore) ? `it could not start (${spawns.lastError ?? `see ${HOST_LOG}`}); retrying after ${formatLocal(Date.parse(spawns.notBefore))}` : undefined;
			const last = why ? undefined : recentCrashReason(spawns, Date.now());
			out(why ? `pi-loops is not running: ${why}` : `pi-loops is not running (a pi window starts it when there is work to run)${last ? ` (last: ${last})` : ""}`);
			for (const l of queues()) out(l);
			return 1;
		}
		if (!res.ok) {
			out(`pi-loops is running but could not say how it is: ${res.error}`);
			out(`  log: ${path.join(loopsDir, HOST_LOG)}`);
			return 1;
		}
		out("pi-loops");
		for (const line of renderHostSnapshot(res.snapshot!)) out(line);
		return 0;
	}
	if (verb === "abort") {
		const ref = args[0];
		if (!ref) throw new UsageError("abort needs a run id, a trigger trace id or a session id");
		const leases = new LeaseStore(loopsDir);
		let target: AbortTarget;
		try {
			target = abortTarget(ref, [...leases.list().map((l) => l.sessionId), ...new RequestStore(loopsDir).sessions()]);
		} catch {
			throw new Error(`${JSON.stringify(ref)} is not a run id, a trigger trace id or a session id`);
		}
		if (target.kind === "ambiguous") {
			out(`${ref} is a prefix of ${target.matches.length} sessions; give more of the id:`);
			for (const id of target.matches) out(`  ${id}`);
			return 1;
		}
		if (target.kind === "session") return stopThroughRow(loopsDir, target.sessionId, { current: true, started_before: stamp() }, out);
		const res = await askHost(loopsDir, target.kind === "run" ? { op: "abort", runId: ref } : { op: "abort", traceId: ref });
		if (res) {
			if (!res.ok) throw new Error(res.error);
			out(res.aborted ? `aborted ${ref}` : `nothing running with id ${ref}`);
			return res.aborted ? 0 : 1;
		}
		const held = target.kind === "run" ? heldTurnFor(leases.list(), ref) : undefined;
		if (held?.kind === "ambiguous") {
			out(`${ref} is a prefix of ${held.matches.length} running turns; give more of the id:`);
			for (const id of held.matches) out(`  ${id}`);
			return 1;
		}
		if (!held) throw new Error("pi-loops is not running");
		return stopThroughRow(loopsDir, held.sessionId, { id: held.runId }, out);
	}
	if (verb === "stop") {
		writeUiPref(loopsDir, "host", "stopped");
		const rec = live();
		if (!rec) {
			out(`pi-loops is not running; the stop is recorded, so nothing starts it until ${STARTS_AGAIN}`);
			return 0;
		}
		const before = await askHost(loopsDir, { op: "status" });
		const open = before?.ok ? Number(before.snapshot?.pageOpen) || 0 : 0;
		// Waited on, so a process too wedged to run its SIGTERM handler is killed rather than left running.
		const stopped = await stopAndWait(loopsDir, rec, out, { reason: "stop", waitMs: 15_000 });
		if (open) out(`  the page and its ${openConversations(open)} closed with it; pi-loops start opens it again`);
		return stopped ? 0 : 1;
	}
	throw new Error(`unknown command ${JSON.stringify(verb)}: pi-loops start | stop | restart | status | abort <id>`);
}

export async function stopAndWait(loopsDir: string, rec: HostServiceRecord, out: (line: string) => void, how: { reason: "stop" | "restart"; waitMs?: number }): Promise<boolean> {
	const waitMs = how.waitMs ?? LEAVE_WAIT_MS;
	await stopService(loopsDir, rec, out, how.reason);
	const deadline = Date.now() + waitMs;
	while (hostServiceAlive(rec) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
	if (!hostServiceAlive(rec)) return true;
	try {
		process.kill(rec.pid, "SIGKILL");
	} catch {
		/* it left between the look and the signal */
	}
	removeHostService(loopsDir, rec.pid);
	out(`pi-loops (pid ${rec.pid}) did not stop within ${Math.round(waitMs / 1000)}s; sent SIGKILL`);
	const killed = Date.now() + 5_000;
	while (hostServiceAlive(rec) && Date.now() < killed) await new Promise((r) => setTimeout(r, 100));
	return !hostServiceAlive(rec);
}

export async function stopService(loopsDir: string, rec: HostServiceRecord, out: (line: string) => void, reason: "stop" | "restart" = "stop"): Promise<void> {
	writeUiPref(loopsDir, "host", "stopped");
	const res = await askHost(loopsDir, { op: "stop", reason });
	if (res?.ok) {
		out(`asked pi-loops to stop; nothing starts it again until ${STARTS_AGAIN}`);
		return;
	}
	try {
		process.kill(rec.pid, "SIGTERM");
	} catch {
		/* gone already */
	}
	removeHostService(loopsDir, rec.pid);
	out(`pi-loops (pid ${rec.pid}) was not answering; sent SIGTERM`);
}

function runInForeground(loopsDir: string): Promise<number> {
	clearUiPref(loopsDir, "host");
	return new Promise((resolve) => {
		let child: ReturnType<typeof spawn>;
		for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => child.kill(signal));
		const run = (replaces?: number) => {
			const began = Date.now();
			const { node, args, env } = hostCommand({ dir: loopsDir, packageDir: packageRoot(), piPackage: process.env.PI_LOOPS_PI_PACKAGE, startedBy: "the service manager that ran pi-loops start --foreground", succeeds: replaces });
			child = spawn(node, args, { stdio: "inherit", cwd: os.homedir(), env: { ...env, PI_LOOPS_HOST_MANAGED: "foreground" } });
			const pid = child.pid;
			child.once("error", (err) => {
				process.stderr.write(`pi-loops: ${err.message}\n`);
				resolve(78);
			});
			child.once("exit", (code, signal) => {
				if (foregroundRestarts(code, Date.now() - began)) return run(pid);
				resolve(code ?? (signal ? 128 + (os.constants.signals[signal] ?? 0) : 1));
			});
		};
		run();
	});
}

function sayHold(loopsDir: string, out: (line: string) => void): void {
	const hold = holdSaid(loopsDir);
	if (hold) out(hold);
}

export function resumeCommand(loopsDir: string, out: (line: string) => void): number {
	const result = resumeUpgrade(loopsDir);
	if (!result.resumed) {
		out(olderRunningLine(result.olderPids));
		return 1;
	}
	out(result.held ? "pi-loops resumed: loops, plain jobs and rules run again; a loop whose slots came due during the pause runs as a loop turned on again does" : "pi-loops is not paused");
	return 0;
}
