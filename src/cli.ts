/**
 * `pi-loops export|import` — session archives from a command line.
 *
 * An archive is a backup and migration format, and a backup you can only drive by hand from inside
 * a running TUI cannot be put in a cron entry, a CI step, or run on a fresh machine before opening
 * anything. This dispatches before any pi session exists.
 *
 *   pi-loops export [--session <id>] [--cwd <dir>] [--output <file>] [--exclude-triggers]
 *   pi-loops import <file> [--cwd <dir>] [--activate-triggers=off|ask|on]
 */
import { draftReceipt, watchRequest } from "./watch-request.ts";
import { projectAutomation } from "./automation-list.ts";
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
import { GATES_HEAD, type ActivateMode, type ImportSummary, applyImport, automationOf, exportSession, defaultExportPath, importSession, importedGateLines, inspectArchive, offerToEnable, parseActivateMode } from "./archive.ts";
import { API_KEY_REFUSAL, CONTROL_TIMEOUT_MS, COPY_KEY_MS, askHost, hostSocketPath, openConversations, renderHostSnapshot, requestLines, requestQueues, ringHost } from "./host-control-channel.ts";
import { heldTurnFor, loopRunRow, plainRunId, stopRow } from "./engine.ts";
import { wakeRequest } from "./follow-up.ts";
import { parseWake, proposedWaits } from "./clock.ts";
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
import { crashPaused, crashPauseText, ensureHost, type EnsureAction, liveHostService, noPageComing, HOST_LOG, hostCommand, scriptNode, thisRuntime, type Runtime, hostServiceAlive, LEAVE_WAIT_MS, readHostService, recentCrashReason, RESTART_WAIT_LINE, readSpawnLog, removeHostService, type EnsureHostOptions, type HostServiceRecord } from "./host-control.ts";
import { hostEnv, loadConfig, defaultLoopsDir, piAgentDir, pagePortOf, expandHome } from "./config.ts";
import { writeUiPref } from "./ui-prefs.ts";
import { type UiPrefs, clearUiPref, readUiPrefs } from "./ui-prefs.ts";
import { JobStore, type LoopJob } from "./store.ts";
import { automationBadge, previewText, readSessionHead, shortSessionId } from "./session-head.ts";
import { readWaitingGoal } from "./session-goal.ts";
import { AUTONOMY_LEVELS, type AutonomyLevel, INSTALL_ROOT, TRACKER_FILE, addLineFor, ensureExcluded, installDirFor, installFiles, installedRecipes, isRecipeName, listRecipes, loadRecipe, planInstall, playbookFiles, readRecord, resolveRecipeRef } from "./recipe.ts";
import { type DynamicTriggerRule, TriggerStore } from "./triggers.ts";
import { holdSaid, olderRunningLine, resumeUpgrade } from "./upgrade-hold.ts";
import { openStores } from "./stores.ts";
import { PI_LOOPS_VERSION } from "./version.ts";
import { formatLocal, stamp } from "./schedule.ts";
import { canonicalDir } from "./paths.ts";
import { plainLine, screenText } from "./redact.ts";
import { errorText } from "./error-text.ts";

/**
 * Which front end `pi-loops` opens when you do not say. A browser is the better window when one is
 * reachable, and useless when it is not — so the rule is: a local terminal
 * gets the browser, an ssh session gets the terminal it is already looking at, and anything that is
 * not a terminal at all gets pi in whatever mode its own flags ask for.
 */
export type UiMode = "web" | "terminal";

export function resolveUiMode(input: { web: boolean; tui: boolean; interactiveTty: boolean; remoteTty: boolean }): UiMode {
	if (input.web) return "web";
	if (input.tui) return "terminal";
	if (!input.interactiveTty) return "terminal";
	return input.remoteTty ? "terminal" : "web";
}

/** pi's flags that run it without drawing in a terminal: one answer, a protocol, or a listing. */
const PI_NO_TERMINAL_FLAGS = new Set(["-p", "--print", "--mode", "--help", "-h", "--version", "-v", "--list-models", "--export"]);

/**
 * The line `pi-loops` says, and exits 1 on, when it would start pi in a terminal that is not there:
 * no `--web` or `--tui`, stdin or stdout not a terminal, and nothing in pi's arguments that runs
 * without one. Started anyway, pi had nowhere to draw and exited with nothing said.
 */
export function noTerminalRefusal(input: { web: boolean; tui: boolean; interactiveTty: boolean; piArgs: readonly string[] }): string | undefined {
	if (input.web || input.tui || input.interactiveTty) return undefined;
	if (input.piArgs.some((a) => PI_NO_TERMINAL_FLAGS.has(a.split("=")[0]))) return undefined;
	return `pi-loops: there is no terminal here to open pi in; run pi-loops --web to open the page, or pi-loops -- -p "<prompt>" for one answer`;
}

/** The ones that take the next argument as their value. */
const LAUNCH_FLAGS_WITH_VALUE = new Set(["port", "host", "allow-host", "loops-dir"]);

/**
 * Split `pi-loops <flags> <rest>` into ours and pi's. Unknown flags go to pi on purpose: the point
 * of this command is that you can type what you would have typed after `pi`. With `--`, everything
 * after it is pi's, and a flag before it that is not ours is `misplaced`: it used to be dropped
 * without a word, which lost a `--session` and opened a new conversation instead.
 */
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
			// `--loops-dir <dir>` takes a value; `--web` does not.
			if (!arg.includes("=") && LAUNCH_FLAGS_WITH_VALUE.has(name) && before[i + 1] && !before[i + 1].startsWith("-")) ours.push(before[++i]);
			continue;
		}
		rest.push(arg);
	}
	if (dashdash === -1) return { ours, pi: rest, misplaced: [] };
	return { ours, pi: argv.slice(dashdash + 1), misplaced: rest };
}

/** A command typed wrong: the entry point prints the message and that command's usage, and exits 2. */
export class UsageError extends Error {}

/**
 * An error as the terminal is shown it: its message, which may hold what a person typed or pasted (an
 * id, a subcommand), with every control character a screen would act on taken out (C0, C1, a bidi
 * override; screenText). Its line breaks stay.
 */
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
	"pi-loops automation list --json",
	"    Show this project's scheduled jobs and trigger rules.",
	"pi-loops automation wake '<when>' '<note>' ['quiet']",
	"    Validate a follow-up. Only a direct Bash call by the running loop can set it.",
	"pi-loops automation propose <json>",
	"    Check a draft. A direct Bash call in a saved interactive conversation offers it for confirmation.",
	"",
	"pi-loops events list [--limit <n>] | replay <id>",
	"    List the stored pushes and gate readings, or make the rows of one again, so pi-loops in the background runs them once more.",
].join("\n");

interface ListedSession {
	id: string;
	file: string;
	cwd: string;
	mtimeMs: number;
	/** The header's timestamp. */
	startedAt?: string;
	/** `/name`, or the first thing the person said — what tells two sessions apart. */
	title?: string;
}

/** The readable sessions of one project's directory pushed onto out: a file that is no session or
 * one that cannot be read is skipped, as is a directory that cannot be listed. */
function scanProject(sessionsRoot: string, project: string, out: ListedSession[]): void {
	const dir = path.join(sessionsRoot, project);
	let files: string[];
	try {
		files = fs.readdirSync(dir);
	} catch {
		return;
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

/** pi keeps `<agentDir>/sessions/<encoded cwd>/<timestamp>_<uuid>.jsonl`; the header names the cwd. */
export function listSessions(sessionsRoot: string): ListedSession[] {
	const out: ListedSession[] = [];
	let projects: string[];
	try {
		projects = fs.readdirSync(sessionsRoot);
	} catch {
		return out;
	}
	for (const project of projects) scanProject(sessionsRoot, project, out);
	return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** A full id or a unique prefix; with neither, the newest session of `cwd`. */
export function pickSession(sessions: ListedSession[], opts: { id?: string; cwd: string }): ListedSession {
	if (opts.id) {
		const exact = sessions.find((s) => s.id === opts.id);
		if (exact) return exact;
		const byPrefix = sessions.filter((s) => s.id.startsWith(opts.id!));
		if (byPrefix.length === 1) return byPrefix[0];
		if (byPrefix.length > 1) throw new Error(`session id ${opts.id} is ambiguous (${byPrefix.length} matches)`);
		throw new Error(`no session with id ${opts.id}`);
	}
	// The nearest directory's newest session: this directory's own, else the closest one above or below
	// it, which finds the project's session from a subdirectory without reaching past it to an
	// unrelated parent (a `/tmp` session, say) that happens to be newer.
	const cwd = canonicalDir(opts.cwd);
	const distance = (dir: string): number => {
		const d = canonicalDir(dir);
		const rel = path.relative(d, cwd) || path.relative(cwd, d);
		return rel ? rel.split(path.sep).length : 0;
	};
	const here = sessions.filter((s) => sameProject(s.cwd, opts.cwd));
	if (!here.length) throw new Error(`no sessions recorded for ${opts.cwd}; pass --session <id>`);
	// Sorting is stable, so within one distance the newest (the order `sessions` came in) stays first.
	return [...here].sort((a, b) => distance(a.cwd) - distance(b.cwd))[0];
}

interface Parsed {
	command: string;
	positional: string[];
	flags: Map<string, string | true>;
}

/**
 * Flags that never take a value, so the word after them is a positional: `inbox claim --json <id>`
 * must not read the id as the value of `--json`.
 */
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

/** Run a child to completion, sharing this terminal, and answer with its exit code. */
function runChild(command: string, args: string[], env?: NodeJS.ProcessEnv): Promise<number> {
	return new Promise((resolve) => {
		const child = spawn(command, args, { stdio: "inherit", env: env ?? process.env });
		child.on("error", (err: any) => {
			process.stderr.write(`pi-loops: could not start ${command}: ${errorText(err)}\n`);
			resolve(1);
		});
		// A signal that reaches us reaches this child too: pi in a terminal shares the terminal's
		// process group, so Ctrl-C arrives at both. Wait for it to finish rather than exiting first and
		// leaving a session with no terminal attached to it. The browser page's pis are not started
		// here: they are children of pi-loops in the background.
		child.on("exit", (code, signal) => resolve(signal ? 1 : (code ?? 0)));
	});
}

/** pi's version, from its package.json: the archive names it as `/session-export` does, without loading pi's SDK for it. */
function piVersionOnDisk(): string {
	try {
		const version: unknown = JSON.parse(fs.readFileSync(path.join(piPackage(), "package.json"), "utf8")).version;
		return typeof version === "string" ? version : "unknown";
	} catch {
		return "unknown"; // no pi found where pi-loops looks: the archive says so
	}
}

export async function runCli(argv: string[], out: (line: string) => void = console.log): Promise<number> {
	const early = earlyCliRoute(argv, out);
	if (early !== undefined) return early;
	const { command, positional, flags } = parseCliArgs(argv);
	// `host` is the 0.22.8 spelling of the service verbs; `stop help` asks how stop works.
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
	if (command === "open") return openCommand(str, agentDir, cwd, out);
	// Each verb's command, in the order the usage lists them. A match runs its command; nothing else does.
	const routes: readonly (readonly [string, () => Promise<number> | number])[] = [
		["upgrade", () => upgrade(flags.has("check"), loopsDir, out)],
		["install-launcher", () => installLauncher(launcherDirFlag(flags), out)],
		["uninstall-launcher", () => uninstallLauncher(launcherDirFlag(flags), out)],
		["recipe", () => recipeCommand(positional, { level: str("level"), overwrite: flags.has("overwrite") }, cwd, loopsDir, out)],
		["inbox", () => inboxCommand(positional, { all: flags.has("all"), json: flags.has("json"), reason: flags.get("reason") }, cwd, loopsDir, out)],
		["automation", () => automationCommand(positional, flags, loopsDir, cwd, out)],
		["events", () => eventsCommand(positional, { limit: flags.get("limit") }, loopsDir, out)],
		["sessions", () => sessionsCommand(flags, agentDir, loopsDir, cwd, out)],
		["inspect", () => inspectCommand(positional, out)],
		["export", () => exportCommand(flags, str, agentDir, loopsDir, cwd, out)],
		["import", () => importCommand(positional, str, loopsDir, cwd, out)],
		["resume", () => resumeCommand(loopsDir, out)],
	];
	for (const [name, run] of routes) if (command === name) return run();

	// 0.22.8 shipped `pi-loops host status|abort|stop`: they stay spellings of the same commands.
	if (SERVICE_VERBS.has(command) || command === "host") return serviceDispatch(command, verb, words, flags, loopsDir, out);
	return unknownCommand(command, agentDir, out);
}

function automationCommand(args: string[], flags: Map<string, string | true>, dir: string, cwd: string,
	out: (line: string) => void): number {
	if (args[0] === "list" && args.length === 1 && flags.get("json") === true && flags.size === 1) {
		out(JSON.stringify(projectAutomation(dir, cwd)));
		return 0;
	}
	const verb = args[0];
	if ((verb !== "propose" && verb !== "wake") || (verb === "propose" && args.length !== 2) || flags.size) {
		throw new UsageError("use pi-loops automation list --json, propose <json> or wake <when> <note> [quiet]");
	}
	try {
		if (verb === "wake") {
			const answer = parseWake(wakeRequest(args.slice(1)), Date.now());
			if ("refused" in answer) throw new Error(answer.refused);
		} else watchRequest(args[1], dir);
	} catch (err) {
		throw new UsageError(`automation: ${errorText(err)}`);
	}
	out(draftReceipt(verb, args.slice(1)));
	return 0;
}

/** The routes that never reach a command: launching the app, the version, and the usage. */
function earlyCliRoute(argv: string[], out: (line: string) => void): Promise<number> | number | undefined {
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
	return undefined;
}

/** What the door tells a browser with no way in to run: the project's newest conversation, so signing in adds none, or a new one where there is none yet. The keyed link is printed with no terminal too: printing it is what this command is for. */
function openCommand(str: (name: string) => string | undefined, agentDir: string, cwd: string, out: (line: string) => void): Promise<number> | number {
	const named = str("loops-dir");
	const args = [...(named ? [`--loops-dir=${named}`] : []), ...(listSessions(path.join(agentDir, "sessions")).some((s) => sameProject(s.cwd, cwd)) ? ["--continue"] : [])];
	return launch(["web", ...args], out, cwd, { key: true });
}

/** The service verbs, and the note a 0.22.8 script should learn: a `host stop` now pauses everything. */
async function serviceDispatch(command: string, verb: string, words: string[], flags: Map<string, string | true>, loopsDir: string, out: (line: string) => void): Promise<number> {
	const code = await serviceCommand(verb, words, flags, loopsDir, out);
	// In 0.22.8 this spelling stopped the running process and recorded nothing; a script written then
	// should learn that it now pauses everything.
	if (command === "host" && verb === "stop" && code === 0 && !flags.has("help") && !words.includes("help")) out("pi-loops host stop: stopped; nothing runs until `pi-loops start` (every loop, every rule, and the plain jobs of closed conversations)");
	return code;
}

/** What an unknown command is answered with: the version running, since the likeliest reason is that it was added after the copy you have. */
function unknownCommand(command: string, agentDir: string, out: (line: string) => void): number {
	const asked = command && command !== "help" && command !== "--help";
	if (asked) {
		// Naming the command, and the version running, because the likeliest reason a subcommand is
		// unknown is that it was added after the copy you have — which is exactly the case where
		// printing a usage list and nothing else leaves you staring at it. An upgrade command can
		// never be in the version that predates it.
		out(`unknown command ${JSON.stringify(command)} (this is pi-loops v${PI_LOOPS_VERSION})`);
		// The route has to match how this copy was installed, for the same reason `upgrade` does: a
		// spec from the other one installs a second copy rather than replacing this one.
		const spec = upgradeSpec(packageRoot(), manifest().name ?? "", agentDir, "<newer release>", configuredNpmSource(packageRoot(), manifest().name ?? ""));
		out(`if you expected it, the copy you are running may be older than the command: ${spec ? `pi install ${spec}` : checkoutUpgradeHint()}`);
		out("");
		out("pi-loops --help lists the commands");
		return 2;
	}
	out(CLI_USAGE);
	return 0;
}

/** What runs loops while no pi is open, started, stopped and looked at by name. */
const SERVICE_VERBS = new Set(["start", "stop", "restart", "status", "abort", "pair"]);

/**
 * `pi-loops inbox`: `/inbox list|claim|dismiss` for a shell with no pi open, and — with `--json` —
 * for a program. The JSON is the contract in docs/downstream.md: the fields, their names and their
 * types are fixed there, and `test/downstream/inbox.sh` reads them back with jq. What is not fixed:
 * the plain text, which is for a person at a prompt. A claim here marks the finding and stops,
 * since there is no session to hand it to; the caller is the one who acts on it (YC: a claim from a
 * shell approves no command and runs nothing, and a question refuses it). A cancel takes back a yes given in pi or on the page
 * while it waits.
 */
async function inboxCommand(positional: string[], opts: { all: boolean; json: boolean; reason?: string | true }, cwd: string, loopsDir: string, out: (line: string) => void): Promise<number> {
	const fail = (why: string): number => {
		out(opts.json ? JSON.stringify({ error: why }) : shownError(why));
		return 1;
	};
	try {
		return await inboxCommandBody(positional, opts, cwd, loopsDir, out, fail);
	} catch (err: any) {
		// A command typed wrong is answered with its usage and exit 2, as every other command is.
		if (err instanceof UsageError && !opts.json) throw err;
		// A program reads one object either way: a usage mistake, an unreadable file or a lock that
		// timed out is an `error` on stdout and exit 1 (docs/downstream.md), not a usage dump on stderr.
		return fail(errorText(err));
	}
}

async function inboxCommandBody(positional: string[], opts: { all: boolean; json: boolean; reason?: string | true }, cwd: string, loopsDir: string, out: (line: string) => void, fail: (why: string) => number): Promise<number> {
	const sub = positional[0] ?? "list";
	const inbox = new Inbox(loopsDir);
	// A finding's line names its loop by its label, as every surface but `inbox --json` does.
	const names = new Map(new JobStore(loopsDir).load().map((j) => [j.id, j.name]));
	const ctx = { loopName: (id: string) => names.get(id) };
	if (sub === "list") return inboxList(inbox, opts, cwd, ctx, out);
	if (sub === "cancel") return inboxCancel(positional, inbox, opts, loopsDir, out, fail);
	if (sub === "claim" || sub === "dismiss") return inboxDecide(sub, positional, inbox, opts, loopsDir, ctx, names, out, fail);
	throw new UsageError(`unknown inbox command ${JSON.stringify(sub)} (list | claim <id> | dismiss <id> [--reason <text>] | cancel <id>)`);
}

/** `inbox list`: what is new, as JSON for a program or one line a finding for a person. */
function inboxList(inbox: Inbox, opts: { all: boolean; json: boolean }, cwd: string, ctx: { loopName: (id: string) => string | undefined }, out: (line: string) => void): number {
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

/** `inbox cancel`: a yes given in pi or on the page, taken back while it waits. */
async function inboxCancel(positional: string[], inbox: Inbox, opts: { json: boolean }, loopsDir: string, out: (line: string) => void, fail: (why: string) => number): Promise<number> {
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

/** What a refused decision says: the question that holds it, what it already is, or that it is gone. */
function inboxDecideRefusal(refusal: { refused: string; status?: string }, entry: InboxEntry, names: Map<string, string | undefined>): string {
	if (refusal.refused === "question" && entry.ask) return shellClaimOfQuestion(entry.id, answerWho(entry, entry.ask.lane, (id) => names.get(id)));
	if (refusal.refused === "already") return `inbox entry ${entry.id} is already ${refusal.status}`;
	return refusal.refused === "missing" ? `inbox entry ${entry.id} is gone` : `inbox entry ${entry.id} is already answered`;
}

/** `inbox claim` and `inbox dismiss`: the finding decided from a shell, and the one line the CLI gives of it once it leaves every list. */
async function inboxDecide(sub: string, positional: string[], inbox: Inbox, opts: { json: boolean; reason?: string | true }, loopsDir: string, ctx: { loopName: (id: string) => string | undefined }, names: Map<string, string | undefined>, out: (line: string) => void, fail: (why: string) => number): Promise<number> {
	const ref = positional[1];
	if (!ref) throw new UsageError(`inbox ${sub} needs a finding id`);
	if (opts.reason === true) throw new UsageError("--reason needs a text (--reason=<text> when it starts with --)");
	// An id or a prefix resolves machine-wide, as it does in /inbox, and only among what is new:
	// a finding already claimed or dismissed is not decided twice. A number resolves to nothing
	// here — `/inbox claim 3` is the number on a screen, and this command printed none — and the
	// digits only pick the wording, since "no entry matching '1'" reads like a missing finding.
	const entry = resolveInboxRef(inbox.listNew(), ref);
	if (!entry) return fail(/^\d+$/.test(ref.trim()) ? `inbox ${sub} takes a finding id (inb-…) or a prefix of one, not a number` : `no new inbox entry matching ${JSON.stringify(ref)}`);
	// Resolved outside the lock; the answer checks `new` again under it, so a claim racing this one
	// (another shell, a terminal, the page) wins or loses as a whole.
	const said = await shellAnswers(loopsDir).say(entry.id, sub === "claim" ? "yes" : "no", { by: "cli" }, sub === "dismiss" && opts.reason ? { reason: opts.reason } : {});
	if (said.said === "nothing") return fail(inboxDecideRefusal(said.refusal, entry, names));
	const updated = said.finding;
	if (opts.json) {
		out(JSON.stringify({ finding: findingJson(updated) }));
		return 0;
	}
	// The caller acts on the finding, so the hand-over shows it: the finding's one line from
	// `list`, prefixed with what was done. Once the entry is decided it leaves every CLI list,
	// so this line is the only record the CLI gives of it.
	const card = inboxCard(updated, ctx);
	if (card) out(plainLine(cardLine(card, `${updated.status} ${updated.id}  `, `  (${path.basename(updated.cwd) || updated.cwd || "—"}, ${cardOrigin(card)}, ${formatLocal(Date.parse(updated.created_at))})`)));
	else out(`${updated.status} ${updated.id}`);
	return 0;
}

/** A person's word from a shell (src/answers.ts). Its `no-` row, and the removal a cancel makes, are signed by this process. */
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

/**
 * One finding as docs/downstream.md fixes it: the contract's fields of the entry and nothing else,
 * in their order. The inbox gives every finding with what a person may read screened and redacted
 * (`Inbox.list`). Fields are added at the end, never renamed.
 */
function findingJson(e: InboxEntry): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const field of FINDING_FIELDS) out[field] = e[field];
	// Added at the end, on a reply only (docs/downstream.md): the root of its thread.
	if (e.re !== undefined) out.re = e.re;
	return out;
}

/**
 * `pi-loops events list|replay`: list stored events, or make the rows of one event in
 * `events.jsonl` again, with ids of their own, so they run although the first ones ran. A push gets
 * a check row in each project it is checked in, a rule's gate reading a check of that rule, a loop's
 * gate reading a run of that loop (`cron-run:`, a run and not a slot). The id is looked up in the log,
 * never used as a path. Replay writes rows only: pi-loops in the background hears the lane file.
 */
async function eventsReplay(ref: string, events: EventLog, loopsDir: string, out: (line: string) => void): Promise<number> {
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
	// Loaded here: the push and check modules take a third of a second, and only this verb needs them.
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
	if (event.source.startsWith("mcp:")) return replayPushEvent(event, shown, loopsDir, stores, by, now, at, pushTrigger, replayPush, refuse, said);
	if (!event.source.startsWith("gate:")) return refuse(`event ${shown} is from ${source}: only a push (mcp:) or a gate reading (gate:) is replayed`);
	return replayGateEvent(event, shown, stores, by, now, at, checkRow, refuse, said);}

/** `events list`: the newest first, one line an event, and how many more the log keeps. */
function eventsList(positional: string[], opts: { limit: string | true | undefined }, events: EventLog, out: (line: string) => void): number {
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

type ReplayStores = ReturnType<typeof openStores>;
type ReplayBy = { pid: number; instance: string; procStart: string | undefined; version: string };

/** A push replayed: the rows its enabled rules take, or why none is written. A push that injects into a chat was never a check: a window stores only those, and mcp.toml says which servers inject. */
async function replayPushEvent(event: ReturnType<EventLog["newest"]>[number], shown: string, loopsDir: string, stores: ReplayStores, by: ReplayBy, now: number, at: string, pushTrigger: typeof import("./push.ts").pushTrigger, replayPush: typeof import("./push.ts").replayPush, refuse: (why: string) => number, said: (lanes: readonly string[]) => number): Promise<number> {
	const trigger = pushTrigger(event);
	if (!trigger) return refuse(`event ${shown} is a push from ${plainLine(event.source).slice("mcp:".length)} that maps to no trigger: nothing checks it`);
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

/** A gate reading replayed: its owner's check row, or its loop's run row past the enabled check, the budget and the slots — a proposed loop is refused as `/cron run` refuses it, and a disabled loop takes no gate reading. */
function replayGateEvent(event: ReturnType<EventLog["newest"]>[number], shown: string, stores: ReplayStores, by: ReplayBy, now: number, at: string, checkRow: typeof import("./check-tick.ts").checkRow, refuse: (why: string) => number, said: (lanes: readonly string[]) => number): number {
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

async function eventsCommand(positional: string[], opts: { limit: string | true | undefined }, loopsDir: string, out: (line: string) => void): Promise<number> {
	const [verb, ref] = positional;
	if (verb !== "list" && verb !== "replay") throw new UsageError(verb === undefined ? "events needs a subcommand: list | replay <id>" : `events: unknown subcommand ${JSON.stringify(verb)}`);
	if (opts.limit !== undefined && verb === "replay") throw new UsageError("events replay does not take --limit");
	const events = new EventLog(loopsDir, "background");
	if (verb === "list") return eventsList(positional, opts, events, out);
	if (!ref?.trim()) throw new UsageError("events replay needs an event id");
	return eventsReplay(ref, events, loopsDir, out);
}

/** The packaged and installed recipes, one line each. */
function recipeList(cwd: string, loopsDir: string, out: (line: string) => void): number {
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

/** What a recipe is: its summary, levels, files and the cron lines it would create. */
function recipeShow(recipe: ReturnType<typeof loadRecipe>, cwd: string, out: (line: string) => void): number {
	const m = recipe.manifest;
	const rel = path.join(INSTALL_ROOT, m.name);
	out(`${m.name} (${recipe.dir})`);
	out(`  ${m.summary}`);
	out(`  levels: ${m.levels.join(", ")}   tracker: ${m.needsTracker ? "needs docs/agents/issue-tracker.md" : "not needed"}${m.setup ? `   setup: ${m.setup}` : ""}`);
	for (const u of m.usefulWhen) out(`  useful when: ${u}`);
	out(`  files → ${rel}/: ${playbookFiles(m).join(", ")}`);
	for (const j of m.jobs) out(`  /cron add ${addLineFor(j, rel)}`);
	const record = readRecord(installDirFor(cwd, m.name));
	if (record) out(`  installed in ${cwd}: ${record.level}, ${record.installedAt}, pi-loops ${record.version}`);
	return 0;
}

/** The level a recipe installs at: the one asked for when the recipe supports it, its lowest otherwise. */
function recipeLevel(m: ReturnType<typeof loadRecipe>["manifest"], asked: string | undefined): AutonomyLevel {
	if (!asked) return m.levels[0];
	if (!m.levels.includes(asked as AutonomyLevel)) throw new Error(`${m.name} supports ${m.levels.join(", ")}, not "${asked}" (levels are ${AUTONOMY_LEVELS.join(", ")})`);
	return asked as AutonomyLevel;
}

/** The directory as a /recipe add argument: ./-prefixed inside the project, absolute outside it. */
function projectRel(cwd: string, dir: string): string {
	const rel = path.relative(cwd, dir);
	if (!rel) return ".";
	if (!rel.startsWith("..") && !path.isAbsolute(rel)) return `./${rel}`;
	return dir;
}

/** Copy a recipe's files into the project and say how its jobs get created — pi's `/recipe add` does the creating. */
function recipeAdd(recipe: ReturnType<typeof loadRecipe>, resolved: ReturnType<typeof resolveRecipeRef>, opts: { level?: string; overwrite: boolean }, cwd: string, out: (line: string) => void): number {
	const m = recipe.manifest;
	const rel = path.join(INSTALL_ROOT, m.name);
	const level = recipeLevel(m, opts.level);
	const plan = planInstall(recipe, cwd, level);
	const record = installFiles(recipe, cwd, level, { overwrite: opts.overwrite, source: resolved.source });
	const excluded = ensureExcluded(cwd, rel);
	if (m.needsTracker && fs.existsSync(path.join(cwd, TRACKER_FILE))) ensureExcluded(cwd, TRACKER_FILE, "file");
	out(`copied ${plural(record.files.length, "file")} → ${plan.targetDir}/ (level ${level}${opts.level ? "" : ", the lowest; --level to choose"})`);
	for (const f of plan.changed) out(`  ${f}: ${opts.overwrite ? "overwritten" : "kept as edited (--overwrite replaces it)"}`);
	out(excluded === "no-git" ? "not a git repository: nothing to exclude" : `.git/info/exclude: ${excluded === "added" ? "added" : "already listed"}`);
	// What /recipe add takes to find this recipe again: its packaged name, or its directory —
	// relative to the project when it sits in it, because pi resolves a relative directory
	// against the project it opens in, and this line tells the person to open pi there.
	const refShown = isRecipeName(resolved.source) ? resolved.source : projectRel(cwd, resolved.dir);
	if (m.needsTracker && !fs.existsSync(path.join(cwd, TRACKER_FILE))) out(`${m.name} reads docs/agents/issue-tracker.md and this project has none: /recipe add ${refShown} in pi writes it with you first`);
	out(`no jobs created: open pi in ${cwd} and run /recipe add ${refShown} — it shows ${m.setup ? `${m.setup} and ` : ""}these lines, then creates them:`);
	for (const line of plan.addLines) out(`  /cron add ${line}`);
	return 0;
}

/**
 * `pi-loops recipe`: the deterministic part of `/recipe`, for a shell with no pi open. `add` copies
 * the playbooks, lists the directory in `.git/info/exclude` and writes the record — and stops there:
 * the setup script is shown to a person before it runs and the jobs are created after a
 * confirmation, both of which need the pi that `/recipe add` runs in. It finds the copies in place.
 */
async function recipeCommand(positional: string[], opts: { level?: string; overwrite: boolean }, cwd: string, loopsDir: string, out: (line: string) => void): Promise<number> {
	const sub = positional[0] ?? "list";
	if (sub === "list") return recipeList(cwd, loopsDir, out);
	if (sub !== "show" && sub !== "add") throw new UsageError(`unknown recipe command ${JSON.stringify(sub)}: pi-loops recipe list | show <name|path> | add <name|path>`);
	const ref = positional[1];
	if (!ref) throw new UsageError(`recipe ${sub} needs a recipe name or a directory`);
	const resolved = resolveRecipeRef(ref, { cwd });
	const recipe = loadRecipe(resolved.dir);
	if (sub === "show") return recipeShow(recipe, cwd, out);
	return recipeAdd(recipe, resolved, opts, cwd, out);
}

/** `v1.2.3` → comparable parts; anything else is not a release and is ignored. */
function semver(tag: string): [number, number, number] | undefined {
	const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(tag);
	return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

/** Is `candidate` a later release than `current`? Compared numerically, so v0.10.0 beats v0.9.0. */
export function isNewerVersion(candidate: string, current: string): boolean {
	const left = semver(candidate);
	const right = semver(current);
	if (!left || !right) return false;
	for (let i = 0; i < 3; i++) {
		if (left[i] !== right[i]) return left[i] > right[i];
	}
	return false;
}

/**
 * The newest release tag in `git ls-remote --tags` output. Release tags only: a branch, an rc or a
 * `^{}` peeled entry is not something to upgrade someone to without being asked.
 */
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

/** The directory this copy of the package lives in — one above the sources. */
function packageRoot(): string {
	return path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
}

/**
 * Where this copy came from and what it is called, so an upgrade goes back to the same place —
 * plus the `host/owner/repo` inside that URL, which is how pi spells the same repository in a
 * `git:` spec and on disk. The URL is read here and nowhere else, so the two cannot drift apart.
 */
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
		return {}; // installed without its package.json: nothing to ask
	}
}

/**
 * Which `pi install` argument replaces *this* copy with `tag` — and `undefined` when none does.
 *
 * The one thing this must never do is offer a route the copy did not come down. `pi install` with a
 * different source does not replace anything: it adds a second package, both copies register
 * `cron_create` and the rest, and pi refuses to load the second one and exits with
 * `Tool "cron_create" conflicts with …`. Someone who installed from npm and then ran the upgrade
 * command this project ships would have done only what the README told them to.
 *
 * pi's layout answers the question, because it is where pi put the package:
 * an `npm:` package sits in a `node_modules` directory under its own name (the managed
 * `<agent dir>/npm/node_modules/<name>`, or the global one an older pi used), a `git:` package sits
 * at `<agent dir>/git/<host>/<owner>/<repo>` — which is the spec it was installed by, spelled as a
 * path — and a local checkout is in neither place. A checkout has no install to redo: it has a
 * remote, and `git pull` is its upgrade.
 */
export function upgradeSpec(packageDir: string, packageName: string, agentDir: string, tag: string, configuredSource?: string): string | undefined {
	if (npmInstallRoot(packageDir, packageName)) {
		// pi skips an exact npm version when it updates packages and moves anything else, so the
		// answer has to keep whichever of the two the install was. Pinning a bare install here would
		// make this upgrade the last one `pi update` ever does. The moving answer is `@latest`, not the
		// bare name: `npm install <name>` over an existing install keeps the range it saved and changes
		// nothing, while `@latest` is what pi's own update asks npm for and is not a pin to pi. Not
		// knowing how it was installed keeps the exact pin: it is the reading that cannot move a
		// package somewhere it was not asked to go.
		const configured = configuredSource === undefined ? undefined : npmSourceVersion(configuredSource, packageName);
		if (configured !== undefined && !isExactNpmVersion(configured)) return `npm:${packageName}@latest`;
		// Release tags are `v0.17.0`; the version npm knows the same release by is `0.17.0`.
		return `npm:${packageName}@${tag.replace(/^v/, "")}`;
	}
	const rel = path.relative(path.join(agentDir, "git"), path.resolve(packageDir));
	const parts = rel.split(path.sep);
	// Exactly host/owner/repo under that root: deeper or shallower is not a package pi installed,
	// and a checkout that merely happens to live under some other directory called `git` is not one
	// either — being wrong here is what produces the second copy.
	if (rel && !rel.startsWith("..") && parts.length === 3) return `git:${parts.join("/")}@${tag}`;
	return undefined;
}

/** The directory `npm install` ran in (the one holding `node_modules`), if this copy is an npm install. */
function npmInstallRoot(packageDir: string, packageName: string): string | undefined {
	const resolved = path.resolve(packageDir);
	const root = path.parse(resolved).root;
	// `C:` is not a path segment: splitting a Windows path without removing its drive root would
	// rebuild the root as `C:\C:\…`.
	const segments = resolved.slice(root.length).split(path.sep).filter(Boolean);
	// A scoped name is two segments on disk, so compare as many as the name has.
	const name = packageName.split("/").filter(Boolean);
	if (!name.length || segments.slice(-name.length).join("/") !== name.join("/") || segments[segments.length - name.length - 1] !== "node_modules") return undefined;
	return path.join(root, ...segments.slice(0, -name.length - 1));
}

/**
 * The version an `npm:` source gives `packageName` — `""` for none — or undefined if it names some
 * other package. The name is known, so this compares a prefix rather than parsing a spec: a project's
 * `.pi/settings.json` can come from a cloned repository, and a general spec regex backtracks
 * quadratically on an entry built for it.
 */
function npmSourceVersion(source: string, packageName: string): string | undefined {
	const spec = source.trim().replace(/^npm:/, "").trim();
	if (!spec.startsWith(packageName)) return undefined;
	const rest = spec.slice(packageName.length);
	if (rest === "") return "";
	return rest.startsWith("@") ? rest.slice(1) : undefined;
}

/** What pi counts as pinned: a valid semver, which it also accepts with a leading `v`. */
function isExactNpmVersion(version: string): boolean {
	return /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version);
}

/**
 * The `npm:` source this install is recorded under, as written. pi keeps a user install in
 * `<agent dir>/npm` and records it in `<agent dir>/settings.json`, and a project one in `.pi/npm`
 * recorded in `.pi/settings.json` — in both, the settings file sits beside the install root.
 */
export function configuredNpmSource(packageDir: string, packageName: string): string | undefined {
	const root = npmInstallRoot(packageDir, packageName);
	if (!root) return undefined;
	let packages: unknown;
	try {
		packages = JSON.parse(fs.readFileSync(path.join(path.dirname(root), "settings.json"), "utf8"))?.packages;
	} catch {
		// Missing (an older pi's global install has no settings beside it) or unreadable: not knowing
		// how this was installed is an answer `upgradeSpec` handles, not a reason to fail an upgrade.
		return undefined;
	}
	if (!Array.isArray(packages)) return undefined;
	for (const entry of packages) {
		const source = typeof entry === "string" ? entry : typeof entry?.source === "string" ? entry.source : undefined;
		if (source?.trim().startsWith("npm:") && npmSourceVersion(source, packageName) !== undefined) return source;
	}
	return undefined;
}

/** How long `upgrade` waits for npm or git to say what the newest release is. */
export const RELEASE_LOOKUP_TIMEOUT_MS = 20_000;

/** Where to ask for the newest release, and how to read the answer as a `vN.N.N` tag. */
export interface ReleaseLookup {
	/** What a person reads the answer came from: `npm`, or the repository's URL. */
	from: string;
	command: string;
	args: string[];
	/** The directory to run in: an npm install's own, so npm reads the config `pi install` uses there. */
	cwd?: string;
	parse(stdout: string): string | undefined;
	/** Asked instead when `command` is not on PATH: pi may run another package manager (`npmCommand`). */
	fallback?: ReleaseLookup;
}

/**
 * The newest release is asked of the place this copy came from. An npm install asks npm, as
 * `pi update --extensions` does: such a copy never needed GitHub to install, and a machine that
 * reaches npm and not GitHub must still upgrade. A git install or a checkout asks its repository.
 */
export function releaseLookup(packageDir: string, packageName: string, repositoryUrl: string | undefined, platform: NodeJS.Platform = process.platform): ReleaseLookup | undefined {
	const git: ReleaseLookup | undefined = repositoryUrl ? { from: repositoryUrl, command: "git", args: ["ls-remote", "--tags", "--refs", repositoryUrl], parse: newestReleaseTag } : undefined;
	// On Windows `npm` is `npm.cmd`, which Node runs only through a shell, and a shell that cannot find
	// it exits 1 in the person's language rather than failing to start. Windows asks the repository,
	// as every route did before.
	const root = packageName && platform !== "win32" ? npmInstallRoot(packageDir, packageName) : undefined;
	if (root) {
		return {
			from: "npm",
			command: "npm",
			// `--json`, as pi asks: the answer is a JSON string whether or not the person's npm config says `json`.
			args: ["view", packageName, "version", "--json"],
			cwd: root,
			fallback: git,
			parse: (stdout) => {
				let version: unknown;
				try {
					version = JSON.parse(stdout);
				} catch {
					return undefined; // not npm's answer
				}
				const tag = typeof version === "string" ? `v${version}` : "";
				return semver(tag) ? tag : undefined;
			},
		};
	}
	return git;
}

type LookupRun = (command: string, args: string[], opts: { encoding: "utf8"; timeout: number; cwd?: string }) => { status: number | null; stdout?: string | null; stderr?: string | null; error?: NodeJS.ErrnoException };

/** Runs a lookup with a time limit: the newest release's tag, or what a person reads instead. */
export function readLatest(lookup: ReleaseLookup, run: LookupRun = spawnSync as unknown as LookupRun): { tag: string } | { error: string } {
	const r = run(lookup.command, lookup.args, { encoding: "utf8", timeout: RELEASE_LOOKUP_TIMEOUT_MS, cwd: lookup.cwd });
	// `pi update --extensions` moves an npm install that is not pinned; it keeps a git install on its ref.
	if (r.error?.code === "ETIMEDOUT") return { error: `could not reach ${lookup.from} within ${RELEASE_LOOKUP_TIMEOUT_MS / 1000} s; try again${lookup.from === "npm" ? ", or run pi update --extensions" : ""}` };
	if (r.error?.code === "ENOENT") return lookup.fallback ? readLatest(lookup.fallback, run) : { error: `could not read the newest release from ${lookup.from}: ${lookup.command} is not on PATH` };
	if (r.status !== 0) return { error: `could not read the newest release from ${lookup.from}: ${(r.stderr || "").trim() || r.error?.message || `${lookup.command} exited ${r.status}`}` };
	const tag = lookup.parse(r.stdout ?? "");
	return tag ? { tag } : { error: `no release at ${lookup.from}` };
}

/** What to tell someone whose copy is a checkout: there is nothing for `pi install` to do. */
function checkoutUpgradeHint(): string {
	return `git pull in ${packageRoot()}, then restart pi`;
}

/**
 * Find the newest release and install it. `pi update --extensions` deliberately does not do this —
 * it reconciles a git package to the ref you pinned — so taking a release otherwise means looking
 * up a tag by hand and retyping it, which is a thing a command should do for you.
 */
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
		// Nothing to install. pi-loops in the background can still run an older version than this copy:
		// it started the copy and the copy did not take over, or `pi update --extensions` put the copy
		// here and it has not looked yet. Asked now, it does not wait for its next try.
		const background = checkOnly ? undefined : liveHostService(loopsDir)?.version;
		if (background === undefined || !handoverOwed({ copy: copyVersion(packageRoot()), background })) return 0;
		return restartAfterUpgrade(loopsDir, out, background);
	}
	const spec = upgradeSpec(packageRoot(), name ?? "", piAgentDir(), latest, configuredNpmSource(packageRoot(), name ?? ""));
	if (!spec) {
		// Nothing failed, so this is not an error: the newest release is out and the way to it is a
		// pull, not an install that would leave a second copy beside the checkout.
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

/**
 * After the install: pi-loops in the background hands over to the copy on disk now
 * (src/handover.ts afterUpgrade), and this says the result. This process still runs the code from
 * before the install, so it uses only what it has already loaded. `behind`: nothing was installed,
 * and the background runs this lower version (`handoverOwed`).
 */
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
			// The way a newer window replaces an older background. It writes no stopped or started mark, and
			// does not clear the crash budget, as a hand-over does not.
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
		// The new copy has a minute to get ready, and then the old process may let a turn in the page finish.
		SUCCESSOR_START_MS + LEAVE_WAIT_MS + 10_000,
	);
	const report = upgradeReport(outcome, log, outcome.kind === "unchanged" ? 0 : openWindowPids(new LeaseStore(loopsDir)).size, behind === undefined);
	for (const line of report.lines) out(line);
	return report.code;
}

/** The flags every subcommand reads. */
const GLOBAL_FLAGS = new Set(["cwd", "help"]);

/** The flags each subcommand reads beside the global ones; any other is refused, not ignored. */
const VERB_FLAGS: Record<string, readonly string[]> = {
	automation: ["json"],
	upgrade: ["check"], "install-launcher": ["dir"], "uninstall-launcher": ["dir"], import: ["activate-triggers"], export: ["session", "output", "exclude-triggers"],
	sessions: ["limit", "all"], recipe: ["level", "overwrite"], inbox: ["all", "json", "reason"], start: ["foreground"], status: ["url"],
	inspect: [], stop: [], restart: [], abort: [], pair: [], open: ["loops-dir"], events: ["limit"], resume: [],
};

/** How many words each subcommand reads after its name. */
const VERB_POSITIONALS: Record<string, number> = {
	automation: 4,
	upgrade: 0, "install-launcher": 0, "uninstall-launcher": 0, export: 0, sessions: 0, resume: 0, start: 0, stop: 0, restart: 0, status: 0, pair: 0, open: 0,
	import: 1, inspect: 1, abort: 1, recipe: 2, inbox: 2, events: 2,
};

/**
 * Refuses what `verb` does not read. Ignoring it did what nobody asked: `export <path>` wrote into
 * the project, and `status --json` printed prose to a program.
 */
function refuseUnread(verb: string, positional: readonly string[], flags: ReadonlyMap<string, unknown>): void {
	const known = Object.hasOwn(VERB_FLAGS, verb) ? VERB_FLAGS[verb] : undefined;
	if (!known) return;
	for (const flag of flags.keys()) if (!GLOBAL_FLAGS.has(flag) && !known.includes(flag)) throw new UsageError(`${verb} does not take --${flag}`);
	const extra = positional[VERB_POSITIONALS[verb]];
	if (extra !== undefined) throw new UsageError(`${verb}: unexpected argument ${JSON.stringify(extra)}`);
}

/** The usage for `command`: its own section of `CLI_USAGE`, or all of it. */
export function usageFor(command: string | undefined): string {
	const head = command !== undefined && Object.hasOwn(USAGE_SECTIONS, command) ? USAGE_SECTIONS[command] : undefined;
	if (!head) return CLI_USAGE;
	const lines = CLI_USAGE.split("\n");
	const at = lines.findIndex((line) => line.startsWith(head));
	const end = lines.indexOf("", at);
	return lines.slice(at, end === -1 ? undefined : end).join("\n");
}

/**
 * Where the launcher goes: `--dir` if given; on Windows a launcher of ours already on PATH when
 * the caller passes what this copy runs from, so repair and uninstall act on that one; otherwise
 * the first of ~/.local/bin and /usr/local/bin that is on PATH. One function, because the question
 * asked before writing and the write itself have to name the same directory.
 */
export function launcherTarget(dir: string | undefined, pathEnv: string = process.env.PATH ?? "", platform: NodeJS.Platform = process.platform, locator?: { entryDir: string; node: string; agentDir: string }): string | undefined {
	if (dir) return path.resolve(dir);
	const entries = pathEnv.split(path.delimiter).filter((p) => p && path.isAbsolute(p));
	if (platform === "win32" && locator) {
		const existing = existingLauncherTarget(entries, locator, platform);
		if (existing) return existing;
	}
	const standard = [path.join(os.homedir(), ".local", "bin"), "/usr/local/bin"].find((d) => isOnPath(d, pathEnv, platform));
	if (standard) return standard;
	if (platform !== "win32") return undefined;
	// Windows has no conventional user bin. pi's own directory is already on PATH, whether pi's
	// installer put it there or npm did, so the launcher can live beside the command that installed it.
	return entries.find((p) => ["pi.cmd", "pi.exe", "pi"].some((name) => pathIsFile(path.join(p, name))));
}

/**
 * The launcher already on Windows PATH, as far as this copy is concerned. A launcher of ours wins
 * wherever pi has moved; with none, the first pi-loops answers where not to write, because a fresh
 * automatic launcher must not take over somebody else's command.
 */
// This project writes no launcher with these extensions, so one on PATH is somebody else's command,
// and cmd and PowerShell would run a pi-loops.cmd in an earlier directory instead of it.
const FOREIGN_COMMAND_EXTENSIONS = [".exe", ".com", ".bat", ".ps1"];

function existingLauncherTarget(entries: string[], locator: { entryDir: string; node: string; agentDir: string }, platform: NodeJS.Platform): string | undefined {
	let occupied: string | undefined;
	for (const p of entries) {
		if (pathIsFile(path.join(p, "pi-loops.cmd")) || pathIsFile(path.join(p, "pi-loops"))) {
			const state = launcherState(locator.entryDir, locator.node, locator.agentDir, p, platform).state;
			if (state === "current" || state === "stale") return p;
			occupied ??= p;
		} else if (FOREIGN_COMMAND_EXTENSIONS.some((ext) => pathIsFile(path.join(p, `pi-loops${ext}`)))) occupied ??= p;
	}
	return occupied;
}

function isOnPath(dir: string, pathEnv: string = process.env.PATH ?? "", platform: NodeJS.Platform = process.platform): boolean {
	// Windows names a directory without its letter case: a PATH entry and this list can differ in it.
	return pathEnv.split(path.delimiter).filter(Boolean).some((p) => {
		const a = path.resolve(p);
		const b = path.resolve(dir);
		return platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
	});
}

/**
 * `/pi-loops install-launcher [--dir <dir>]`: the command line's `install-launcher`, asked first,
 * because inside pi it is a click away from writing into a directory on your PATH. The question
 * names the directory that will be written and nothing else. Resolves undefined when the answer
 * is no. With nowhere to write, or with somebody else's or another copy's `pi-loops` there, there
 * is nothing to ask: the refusal says why.
 */
export async function installLauncherWithConfirm(args: string[], confirm: (title: string, body: string) => Promise<boolean>, out: (line: string) => void): Promise<number | undefined> {
	const { entryDir, node, agentDir } = launcherSource();
	const target = launcherTarget(slashDir(args), process.env.PATH ?? "", process.platform, { entryDir, node: node ?? "", agentDir });
	if (!target) return installLauncher(undefined, out);
	const there = launcherState(entryDir, node ?? "", agentDir, target).state;
	if (there === "foreign" || there === "other") return installLauncher(target, out);
	const reach = isOnPath(target) ? ["Afterwards `pi-loops` starts a session from any directory."] : [`${target} is not on your PATH, so \`pi-loops\` will not be found until it is.`];
	const ok = await confirm("Put `pi-loops` on your PATH?", [`This writes a launcher into ${target}.`, "", "It is a small script that runs this package with this node.", ...reach].join("\n"));
	if (!ok) return undefined;
	// The absolute directory the question named, not the flag again: resolving a relative --dir a
	// second time, after the dialog, would follow a working directory that may have moved meanwhile.
	return installLauncher(target, out);
}

/**
 * The `--dir` of a `/pi-loops install-launcher` or `uninstall-launcher` line. No shell has expanded
 * `~` on the way here, so it is expanded now or becomes a directory named `~`.
 */
export function slashDir(args: string[]): string | undefined {
	const dir = launcherDirFlag(parseCliArgs(["install-launcher", ...args]).flags);
	return dir === undefined ? undefined : expandHome(dir);
}

/**
 * The directory `--dir` names. A `--dir` with nothing after it, or with a flag after it, is an
 * error rather than no `--dir`: read as the default, `uninstall-launcher --dir` removed the
 * launcher on PATH that nobody had named.
 */
function launcherDirFlag(flags: ReadonlyMap<string, string | true>): string | undefined {
	const dir = flags.get("dir");
	if (dir === undefined) return undefined;
	if (dir === true || dir === "" || dir.startsWith("-")) throw new UsageError(`--dir takes a directory; got ${dir === true || dir === "" ? "nothing" : JSON.stringify(dir)}`);
	return dir;
}

/** Why no automatic launcher directory was found, in the user's shell vocabulary. */
function noLauncherTargetWhy(platform: NodeJS.Platform): string {
	return platform === "win32" ? "neither ~/.local/bin nor /usr/local/bin nor the directory pi is in is on your PATH" : "neither ~/.local/bin nor /usr/local/bin is on your PATH";
}

/** Nothing to uninstall: no file, or only somebody's pi-loops.exe or the like, which is no launcher at all. */
function noLauncherThere(file: string, state: LauncherState): boolean {
	return state === "absent" || (state === "foreign" && FOREIGN_COMMAND_EXTENSIONS.includes(path.extname(file).toLowerCase()));
}

/** The line for a launcher file that is not this copy's to write or remove. */
function leftAloneMessage(file: string, state: "foreign" | "other"): string {
	if (state === "foreign") return `left ${file} as it is: it is not a pi-loops launcher, so it is somebody's own`;
	return `left ${file} as it is: it runs another copy of pi-loops, ${launcherRecords(readLauncher(file) ?? "").entries[0]}, so remove it from that copy`;
}

/**
 * `uninstall-launcher`: remove the launcher, and remember that it was removed so no session start
 * writes it again (`ui.json` `launcher: "declined"`, which `install-launcher` clears). Only a
 * launcher of ours that this copy keeps (`current` or `stale`) is removed. Somebody's own
 * `pi-loops`, or one of ours that runs another copy still on disk, is left as it is and the line
 * says whose it is. With nothing there, the state asked for is already the state on disk.
 */
export function uninstallLauncher(dir: string | undefined, out: (line: string) => void, platform: NodeJS.Platform = process.platform): number {
	writeUiPref(defaultLoopsDir(piAgentDir()), "launcher", "declined");
	const { entryDir, node, agentDir } = launcherSource();
	const target = launcherTarget(dir, process.env.PATH ?? "", platform, { entryDir, node: node ?? "", agentDir });
	const again = "no pi session writes it again; `/pi-loops install-launcher` in pi puts it back";
	if (!target) {
		out(`no launcher to remove: ${noLauncherTargetWhy(platform)}; pass the directory with --dir <dir>`);
		out(`  ${again}`);
		return 0;
	}
	const { file, state } = launcherState(entryDir, node ?? "", agentDir, target, platform);
	const none = noLauncherThere(file, state);
	if (!none && (state === "foreign" || state === "other")) {
		out(leftAloneMessage(file, state));
		return 1;
	}
	if (none) out(`no launcher at ${path.join(target, launcherFileName(platform))}`);
	else {
		const pieces = launcherPieces(entryDir, node ?? "", agentDir, target, platform).filter((piece) => fs.existsSync(piece.file));
		for (const piece of pieces) {
			try {
				fs.rmSync(piece.file);
			} catch (err: any) {
				out(`could not remove ${piece.file}: ${errorText(err)}`);
				return 1;
			}
			out(`removed ${piece.file}`);
		}
	}
	out(`  ${again}`);
	return 0;
}

/**
 * What a launcher says when no copy of this package is at any of the paths it knows. One line and
 * an exit code, because the alternative a person actually saw was Node's `Cannot find module` stack
 * trace, which names a file that is gone and nothing they can do about it. It is written into the
 * script inside single quotes, so it must contain none.
 */
const LAUNCHER_LOST =
	"pi-loops: the package this launcher was written for is not where it was — write the launcher again with `/pi-loops install-launcher` in pi, or `node <the directory pi installed it into>/src/cli-entry.mjs install-launcher`";

/**
 * The other places this package can be, for a launcher whose recorded entry has gone: the two
 * directories `pi install` puts it in, under the agent directory the launcher is written with. They
 * are baked into the script as literal paths — the launcher looks, it does not work anything out.
 */
function piInstallEntries(agentDir: string): string[] {
	const { name, repoPath } = manifest();
	const entries: string[] = [];
	// `<agent dir>/npm/node_modules/<name>` and `<agent dir>/git/<host>/<owner>/<repo>`: the same two
	// layouts `upgradeSpec` reads backwards to work out which route this copy came down.
	if (name) entries.push(path.join(agentDir, "npm", "node_modules", ...name.split("/"), "src", "cli-entry.mjs"));
	if (repoPath) entries.push(path.join(agentDir, "git", ...repoPath.split("/"), "src", "cli-entry.mjs"));
	return entries;
}

/**
 * `pi install` puts this package under pi's managed directory rather than on your PATH, so the
 * command that is supposed to start your sessions is reachable only by absolute path. This writes
 * a small launcher into a directory that is already on your PATH, which is the smallest thing
 * that fixes it without asking you to publish or install anything else.
 */
export async function installLauncher(dir: string | undefined, out: (line: string) => void, platform: NodeJS.Platform = process.platform): Promise<number> {
	const { entryDir, node, why, agentDir } = launcherSource();
	const target = launcherTarget(dir, process.env.PATH ?? "", platform, { entryDir, node: node ?? "", agentDir });
	if (!target) {
		out(`no directory to install into: ${noLauncherTargetWhy(platform)}.`);
		out(platform === "win32" ? "pass one with --dir <dir>, or put pi itself on PATH and run this again." : "pass one with --dir <dir>, or add ~/.local/bin to PATH and run this again.");
		return 1;
	}
	if (dir && !isOnPath(target)) out(`note: ${target} is not on your PATH, so the command will not be found there yet`);
	const file = path.join(target, launcherFileName(platform));
	if (node === undefined) {
		out(`could not write ${file}: ${why}`);
		return 1;
	}
	const existing = launcherState(entryDir, node, agentDir, target, platform);
	if (existing.state === "foreign" || existing.state === "other") {
		out(leftAloneMessage(existing.file, existing.state));
		return 1;
	}
	try {
		fs.mkdirSync(target, { recursive: true });
		writeLauncherPieces(launcherPieces(entryDir, node, agentDir, target, platform), platform);
	} catch (err: any) {
		out(`could not write ${file}: ${errorText(err)}`);
		return 1;
	}
	// Whatever a session start was told once, this is the answer now: a launcher exists because
	// someone asked for it, so the offer is live again if the file ever goes.
	clearUiPref(defaultLoopsDir(piAgentDir()), "launcher");
	clearUiPref(defaultLoopsDir(piAgentDir()), "launcherFailedIn");
	out(`wrote ${file}`);
	out(`  it runs ${path.join(entryDir, "cli-entry.mjs")}`);
	out("  `pi-loops` now starts a session; `pi-loops --tui` opens the terminal one instead");
	return 0;
}

/**
 * The first lines of every launcher this project has written, and the only things that say a
 * `pi-loops` on someone's PATH is ours. In that position and nowhere else: a script that quotes
 * the marker further down is somebody's own, and uninstall-launcher deletes what this calls ours.
 */
const LAUNCHER_HEADER = "#!/bin/sh\n# pi-loops launcher, written by `pi-loops install-launcher`.\n";

/**
 * The Windows marker. cmd and PowerShell run no file without an extension they know (#418), so on
 * Windows the launcher is `pi-loops.cmd`, and its first lines mark it as ours the way these do.
 */
const LAUNCHER_CMD_LINES = ["@echo off", "@rem pi-loops launcher, written by `pi-loops install-launcher`."];
const LAUNCHER_HEADER_CMD = `${LAUNCHER_CMD_LINES.join("\r\n")}\r\n`;

/** The launcher file name: a Windows shell runs `.cmd`, and runs no file without an extension. */
export function launcherFileName(platform: NodeJS.Platform): string {
	return platform === "win32" ? "pi-loops.cmd" : "pi-loops";
}

/**
 * The launcher, as text. The one place the script is spelled: `installLauncher` writes this, and a
 * session start compares what is on disk against it, so the two cannot drift into scripts that
 * differ by a tab and call each other stale for ever.
 *
 * A launcher rather than a symlink: it names the node that is running now, which is the one known
 * to be new enough for this code. What it survives is this package being installed again by the
 * other route — `pi install npm:` over a `git:` copy moves it, and a launcher that knew only where
 * it used to be died in Node's `Cannot find module`. So the entry it recorded is the first place it
 * looks and not the only one, and the recorded node is a path it checks rather than trusts. On a
 * copy pi installed, that recorded entry *is* one of the two it falls back to, so the duplicate is
 * dropped rather than printed twice in a file people read. On Windows the same job is a
 * `pi-loops.cmd` batch script (#418); `launcherScriptCmd` spells it.
 */
export function launcherScript(entryDir: string, node: string, agentDir: string, platform: NodeJS.Platform = process.platform): string {
	return platform === "win32" ? launcherScriptCmd(entryDir, node, agentDir) : launcherScriptSh(entryDir, node, agentDir);
}

function launcherScriptSh(entryDir: string, node: string, agentDir: string): string {
	const entry = path.join(entryDir, "cli-entry.mjs");
	const candidates = [entry, ...piInstallEntries(agentDir).filter((e) => e !== entry)].map((e) => shellDoubleQuote(e)).join(" ");
	return [
		`${LAUNCHER_HEADER}node=${shellDoubleQuote(node)}`,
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

/**
 * A shell string in double quotes. `$` and a backtick are shell syntax there, however harmless they
 * are in JSON, and a backslash or quote closes or changes the string unless it is escaped itself.
 */
function shellDoubleQuote(value: string): string {
	return JSON.stringify(value).replace(/[$`]/g, "\\$&");
}

/**
 * The Windows script, as CRLF batch. No delayed expansion: an argument carrying `!` would lose it.
 * Labels and `goto` carry the exit code without a parenthesised block, which would expand
 * `%errorlevel%` before the command it reads has run. A path with a `%` in it is written as `%%`:
 * cmd reads `%...%` as a variable even inside quotes, and Windows allows `%` in a user name and in
 * a directory name.
 */
function launcherScriptCmd(entryDir: string, node: string, agentDir: string): string {
	const entry = path.join(entryDir, "cli-entry.mjs");
	const candidates = [entry, ...piInstallEntries(agentDir).filter((e) => e !== entry)];
	const lines = [...LAUNCHER_CMD_LINES, `set "PL_NODE=${batchPath(node)}"`, `if not exist "%PL_NODE%" set "PL_NODE=node"`];
	// Every check comes before every block: a label does not skip the line under it, so a check
	// sitting right above its own block would run the candidate whether it is there or not.
	candidates.forEach((candidate, at) => lines.push(`if exist "${batchPath(candidate)}" goto entry${at}`));
	lines.push("goto lost");
	candidates.forEach((candidate, at) => {
		lines.push(`:entry${at}`, `"%PL_NODE%" "${batchPath(candidate)}" %*`, "exit /b %errorlevel%");
	});
	lines.push(":lost", `echo ${batchText(LAUNCHER_LOST.replace(/—/g, "-"))} 1>&2`, "exit /b 1", "");
	return lines.join("\r\n");
}

/** A path in batch text: cmd reads `%...%` as a variable, so each `%` is written as `%%`. */
function batchPath(p: string): string {
	return p.replace(/%/g, "%%");
}

/** The reverse of `batchPath`, for reading a written launcher back. */
function unbatchPath(p: string): string {
	return p.replace(/%%/g, "%");
}

/** A batch `echo` reads `&`, `<`, `>`, `|` and `^` as syntax: each is written as `^` plus the character. */
function batchText(text: string): string {
	return text.replace(/([&<>|^])/g, "^$1");
}

/**
 * What a launcher for *this* copy is written from, so a caller needs to know none of the three. Its
 * node is the binary that runs this process, bun's too, which runs a script it is given. In a single
 * executable application that embeds node the binary runs only its own script, so the node is
 * `scriptNode`'s; when there is none that pi-loops trusts, there is no node, `why` says so, and no
 * launcher is written: one that looked node up on PATH as it runs could find the very file
 * `nodeOnPath` turned down.
 */
export function launcherSource(runtime: Runtime = thisRuntime()): { entryDir: string; node?: string; why?: string; agentDir: string } {
	const at = { entryDir: path.dirname(fileURLToPath(import.meta.url)), agentDir: piAgentDir() };
	if (runtime.notNode !== "a single executable application") return { ...at, node: runtime.execPath };
	try {
		return { ...at, node: scriptNode(runtime).node };
	} catch (err) {
		return { ...at, why: errorText(err) };
	}
}

/**
 * Whether pi installed this copy, by either route. The same two locations `upgradeSpec` reads — it
 * is asked through it so the two can never disagree — and the tag is a placeholder, only the
 * yes-or-no is used. A checkout is not an install: nobody ran `pi install`, so nobody is waiting
 * for a command that was never put on their PATH.
 */
export function installedByPi(): boolean {
	return upgradeSpec(packageRoot(), manifest().name ?? "", piAgentDir(), "v0.0.0") !== undefined;
}

export type LauncherState = "absent" | "current" | "stale" | "other" | "foreign";

/**
 * What is at `<target>/pi-loops`, as far as this copy is concerned: nothing at all (`absent`), a
 * launcher this project wrote that matches this node and this copy (`current`), one of ours that
 * this copy should rewrite (`stale`), one of ours that belongs to another copy still on disk
 * (`other`), or a file that does not open with our header — someone's own wrapper, which is not
 * ours to rewrite either (`foreign`).
 *
 * It takes the three things a launcher is written from rather than reading them, so the decision is
 * a function of its arguments and the session-start caller is a few lines.
 */
export function launcherState(entryDir: string, node: string, agentDir: string, target: string, platform: NodeJS.Platform = process.platform): { file: string; state: LauncherState } {
	const pieces = launcherPieces(entryDir, node, agentDir, target, platform);
	const states = pieces.map((piece) => launcherPieceState(piece, entryDir));
	const first = pieces[0];
	if (states.every((piece) => piece.state === "absent")) {
		// A pi-loops.exe or the like is a command of that name too: none of ours goes beside it.
		const command = platform === "win32" ? FOREIGN_COMMAND_EXTENSIONS.map((ext) => path.join(target, `pi-loops${ext}`)).find(pathIsFile) : undefined;
		return command ? { file: command, state: "foreign" } : { file: first.file, state: "absent" };
	}
	if (states.every((piece) => piece.state === "current")) return { file: first.file, state: "current" };
	// Somebody else's file, or another copy's, is never rewritten to complete the pair.
	const foreign = states.find((piece) => piece.state === "foreign");
	if (foreign) return { file: foreign.file, state: "foreign" };
	const other = states.find((piece) => piece.state === "other");
	if (other) return { file: other.file, state: "other" };
	// The file to read the reason from: a missing half of a pair has no text to read.
	return { file: (states.find((piece) => piece.state === "stale") ?? first).file, state: "stale" };
}

interface LauncherPiece {
	file: string;
	text: string;
	header: string;
}

/** Every file a launcher is on this platform: the batch file and its sh companion on Windows. */
function launcherPieces(entryDir: string, node: string, agentDir: string, target: string, platform: NodeJS.Platform): LauncherPiece[] {
	const sh = { file: path.join(target, "pi-loops"), text: launcherScriptSh(entryDir, node, agentDir), header: LAUNCHER_HEADER };
	if (platform !== "win32") return [sh];
	return [{ file: path.join(target, "pi-loops.cmd"), text: launcherScriptCmd(entryDir, node, agentDir), header: LAUNCHER_HEADER_CMD }, sh];
}

function writeLauncherPieces(pieces: LauncherPiece[], platform: NodeJS.Platform): void {
	for (const piece of pieces) {
		fs.writeFileSync(piece.file, piece.text, { mode: 0o755 });
		if (platform !== "win32") fs.chmodSync(piece.file, 0o755);
	}
}

/** One launcher file's state, against the exact text this copy would write there. */
function launcherPieceState(piece: LauncherPiece, entryDir: string): { file: string; state: LauncherState } {
	let found: string;
	try {
		// A link, dangling or not, a directory or a file nobody can read: this project writes none
		// of these, so whatever is there is somebody's own, and absent means only that nothing is.
		if (!fs.lstatSync(piece.file).isFile()) return { file: piece.file, state: "foreign" };
		found = fs.readFileSync(piece.file, "utf8");
	} catch (err: any) {
		return { file: piece.file, state: err?.code === "ENOENT" ? "absent" : "foreign" };
	}
	if (!found.startsWith(piece.header)) return { file: piece.file, state: "foreign" };
	if (found === piece.text) return { file: piece.file, state: "current" };
	return { file: piece.file, state: oursToRewrite(found, entryDir) ? "stale" : "other" };
}

/**
 * What a session start does about the launcher: write one with no question, rewrite one of ours,
 * or nothing. pi's own installer links `pi` into a directory on PATH and says so, and one extra
 * keystroke after `pi install` is a cost the owner counts (#180), so a write asks nothing.
 *
 * A write needs all of these: a directory on PATH (`target`), nothing named `pi-loops` there, a
 * UI to say it in, a copy that `pi install` put there (a checkout is missing nothing), no earlier
 * `uninstall-launcher` (`declined`), and no failed write into this same directory (`failedIn`).
 * The last one is so that a directory nobody can write to is not tried, and warned about, in
 * every window; a PATH that names another directory is a new attempt.
 */
export function launcherAction(o: { target: string | undefined; state: LauncherState | undefined; hasUI: boolean; declined: boolean; failedIn: string | undefined; installedByPi: boolean }): "write" | "refresh" | "none" {
	if (!o.target) return "none";
	if (o.state === "stale") return "refresh";
	if (o.state !== "absent") return "none";
	if (!o.hasUI || o.declined || !o.installedByPi || o.failedIn === o.target) return "none";
	return "write";
}

/**
 * Whether a launcher of ours that no longer matches is this copy's to rewrite. Two cases, and only
 * these two: the entry it recorded is gone — the package moved, which is the reading that ends in
 * `Cannot find module` — or that entry is this copy's own, so the node or the shape of the script
 * changed under it. A launcher recording another copy that is still there belongs to that copy: an
 * install and a checkout both get opened, and two live copies each rewriting the file to point at
 * itself would trade it back and forth for ever, with a line about it every time.
 */
function oursToRewrite(script: string, entryDir: string): boolean {
	const recorded = launcherRecords(script).entries[0];
	// One of ours recording nothing this can read is nobody else's either, so it is ours to fix.
	if (recorded === undefined) return true;
	return recorded === path.join(entryDir, "cli-entry.mjs") || !fs.existsSync(recorded);
}

/** A directory an automatic launcher may go into: one that exists, with no other pi-loops command in it. */
function launcherDirOpen(target: string, platform: NodeJS.Platform): boolean {
	try {
		// A directory already on your PATH, as the docs promise: PATH can name ~/.local/bin before
		// anything has made it, and making it is for an install-launcher somebody asked for.
		if (!fs.statSync(target).isDirectory()) return false;
	} catch {
		// Not there, or not reachable: either way there is no directory on PATH to write into.
		return false;
	}
	// The write itself keeps the promise too: never beside somebody's pi-loops.exe or the like.
	return platform !== "win32" || !FOREIGN_COMMAND_EXTENSIONS.some((ext) => pathIsFile(path.join(target, `pi-loops${ext}`)));
}

/**
 * The write a session start makes: the launcher's file or files in a directory that is already
 * there, each created exclusively, so a path that is already there in any form, a dangling link
 * included, fails the create and is left as it is. It is quietly nothing, because the same file
 * appearing between the check and the write is somebody else's.
 */
export function addLauncher(entryDir: string, node: string, agentDir: string, target: string, platform: NodeJS.Platform = process.platform): { kind: "added"; file: string } | { kind: "none" } | { kind: "failed"; message: string } {
	const pieces = launcherPieces(entryDir, node, agentDir, target, platform);
	if (!launcherDirOpen(target, platform)) return { kind: "none" };
	const written: string[] = [];
	let writing = pieces[0].file;
	try {
		for (const piece of pieces) {
			writing = piece.file;
			if (pathOccupied(piece.file)) {
				// Windows follows a dangling link at open(wx) where POSIX answers EEXIST. Looking first
				// keeps a link somewhere else from becoming the launcher there.
				const err = new Error(`EEXIST: file already exists, open '${piece.file}'`) as NodeJS.ErrnoException;
				err.code = "EEXIST";
				throw err;
			}
			let fd: number | undefined;
			try {
				fd = fs.openSync(piece.file, "wx", 0o755);
				written.push(piece.file);
				fs.writeSync(fd, piece.text);
				if (platform !== "win32") fs.fchmodSync(fd, 0o755);
				fs.closeSync(fd);
				fd = undefined;
			} finally {
				if (fd !== undefined) fs.closeSync(fd);
			}
		}
	} catch (err: any) {
		// Each file is ours, made a moment ago: a half-written pair would read as somebody else's
		// from then on and never be written again, so it goes.
		for (const file of written) fs.rmSync(file, { force: true });
		if (err?.code === "EEXIST") return { kind: "none" };
		return { kind: "failed", message: `could not write ${writing}: ${errorText(err)}` };
	}
	return { kind: "added", file: pieces[0].file };
}

/** A real file at `file`, following a link: what a command scan can mean, unlike a directory. */
function pathIsFile(file: string): boolean {
	try {
		return fs.statSync(file).isFile();
	} catch {
		return false;
	}
}

/** Anything already at `file`, including a dangling link or a path that cannot be interrogated. */
function pathOccupied(file: string): boolean {
	try {
		fs.lstatSync(file);
		return true;
	} catch (err: any) {
		return err?.code !== "ENOENT";
	}
}

/** The file, or undefined when there is nothing there to read — which is the same news. */
function readLauncher(file: string): string | undefined {
	try {
		return fs.readFileSync(file, "utf8");
	} catch {
		// Missing, a directory, unreadable: in all three there is no launcher of ours here.
		return undefined;
	}
}

/**
 * Keep a launcher of ours current, and say what changed. Undefined when there is nothing to do —
 * no launcher, somebody else's, another copy's, or already this one — so this is safe to call on
 * every start.
 *
 * It writes only the files of a launcher that is already ours. On Windows a missing companion can
 * appear there, because it is half of that launcher; nothing wholly new appears anywhere from a
 * start nobody answered a question at.
 */
export function refreshLauncher(entryDir: string, node: string, agentDir: string, target: string, platform: NodeJS.Platform = process.platform): { message: string; ok: boolean } | undefined {
	const { file, state } = launcherState(entryDir, node, agentDir, target, platform);
	if (state !== "stale") return undefined;
	const why = staleReason(readLauncher(file) ?? "", entryDir, node);
	try {
		writeLauncherPieces(launcherPieces(entryDir, node, agentDir, target, platform), platform);
	} catch (err: any) {
		return { ok: false, message: `could not refresh the \`pi-loops\` launcher at ${file}: ${errorText(err)}` };
	}
	return { ok: true, message: `refreshed the \`pi-loops\` launcher at ${file}: ${why}` };
}

/**
 * One quoted token in a launcher: JSON, with this version's extra escapes for `$` and a backtick
 * undone. Try the JSON first: an older launcher has no extra escapes, and stripping a `\` there
 * can take a Windows path separator with it.
 */
function shellUnquote(token: string): string {
	try {
		return JSON.parse(token) as string;
	} catch {
		return JSON.parse(token.replace(/\\([$`])/g, "$1")) as string;
	}
}

/** The node and the entries a launcher records, from this script or from the one 0.22.0 wrote. */
function launcherRecords(script: string): { node?: string; entries: string[] } {
	const text = script.replace(/\r\n/g, "\n");
	// A Windows script (#418): `set "PL_NODE=..."`, and one `if exist "..." goto entryN` line per entry.
	if (text.startsWith("@echo off")) {
		const node = /^set "PL_NODE=(.*)"$/m.exec(text)?.[1];
		const entries = [...text.matchAll(/^if exist "(.*)" goto entry\d+$/gm)].map((m) => unbatchPath(m[1]));
		return { node: node === undefined ? undefined : unbatchPath(node), entries };
	}
	const quoted = (s: string): string[] => (s.match(/"(?:[^"\\]|\\.)*"/g) ?? []).map((q) => shellUnquote(q));
	const node = /^node=("(?:[^"\\]|\\.)*")$/m.exec(text)?.[1];
	const list = /^for entry in (.*); do$/m.exec(text)?.[1];
	if (node !== undefined && list !== undefined) return { node: shellUnquote(node), entries: quoted(list) };
	// Older launchers are one `exec <node> <entry> "$@"` line and nothing else.
	const exec = quoted(/^exec (.*)$/m.exec(text)?.[1] ?? "");
	return { node: exec[0], entries: exec[1] ? [exec[1]] : [] };
}

/** Why a launcher of ours no longer matches — the half-sentence a person gets told. */
function staleReason(old: string, entryDir: string, node: string): string {
	const rec = launcherRecords(old);
	if (rec.node === undefined && !rec.entries.length) return "this version of pi-loops writes it differently";
	if (rec.entries[0] !== path.join(entryDir, "cli-entry.mjs")) return "the package moved";
	if (rec.node !== node) return "the node it runs changed";
	return "this version of pi-loops writes it differently";
}

/** The line `launch` prints and the code it exits with before pi is even resolved, or undefined to go on. */
function launchEarlyExit(has: (name: string) => boolean, ours: string[], pi: string[], misplaced: string[]): { line: string; code: number } | undefined {
	if (has("help")) return { line: CLI_USAGE, code: 0 };
	if (misplaced.length) return { line: `pi-loops: ${misplaced[0]} goes to pi, so it belongs after --: ${["pi-loops", ...ours, "--", ...misplaced, ...pi].join(" ")}`, code: 2 };
	return undefined;
}

/** What a page open first refuses, or the target it opens. The api-key refusal comes before anything
 * starts: the page would refuse it after pi-loops was up. */
function pageOpenPreflight(ours: string[], withDefaults: string[], cwd: string): { refusal: { lines: string[]; code: number } } | { target: Exclude<ReturnType<typeof pageTarget>, { error: string }> } {
	const refused = pageFlagRefusal(ours);
	if (refused) return { refusal: { lines: refused, code: 2 } };
	if (withDefaults.some((a) => a === "--resume" || a === "-r" || a.startsWith("--resume="))) return { refusal: { lines: ["pi-loops: --resume is pi's picker, which the page has as /resume; pi-loops --session <id> opens one by id"], code: 2 } };
	const target = pageTarget(withDefaults, cwd);
	if ("error" in target) return { refusal: { lines: [`pi-loops: ${target.error}`], code: 1 } };
	if (target.piArgs.some((a) => a === "--api-key" || a.startsWith("--api-key="))) return { refusal: { lines: [`pi-loops: ${API_KEY_REFUSAL}`], code: 1 } };
	return { target };
}

/**
 * Start a session: the browser page, or pi itself. Both are complete pi sessions — the page's is a
 * `pi --mode rpc` that pi-loops runs in the background — so this is a choice of window, not of
 * product, and `--tui` is always there when the guess is wrong.
 */
async function launch(argv: string[], out: (line: string) => void, cwd = process.cwd(), opts: { key?: boolean } = {}): Promise<number> {
	const { ours, pi, misplaced } = splitLaunchArgs(argv[0] === "web" || argv[0] === "tui" ? argv.slice(1) : argv);
	const has = (name: string) => ours.some((a) => a === `--${name}` || a.startsWith(`--${name}=`));
	const early = launchEarlyExit(has, ours, pi, misplaced);
	if (early) {
		out(early.line);
		return early.code;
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
	// The extension in that terminal reads its directory from the environment, not from our flags.
	if (mode === "terminal") {
		const how = piInTerminal(process.env, piPackage);
		return runChild(how.command, [...how.args, ...withDefaults], has("loops-dir") ? { ...process.env, PI_LOOPS_DIR: dir } : undefined);
	}

	const preflight = pageOpenPreflight(ours, withDefaults, cwd);
	if ("refusal" in preflight) {
		for (const line of preflight.refusal.lines) out(line);
		return preflight.refusal.code;
	}
	const target = preflight.target;
	const tty = !!process.stdout.isTTY;
	const browser = !tty || has("no-open") ? "no" : isRemoteTty() ? "remote" : "yes";
	const key = tty || !!opts.key;
	const opened = await openPage(dir, { cwd, sessionId: target.sessionId, sessionFile: target.sessionFile, piArgs: target.piArgs }, { key, browser, host: pageLaunchHost(dir) }, out, () =>
		process.stderr.write("waiting for pi-loops to open the conversation…\n"),
	);
	return opened.code;
}

/** Whether `openPage` tries a browser: `remote` is a terminal over ssh, where it never does. */
export type PageBrowser = "yes" | "no" | "remote";

/** The host side of a page opening: pi-loops up, a stop by hand ended, or the failure line printed. */
async function ensurePageUp(
	dir: string,
	how: { host: EnsureHostOptions },
	out: (line: string) => void,
): Promise<{ ensured: { action: EnsureAction; pid?: number; up?: boolean; error?: string }; rec: HostServiceRecord } | undefined> {
	// Asking for the page is asking for pi-loops: a stop by hand ends here, or the process it starts
	// would find the mark and leave again. Every loop and rule resumes with it, which is said once
	// pi-loops is up; if it does not come up, the stop stays as it was.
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
		return undefined;
	}
	return { ensured, rec };
}

type PageOpenAnswer = Awaited<ReturnType<typeof askHost>>;

/** The `page-open` ask and its failure lines; the answer when it came and is ok. */
async function askPageOpen(
	dir: string,
	req: { cwd: string; sessionId?: string; sessionFile?: string; piArgs: string[] },
	how: { key: boolean; browser: PageBrowser },
	rec: HostServiceRecord,
	slowNote: () => void,
	out: (line: string) => void,
): Promise<NonNullable<PageOpenAnswer> & { ok: true } | undefined> {
	// Asked while the page may still be binding: pi starts beside the bind, and the answer brings the
	// address. Opening may also wait for an older pi in that conversation to stop, up to 15 s.
	const wantOpen = how.browser === "yes";
	const slow = setTimeout(slowNote, PAGE_OPEN_SLOW_MS);
	const res = await askHost(dir, { op: "page-open", ...req, ...(wantOpen ? { openFile: true } : {}), ...(how.key ? { copyKey: true } : {}) }, PAGE_OPEN_WAIT_MS).finally(() => clearTimeout(slow));
	if (!res) {
		out(`pi-loops (pid ${rec.pid}) is not answering; see ${path.join(dir, HOST_LOG)}`);
		return undefined;
	}
	if (!res.ok) {
		out(pageWaitingOf(dir) ?? `pi-loops: ${res.error}`);
		return undefined;
	}
	return res as NonNullable<PageOpenAnswer> & { ok: true };
}

/** The waiting line of a host still binding its page, when one is. */
function pageWaitingOf(dir: string): string | undefined {
	const r = readHostService(dir);
	return r && !r.url && r.pageWaiting ? pageWaitingLine(r.pageWaiting.reason, pageAddress(dir)) : undefined;
}

/** How the browser opening ended for an answered `page-open`. The browser opens on a file only this user can read, which holds the key: an argv is anyone's. */
async function browserOutcome(browser: PageBrowser, res: { openFile?: string }): Promise<OpenOutcome> {
	const openTarget = browser === "yes" && res.openFile ? openFileTarget(res.openFile, thisMachine()) : undefined;
	return browser === "remote" ? "remote" : browser === "no" ? "not-asked" : openTarget ? await openOutcome(openTarget, res.openFile!) : "failed";
}

/**
 * Open the page on a conversation and say so in `out`: start pi-loops in the background as `host`
 * says when it is not running, ask it for `page-open`, print the one-use link, then try the browser
 * and say what happened. `pi-loops`, `pi-loops open` and `/pi-loops web` all come here. `link` is
 * the printed address with its key, for a caller that also copies it.
 */
export async function openPage(
	dir: string,
	req: { cwd: string; sessionId?: string; sessionFile?: string; piArgs: string[] },
	how: { key: boolean; browser: PageBrowser; host: EnsureHostOptions },
	out: (line: string) => void,
	slowNote: () => void = () => {},
	onLink: (link: string) => void | Promise<void> = () => {},
): Promise<{ code: number; link?: string }> {
	const up = await ensurePageUp(dir, how, out);
	if (!up) return { code: 1 };
	const { ensured, rec } = up;
	const waiting = (r: HostServiceRecord | undefined) => (r && !r.url && r.pageWaiting ? pageWaitingLine(r.pageWaiting.reason, pageAddress(dir)) : undefined);
	const held = waiting(rec);
	if (held) {
		out(held);
		return { code: 1 };
	}
	const res = await askPageOpen(dir, req, how, rec, slowNote, out);
	if (!res) return { code: 1 };
	const link = pageLink({ url: res.url!, copyKey: res.copyKey, key: how.key });
	if (ensured.up && ensured.pid === rec.pid) out("started pi-loops in the background");
	out(`pi-loops: ${link}`);
	if (how.key) await onLink(link);
	const outcome = await browserOutcome(how.browser, res);
	for (const line of pageOutcomeLines({ outcome, key: how.key, ignoredArgs: res.ignoredArgs })) out(line);
	return { code: 0, ...(how.key ? { link } : {}) };
}

/**
 * What a page launch asks `ensureHost` for: a start with nothing to run, but not a start by name.
 * Under `[host] auto = false` the page and its conversations count as windows, and the process
 * leaves with the last of them.
 */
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

/** What `pi-loops` prints when opening the page ends a stop by hand. */
export const STOP_LIFTED_LINE = "pi-loops was stopped by hand; it runs again now (loops and rules resume)";
/** What starts pi-loops again after `pi-loops stop`. */
const STARTS_AGAIN = "pi-loops start, /pi-loops start or pi-loops opening the page";

/** How long `pi-loops` waits for pi-loops to take `page-open`. */
export const PAGE_WAIT_MS = 10_000;
/** `page-open` answers once a new conversation's pi has said its id: as long as the socket keeps it open, and a second for the answer. */
const PAGE_OPEN_WAIT_MS = CONTROL_TIMEOUT_MS["page-open"] + 1_000;
/** After this long, `pi-loops` says what it is waiting for. */
const PAGE_OPEN_SLOW_MS = 3_000;
/** How long `pi-loops start` waits for a start another window has under way. */
const START_WAIT_MS = 10_000;

/**
 * The record of a live pi-loops once its control socket takes connections, or undefined after `ms`
 * with no live record at all. The socket opens a moment after the record is written, before the
 * page binds; a record that already has the page's address, or why it has none, is past that. A
 * start another window has under way counts: it is waited for, not reported as a failure. A socket
 * still shut at the deadline is left for `page-open` to find not answering.
 */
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

/** Whether something listens on the socket: connected, then closed again without a word. */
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

/**
 * The address the page binds, as the port-held lines name it: the choice src/host.ts makes
 * (`pageBindPort`). A port chosen when it binds is not known here, and is not made up.
 */
export function pageAddress(dir: string): string {
	const config = loadConfig(dir);
	const port = pagePortOf(config, dir, piAgentDir());
	return port ? `${config.pageHost}:${port}` : `${config.pageHost} (on a free port; pi-loops status names it)`;
}

/** Why `pi-loops` opened nothing: the page's port is held. */
export function pageWaitingLine(reason: "older-page" | "other-program", where: string): string {
	return reason === "older-page"
		? `pi-loops: an older pi-loops page is still open on ${where}; quit it (Ctrl-C in its terminal) and this page takes its place within 30 seconds`
		: `pi-loops: ${where} is used by another program; set [page] port in config.toml, then pi-loops restart`;
}

/**
 * The flags 0.23 took for the page's address, refused with the config.toml lines that replace them:
 * the page outlives this command, so a flag on it would last only until the next restart.
 */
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

/**
 * Which conversation the page opens: `--continue` (`-c`) and `--session <id|prefix>` name one pi
 * already has, found the way `pi-loops export` finds it and taken out of pi's arguments; without
 * either, a new one in `cwd` with the arguments as they are.
 */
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

/** What the browser did, as `openPage` says it on the second line. */
export type OpenOutcome = "opened" | "unconfirmed" | "failed" | "remote" | "not-asked";

/**
 * What `/pi-loops web` asks `page-open` for: the conversation it is in once pi has saved it. Before
 * the first answer (a path with no file) and under `--no-session` (no path) the page has nothing to
 * show under that id, so it asks with no id, which opens a new conversation in the project.
 */
export function webPageRequest(here: { cwd: string; sessionId?: string; sessionFile?: string }): { cwd: string; sessionId?: string; sessionFile?: string; piArgs: string[] } {
	const saved = here.sessionId && here.sessionFile && fs.existsSync(here.sessionFile);
	return saved ? { cwd: here.cwd, sessionId: here.sessionId, sessionFile: here.sessionFile, piArgs: [] } : { cwd: here.cwd, piArgs: [] };
}

/**
 * The address `pi-loops` prints: on a terminal, with a one-use key that works for `COPY_KEY_MS`.
 * Never the token: scrollback, recordings and shared screens keep what is printed, and the token is
 * a shell for as long as pi-loops runs. `key` is false when stdout is not a terminal, since a
 * redirected stdout would keep the key, except for `pi-loops open`, which is asked for exactly that
 * link. No pairing code: one armed on every launch is one any local
 * process can burn; `pi-loops pair` arms one when somebody asks.
 */
export function pageLink(i: { url: string; copyKey?: string; key: boolean }): string {
	return i.key && i.copyKey ? `${i.url}?open=${i.copyKey}` : i.url;
}

/**
 * An opener's exit code does not say a page loaded: rundll32 exits 0 for a target it cannot open.
 * The background process removes the launch file when the browser spends its key, so the file
 * going away is the one sign that a browser got in.
 */
export async function keySpent(file: string, waitMs = OPEN_CONFIRM_MS, stopped: () => boolean = () => false): Promise<boolean> {
	const until = Date.now() + waitMs;
	while (Date.now() < until && !stopped()) {
		if (!fs.existsSync(file)) return true;
		await new Promise((r) => setTimeout(r, 100));
	}
	return !fs.existsSync(file);
}

/**
 * The opener and the key watch run side by side: a browser that spends the key is "opened" at once,
 * even while `xdg-open` is still running; an opener that fails before the key is spent is "failed".
 */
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

/** How long a launch waits for the browser to spend the key before it says it cannot tell. */
const OPEN_CONFIRM_MS = 8_000;

/** The first line of the page's outcome: what opened where, or what to open by hand. */
function openedLine(key: boolean, outcome: OpenOutcome, once: string): string {
	if (!key) return "  pi-loops open prints a link that signs a browser in";
	switch (outcome) {
		case "opened": return "  opened in your browser";
		case "remote": return "  open the link above in a browser on this machine";
		case "unconfirmed": return `  if no browser opened, open the link above (${once})`;
		case "failed": return `  could not open a browser here; open the link above (${once})`;
		default: return `  open the link above in a browser (${once})`;
	}
}

/** The lines after the link: what the browser did, and the pi arguments an open conversation did not take. */
export function pageOutcomeLines(i: { outcome: OpenOutcome; key: boolean; ignoredArgs?: string[] }): string[] {
	const once = `it works once, for ${COPY_KEY_MS / 60_000} minutes`;
	const lines = [openedLine(i.key, i.outcome, once)];
	if (i.ignoredArgs?.length) {
		const flags = i.ignoredArgs.filter((a) => a.startsWith("-"));
		const named = flags.length ? flags : i.ignoredArgs;
		lines.push(`  this conversation was already open; ${named.join(" ")} ${named.length === 1 ? "was" : "were"} not applied`);
	}
	return lines;
}

/**
 * Where the data lives for this run: the flag, then the environment, then the default — the default
 * being the extension's own (`loops` under pi's agent directory, which `PI_CODING_AGENT_DIR` moves),
 * so the window reads what the session behind it writes.
 */
export function loopsDir(ours: string[]): string {
	const at = ours.indexOf("--loops-dir");
	if (at !== -1 && ours[at + 1]) return ours[at + 1];
	const eq = ours.find((a) => a.startsWith("--loops-dir="));
	if (eq) return eq.slice("--loops-dir=".length);
	return defaultLoopsDir();
}

/**
 * The model you last chose, for the next session that has no opinion of its own.
 *
 * Not for a session that is being resumed — that one already has a model, and the one it was
 * having the conversation with is the right one — and not when you said which model on the command
 * line, because you just said. Everything else is a new session starting on pi's default, which is
 * how you ended up choosing the same model every morning.
 */
export function applyRememberedModel(piArgs: string[], prefs: UiPrefs): string[] {
	const said = (name: string) => piArgs.some((a) => a === `--${name}` || a.startsWith(`--${name}=`));
	if (said("continue") || piArgs.includes("-c") || said("resume") || piArgs.includes("-r") || said("session") || said("session-id")) return piArgs;
	const out = [...piArgs];
	if (prefs.model && !said("model")) out.push("--model", prefs.model);
	if (prefs.thinking && !said("thinking")) out.push("--thinking", prefs.thinking);
	return out;
}

export type AbortTarget = { kind: "run"; runId: string } | { kind: "trace"; traceId: string } | { kind: "session"; sessionId: string } | { kind: "ambiguous"; matches: string[] };

/**
 * What `pi-loops abort <ref>` names. A run id (`run-…`) and anything that matches no session are
 * the socket's: a loop run, a rule check. A session id pi-loops knows (a lease or a queue), or a
 * unique prefix of one, names that conversation's turn. The ref is typed by hand and becomes a file
 * name, so one `sessionFileName` refuses is refused before any match.
 */
export function abortTarget(ref: string, sessions: readonly string[]): AbortTarget {
	if (ref.startsWith("run-")) return { kind: "run", runId: ref };
	sessionFileName(ref);
	if (sessions.includes(ref)) return { kind: "session", sessionId: ref };
	// A short trace id can be the start of a session id too: fewer characters name a trace, as before.
	if (ref.length < SESSION_PREFIX_MIN) return { kind: "trace", traceId: ref };
	const matches = [...new Set(sessions.filter((id) => id.startsWith(ref)))].sort();
	if (matches.length === 1) return { kind: "session", sessionId: matches[0] };
	if (matches.length > 1) return { kind: "ambiguous", matches };
	return { kind: "trace", traceId: ref };
}

/** How long `pi-loops abort` waits for the stop row to be read before it reports it as queued. */
export const STOP_WAIT_MS = 5000;
/** The shortest session prefix `pi-loops abort` resolves to a session; anything shorter is a trace id. */
export const SESSION_PREFIX_MIN = 8;

/**
 * The line `pi-loops abort` ends with for a stop row's audit state, and the exit code. `undefined`:
 * the row is still queued. `done` and `stale` are the two states a stop ends in; any other is named,
 * so a new one is never read as queued.
 */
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

/**
 * Stop a conversation's turn through a request row: written, rung to pi-loops in the background (a
 * window hears the file change itself), then waited for. The row leaves the file once its holder read
 * it, and the audit line says what it did; still in the file after STOP_WAIT_MS, it is queued.
 */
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

/**
 * `pi-loops start | stop | restart | status | abort`: the process that runs loops and rule checks
 * while no pi is open. It is pi-loops to the person using it; "host" is the code's word for it.
 */
async function serviceCommand(verb: string, args: string[], flags: Map<string, string | true>, loopsDir: string, out: (line: string) => void): Promise<number> {
	// Asking how a command works must not run it: `pi-loops stop --help` stopped every loop.
	if (flags.has("help") || args.includes("help")) return serviceHelp(verb, out);
	if (verb === "status" && flags.has("url")) return serviceStatusUrl(loopsDir, out);
	if (verb === "pair") return servicePair(loopsDir, out);
	if (verb === "start" && flags.has("foreground")) return runInForeground(loopsDir);
	if (verb === "start") return serviceStart(loopsDir, out);
	if (verb === "restart") return serviceRestart(loopsDir, out);
	if (verb === "status") return serviceStatus(loopsDir, out);
	if (verb === "abort") return serviceAbort(args, loopsDir, out);
	if (verb === "stop") return serviceStop(loopsDir, out);
	throw new Error(`unknown command ${JSON.stringify(verb)}: pi-loops start | stop | restart | status | abort <id>`);
}

/** How a service verb works, from the usage text. */
function serviceHelp(verb: string, out: (line: string) => void): number {
	const lines = CLI_USAGE.split("\n");
	const at = lines.findIndex((line) => line.startsWith(verb === "pair" ? "pi-loops pair" : "pi-loops start | stop"));
	for (const line of lines.slice(at, lines.indexOf("", at))) out(line);
	return 0;
}

/** `restart`: the old process stops first — a restart starts the new one only once it has gone. */
async function serviceRestart(loopsDir: string, out: (line: string) => void): Promise<number> {
	const old = liveHostService(loopsDir);
	if (old) out(RESTART_WAIT_LINE);
	if (old && !(await stopAndWait(loopsDir, old, () => undefined, { reason: "restart" }))) {
		out(`pi-loops (pid ${old.pid}) has not exited after ${LEAVE_WAIT_MS / 1000} s, and it is marked stopped: run pi-loops start once it has gone (see ${path.join(loopsDir, HOST_LOG)})`);
		return 1;
	}
	return serviceCommand("start", [], new Map(), loopsDir, out);
}

/** `sessions`: the sessions pi recorded, newest first, each with the automation it has. */
async function sessionsCommand(flags: Map<string, string | true>, agentDir: string, loopsDir: string, cwd: string, out: (line: string) => void): Promise<number> {
	const limit = sessionLimit(flags);
	// `pickSession` refuses an unknown id, and there was no way to discover one.
	const sessions = listSessions(path.join(agentDir, "sessions"));
	const here = flags.has("all") ? sessions : sessions.filter((s) => sameProject(s.cwd, cwd));
	if (!here.length) {
		out(flags.has("all") ? "no sessions recorded" : `no sessions recorded for ${cwd} (use --all)`);
		return 1;
	}
	// One line a person can tell sessions apart by: short id, when it started, the automation the
	// session has, what was first said in it. With --all the cwd sits after the id.
	const jobs = new JobStore(loopsDir).load();
	const rules = new TriggerStore(loopsDir).load();
	for (const s of here.slice(0, limit)) out(await sessionLine(s, flags.has("all"), jobs, rules));
	return 0;
}

/** A count, so anything that is not a whole number ≥ 1 would reach `slice` as NaN, a negative offset or a fraction, and change what is listed without ever saying so. */
function sessionLimit(flags: Map<string, string | true>): number {
	const limitFlag = flags.get("limit");
	if (limitFlag !== undefined && (typeof limitFlag !== "string" || !/^\d+$/.test(limitFlag) || Number(limitFlag) < 1))
		throw new UsageError(`--limit takes a whole number of sessions ≥ 1; got ${limitFlag === true ? "nothing" : JSON.stringify(limitFlag)}`);
	return limitFlag === undefined ? 20 : Number(limitFlag);
}

/** One line a person can tell sessions apart by: short id, when it started, the automation the session has, what was first said in it. With --all the cwd sits after the id. */
async function sessionLine(s: ListedSession, all: boolean, jobs: LoopJob[], rules: DynamicTriggerRule[]): Promise<string> {
	const badge = automationBadge(s.id, jobs, rules);
	const goal = await readWaitingGoal(s.file) ? "  [goal: waiting on you]" : "";
	// The header is pi's raw UTC; the file mtime and the header say the same instant, so both
	// read through the machine's clock: a UTC machine is the only one that saw the same
	// number either way, and the page and the status line beside this one are local.
	const started = s.startedAt !== undefined ? Date.parse(s.startedAt) : NaN;
	return `${s.id.slice(0, 16)}  ${all ? `${s.cwd}  ` : ""}${formatLocal(Number.isFinite(started) ? started : s.mtimeMs)}${badge ? `  [${badge}]` : ""}${goal}  ${s.title ? previewText(s.title) : ""}`.trimEnd();
}

/** `inspect`: what is in this archive, without writing anything. */
function inspectCommand(positional: string[], out: (line: string) => void): number {
	const file = positional[0];
	if (!file) throw new UsageError("inspect needs an archive path");
	const info = inspectArchive(path.resolve(file));
	out(`${plainLine(info.schema)}  exported ${plainLine(info.createdAt)}  from ${plainLine(info.sourceCwd)}`);
	// The counts come out of the same manifest and are only numbers if it says so.
	out(`entries=${plainLine(String(info.entryCount))} cron=${info.jobs.length} triggers=${info.rules.length} loop-state=${plainLine(String(info.loopStateCount))}`);
	for (const j of info.jobs) out(`  cron  ${j.enabled ? "enabled " : "disabled"} ${plainLine(j.schedule)}  ${plainLine(j.prompt)}${j.gate === undefined ? "" : `  gate: ${j.gate}`}`);
	for (const r of info.rules) out(`  rule  ${r.enabled ? "enabled " : "disabled"} when ${plainLine(r.condition)} -> ${plainLine(r.action)}${r.gate === undefined ? "" : `  gate: ${r.gate}`}`);
	return 0;
}

/** `export`: the picked session and the automation it created in its project, as one archive. */
function exportCommand(flags: Map<string, string | true>, str: (name: string) => string | undefined, agentDir: string, loopsDir: string, cwd: string, out: (line: string) => void): number {
	const sessions = listSessions(path.join(agentDir, "sessions"));
	const picked = pickSession(sessions, { id: str("session"), cwd });
	// The stores as pi-loops opens them: a directory 0.24.2 left is converted first.
	const stores = openStores(loopsDir);
	const jobStore = stores.jobs;
	// The archive carries what the picked session created in its project — the one rule
	// `/session-export` follows too, in `automationOf`.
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
	// The conversion above may have paused pi-loops: this can be the first command after an upgrade.
	sayHold(loopsDir, out);
	return 0;
}

/** `import`: an archive's session and automation into this project, with the same question the slash command asks. */
async function importCommand(positional: string[], str: (name: string) => string | undefined, loopsDir: string, cwd: string, out: (line: string) => void): Promise<number> {
	const file = positional[0];
	if (!file) throw new UsageError("import needs an archive path");
	const mode = parseActivateMode(str("activate-triggers"));
	// The stores as pi-loops opens them: a directory 0.24.2 left is converted first.
	const stores = openStores(loopsDir);
	const jobStore = stores.jobs;
	const triggerStore = stores.rules;
	// pi encodes a project as `--home-u-proj--` and `SessionManager.list()` reads only that one
	// directory, with no fallback — a hand-rolled name here would restore a session pi never sees.
	// Loaded here, not at the top: pi's SDK takes about a second, and only this verb needs it.
	const { SessionManager } = await import("@earendil-works/pi-coding-agent");
	const sessionDir = SessionManager.create(cwd).getSessionDir();
	const existingJobs = jobStore.load();
	const existingRules = triggerStore.load();
	const summary = importSession({ archivePath: path.resolve(file), sessionDir, targetCwd: cwd, activate: mode === "on", existingJobs, existingRules, existingJobIds: new Set(existingJobs.map((j) => j.id)), existingRuleIds: new Set(existingRules.map((r) => r.id)) });
	// With `on` the write below enables them: each gate is said before it, as the question says it on `ask`.
	const gates = importedGateLines(summary, { jobs: summary.jobs.filter((j) => j.enabled).map((j) => j.id), rules: summary.rules.filter((r) => r.enabled).map((r) => r.id) });
	if (gates.length) for (const line of [GATES_HEAD, ...gates]) out(line);
	// The writes and the rollback the slash command does, in `applyImport`.
	await applyImport(summary, jobStore, triggerStore, stores.clock);
	await importReport(summary, mode, jobStore, triggerStore, loopsDir, out);
	return 0;
}

/** What the import did, and the same question the slash command asks once after it. */
async function importReport(summary: ImportSummary, mode: ActivateMode, jobStore: JobStore, triggerStore: TriggerStore, loopsDir: string, out: (line: string) => void): Promise<void> {
	const skipped = (summary.skippedJobs ?? 0) + (summary.skippedRules ?? 0);
	// The id and the notes come out of the archive's own header, like everything `inspect` prints.
	out(`imported ${plainLine(summary.originalSessionId)} → ${summary.sessionId}`);
	out(`entries=${plainLine(String(summary.entryCount))} cron=${summary.jobs.length} triggers=${summary.rules.length} automation=${summary.automationEnabled ? "enabled" : "disabled"}${skipped ? ` skipped=${skipped} (already imported)` : ""}`);
	for (const note of summary.notes ?? []) out(`note: ${plainLine(note)}`);
	out(`session: ${summary.sessionPath}`);
	await importOfferEnable(summary, mode, jobStore, triggerStore, out);
	sayHold(loopsDir, out);
}

/** `ask` is the default: the same question the slash command asks, once, after the import. `askYesNo` already answers no with no terminal to ask at. */
async function importOfferEnable(summary: ImportSummary, mode: ActivateMode, jobStore: JobStore, triggerStore: TriggerStore, out: (line: string) => void): Promise<void> {
	const enabled = await offerToEnable(summary, jobStore, triggerStore, mode === "ask" ? (question, detail) => {
		if (process.stdin.isTTY) out(detail); // what the dialog shows above the question
		return askYesNo(question);
	} : undefined);
	if (enabled.jobs || enabled.rules) out(`enabled ${enabled.jobs} ${enabled.jobs === 1 ? "loop" : "loops"} and ${enabled.rules} ${enabled.rules === 1 ? "rule" : "rules"}`);
	else if (!summary.automationEnabled && (summary.jobs.length || summary.rules.length)) out("automation is disabled; enable it with /cron enable <id> or re-import with --activate-triggers=on");
}

/** `status --url`: the token is in the URL so the page can be opened with one click; it is printed only when asked. */
function serviceStatusUrl(loopsDir: string, out: (line: string) => void): number {
	const rec = liveHostService(loopsDir);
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

/** `pair`: a pairing code for another device, asked of the running host. */
async function servicePair(loopsDir: string, out: (line: string) => void): Promise<number> {
	const rec = liveHostService(loopsDir);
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

/** `start`: a person asking by name. The stop mark goes, and it starts even with nothing to run yet. The "started" mark is what keeps it, under `[host] auto = false`, after the last window: also when it is already running, started by a window. */
async function serviceStart(loopsDir: string, out: (line: string) => void): Promise<number> {
	writeUiPref(loopsDir, "host", "started");
	const running = liveHostService(loopsDir);
	if (running) {
		out("pi-loops is already running");
		// A start after an upgrade converts the directory and pauses: the person is told here, not only in status.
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
	let rec = liveHostService(loopsDir);
	// A window starting it at this moment is not a failure: that start is waited for.
	if (!rec && res.action.kind === "none" && res.action.why === "starting") {
		for (const deadline = Date.now() + START_WAIT_MS; !rec && Date.now() < deadline; rec = liveHostService(loopsDir)) await new Promise((r) => setTimeout(r, 100));
	}
	if (rec) {
		out("pi-loops is running");
		sayHold(loopsDir, out);
		return 0;
	}
	out(`pi-loops did not start: ${res.error ?? (res.action.kind === "none" ? res.action.reason : `see ${path.join(loopsDir, HOST_LOG)}`)}`);
	return 1;
}

/** Why nothing is running, when something keeps it from starting or a crash paused it. */
function serviceDownWhy(loopsDir: string): string | undefined {
	const spawns = readSpawnLog(loopsDir);
	const off = backgroundOff({ stopped: readUiPrefs(loopsDir).host === "stopped", envOff: hostEnv() === "off", auto: loadConfig(loopsDir).hostAuto });
	if (off === "stopped") return `${BACKGROUND_OFF_WHY.stopped}; pi-loops start, or pi-loops opening the page, starts it`;
	if (off === "env-off") return BACKGROUND_OFF_WHY["env-off"];
	if (off === "auto-off") return `${BACKGROUND_OFF_WHY["auto-off"]}; pi-loops start starts it`;
	if (crashPaused(spawns, Date.now())) return `${crashPauseText(spawns, "pi-loops start")} (last: ${spawns.lastError ?? "?"})`;
	if (spawns.notBefore && Date.now() < Date.parse(spawns.notBefore)) return `it could not start (${spawns.lastError ?? `see ${HOST_LOG}`}); retrying after ${formatLocal(Date.parse(spawns.notBefore))}`;
	return undefined;
}

/** What the files say when the host cannot answer: a live record to look at, or why nothing runs and what waits. */
function serviceStatusDown(loopsDir: string, out: (line: string) => void): number {
	// What waits for each conversation, from the files: a live host says it in its snapshot, and
	// a row waiting for a closed conversation is exactly what a person wants to see when it is down.
	const queues = () => requestLines(requestQueues(new RequestStore(loopsDir), new LeaseStore(loopsDir)), Date.now());
	// No answer is not the same as not running: one wedged on a hung MCP read still holds the
	// record. Fall back to it, so the person gets a pid and a log to look at.
	const rec = liveHostService(loopsDir);
	if (rec) {
		out(`pi-loops (pid ${rec.pid}) is not answering (started ${formatLocal(Date.parse(rec.startedAt))})`);
		out(`  log: ${path.join(loopsDir, HOST_LOG)}`);
		out("  stop it with: pi-loops stop");
		for (const l of queues()) out(l);
		return 1;
	}
	// Why, when something keeps it from starting: each of these pauses every loop and check.
	const spawns = readSpawnLog(loopsDir);
	const why = serviceDownWhy(loopsDir);
	// A crash within the hour, when nothing above explains it: with no window open, nobody else says it.
	const last = why ? undefined : recentCrashReason(spawns, Date.now());
	out(why ? `pi-loops is not running: ${why}` : `pi-loops is not running (a pi window starts it when there is work to run)${last ? ` (last: ${last})` : ""}`);
	for (const l of queues()) out(l);
	return 1;
}

/** `status`: how the host is, asked of it; what the files say when it cannot answer. */
async function serviceStatus(loopsDir: string, out: (line: string) => void): Promise<number> {
	// The upgrade's pause, before anything else (src/upgrade-hold.ts).
	sayHold(loopsDir, out);
	const res = await askHost(loopsDir, { op: "status" });
	if (!res) return serviceStatusDown(loopsDir, out);
	if (!res.ok) {
		// An error it answered with is about it, not about how this command was typed: no usage.
		out(`pi-loops is running but could not say how it is: ${res.error}`);
		out(`  log: ${path.join(loopsDir, HOST_LOG)}`);
		return 1;
	}
	out("pi-loops");
	for (const line of renderHostSnapshot(res.snapshot!)) out(line);
	return 0;
}

/** `abort`: a run, a trigger's trace or a conversation's turn, by id or unique prefix. */
async function serviceAbort(args: string[], loopsDir: string, out: (line: string) => void): Promise<number> {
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
	// No answer, but a turn in a conversation is on the leases: the row reaches it where the socket could not.
	return abortThroughLease(leases, target, ref, loopsDir, out);
}

/** The abort of a run the host cannot be asked about: the turn's lease, when one holds it. */
async function abortThroughLease(leases: LeaseStore, target: AbortTarget, ref: string, loopsDir: string, out: (line: string) => void): Promise<number> {
	const held = target.kind === "run" ? heldTurnFor(leases.list(), ref) : undefined;
	if (held?.kind === "ambiguous") {
		out(`${ref} is a prefix of ${held.matches.length} running turns; give more of the id:`);
		for (const id of held.matches) out(`  ${id}`);
		return 1;
	}
	if (!held) throw new Error("pi-loops is not running");
	return stopThroughRow(loopsDir, held.sessionId, { id: held.runId }, out);
}

/** `stop`: stopped by hand stays stopped — without the mark the next window's tick starts it again. */
async function serviceStop(loopsDir: string, out: (line: string) => void): Promise<number> {
	writeUiPref(loopsDir, "host", "stopped");
	const rec = liveHostService(loopsDir);
	if (!rec) {
		out(`pi-loops is not running; the stop is recorded, so nothing starts it until ${STARTS_AGAIN}`);
		return 0;
	}
	// How many conversations the page had open, asked before it goes: they close with it.
	const before = await askHost(loopsDir, { op: "status" });
	const open = before?.ok ? Number(before.snapshot?.pageOpen) || 0 : 0;
	// Waited on, so a process too wedged to run its SIGTERM handler is killed rather than left running.
	const stopped = await stopAndWait(loopsDir, rec, out, { reason: "stop", waitMs: 15_000 });
	if (open) out(`  the page and its ${openConversations(open)} closed with it; pi-loops start opens it again`);
	return stopped ? 0 : 1;
}

/**
 * Stop it and wait until that process has gone (its pid, and its start time against a reused pid);
 * false when it is still there after `waitMs`. A restart starts the new one only after this, and
 * waits `LEAVE_WAIT_MS`: the old process first lets a turn in the browser page finish.
 */
export async function stopAndWait(loopsDir: string, rec: HostServiceRecord, out: (line: string) => void, how: { reason: "stop" | "restart"; waitMs?: number }): Promise<boolean> {
	const waitMs = how.waitMs ?? LEAVE_WAIT_MS;
	await stopService(loopsDir, rec, out, how.reason);
	const deadline = Date.now() + waitMs;
	while (hostServiceAlive(rec) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
	if (!hostServiceAlive(rec)) return true;
	// Still there: a process whose event loop is blocked never runs its SIGTERM handler, and a person
	// asked for it to stop. As a window evicting a wedged one does.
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

/** Ask it to stop over its socket; one that does not answer gets SIGTERM, and its record is forgotten. */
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

/**
 * `pi-loops start --foreground`: run in this terminal until stopped, for a service manager the person
 * set up (a systemd user unit, a LaunchAgent). It exits 0 when stopped, so the manager does not
 * restart it, and 78 when it cannot run here at all; during a crash-pause it waits the pause out.
 * When the process it runs leaves for a newer copy on disk (`HANDOVER_EXIT`), it starts the same
 * command line again and goes on waiting; it exits with that status itself only when that process
 * had run for less than `FOREGROUND_MIN_MS`.
 */
function runInForeground(loopsDir: string): Promise<number> {
	// A start like any other, as `systemctl start` is: a stop by hand lasts until the next start.
	clearUiPref(loopsDir, "host");
	return new Promise((resolve) => {
		let child: ReturnType<typeof spawn>;
		// The signals go to the child that runs now.
		for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => child.kill(signal));
		/** `replaces`: the pid of the child that left for the copy on disk, which the new one says it took over from. */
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
				// A newer copy is installed and ready (src/handover.ts): the same command line now runs it, and
				// this command goes on waiting, so a service manager sees nothing.
				if (foregroundRestarts(code, Date.now() - began)) return run(pid);
				resolve(code ?? (signal ? 128 + (os.constants.signals[signal] ?? 0) : 1));
			});
		};
		run();
	});
}

/** The upgrade's pause, said while it holds; a pause that nothing holds any more ends first (src/upgrade-hold.ts holdSaid). */
function sayHold(loopsDir: string, out: (line: string) => void): void {
	const hold = holdSaid(loopsDir);
	if (hold) out(hold);
}

/** `pi-loops resume`: the end of the upgrade's pause now, which otherwise ends by itself (src/upgrade-hold.ts). Refused while an older pi-loops still runs here. */
export function resumeCommand(loopsDir: string, out: (line: string) => void): number {
	const result = resumeUpgrade(loopsDir);
	if (!result.resumed) {
		out(olderRunningLine(result.olderPids));
		return 1;
	}
	out(result.held ? "pi-loops resumed: loops, plain jobs and rules run again; a loop whose slots came due during the pause runs as a loop turned on again does" : "pi-loops is not paused");
	return 0;
}
