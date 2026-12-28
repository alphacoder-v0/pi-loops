import { test } from "node:test";
import { convertedAndOn, holdWithOlder, olderRunsIn } from "./v2-jobs.ts";
import assert from "node:assert/strict";
import { tmp } from "./tmp.ts";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Inbox } from "../src/inbox.ts";
import { reportedFor } from "../src/notes.ts";
import { readUiPrefs, writeUiPref } from "../src/ui-prefs.ts";
import { cliRoute } from "../src/cli-route.ts";
import { UsageError, shownError, abortTarget, addLauncher, applyRememberedModel, noTerminalRefusal, stopReport, configuredNpmSource, releaseLookup, readLatest, RELEASE_LOOKUP_TIMEOUT_MS, installLauncher, installLauncherWithConfirm, uninstallLauncher, launcherAction, launcherFileName, launcherScript, launcherSource, launcherState, launcherTarget, loopsDir, pageAddress, pageFlagRefusal, pageLaunchHost, pageLink, pageOutcomeLines, openOutcome, keySpent, pageTarget, parseCliArgs, webPageRequest, isNewerVersion, listSessions, newestReleaseTag, pickSession, refreshLauncher, resolveUiMode, runCli, slashDir, splitLaunchArgs, upgradeSpec } from "../src/cli.ts";
import { LeaseStore } from "../src/lease.ts";
import { RequestStore } from "../src/requests.ts";
import { type EngineSinks, type Executor, type ExecutorView, drain, plainJobRow } from "../src/engine.ts";
import { TriggerStore } from "../src/triggers.ts";
import { formatLocal, stamp } from "../src/schedule.ts";
import { JobStore } from "../src/store.ts";
import { API_KEY_REFUSAL, type HostChannelHandlers, type PageOpenRequest, serveHostChannel } from "../src/host-control-channel.ts";
import { CRASH_SAID_MS, decideEnsure, HOST_SERVICE_FILE, hostCommand, leavesWithWindows, nodeOnPath, openWindows, type HostServiceRecord, recentCrashReason, recordCrash, recordSpawn, RESTART_WAIT_LINE, WINDOWS_GRACE_MS } from "../src/host-control.ts";
import { PI_LOOPS_VERSION } from "../src/version.ts";
import { HOLD_ENDED, HOLD_FIRST, holdLine, holdUpgrade, upgradeHeld } from "../src/upgrade-hold.ts";
import { setTimeout as delay } from "node:timers/promises";

test("the CLI parses every flag form", () => {
	const a = parseCliArgs(["export", "--session", "abc", "--output=out.pisession", "--exclude-triggers"]);
	assert.equal(a.command, "export");
	assert.equal(a.flags.get("session"), "abc");
	assert.equal(a.flags.get("output"), "out.pisession");
	assert.equal(a.flags.get("exclude-triggers"), true);
	// A flag that takes no value does not eat the word after it.
	const j = parseCliArgs(["inbox", "claim", "--json", "inb-1", "--all", "--cwd", "/p"]);
	assert.deepEqual(j.positional, ["claim", "inb-1"]);
	assert.equal(j.flags.get("json"), true);
	assert.equal(j.flags.get("all"), true);
	assert.equal(j.flags.get("cwd"), "/p");
	const b = parseCliArgs(["import", "backup.pisession", "--activate-triggers=on"]);
	assert.deepEqual(b.positional, ["backup.pisession"]);
	assert.equal(b.flags.get("activate-triggers"), "on");
});

test("a session is picked by id, unique prefix, or newest-for-this-project", () => {
	const root = tmp("pi-loops-sessions-");
	const proj = path.join(root, "proj");
	fs.mkdirSync(proj);
	const write = (id: string, cwd: string, ageMs: number) => {
		const f = path.join(proj, `${id}.jsonl`);
		fs.writeFileSync(f, `${JSON.stringify({ type: "session", version: 3, id, cwd })}\n`);
		const t = new Date(Date.now() - ageMs);
		fs.utimesSync(f, t, t);
	};
	write("01a08416-0000-0000-0000-000000000001", "/work/api", 60_000);
	write("01a08416-0000-0000-0000-000000000002", "/work/api", 10_000);
	write("01a08416-0000-0000-0000-0000000000ff", "/work/web", 5_000);

	const sessions = listSessions(root);
	assert.equal(sessions.length, 3);
	assert.equal(pickSession(sessions, { cwd: "/work/api" }).id.endsWith("2"), true, "newest of that project");
	assert.equal(pickSession(sessions, { cwd: "/work/web" }).id.endsWith("ff"), true);
	assert.equal(pickSession(sessions, { id: "01a08416-0000-0000-0000-0000000000ff", cwd: "/work/api" }).cwd, "/work/web", "an explicit id wins over cwd");
	assert.equal(pickSession(sessions, { id: "01a08416-0000-0000-0000-0000000000f", cwd: "/x" }).cwd, "/work/web", "a unique prefix works");
	assert.throws(() => pickSession(sessions, { id: "01a08416", cwd: "/x" }), /ambiguous/);
	assert.throws(() => pickSession(sessions, { id: "nope", cwd: "/x" }), /no session with id/);
	// A parent directory's newer session does not win over this directory's own.
	const nested = [
		{ id: "parent-new", cwd: "/work", file: "/s/p", started: new Date(9e12) },
		{ id: "own-old", cwd: "/work/api/sub", file: "/s/o", started: new Date(1e12) },
	] as any;
	assert.equal(pickSession(nested, { cwd: "/work/api/sub" }).id, "own-old", "this directory's own session first");
	assert.equal(pickSession(nested, { cwd: "/work/api/other" }).id, "parent-new", "a parent's only when there is none here");
	const deeper = [
		{ id: "unrelated-parent-new", cwd: "/work", file: "/s/a", started: new Date(9e12) },
		{ id: "project-old", cwd: "/work/proj", file: "/s/b", started: new Date(1e12) },
	] as any;
	assert.equal(pickSession(deeper, { cwd: "/work/proj/sub" }).id, "project-old", "the nearest directory's, not the newest anywhere above");
	assert.throws(() => pickSession(sessions, { cwd: "/never/used" }), /no sessions recorded/);
	assert.deepEqual(listSessions(path.join(root, "missing")), []);
});

test("what bare `pi-loops` does, and what a typo does", () => {
	// Starting a session is the common case, so no arguments means start one — and so does anything
	// beginning with a flag, since `pi-loops --model x` should mean what `pi --model x` means.
	assert.equal(cliRoute([]), "launch");
	assert.equal(cliRoute(["--model", "anthropic/claude-opus-5"]), "launch");
	assert.equal(cliRoute(["--web"]), "launch");
	// A bare word never becomes an argument for pi: `pi-loops exprot` is a typo, and starting a
	// session instead of saying so hides it.
	assert.equal(cliRoute(["exprot"]), "subcommand");
	assert.equal(cliRoute(["export"]), "subcommand");
	assert.equal(cliRoute(["--help"]), "help", "help is help, not a session");
	assert.equal(cliRoute(["-h"]), "help", "-h is --help");
	assert.equal(cliRoute(["help"]), "help");
});

test("-h and --help anywhere before -- ask for a subcommand's usage and never run it", () => {
	assert.equal(cliRoute(["install-launcher", "--help"]), "help");
	assert.equal(cliRoute(["inbox", "claim", "inb-1", "-h"]), "help", "anywhere in the arguments");
	assert.equal(cliRoute(["upgrade", "--check", "--help"]), "help");
	assert.equal(cliRoute(["web", "-h"]), "help");
	assert.equal(cliRoute(["host", "stop", "--help"]), "help", "the 0.22.8 spelling too");
	assert.equal(cliRoute(["export", "--", "--help"]), "subcommand", "after -- it is pi's");
	assert.equal(cliRoute(["exprot", "--help"]), "subcommand", "a typo is still named as one");
	assert.equal(cliRoute(["--model", "x", "--help"]), "launch", "the launcher reads its own --help");
});

test("the usage and docs/cli.md name --loops-dir and the bare words web and tui, which the launcher reads", async () => {
	const usage: string[] = [];
	assert.equal(await runCli(["--help"], (l) => usage.push(l)), 0);
	const docs = fs.readFileSync(path.join(process.cwd(), "docs", "cli.md"), "utf8");
	for (const [name, text] of [["the usage", usage.join("\n")], ["docs/cli.md", docs]]) {
		assert.match(text, /--loops-dir <dir>/, `${name} documents --loops-dir`);
		assert.match(text, /pi-loops web\b/, `${name} documents pi-loops web`);
		assert.match(text, /pi-loops tui\b/, `${name} documents pi-loops tui`);
	}
	assert.equal(loopsDir(["--loops-dir", "/x"]), "/x", "and the launcher does read it");
});

test("the README's uninstall removes the launcher with uninstall-launcher, and a stop made before going back to 0.22.8 is remembered", () => {
	const readme = fs.readFileSync(path.join(process.cwd(), "README.md"), "utf8");
	const uninstall = readme.slice(readme.indexOf("### Uninstall"), readme.indexOf("## Commands"));
	assert.match(uninstall, /pi-loops uninstall-launcher[^]*pi remove/, "the launcher goes while the package is still there to run it");
	assert.match(uninstall, /--dir <dir>/, "and where it is when --dir chose the directory");
	assert.doesNotMatch(uninstall, /No command removes it|rm ~\/\.local\/bin\/pi-loops|command -v pi-loops/, "no file to delete by hand, and not whichever pi-loops is first on PATH");
	assert.match(uninstall, /ui\.json[^]*stays stopped until `pi-loops start`/, "the 0.22.8 stop outlives the round trip");
});

/** Every file under `dir`, with its size and modification time: what "wrote nothing" is checked against. */
function tree(dir: string): string[] {
	if (!fs.existsSync(dir)) return [];
	return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).map((e) => {
		const file = path.join(e.parentPath, e.name);
		const st = fs.lstatSync(file);
		return `${file} ${st.size} ${st.mtimeMs}`;
	}).sort();
}

test("every subcommand in docs/cli.md prints its usage for --help, exits 0 and writes nothing", async () => {
	// `install-launcher --help` wrote the launcher and `upgrade --help` ran the upgrade.
	const root = tmp("pi-loops-help-all-");
	const home = path.join(root, "home");
	const env = { HOME: home, PI_CODING_AGENT_DIR: path.join(home, ".pi", "agent"), PI_LOOPS_DIR: path.join(root, "loops"), PATH: `${path.join(home, ".local", "bin")}${path.delimiter}${process.env.PATH}`, PI_LOOPS_HOST: "off" };
	const work = path.join(root, "work");
	for (const dir of [home, work, path.join(home, ".local", "bin"), env.PI_LOOPS_DIR]) fs.mkdirSync(dir, { recursive: true });
	const subcommands = [
		"web", "tui", "upgrade", "install-launcher", "uninstall-launcher", "export", "import", "sessions", "inspect",
		"start", "stop", "restart", "status", "abort", "pair", "recipe", "inbox", "host", "automation",
	];
	const before = [...tree(root)];
	// Each subcommand through `runCli`, the one function the bin calls, in this process.
	const help = async (argv: string[]): Promise<{ code: number; stdout: string }> => {
		const saved = new Map(Object.keys(env).map((k) => [k, process.env[k]]));
		const cwd = process.cwd();
		Object.assign(process.env, env);
		process.chdir(work);
		try {
			const lines: string[] = [];
			const code = await runCli(argv, (l) => lines.push(l));
			return { code, stdout: lines.map((l) => `${l}\n`).join("") };
		} finally {
			process.chdir(cwd);
			for (const [k, v] of saved) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		}
	};
	const helpOf = new Map<string, string>();
	for (const sub of subcommands) {
		const r = await help([sub, ...(sub === "inbox" ? ["claim", "inb-1"] : []), "--help"]);
		assert.equal(r.code, 0, `${sub} --help`);
		assert.match(r.stdout, /^pi-loops /, `${sub} --help prints usage`);
		assert.deepEqual(tree(root), before, `${sub} --help wrote nothing`);
		helpOf.set(sub, r.stdout);
	}
	const short = await help(["install-launcher", "-h"]);
	assert.equal(short.code, 0);
	assert.equal(short.stdout, helpOf.get("install-launcher"), "-h after a subcommand is --help");
	// Through the bin: the two that once did the work, and the top-level usage in both spellings.
	const cli = path.join(process.cwd(), "src", "cli-entry.mjs");
	const spawnEnv = { ...process.env, ...env };
	for (const sub of ["install-launcher", "upgrade"]) {
		const r = spawnSync(process.execPath, [cli, sub, "--help"], { cwd: work, env: spawnEnv, encoding: "utf8", timeout: 30_000 });
		assert.equal(r.status, 0, `${sub} --help: ${r.stderr}`);
		assert.equal(r.stdout, helpOf.get(sub), `the bin prints what runCli prints for ${sub} --help`);
		assert.deepEqual(tree(root), before, `${sub} --help wrote nothing`);
	}
	const usage = spawnSync(process.execPath, [cli, "--help"], { cwd: work, env: spawnEnv, encoding: "utf8", timeout: 30_000 });
	const shortTop = spawnSync(process.execPath, [cli, "-h"], { cwd: work, env: spawnEnv, encoding: "utf8", timeout: 30_000 });
	assert.equal(usage.status, 0, usage.stderr);
	assert.match(usage.stdout, /^pi-loops /);
	assert.equal(shortTop.status, 0, shortTop.stderr);
	assert.equal(shortTop.stdout, usage.stdout, "pi-loops -h is pi-loops --help");
	assert.deepEqual(tree(root), before);
});

test("an error prints its message; only a mistyped command also prints that command's usage", () => {
	const root = tmp("pi-loops-errors-");
	const env = { ...process.env, HOME: root, PI_CODING_AGENT_DIR: path.join(root, "agent"), PI_LOOPS_DIR: path.join(root, "loops"), PI_LOOPS_HOST: "off" };
	const cli = path.join(process.cwd(), "src", "cli-entry.mjs");
	const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd: root, env, encoding: "utf8", timeout: 30_000 });
	const typo = run("import");
	assert.equal(typo.status, 2, "a usage mistake exits 2");
	assert.equal(typo.stderr, "pi-loops: import needs an archive path\n\npi-loops import <file> [--cwd <dir>] [--activate-triggers=off|ask|on]\n    Restore an archive into a project.\n", "the message, then that command's usage and no other");
	const bare = run("abort");
	assert.equal(bare.status, 2, "abort with no id is typed wrong, as every other missing argument");
	assert.match(bare.stderr, /^pi-loops: abort needs a run id, a trigger trace id or a session id\n\npi-loops .*abort/, "the message, then that command's usage");
	const missing = run("inspect", path.join(root, "nonexistent.pisession"));
	assert.equal(missing.status, 1, "a failure that is not a usage mistake exits 1");
	assert.match(missing.stderr, /^pi-loops: .*ENOENT.*\n$/, "one line, with no usage under it");
	const unknown = run("frob");
	assert.equal(unknown.status, 2);
	assert.doesNotMatch(unknown.stdout, /pi-loops export/, "an unknown command does not print the whole usage");
	assert.match(unknown.stdout, /^unknown command "frob"/);
	assert.match(unknown.stdout, /\npi-loops --help lists the commands\n$/);
	for (const name of ["constructor", "toString", "__proto__"]) {
		const inherited = run(name, "--x");
		assert.equal(inherited.status, 2, `${name} is an unknown command, not an object property`);
		assert.match(inherited.stdout, new RegExp(`^unknown command "${name}"`));
	}
});

test("a flag or a word a command does not read is refused, not ignored", async () => {
	const root = tmp("pi-loops-unread-");
	await withEnv({ PI_LOOPS_DIR: path.join(root, "loops"), PI_CODING_AGENT_DIR: path.join(root, "agent"), PI_LOOPS_HOST: "off" }, async () => {
		const refused = async (argv: string[], message: string) => {
			const lines: string[] = [];
			await assert.rejects(runCli(argv, (l) => lines.push(l)), (err: unknown) => err instanceof UsageError && err.message === message, argv.join(" "));
			assert.deepEqual(lines, [], `${argv.join(" ")} did nothing before refusing`);
		};
		await refused(["status", "--bogus"], "status does not take --bogus");
		await refused(["status", "--json"], "status does not take --json");
		const exportPath = path.join(root, "out.pisession");
		await refused(["export", exportPath], `export: unexpected argument ${JSON.stringify(exportPath)}`);
		await refused(["sessions", "--json"], "sessions does not take --json");
		await refused(["inspect", "a.pisession", "b.pisession"], 'inspect: unexpected argument "b.pisession"');
		await refused(["recipe", "show", "issue-loop", "extra"], 'recipe: unexpected argument "extra"');
		await refused(["upgrade", "--dir", "x"], "upgrade does not take --dir");
		await refused(["stop", "now"], 'stop: unexpected argument "now"');
		await refused(["pair", "--url"], "pair does not take --url");
		await refused(["abort", "run-1", "run-2"], 'abort: unexpected argument "run-2"');
		await refused(["host", "status", "--bogus"], "status does not take --bogus");
	});
	// What each command reads still gets through, the global --cwd included.
	const lines: string[] = [];
	await withEnv({ PI_LOOPS_DIR: path.join(root, "loops"), PI_CODING_AGENT_DIR: path.join(root, "agent"), PI_LOOPS_HOST: "off" }, async () => {
		assert.equal(await runCli(["recipe", "list", "--cwd", root], (l) => lines.push(l)), 0);
		assert.equal(await runCli(["inbox", "list", "--all", "--json", "--cwd", root], (l) => lines.push(l)), 0);
		assert.equal(await runCli(["status"], (l) => lines.push(l)), 1, "down is exit 1, not a refusal");
		assert.equal(await runCli(["stop", "help"], (l) => lines.push(l)), 0, "`stop help` still asks how stop works");
	});
});

test("a usage mistake is a UsageError, so the entry point knows to show the usage", async () => {
	const root = tmp("pi-loops-usage-");
	await withEnv({ PI_LOOPS_DIR: path.join(root, "loops"), PI_CODING_AGENT_DIR: path.join(root, "agent"), PI_LOOPS_HOST: "off" }, async () => {
		for (const argv of [["import"], ["inspect"], ["recipe", "show"], ["recipe", "frob"], ["sessions", "--limit", "0"], ["abort"], ["inbox", "frob"], ["inbox", "claim"], ["inbox", "dismiss"], ["inbox", "cancel"], ["inbox", "dismiss", "inb-1", "--reason"]])
			await assert.rejects(runCli([...argv, "--cwd", root], () => undefined), (err: unknown) => err instanceof UsageError, argv.join(" "));
		// An id is the person's typing: a control character in it (C0, C1 such as the 8-bit CSI, a bidi
		// override) is never sent to the terminal.
		for (const sub of ["claim", "dismiss", "cancel"]) {
			const lines: string[] = [];
			assert.equal(await runCli(["inbox", sub, "\u001b]0;pwn\u0007x\u009b31m\u202e", "--cwd", root], (l) => lines.push(l)), 1, sub);
			assert.ok(lines.length && lines.every((l) => !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e]/.test(l)), `${sub}: ${JSON.stringify(lines)}`);
		}
		// What the entry point prints for an error: the same screen, and the lines it has kept.
		assert.equal(shownError(new Error("abort: \"x\u009b31m\u202e\" is not a run id\nsee the log")), 'abort: "x31m" is not a run id\nsee the log');
		// With --json a program reads one object either way: the contract of docs/downstream.md, exit 1 and `error`.
		for (const argv of [["inbox", "frob"], ["inbox", "claim"], ["inbox", "dismiss", "inb-1", "--reason"]]) {
			const lines: string[] = [];
			assert.equal(await runCli([...argv, "--cwd", root, "--json"], (l) => lines.push(l)), 1, argv.join(" "));
			assert.ok(JSON.parse(lines.at(-1)!).error, argv.join(" "));
		}
	});
});

test("pi-loops inbox: list, claim and dismiss with no pi open, as JSON a program can read", async () => {
	const root = tmp("pi-loops-inbox-cli-");
	const project = path.join(root, "project");
	fs.mkdirSync(project);
	const loops = path.join(root, "loops");
	const inbox = new Inbox(loops);
	// The loop that filed them is named, so every line names it as `/inbox` and the page do.
	await new JobStore(loops).add({ id: "cron-1", name: "watch", schedule: { kind: "every", ms: 60_000 }, stateful: true, prompt: "p", cwd: project, enabled: true, catchUp: true, createdAt: stamp() });
	const news = await inbox.append({ source: "cron:watch", text: "a TODO went stale", run_id: "run-1", job_id: "cron-1", cwd: project });
	const decision = await inbox.append({ source: "cron:watch", text: "#4 brief posted · waits: your label", run_id: "run-1", job_id: "cron-1", cwd: project, kind: "checkpoint", verified: true });
	await inbox.append({ source: "cron:other", text: "in another project", run_id: "run-2", job_id: "cron-2", cwd: path.join(root, "other") });
	const lines: string[] = [];
	const out = (l: string) => lines.push(l);
	const last = () => JSON.parse(lines[lines.length - 1]);
	await withEnv({ PI_LOOPS_DIR: loops, PI_CODING_AGENT_DIR: path.join(root, "agent") }, async () => {
		assert.equal(await runCli(["inbox", "list", "--cwd", project, "--json"], out), 0);
		const listed = last().findings;
		assert.deepEqual(listed.map((f: any) => f.id), [decision.id, news.id], "this project's, checkpoints first");
		// The shape docs/downstream.md fixes: these names, in this order, never renamed.
		assert.deepEqual(Object.keys(listed[0]), ["id", "created_at", "status", "kind", "source", "run_id", "cwd", "text", "verified", "dismiss_reason"]);
		assert.deepEqual([listed[0].kind, listed[0].verified, listed[0].run_id], ["checkpoint", true, "run-1"]);
		assert.deepEqual([listed[1].kind, listed[1].verified, listed[1].dismiss_reason], ["news", null, null]);
		assert.equal(await runCli(["inbox", "list", "--cwd", project, "--all", "--json"], out), 0);
		assert.equal(last().findings.length, 3, "--all is the machine");
		// The plain text names a decision's clauses in the page's words, on the finding's one line.
		const before = lines.length;
		assert.equal(await runCli(["inbox", "list", "--cwd", project], out), 0);
		assert.deepEqual(lines.slice(before), [
			`${decision.id}  ⚑ ✓ #4 brief posted · waiting on: your label  (project, watch, ${formatLocal(Date.parse(decision.created_at))})`,
			`${news.id}  a TODO went stale  (project, watch, ${formatLocal(Date.parse(news.created_at))})`,
		], "one line per finding, the id first, as docs/cli.md says: a script reads the ids with awk; the loop by its label, the time in local time");
		// `--json` before the id: the id is still the id, and a prefix will do.
		// A plain claim hands the finding to the caller: the list's one line, prefixed with what was done.
		assert.equal(await runCli(["inbox", "claim", decision.id.slice(0, 12)], out), 0);
		assert.equal(lines[lines.length - 1], `${"claimed"} ${decision.id}  ⚑ ✓ #4 brief posted · waiting on: your label  (project, watch, ${formatLocal(Date.parse(decision.created_at))})`, "the caller sees the finding it acts on; once decided it leaves every list, so this line is the record");
		assert.equal(await runCli(["inbox", "claim", decision.id, "--json"], out), 1, "a finding is decided once");
		assert.match(last().error, /no new inbox entry/);
		// A number is a position on a screen there is none of here; a --reason without text is not a silent bare dismiss.
		assert.equal(inbox.listNew().length, 2, "there is a first entry a number could have resolved to");
		assert.equal(await runCli(["inbox", "claim", "1", "--json"], out), 1);
		assert.match(last().error, /not a number/);
		assert.equal(await runCli(["inbox", "dismiss", news.id, "--reason", "--json"], out), 1);
		assert.match(last().error, /--reason needs a text/);
		assert.equal(await runCli(["inbox", "dismiss", news.id, "--reason", "that file is generated"], out), 0);
		assert.equal(lines[lines.length - 1], `dismissed ${news.id}  a TODO went stale  (project, watch, ${formatLocal(Date.parse(news.created_at))})`, "a plain dismiss shows the finding too");
		assert.ok(reportedFor(inbox.list(), "cron-1", Date.now()).some((line) => line.includes('dismissed ("that file is generated"): a TODO went stale')), "the reason reaches the loop's next run under [reported], as /inbox dismiss does");
		assert.equal(await runCli(["inbox", "list", "--cwd", project], out), 0);
		assert.match(lines[lines.length - 1], /nothing new/);
		assert.equal(await runCli(["inbox", "wat", "--json"], out), 1);
		assert.match(last().error, /unknown inbox command/);
	});
});

test("[thread] pi-loops inbox --json shows re, the root of a reply's thread, after the ten fields, and only on a reply", async () => {
	const root = tmp("pi-loops-inbox-cli-");
	const loops = path.join(root, "loops");
	const inbox = new Inbox(loops);
	const question = await inbox.append({ source: "cron:watch", text: "Run `x`? (why) · waits: watch went on without it", run_id: "run-1", job_id: "cron-1", cwd: root, kind: "checkpoint" });
	const reply = await inbox.append({ source: "cron:watch", text: "Your yes to `x` could not be started (the loop was removed). The command was not run.", run_id: "run-1", job_id: "cron-1", cwd: root, re: question.id });
	const lines: string[] = [];
	await withEnv({ PI_LOOPS_DIR: loops, PI_CODING_AGENT_DIR: path.join(root, "agent") }, async () => {
		assert.equal(await runCli(["inbox", "list", "--all", "--json"], (l) => lines.push(l)), 0);
	});
	const findings = JSON.parse(lines[lines.length - 1]).findings;
	const shown = findings.find((f: any) => f.id === reply.id);
	assert.deepEqual(Object.keys(shown), ["id", "created_at", "status", "kind", "source", "run_id", "cwd", "text", "verified", "dismiss_reason", "re"]);
	assert.equal(shown.re, question.id);
	assert.equal("re" in findings.find((f: any) => f.id === question.id), false);
});

test("[reported] a finding filed 20 days ago and claimed from the command line today is under [reported]: the claim writes its time", async () => {
	const root = tmp("pi-loops-inbox-cli-reported-");
	const loops = path.join(root, "loops");
	const inbox = new Inbox(loops);
	const old = await inbox.append({ source: "cron:watch", text: "a TODO went stale", run_id: "run-1", job_id: "cron-1", cwd: root });
	const file = path.join(loops, "inbox.jsonl");
	const filed = stamp(Date.now() - 20 * 86_400_000);
	fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(old.created_at, filed));
	assert.equal(inbox.list()[0].created_at, filed);
	await withEnv({ PI_LOOPS_DIR: loops, PI_CODING_AGENT_DIR: path.join(root, "agent"), PI_LOOPS_HOST: "off" }, async () => {
		assert.equal(await runCli(["inbox", "claim", old.id], () => undefined), 0);
	});
	const lines = reportedFor(inbox.list(), "cron-1", Date.now());
	assert.equal(lines.length, 1, "listed, so the loop does not file it again");
	assert.match(lines[0], /claimed: a TODO went stale$/);
	assert.equal(lines[0].slice(2, 7), stamp().slice(5, 10), "dated by the claim, not the filing");
});

test("pi-loops inbox claim is a claim alone and runs nothing; on a question it says so; cancel takes back a yes that waits and refuses one too late", async () => {
	const root = tmp("pi-loops-inbox-cli-");
	const project = path.join(root, "project");
	fs.mkdirSync(project);
	const loops = path.join(root, "loops");
	const inbox = new Inbox(loops);
	await new JobStore(loops).add({ id: "cron-1", name: "nightly", schedule: { kind: "every", ms: 60_000 }, stateful: true, prompt: "p", cwd: project, enabled: true, catchUp: true, createdAt: stamp() });
	const base = { source: "cron:nightly", run_id: "run-1", job_id: "cron-1", cwd: project, lane: "@cron-1" as const };
	const news = await inbox.append({ ...base, text: "a TODO went stale" });
	const call = { tool: "bash", tool_call_id: "c1", command: "git push --force origin fix/login", input_sha256: "a".repeat(64), reason: "git push --force on main/master" };
	const asked = await inbox.append({ ...base, text: "Run `git push --force origin fix/login`? (git push --force on main/master) · waits: nightly went on without it · if not: it stays undone", kind: "checkpoint", ask: { kind: "call", id: `ask-${"b".repeat(32)}`, lane: "@cron-1", session_id: "sid-1", title: "nightly asks to run a command", call, created_at: stamp() } });
	const waiting = await inbox.append({ ...base, text: "the cache is cold" });
	const lines: string[] = [];
	const out = (l: string) => lines.push(l);
	const rows = () => new RequestStore(loops).list("@cron-1");
	await withEnv({ PI_LOOPS_DIR: loops, PI_CODING_AGENT_DIR: path.join(root, "agent"), PI_LOOPS_HOST: "off" }, async () => {
		assert.equal(await runCli(["inbox", "claim", news.id], out), 0);
		const claimed = inbox.list().find((e) => e.id === news.id)!;
		assert.deepEqual([claimed.status, claimed.answered_by, claimed.answer], ["claimed", "cli", undefined], "YC: a claim, and no answer");
		assert.deepEqual(rows(), [], "and no row: nothing runs from a shell");
		let before = lines.length;
		assert.equal(await runCli(["inbox", "claim", asked.id], out), 1, "a claim of a question is refused");
		assert.deepEqual(lines.slice(before), [`inbox entry ${asked.id} is a question from nightly, and a claim from a shell allows no command: answer it on the page or in pi with /inbox`]);
		const still = inbox.list().find((e) => e.id === asked.id)!;
		assert.deepEqual([still.status, still.answered_by], ["new", undefined], "the question stays open: a yes on the page or in pi can still run it");
		assert.deepEqual(rows(), []);
		assert.equal(await runCli(["inbox", "claim", asked.id, "--json"], out), 1);
		assert.match(JSON.parse(lines[lines.length - 1]).error, /is a question from nightly/);

		// A yes from pi waits in the loop's lane; the shell takes it back, and the question is open again.
		const pi = (await import("../src/answers.ts")).personAnswers({ inbox, requests: new RequestStore(loops), jobs: new JobStore(loops), audit: new TriggerStore(loops), sessionFile: () => undefined, self: () => ({ pid: process.pid, instance: "w", version: "0" }), now: Date.now, log: () => undefined });
		assert.equal((await pi.say(waiting.id, "yes", { by: "terminal", session: "s1" })).said, "Y1");
		assert.equal(rows().length, 1, "the row of the yes");
		before = lines.length;
		assert.equal(await runCli(["inbox", "cancel", waiting.id, "--json"], out), 0);
		const json = JSON.parse(lines[lines.length - 1]);
		assert.deepEqual(Object.keys(json), ["finding"]);
		assert.deepEqual([json.finding.id, json.finding.status], [waiting.id, "new"]);
		const reopened = inbox.list().find((e) => e.id === waiting.id)!;
		assert.deepEqual([reopened.status, reopened.answer], ["new", undefined], "the finding is open again, under its own id");
		assert.deepEqual(rows(), [], "the row left its lane");
		assert.equal(inbox.list().length, 3, "nothing is filed beside it");
		assert.equal(await runCli(["inbox", "cancel", waiting.id, "--json"], out), 1);
		assert.equal(JSON.parse(lines[lines.length - 1]).error, `inbox entry ${waiting.id} cannot be cancelled: it has no queued answer to cancel`);
		// One that started is stopped with Stop, not cancelled.
		const again = waiting.id;
		assert.equal((await pi.say(again, "yes", { by: "terminal", session: "s1" })).said, "Y1");
		const { answerStep } = await import("../src/ask.ts");
		await inbox.section((tx) => {
			const step = answerStep("E4", tx.find(again), { to: "started", run: { id: "ans-x", pid: 1, started_at: stamp() } }, { at: stamp(), lane: "@cron-1" });
			if ("refused" in step) throw new Error(step.refused);
			return void tx.write(step);
		});
		assert.equal(await runCli(["inbox", "cancel", again], out), 1);
		assert.equal(lines[lines.length - 1], `inbox entry ${again} cannot be cancelled: it has already started: stop it instead`);
	});
});

test("usage and exit codes for the subcommand path", async () => {
	const lines: string[] = [];
	assert.equal(await runCli(["help"], (l) => lines.push(l)), 0);
	assert.match(lines.join("\n"), /pi-loops export/);
	assert.match(lines.join("\n"), /pi-loops import/);
	assert.match(lines.join("\n"), /pi-loops \[--web \| --tui\]/, "the launcher is in the usage");
	// Saying which command, and which version: a subcommand is usually unknown because the copy you
	// have predates it, and a bare usage list is exactly the wrong answer to that.
	const unknown: string[] = [];
	assert.equal(await runCli(["wat"], (l) => unknown.push(l)), 2);
	assert.match(unknown.join("\n"), /unknown command "wat"/);
	assert.match(unknown.join("\n"), /pi-loops v\d+\.\d+\.\d+/);
	assert.match(unknown.join("\n"), /older than the command/);
	await assert.rejects(runCli(["import"], () => undefined), /needs an archive path/);
	await assert.rejects(runCli(["import", "x.pisession", "--activate-triggers=maybe"], () => undefined), /must be off, ask or on/);
});

test("an imported session lands where pi looks for it, not in a hand-rolled directory", async () => {
	const { SessionManager } = await import("@earendil-works/pi-coding-agent");
	const cwd = "/home/u/proj";
	// What pi's own resume path reads (session-manager.js `getDefaultSessionDirPath`). pi makes the
	// directory as it answers, so it is asked under an agent directory of the test's own.
	const piDir = await withEnv({ PI_CODING_AGENT_DIR: path.join(tmp("pi-loops-import-dir-"), "agent") }, () => SessionManager.create(cwd).getSessionDir());
	assert.match(path.basename(piDir), process.platform === "win32" ? /^--[A-Z]--home-u-proj--$/ : /^--home-u-proj--$/, "pi's encoding is --path--, not percent-encoded");
	assert.notEqual(path.basename(piDir), encodeURIComponent(cwd), "the two encodings genuinely differ");

	// The CLI must produce exactly that directory; anything else is invisible to `pi --resume`.
	const { exportSession } = await import("../src/archive.ts");
	const root = tmp("pi-loops-import-lands-");
	const project = path.join(root, "proj");
	fs.mkdirSync(project);
	const sessionFile = path.join(root, "s.jsonl");
	fs.writeFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: "01a08416-0000-0000-0000-0000000000aa", cwd: "/old" })}\n`);
	const archive = path.join(root, "a.pisession");
	exportSession({ sessionFile, cwd: "/old", jobs: [], clock: { v: 1, jobs: {} }, rules: [], states: {}, outputPath: archive, piVersion: "x", piLoopsVersion: "y" });
	const env = { PI_LOOPS_DIR: path.join(root, "loops"), PI_CODING_AGENT_DIR: path.join(root, "agent"), PI_LOOPS_HOST: "off" };
	await withEnv(env, async () => assert.equal(await runCli(["import", archive, "--cwd", project], () => undefined), 0));
	const where = await withEnv(env, () => SessionManager.create(project).getSessionDir());
	assert.equal(fs.readdirSync(where).filter((f) => f.endsWith(".jsonl")).length, 1, `the imported session is in ${where}, where pi lists the project's sessions`);
});

test("sessions and inspect answer the questions export and import assume", async () => {
	const { exportSession, defaultExportPath } = await import("../src/archive.ts");
	const { inspectArchive } = await import("../src/archive.ts");
	const dir = tmp("pi-loops-inspect-");
	const sessionFile = path.join(dir, "s.jsonl");
	fs.writeFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: "01a08416-0000-0000-0000-00000000000a", cwd: "/work/api" })}\n${JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: "hi" } })}\n`);
	const job: any = { id: "cron-" + "a".repeat(32), schedule: { kind: "cron", expr: "0 9 * * *" }, stateful: true, prompt: "watch the issues", cwd: "/work/api", enabled: true, catchUp: true, createdAt: "t", runCount: 0, skippedOverlap: 0 };
	const rule: any = { id: "dyn-" + "1".repeat(32), condition: "deploy finishes", action: "tell me", enabled: false, fireOnce: true, promoteToChat: true, createdAt: "t", cwd: "/work/api" };
	const out = defaultExportPath(dir, "01a08416");
	exportSession({ sessionFile, cwd: "/work/api", jobs: [job], clock: { v: 1, jobs: {} }, rules: [rule], states: {}, outputPath: out, piVersion: "x", piLoopsVersion: "y" });

	const info = inspectArchive(out);
	assert.match(info.schema, /pi-loops\.session_export/);
	assert.equal(info.sourceCwd, "/work/api");
	assert.equal(info.entryCount, 1);
	assert.deepEqual(info.jobs, [{ schedule: "0 9 * * *", prompt: "watch the issues", enabled: true }]);
	assert.deepEqual(info.rules, [{ condition: "deploy finishes", action: "tell me", enabled: false }]);
	// Inspecting writes nothing.
	assert.deepEqual(fs.readdirSync(dir).sort(), ["s.jsonl", path.basename(out)].sort());
});

test("inspect does not hand an archive's escape sequences to the terminal", async () => {
	const { exportSession, defaultExportPath } = await import("../src/archive.ts");
	const dir = tmp("pi-loops-inspect-esc-");
	const sessionFile = path.join(dir, "s.jsonl");
	fs.writeFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: "01a08416-0000-0000-0000-00000000000b", cwd: "/work/api" })}\n`);
	// `inspect` is the command you run before trusting a file someone sent you: an escape here could
	// clear the screen or repaint the lines above it, which is the listing you ran it for.
	const nasty = "innocent\u001b[2J\u001b[1;1Hcron  enabled  0 9 * * *  something else\r";
	const job: any = { id: "cron-" + "b".repeat(32), schedule: { kind: "cron", expr: "0 9 * * *" }, stateful: true, prompt: nasty, cwd: "/work/api", enabled: true, catchUp: true, createdAt: "t", runCount: 0, skippedOverlap: 0 };
	const out = defaultExportPath(dir, "01a08416");
	exportSession({ sessionFile, cwd: "/work/api", jobs: [job], clock: { v: 1, jobs: {} }, rules: [], states: {}, outputPath: out, piVersion: "x", piLoopsVersion: "y" });

	const lines: string[] = [];
	const code = await runCli(["inspect", out], (l) => void lines.push(l));
	assert.equal(code, 0);
	const printed = lines.join("\n");
	assert.ok(printed.includes("innocent"), "the text itself is still shown");
	assert.equal(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(printed), false, printed);
});

test("which front end `pi-loops` opens when you do not say", () => {
	const local = { interactiveTty: true, remoteTty: false };
	const ssh = { interactiveTty: true, remoteTty: true };
	const pipe = { interactiveTty: false, remoteTty: false };
	// A browser is the better window when one is reachable, and useless when it is not.
	assert.equal(resolveUiMode({ web: false, tui: false, ...local }), "web");
	assert.equal(resolveUiMode({ web: false, tui: false, ...ssh }), "terminal", "opening a browser on the far end helps nobody");
	assert.equal(resolveUiMode({ web: false, tui: false, ...pipe }), "terminal", "no terminal means no browser to open either");
	// Saying so always wins, including over the ssh rule — port forwarding is a thing.
	assert.equal(resolveUiMode({ web: true, tui: false, ...ssh }), "web");
	assert.equal(resolveUiMode({ web: false, tui: true, ...local }), "terminal");
	assert.equal(resolveUiMode({ web: true, tui: true, ...local }), "web", "--web wins a contradiction rather than erroring");
});

test("with no terminal and no --web, pi-loops says why and what to run instead, unless pi was asked for a mode that needs none", async () => {
	// Piped to `head`, it started pi, which had no terminal to draw in, and exited 1 with nothing said.
	const pipe = { web: false, tui: false, interactiveTty: false };
	const line = noTerminalRefusal({ ...pipe, piArgs: [] });
	assert.equal(line, "pi-loops: there is no terminal here to open pi in; run pi-loops --web to open the page, or pi-loops -- -p \"<prompt>\" for one answer");
	assert.equal(noTerminalRefusal({ ...pipe, piArgs: ["--model", "x"] }), line, "a model is not a mode");
	for (const args of [["-p", "hi"], ["--print", "hi"], ["--mode", "rpc"], ["--mode=json"], ["--help"], ["--version"], ["--list-models"]]) assert.equal(noTerminalRefusal({ ...pipe, piArgs: args }), undefined, args.join(" "));
	assert.equal(noTerminalRefusal({ ...pipe, tui: true, piArgs: [] }), undefined, "--tui is a person saying so");
	assert.equal(noTerminalRefusal({ ...pipe, web: true, piArgs: [] }), undefined, "--web opens the page");
	assert.equal(noTerminalRefusal({ web: false, tui: false, interactiveTty: true, piArgs: [] }), undefined, "a terminal opens the page");

	// The command itself: one line, exit 1, and no pi started. Tests run without a terminal.
	const dir = tmp("pi-loops-cli-");
	const marker = path.join(dir, "pi-started");
	const fakePi = path.join(dir, "pi");
	fs.writeFileSync(fakePi, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n`, { mode: 0o755 });
	const said: string[] = [];
	assert.equal(await withEnv({ PI_BIN: fakePi, PI_LOOPS_DIR: path.join(dir, "loops") }, () => runCli([], (l) => said.push(l))), 1);
	assert.deepEqual(said, [line]);
	assert.equal(fs.existsSync(marker), false, "pi was not started");
});

test("flags this command does not recognise belong to pi", () => {
	// The point of the launcher is that you can type what you would have typed after `pi`.
	assert.deepEqual(splitLaunchArgs(["--model", "anthropic/claude-opus-5"]), { ours: [], pi: ["--model", "anthropic/claude-opus-5"], misplaced: [] });
	assert.deepEqual(splitLaunchArgs(["--web", "--port", "4200", "--model", "x"]), { ours: ["--web", "--port", "4200"], pi: ["--model", "x"], misplaced: [] });
	// A flag pi-loops reads (or refuses) must not be handed to pi, which would refuse to start on it.
	assert.deepEqual(splitLaunchArgs(["--no-auth", "--continue"]), { ours: ["--no-auth"], pi: ["--continue"], misplaced: [] });
	// A flag with a value has to take its value with it, or the address lands in pi's argv.
	assert.deepEqual(splitLaunchArgs(["--host", "0.0.0.0", "--model", "x"]), { ours: ["--host", "0.0.0.0"], pi: ["--model", "x"], misplaced: [] });
	assert.deepEqual(splitLaunchArgs(["--tui", "-e", "."]), { ours: ["--tui"], pi: ["-e", "."], misplaced: [] });
	assert.deepEqual(splitLaunchArgs(["--port=4200", "--resume"]), { ours: ["--port=4200"], pi: ["--resume"], misplaced: [] });
	// An explicit `--` still separates, for anything ambiguous.
	assert.deepEqual(splitLaunchArgs(["--web", "--", "--tui"]), { ours: ["--web"], pi: ["--tui"], misplaced: [] });
	// Before `--`, a flag that is not ours used to be dropped without a word: it is named instead.
	assert.deepEqual(splitLaunchArgs(["--session", "abc", "--", "--model", "x"]), { ours: [], pi: ["--model", "x"], misplaced: ["--session", "abc"] });
	assert.deepEqual(splitLaunchArgs(["--web", "--loops-dir", "/l", "-c", "--"]), { ours: ["--web", "--loops-dir", "/l"], pi: [], misplaced: ["-c"] });
});

test("install-launcher writes a runnable launcher, and says when there is nowhere to put one", async () => {
	const dir = tmp("pi-loops-bin-");
	const lines: string[] = [];
	assert.equal(await runCli(["install-launcher", "--dir", dir], (l) => void lines.push(l)), 0);
	const file = path.join(dir, "pi-loops");
	assert.ok(fs.existsSync(file));
	if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o111, 0o111, "executable");
	const script = fs.readFileSync(file, "utf8");
	assert.match(script, /^#!\/bin\/sh/);
	// It names this node and this checkout, so moving either does not silently break it.
	assert.ok(script.includes(JSON.stringify(process.execPath)));
	assert.match(script, /cli-entry\.mjs/);
	assert.match(script, /"\$@"/, "arguments reach the command");
	assert.match(lines.join("\n"), new RegExp(`wrote ${dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
	// A directory that is not on PATH is written anyway, with a warning: the caller asked for it.
	assert.match(lines.join("\n"), /not on your PATH/);
});

/** Run `body` with some environment variables set or removed, and put them back however it ends. */
async function withEnv<T>(vars: Record<string, string | undefined>, body: () => T | Promise<T>): Promise<T> {
	const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
	const put = (values: Record<string, string | undefined>) => {
		for (const [k, v] of Object.entries(values)) {
			// Assigning undefined would store the string "undefined".
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	};
	put(vars);
	try {
		return await body();
	} finally {
		put(saved);
	}
}

test("/pi-loops install-launcher asks about the directory it will write, and --dir is that directory", async () => {
	// Found by following the README: `/pi-loops install-launcher --dir <dir>` ignored the flag, and the
	// question it asked first named ~/.local/bin whatever was about to happen. Answering yes to a
	// question about a directory you did not ask for replaced the launcher you already had there.
	const dir = tmp("pi-loops-bin-");
	const asked: string[] = [];
	const yes = async (title: string, body: string) => (asked.push(`${title}\n${body}`), true);
	const lines: string[] = [];
	assert.equal(await installLauncherWithConfirm(["--dir", dir], yes, (l) => void lines.push(l)), 0);
	assert.ok(fs.existsSync(path.join(dir, "pi-loops")), "written where --dir said");
	assert.equal(asked.length, 1);
	assert.ok(asked[0].includes(dir), `the question names ${dir}, got:\n${asked[0]}`);
	assert.equal(asked[0].includes(".local"), false, "and no other directory");
	// Not on PATH, so the promise that `pi-loops` works from anywhere would be false; it says so instead.
	assert.match(asked[0], /not on your PATH/);

	// The question is answered before the write, and the write goes where the question said even if
	// the working directory moves in between: a relative --dir is fixed when it is asked about.
	const base = tmp("pi-loops-cwd-");
	const elsewhere = tmp("pi-loops-cwd-");
	const startedIn = process.cwd();
	process.chdir(base);
	try {
		const moving = async () => (process.chdir(elsewhere), true);
		assert.equal(await installLauncherWithConfirm(["--dir", "rel-bin"], moving, () => {}), 0);
	} finally {
		process.chdir(startedIn);
	}
	assert.ok(fs.existsSync(path.join(base, "rel-bin", "pi-loops")), "written where it was asked about");
	assert.equal(fs.existsSync(path.join(elsewhere, "rel-bin")), false);

	// No shell stands between pi's command line and this, so `~` is expanded here or not at all — and
	// not at all meant a directory literally called `~` under wherever pi was started.
	await withEnv({ HOME: base, USERPROFILE: base }, async () => {
		let question = "";
		assert.equal(await installLauncherWithConfirm(["--dir", "~/tilde-bin"], async (_t, body) => ((question = body), true), () => {}), 0);
		assert.ok(fs.existsSync(path.join(base, "tilde-bin", "pi-loops")));
		assert.ok(question.includes(path.join(base, "tilde-bin")), question);
	});

	// No is no: nothing written, and the caller is told nothing was installed.
	const other = tmp("pi-loops-bin-");
	assert.equal(await installLauncherWithConfirm([`--dir=${other}`], async () => false, () => {}), undefined);
	assert.equal(fs.existsSync(path.join(other, "pi-loops")), false);

	// Somebody's own pi-loops there: the answer could only be a refusal, so nothing is asked and nothing changes.
	const mine = tmp("pi-loops-bin-");
	const wrapper = "#!/bin/sh\nexec /opt/mine \"$@\"\n";
	fs.writeFileSync(path.join(mine, "pi-loops"), wrapper);
	let askedMine = 0;
	const left: string[] = [];
	assert.equal(await installLauncherWithConfirm(["--dir", mine], async () => (askedMine++, true), (l) => void left.push(l)), 1);
	assert.equal(askedMine, 0, "no question whose yes is refused");
	assert.match(left.at(-1) ?? "", /^left .*pi-loops as it is: it is not a pi-loops launcher, so it is somebody's own$/);
	assert.equal(fs.readFileSync(path.join(mine, "pi-loops"), "utf8"), wrapper, "the command line refuses on every platform too");

	// Nowhere to put it: there is nothing to ask about, and the refusal explains itself.
	await withEnv({ PATH: "/nonexistent-bin" }, async () => {
		const refused: string[] = [];
		let questions = 0;
		const code = await installLauncherWithConfirm([], async () => (questions++, true), (l) => void refused.push(l));
		assert.equal(code, 1);
		assert.equal(questions, 0);
		assert.match(refused.join("\n"), /--dir/);
	});
});

test("uninstall-launcher removes only a launcher of ours, and no session start writes it again", async () => {
	const loops = tmp("pi-loops-ui-");
	await withEnv({ PI_LOOPS_DIR: loops }, async () => {
		const bin = tmp("pi-loops-bin-");
		const file = path.join(bin, launcherFileName(process.platform));
		assert.equal(await runCli(["install-launcher", "--dir", bin], () => {}), 0);
		const lines: string[] = [];
		assert.equal(await runCli(["uninstall-launcher", "--dir", bin], (l) => void lines.push(l)), 0);
		assert.equal(fs.existsSync(file), false, "ours is removed");
		assert.equal(fs.existsSync(path.join(bin, "pi-loops")), false, "the companion is removed with it");
		assert.match(lines.join("\n"), new RegExp(`removed ${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
		assert.equal(readUiPrefs(loops).launcher, "declined", "and remembered, so a session start does not write it back");
		assert.equal(launcherAction({ target: bin, state: "absent", hasUI: true, declined: readUiPrefs(loops).launcher === "declined", failedIn: undefined, installedByPi: true }), "none");

		// Nothing there is already the state asked for.
		assert.equal(await runCli(["uninstall-launcher", "--dir", bin], () => {}), 0);

		// install-launcher, asked for by hand, writes one again and forgets the no.
		assert.equal(await runCli(["install-launcher", "--dir", bin], () => {}), 0);
		assert.equal(readUiPrefs(loops).launcher, undefined);

		// Somebody's own wrapper is theirs: left byte for byte, and the line says whose it is.
		const theirs = '#!/bin/sh\nexec /opt/pi-loops "$@"\n';
		fs.writeFileSync(file, theirs, { mode: 0o755 });
		const foreign: string[] = [];
		assert.equal(await runCli(["uninstall-launcher", "--dir", bin], (l) => void foreign.push(l)), 1);
		assert.equal(fs.readFileSync(file, "utf8"), theirs);
		assert.match(foreign.join("\n"), /not a pi-loops launcher/);

		// One of ours that runs another copy still on disk is that copy's.
		const elsewhere = tmp("pi-loops-other-");
		fs.writeFileSync(path.join(elsewhere, "cli-entry.mjs"), "");
		const other = launcherScript(elsewhere, process.execPath, tmp("pi-loops-agent-"));
		fs.writeFileSync(file, other, { mode: 0o755 });
		const otherLines: string[] = [];
		assert.equal(await runCli(["uninstall-launcher", "--dir", bin], (l) => void otherLines.push(l)), 1);
		assert.equal(fs.readFileSync(file, "utf8"), other);
		assert.ok(otherLines.join("\n").includes(path.join(elsewhere, "cli-entry.mjs")), otherLines.join("\n"));
	});
	assert.equal(cliRoute(["uninstall-launcher", "--help"]), "help", "asking how it works removes nothing");
	await assert.rejects(runCli(["uninstall-launcher", "extra"], () => {}), UsageError);
	const usage: string[] = [];
	assert.equal(await runCli(["--help"], (l) => void usage.push(l)), 0);
	assert.match(usage.join("\n"), /pi-loops uninstall-launcher \[--dir <dir>\]/);
	assert.match(fs.readFileSync(path.join(process.cwd(), "docs", "cli.md"), "utf8"), /uninstall-launcher/);
});

test("on Windows the launcher is a .cmd batch script that cmd and PowerShell can run", () => {
	// #418: the sh script has no file name extension, and cmd and PowerShell run no file without one.
	const script = launcherScript("C:\\pkg\\pi-loops", "C:\\nodejs\\node.exe", "C:\\agent", "win32");
	const entry = path.join("C:\\pkg\\pi-loops", "cli-entry.mjs");
	assert.ok(script.startsWith("@echo off\r\n@rem pi-loops launcher, written by"), "the marker says it is ours");
	assert.ok(script.includes('set "PL_NODE=C:\\nodejs\\node.exe"'), "it names the node that is running now");
	assert.ok(script.includes(`if exist "${entry}" goto entry0`), "and the entry of this copy");
	assert.ok(script.includes(`"%PL_NODE%" "${entry}" %*`), "arguments reach the command");
	assert.ok(script.includes("exit /b %errorlevel%"), "the exit code reaches the shell");
	// No delayed expansion: an argument carrying "!" would lose it.
	assert.equal(script.includes("!"), false, "no delayed expansion anywhere");
	// The lost line cannot break the script: batch reads "<" and ">" as redirection, and the console
	// code page need not show an em dash.
	assert.ok(script.includes("^<the directory"), "escaped for batch");
	assert.equal(script.includes("—"), false);
	assert.match(script, /exit \/b 1\r\n$/);
	// The other platforms keep the sh script.
	assert.match(launcherScript("/pkg", "/node", "/agent", "linux"), /^#!\/bin\/sh/);
});

test("the launcher state, the write and the refresh follow the platform file name", () => {
	const target = tmp("pi-loops-wintarget-");
	const entryDir = tmp("pi-loops-winsrc-");
	const agentDir = tmp("pi-loops-winagent-");
	fs.writeFileSync(path.join(entryDir, "cli-entry.mjs"), "");
	const node = "C:\\nodejs\\node.exe";

	const absent = launcherState(entryDir, node, agentDir, target, "win32");
	assert.equal(absent.file, path.join(target, "pi-loops.cmd"));
	assert.equal(absent.state, "absent");

	const added = addLauncher(entryDir, node, agentDir, target, "win32");
	assert.equal(added.kind, "added");
	assert.equal(added.file, path.join(target, "pi-loops.cmd"));
	assert.ok(fs.existsSync(path.join(target, "pi-loops")), "the automatic write includes the companion Git Bash runs");
	assert.equal(launcherState(entryDir, node, agentDir, target, "win32").state, "current", "what was written is what this copy would write");

	// A copy from before the companion existed is half a launcher: it is stale, and the refresh adds it.
	fs.rmSync(path.join(target, "pi-loops"));
	assert.equal(launcherState(entryDir, node, agentDir, target, "win32").state, "stale");
	assert.equal(refreshLauncher(entryDir, node, agentDir, target, "win32")?.ok, true);
	assert.ok(fs.existsSync(path.join(target, "pi-loops")), "the missing companion is written again");

	// A node that changed makes it stale, and the refresh rewrites it with this copy's script.
	assert.equal(launcherState(entryDir, "C:\\other\\node.exe", agentDir, target, "win32").state, "stale");
	const refreshed = refreshLauncher(entryDir, "C:\\other\\node.exe", agentDir, target, "win32");
	assert.equal(refreshed?.ok, true);
	assert.equal(refreshed?.message.includes("the node it runs changed"), true);
	assert.ok(fs.readFileSync(path.join(target, "pi-loops"), "utf8").includes(JSON.stringify("C:\\other\\node.exe")), "the refresh reaches the companion too");
	assert.equal(launcherState(entryDir, "C:\\other\\node.exe", agentDir, target, "win32").state, "current");

	// One of ours that runs another copy still on disk is that copy's.
	const elsewhere = tmp("pi-loops-winother-");
	fs.writeFileSync(path.join(elsewhere, "cli-entry.mjs"), "");
	fs.writeFileSync(path.join(target, "pi-loops.cmd"), launcherScript(elsewhere, node, agentDir, "win32"));
	assert.equal(launcherState(entryDir, node, agentDir, target, "win32").state, "other");

	// Somebody's own batch file is theirs.
	fs.writeFileSync(path.join(target, "pi-loops.cmd"), "@echo off\r\nrem mine\r\n");
	assert.equal(launcherState(entryDir, node, agentDir, target, "win32").state, "foreign");

	// The same directory on another platform holds the sh name.
	assert.equal(launcherState(entryDir, node, agentDir, target, "linux").file, path.join(target, "pi-loops"));
});

test("an automatic Windows launcher write never overwrites the extensionless file", () => {
	const target = tmp("pi-loops-winrace-");
	const entryDir = tmp("pi-loops-winrace-src-");
	fs.writeFileSync(path.join(entryDir, "cli-entry.mjs"), "");
	const sh = path.join(target, "pi-loops");
	const theirs = '#!/bin/sh\nexec /opt/pi-loops "$@"\n';
	fs.writeFileSync(sh, theirs, { mode: 0o755 });
	const agentDir = tmp("pi-loops-winrace-agent-");

	assert.equal(launcherState(entryDir, "C:\\nodejs\\node.exe", agentDir, target, "win32").state, "foreign");
	assert.equal(addLauncher(entryDir, "C:\\nodejs\\node.exe", agentDir, target, "win32").kind, "none");
	assert.equal(fs.readFileSync(sh, "utf8"), theirs, "somebody's own file is byte for byte as it was");
	assert.equal(fs.existsSync(path.join(target, "pi-loops.cmd")), false, "and no half-written batch file is left");
});

test("a sh-only Windows launcher is completed, not overwritten as foreign", () => {
	const target = tmp("pi-loops-winold-");
	const entryDir = tmp("pi-loops-winold-src-");
	const agentDir = tmp("pi-loops-winold-agent-");
	fs.writeFileSync(path.join(entryDir, "cli-entry.mjs"), "");
	const node = "C:\\nodejs\\node.exe";
	fs.writeFileSync(path.join(target, "pi-loops"), launcherScript(entryDir, node, agentDir, "linux"), { mode: 0o755 });

	assert.equal(launcherState(entryDir, node, agentDir, target, "win32").state, "stale");
	assert.equal(refreshLauncher(entryDir, node, agentDir, target, "win32")?.ok, true);
	assert.ok(fs.existsSync(path.join(target, "pi-loops.cmd")), "the batch half is added");
	assert.equal(launcherState(entryDir, node, agentDir, target, "win32").state, "current");

	// The same half launcher from a package that has moved: the refresh names the file that is there and why.
	fs.rmSync(path.join(target, "pi-loops.cmd"));
	const gone = path.join(tmp("pi-loops-winold-gone-"), "src");
	fs.writeFileSync(path.join(target, "pi-loops"), launcherScript(gone, node, agentDir, "linux"), { mode: 0o755 });
	assert.deepEqual(launcherState(entryDir, node, agentDir, target, "win32"), { file: path.join(target, "pi-loops"), state: "stale" });
	assert.equal(refreshLauncher(entryDir, node, agentDir, target, "win32")?.message, `refreshed the \`pi-loops\` launcher at ${path.join(target, "pi-loops")}: the package moved`);
});

test("install-launcher writes the .cmd on Windows", async () => {
	const loops = tmp("pi-loops-winui-");
	const dir = tmp("pi-loops-winbin-");
	await withEnv({ PI_LOOPS_DIR: loops }, async () => {
		const lines: string[] = [];
		assert.equal(await installLauncher(dir, (l) => void lines.push(l), "win32"), 0);
		const file = path.join(dir, "pi-loops.cmd");
		assert.ok(fs.existsSync(file), "the Windows name");
		assert.match(fs.readFileSync(file, "utf8"), /^@echo off\r\n/);
		const sh = path.join(dir, "pi-loops");
		assert.ok(fs.existsSync(sh), "the companion Git Bash runs");
		assert.match(fs.readFileSync(sh, "utf8"), /^#!\/bin\/sh\n/);
		const ran = spawnSync("sh", [sh, "--help"], { encoding: "utf8" });
		assert.equal(ran.status, 0, ran.stderr);
		assert.match(ran.stdout, /pi-loops install-launcher/);
		assert.ok(lines.join("\n").includes(file));
	});
});

test("install-launcher leaves somebody else's Git Bash wrapper untouched on Windows", async () => {
	const dir = tmp("pi-loops-winforeign-");
	const sh = path.join(dir, "pi-loops");
	const theirs = '#!/bin/sh\nexec /opt/pi-loops "$@"\n';
	fs.writeFileSync(sh, theirs, { mode: 0o755 });
	const lines: string[] = [];

	assert.equal(await installLauncher(dir, (l) => void lines.push(l), "win32"), 1);
	assert.equal(fs.readFileSync(sh, "utf8"), theirs, "somebody's own file is byte for byte as it was");
	assert.equal(fs.existsSync(path.join(dir, "pi-loops.cmd")), false, "and no half-written batch file is left");
	assert.match(lines.join("\n"), /not a pi-loops launcher/);
});

test("an older sh launcher with a separator before a dollar sign still reads back", () => {
	const target = tmp("pi-loops-olddollar-");
	const entryDir = path.join(tmp("pi-loops-olddollarsrc-"), "src");
	const agentDir = tmp("pi-loops-olddollaragent-");
	const windowsNode = "C:\\old\\$HOME\\bin\\node.exe";
	const windowsEntry = "C:\\pkg\\$AGENT\\src\\cli-entry.mjs";
	const old = [
		"#!/bin/sh",
		"# pi-loops launcher, written by `pi-loops install-launcher`.",
		`node=${JSON.stringify(windowsNode)}`,
		'[ -x "$node" ] || node=$(command -v node) || node=node',
		`for entry in ${JSON.stringify(windowsEntry)}; do`,
		'\t[ -f "$entry" ] || continue',
		'\texec "$node" "$entry" "$@"',
		"done",
		"",
	].join("\n");
	fs.writeFileSync(path.join(target, "pi-loops"), old, { mode: 0o755 });

	assert.equal(launcherState(entryDir, process.execPath, agentDir, target, "linux").state, "stale", "the old quoting is still read as ours");
	assert.ok(refreshLauncher(entryDir, process.execPath, agentDir, target, "linux")?.ok, "and can be repaired");
});

test("a dollar sign in a launcher path stays literal in the sh launcher", () => {
	const target = tmp("pi-loops-dollartarget-");
	const entryDir = path.join(tmp("pi-loops-dollarsrc-"), "$HOME", "src");
	const agentDir = path.join(tmp("pi-loops-dollaragent-"), "$AGENT");
	fs.mkdirSync(entryDir, { recursive: true });
	const entry = path.join(entryDir, "cli-entry.mjs");
	fs.writeFileSync(entry, "console.log(process.argv[1]);\n");
	const file = path.join(target, "pi-loops");
	fs.writeFileSync(file, launcherScript(entryDir, process.execPath, agentDir, "linux"), { mode: 0o755 });
	if (process.platform !== "win32") fs.chmodSync(file, 0o755);

	const ran = spawnSync("sh", [file], { encoding: "utf8" });
	assert.equal(ran.status, 0, ran.stderr);
	assert.equal(ran.stdout.trim(), entry, "the literal $HOME directory is the one checked");

	assert.equal(launcherState(entryDir, process.execPath, agentDir, target, "linux").state, "current");
	const otherNode = path.join(target, "other-node");
	assert.match(refreshLauncher(entryDir, otherNode, agentDir, target, "linux")?.message ?? "", /the node it runs changed/, "and the records still read back");
});

test("a path with a percent sign is written as %% and read back whole", () => {
	// cmd reads %...% as a variable in batch text, even inside quotes, and Windows allows % in a
	// user name and in a directory name. A path with a % would be cut before `if exist` read it.
	const target = tmp("pi-loops-pcttarget-");
	const entryDir = path.join(tmp("pi-loops-pctsrc-"), "a%b");
	const agentDir = path.join(tmp("pi-loops-pctagent-"), "x%y");
	fs.mkdirSync(entryDir, { recursive: true });
	fs.writeFileSync(path.join(entryDir, "cli-entry.mjs"), "");
	const node = "C:\\Users\\a%b\\node.exe";

	const added = addLauncher(entryDir, node, agentDir, target, "win32");
	assert.equal(added.kind, "added");
	const script = fs.readFileSync(added.file, "utf8");
	assert.ok(script.includes(`set "PL_NODE=C:\\Users\\a%%b\\node.exe"`), "the node path is escaped");
	const entry = path.join(entryDir, "cli-entry.mjs").replace(/%/g, "%%");
	assert.ok(script.includes(`if exist "${entry}" goto entry0`), "and the entry path");
	assert.equal(launcherState(entryDir, node, agentDir, target, "win32").state, "current", "the launcher reads back as what this copy wrote");

	// This passes with or without the unescape: oursToRewrite also takes a recorded entry that is
	// not on disk for ours to fix. The next test is what the unescape is for.
	assert.equal(launcherState(entryDir, "C:\\other\\node.exe", agentDir, target, "win32").state, "stale");
});

test("a launcher another copy wrote under a path with % is left alone", () => {
	// Without the unescape, the recorded entry reads as the escaped path, which is not on disk,
	// and oursToRewrite takes it for a broken launcher of ours. The first copy would rewrite the
	// second copy's file, and the two would take it back and forth.
	const target = tmp("pi-loops-pctshare-");
	const first = path.join(tmp("pi-loops-pctfirst-"), "a%b");
	const second = path.join(tmp("pi-loops-pctsecond-"), "x%y");
	for (const dir of [first, second]) {
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "cli-entry.mjs"), "");
	}
	const node = "C:\\Users\\a%b\\node.exe";
	const agentDir = path.join(tmp("pi-loops-pctagent2-"), "q%r");

	assert.equal(addLauncher(second, node, agentDir, target, "win32").kind, "added", "the second copy wrote its launcher");
	assert.equal(launcherState(first, node, agentDir, target, "win32").state, "other", "the first copy leaves the launcher the second copy wrote");
});

test("a --dir with no directory after it is a usage error, on the command line and in pi", async () => {
	// `uninstall-launcher --dir` once read as no --dir at all, and removed the launcher on PATH.
	const loops = tmp("pi-loops-ui-");
	const bin = tmp("pi-loops-bin-");
	const local = path.join(bin, ".local", "bin");
	fs.mkdirSync(local, { recursive: true });
	const file = path.join(local, "pi-loops");
	await withEnv({ PI_LOOPS_DIR: loops, HOME: bin, USERPROFILE: bin, PATH: local }, async () => {
		assert.equal(await runCli(["install-launcher"], () => {}), 0);
		const script = fs.readFileSync(file, "utf8");
		for (const verb of ["install-launcher", "uninstall-launcher"]) {
			for (const bad of [["--dir"], ["--dir="], ["--dir", "-x"], ["--dir=-x"]]) {
				await assert.rejects(runCli([verb, ...bad], () => {}), UsageError, `${verb} ${bad.join(" ")}`);
				assert.throws(() => slashDir(bad), UsageError, `/pi-loops ${verb} ${bad.join(" ")}`);
			}
		}
		assert.equal(fs.readFileSync(file, "utf8"), script, "the launcher on PATH is still there");
		assert.equal(readUiPrefs(loops).launcher, undefined, "and nothing was remembered as declined");
		let asked = false;
		await assert.rejects(installLauncherWithConfirm(["--dir"], async () => (asked = true), () => {}), UsageError);
		assert.equal(asked, false, "refused before the question");
	});
});

test("the launcher finds the package again when pi reinstalls it by the other route", async () => {
	// Found on a Mac: install-launcher had been run against a `git:` install, then the package was
	// installed from npm and the git copy went. Every `pi-loops` after that ended in Node's
	// `Cannot find module …/git/…/src/cli-entry.mjs` stack trace, `pi-loops upgrade` included.
	const root = tmp("pi-loops-launcher-");
	const agent = path.join(root, "agent");
	const bin = path.join(root, "bin");
	const pkg = JSON.parse(fs.readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"));
	const npmEntry = path.join(agent, "npm", "node_modules", ...String(pkg.name).split("/"), "src", "cli-entry.mjs");
	const repo = /(?:^|@|\/\/)([^/@\s]+\.[a-z]{2,})[/:]([^/\s]+)\/([^/\s]+?)(?:\.git)?$/.exec(String(pkg.repository.url))!;
	const gitEntry = path.join(agent, "git", repo[1], repo[2], repo[3], "src", "cli-entry.mjs");

	await withEnv({ PI_CODING_AGENT_DIR: agent }, async () => {
		assert.equal(await runCli(["install-launcher", "--dir", bin], () => {}), 0);
	});
	const file = path.join(bin, launcherFileName(process.platform));
	const written = fs.readFileSync(file, "utf8");
	const entry = fileURLToPath(new URL("../src/cli-entry.mjs", import.meta.url));
	assert.ok(written.includes(quoted(entry)), `it runs this copy:\n${written}`);
	// The two places pi puts this package, baked in: the script itself works nothing out.
	assert.ok(written.includes(quoted(npmEntry)), `it knows pi's npm location:\n${written}`);
	assert.ok(written.includes(quoted(gitEntry)), `it knows pi's git location:\n${written}`);
	// On an installed copy the entry it records *is* one of those two, and the script listed it
	// twice — the first thing a person reads in the file, and a line that says the author was not
	// looking. The recorded entry stays first; the rest are what is left.
	assert.deepEqual(listedEntries(launcherScript(path.dirname(npmEntry), process.execPath, agent)), [npmEntry, gitEntry]);

	// Nothing is gone: the entry the launcher recorded is the one that runs.
	const here = runLauncher(file, ["--help"]);
	assert.equal(here.status, 0, here.stderr);
	assert.match(here.stdout, /pi-loops install-launcher/);

	// An old launcher, whose recorded entry is where the package used to be.
	const gone = path.join(root, "gone", "src", "cli-entry.mjs");
	fs.writeFileSync(file, written.replace(quoted(entry), quoted(gone)), { mode: 0o755 });

	// pi has put the package in its npm directory since: that copy runs, with the arguments as given.
	fs.mkdirSync(path.dirname(npmEntry), { recursive: true });
	fs.writeFileSync(npmEntry, "console.log(`the npm copy ran ${process.argv.slice(2).join(' ')}`);\n");
	const moved = runLauncher(file, ["inbox", "--json"]);
	assert.equal(moved.status, 0, moved.stderr);
	assert.match(moved.stdout, /the npm copy ran inbox --json/);

	// No copy in either place: one line saying how to write the launcher again, not a stack trace.
	fs.rmSync(npmEntry);
	const lost = runLauncher(file, []);
	assert.equal(lost.status, 1, `stdout: ${lost.stdout}\nstderr: ${lost.stderr}`);
	assert.equal(lost.stderr.trim().split("\n").length, 1, lost.stderr);
	assert.match(lost.stderr, /install-launcher/);
	assert.doesNotMatch(lost.stderr, /MODULE_NOT_FOUND|Cannot find module/);
});

test("the launcher goes to the first of ~/.local/bin and /usr/local/bin on PATH, or where --dir says", () => {
	const local = path.join(os.homedir(), ".local", "bin");
	assert.equal(launcherTarget("rel/bin", ""), path.resolve("rel/bin"));
	assert.equal(launcherTarget(undefined, ["/usr/local/bin", "/usr/bin"].join(path.delimiter)), "/usr/local/bin");
	// ~/.local/bin wins even when PATH lists it second: it needs no root, which is why it is first.
	assert.equal(launcherTarget(undefined, ["/usr/local/bin", local].join(path.delimiter)), local);
	assert.equal(launcherTarget(undefined, "/usr/bin"), undefined);

	// Windows has no conventional user bin: the directory that already puts pi itself on PATH is the one.
	const piBin = tmp("pi-loops-pi-bin-");
	fs.writeFileSync(path.join(piBin, "pi.cmd"), "");
	assert.equal(launcherTarget(undefined, piBin, "win32"), piBin);
	const piExeBin = tmp("pi-loops-pi-exe-bin-");
	fs.writeFileSync(path.join(piExeBin, "pi.exe"), "");
	assert.equal(launcherTarget(undefined, piExeBin, "win32"), piExeBin, "a native Windows pi is pi.exe");

	const npmBin = tmp("pi-loops-npm-bin-");
	fs.writeFileSync(path.join(npmBin, "pi.cmd"), "");
	const source = launcherSource();
	const locator = { entryDir: source.entryDir, node: process.execPath, agentDir: source.agentDir };
	fs.writeFileSync(path.join(npmBin, "pi-loops"), launcherScript(source.entryDir, process.execPath, source.agentDir, "linux"));
	assert.equal(launcherTarget(undefined, [piExeBin, npmBin].join(path.delimiter), "win32", locator), npmBin, "the pi-loops already on PATH is the one uninstall and repair act on");

	const foreignBin = tmp("pi-loops-foreign-bin-");
	fs.writeFileSync(path.join(foreignBin, "pi.cmd"), "");
	fs.writeFileSync(path.join(foreignBin, "pi-loops"), "");
	assert.equal(launcherTarget(undefined, [piExeBin, foreignBin].join(path.delimiter), "win32", locator), foreignBin, "an existing foreign pi-loops is not shadowed");
	assert.equal(launcherTarget(undefined, [foreignBin, npmBin, piExeBin].join(path.delimiter), "win32", locator), npmBin, "but it does not hide a launcher of ours either");

	const directoryBin = tmp("pi-loops-directory-bin-");
	fs.mkdirSync(path.join(directoryBin, "pi-loops"), { recursive: true });
	assert.equal(launcherTarget(undefined, [directoryBin, piExeBin].join(path.delimiter), "win32", locator), piExeBin, "a directory named pi-loops is not a command");
	assert.equal(launcherTarget(undefined, piBin, "linux"), undefined, "Linux and macOS keep the conventional directories");

	const piDirectoryBin = tmp("pi-loops-pi-directory-bin-");
	for (const name of ["pi", "pi.cmd", "pi.exe"]) fs.mkdirSync(path.join(piDirectoryBin, name));
	assert.equal(launcherTarget(undefined, [piDirectoryBin, piExeBin].join(path.delimiter), "win32"), piExeBin, "a directory named pi is not pi's command either");
	assert.equal(launcherTarget(undefined, piDirectoryBin, "win32"), undefined);

	const exeBin = tmp("pi-loops-exe-bin-");
	fs.writeFileSync(path.join(exeBin, "pi-loops.exe"), "");
	assert.equal(launcherTarget(undefined, [piExeBin, exeBin].join(path.delimiter), "win32", locator), exeBin, "a pi-loops.exe later on PATH is not shadowed by a pi-loops.cmd in pi's directory");
	assert.deepEqual(launcherState(locator.entryDir, locator.node, locator.agentDir, exeBin, "win32"), { file: path.join(exeBin, "pi-loops.exe"), state: "foreign" }, "its directory is somebody else's command");
	assert.equal(launcherAction({ target: exeBin, state: launcherState(locator.entryDir, locator.node, locator.agentDir, exeBin, "win32").state, hasUI: true, declined: false, failedIn: undefined, installedByPi: true }), "none");
	assert.equal(addLauncher(locator.entryDir, locator.node, locator.agentDir, exeBin, "win32").kind, "none");
	assert.deepEqual(fs.readdirSync(exeBin), ["pi-loops.exe"], "nothing of ours is written beside it");
	assert.equal(launcherTarget(undefined, [piExeBin, exeBin, npmBin].join(path.delimiter), "win32", locator), npmBin, "and it does not hide a launcher of ours");
});

test("uninstall-launcher finds the Windows launcher on PATH before the first pi", async () => {
	const nativeBin = tmp("pi-loops-native-bin-");
	const npmBin = tmp("pi-loops-npmshim-bin-");
	fs.writeFileSync(path.join(nativeBin, "pi.exe"), "");
	fs.writeFileSync(path.join(npmBin, "pi.cmd"), "");
	const source = launcherSource();
	assert.ok(source.node);
	const sh = path.join(npmBin, "pi-loops");
	fs.writeFileSync(sh, launcherScript(source.entryDir, source.node, source.agentDir, "linux"), { mode: 0o755 });
	const lines: string[] = [];

	await withEnv({ PI_LOOPS_DIR: tmp("pi-loops-winuninstall-"), PATH: [nativeBin, npmBin].join(path.delimiter) }, async () => {
		assert.equal(uninstallLauncher(undefined, (l) => void lines.push(l), "win32"), 0);
	});
	assert.equal(fs.existsSync(sh), false, "the launcher beside the later npm shim is removed");
	assert.match(lines.join("\n"), /removed /);
});

test("uninstall-launcher finds the old Windows launcher after pi leaves its directory", async () => {
	const nativeBin = tmp("pi-loops-native-only-");
	const oldBin = tmp("pi-loops-old-npm-bin-");
	fs.writeFileSync(path.join(nativeBin, "pi.exe"), "");
	const source = launcherSource();
	assert.ok(source.node);
	const sh = path.join(oldBin, "pi-loops");
	fs.writeFileSync(sh, launcherScript(source.entryDir, source.node, source.agentDir, "linux"), { mode: 0o755 });
	const lines: string[] = [];

	await withEnv({ PI_LOOPS_DIR: tmp("pi-loops-olduninstall-"), PATH: [nativeBin, oldBin].join(path.delimiter) }, async () => {
		assert.equal(uninstallLauncher(undefined, (l) => void lines.push(l), "win32"), 0);
	});
	assert.equal(fs.existsSync(sh), false, "the launcher left by the removed npm pi is removed");
	assert.match(lines.join("\n"), /removed /);
});

test("uninstall-launcher on Windows leaves somebody's pi-loops.exe alone and has nothing to remove", async () => {
	const nativeBin = tmp("pi-loops-native-exe-");
	const exeBin = tmp("pi-loops-their-exe-");
	fs.writeFileSync(path.join(nativeBin, "pi.exe"), "");
	fs.writeFileSync(path.join(exeBin, "pi-loops.exe"), "theirs");
	const lines: string[] = [];
	await withEnv({ PI_LOOPS_DIR: tmp("pi-loops-exeuninstall-"), PATH: [nativeBin, exeBin].join(path.delimiter) }, async () => {
		assert.equal(uninstallLauncher(undefined, (l) => void lines.push(l), "win32"), 0, "what was asked for is already so");
	});
	assert.equal(lines[0], `no launcher at ${path.join(exeBin, "pi-loops.cmd")}`);
	assert.deepEqual(fs.readdirSync(exeBin), ["pi-loops.exe"]);
	assert.equal(fs.readFileSync(path.join(exeBin, "pi-loops.exe"), "utf8"), "theirs");
});

test("a session start writes the launcher with no question only where nothing is there and nobody said no", () => {
	// Option A on #180: one extra keystroke after `pi install` is a real cost, so the first
	// interactive session writes `pi-loops` and says so, the way pi's own installer links `pi`.
	const bin = "/home/u/.local/bin";
	const fresh = { target: bin, state: "absent", hasUI: true, declined: false, failedIn: undefined, installedByPi: true } as const;
	assert.equal(launcherAction(fresh), "write", "on PATH with nothing there");
	assert.equal(launcherAction({ ...fresh, state: "stale" }), "refresh", "our stale launcher is kept working");
	assert.equal(launcherAction({ ...fresh, state: "stale", hasUI: false }), "refresh", "with no UI too: they asked for it once");
	assert.equal(launcherAction({ ...fresh, state: "foreign" }), "none", "somebody's own wrapper is left alone");
	assert.equal(launcherAction({ ...fresh, state: "other" }), "none", "another copy's launcher is that copy's");
	assert.equal(launcherAction({ ...fresh, state: "current" }), "none");
	assert.equal(launcherAction({ ...fresh, declined: true }), "none", "removed before with uninstall-launcher");
	assert.equal(launcherAction({ ...fresh, target: undefined, state: undefined }), "none", "nothing on PATH to write into");
	assert.equal(launcherAction({ ...fresh, hasUI: false }), "none", "no UI to say it in");
	assert.equal(launcherAction({ ...fresh, installedByPi: false }), "none", "a checkout pi install did not install");
	// A write that failed is not tried in every window: only once PATH names another directory.
	assert.equal(launcherAction({ ...fresh, failedIn: bin }), "none", "it failed in this directory before");
	assert.equal(launcherAction({ ...fresh, failedIn: "/usr/local/bin" }), "write", "and the target has changed since");
});

/** The paths a launcher tries, in order, read back out of the script it is written as. */
function listedEntries(script: string): string[] {
	// A Windows script (#418) lists its entries as `if exist "..." goto entryN` lines.
	if (script.startsWith("@echo off")) {
		return [...script.matchAll(/^if exist "(.*)" goto entry\d+$/gm)].map((m) => m[1]);
	}
	return (/^for entry in (.*); do$/m.exec(script)?.[1].match(/"(?:[^"\\]|\\.)*"/g) ?? []).map((q) => JSON.parse(q) as string);
}

/** How a launcher script spells a path: quoted raw in batch, JSON-quoted in sh. */
function quoted(entry: string): string {
	return process.platform === "win32" ? `"${entry}"` : JSON.stringify(entry);
}

/** Runs a launcher the way the platform's shell runs it. */
function runLauncher(file: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
	return process.platform === "win32"
		? spawnSync("cmd", ["/c", file, ...args], { encoding: "utf8" })
		: spawnSync("sh", [file, ...args], { encoding: "utf8" });
}

/** A launcher directory and the copy the launcher in it is asked about. */
function launcherFixture(): { bin: string; file: string; agent: string; entryDir: string; node: string } {
	const bin = tmp("pi-loops-bin-");
	return { bin, file: path.join(bin, "pi-loops"), agent: tmp("pi-loops-agent-"), entryDir: fileURLToPath(new URL("../src", import.meta.url)), node: process.execPath };
}

test("a launcher of ours that does not match this copy is stale, and refreshing it writes this copy's script", () => {
	const { bin, file, agent, entryDir, node } = launcherFixture();
	// What 0.22.0 wrote: one `exec`, one entry, no fallback — the launcher that died when pi moved
	// the package. Nobody is going to run `install-launcher` again to find that out.
	fs.writeFileSync(file, `#!/bin/sh\n# pi-loops launcher, written by \`pi-loops install-launcher\`.\nexec ${JSON.stringify(node)} ${JSON.stringify(path.join(entryDir, "cli-entry.mjs"))} "$@"\n`, { mode: 0o755 });
	assert.deepEqual(launcherState(entryDir, node, agent, bin, "linux"), { file, state: "stale" });
	const done = refreshLauncher(entryDir, node, agent, bin, "linux");
	assert.equal(done?.ok, true, done?.message);
	assert.ok(done?.message.includes(file), done?.message);
	assert.equal(fs.readFileSync(file, "utf8"), launcherScript(entryDir, node, agent, "linux"), "it is the script this version writes");
	if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o111, 0o111, "and still executable");
	assert.equal(launcherState(entryDir, node, agent, bin, "linux").state, "current");

	// The second way one of ours goes stale: it records this copy's entry, and the node it was
	// written with is not the node running pi.
	fs.writeFileSync(file, launcherScript(entryDir, "/opt/some-old-node/bin/node", agent, "linux"), { mode: 0o755 });
	assert.equal(launcherState(entryDir, node, agent, bin, "linux").state, "stale");
	assert.match(refreshLauncher(entryDir, node, agent, bin, "linux")?.message ?? "", /node/, "and the line says which of the three it was");
	assert.equal(fs.readFileSync(file, "utf8"), launcherScript(entryDir, node, agent, "linux"));

	// And the one the launcher was written for: the copy it records is not there any more, so
	// whoever it belonged to, it now belongs to nobody and ends in `Cannot find module`.
	fs.writeFileSync(file, launcherScript(path.join(tmp("pi-loops-gone-"), "src"), node, agent, "linux"), { mode: 0o755 });
	assert.equal(launcherState(entryDir, node, agent, bin, "linux").state, "stale");
	assert.match(refreshLauncher(entryDir, node, agent, bin, "linux")?.message ?? "", /the package moved/);
	assert.equal(fs.readFileSync(file, "utf8"), launcherScript(entryDir, node, agent, "linux"));
});

test("a launcher recording another copy that is still there is that copy's, and is left byte for byte", () => {
	const { bin, file, agent, entryDir, node } = launcherFixture();
	// An install and a checkout on one machine, both opened. If each start rewrote this file to point
	// at the copy that was starting, the two would trade it back and forth for ever — and say so in a
	// line every morning. A launcher that names a copy still on disk is that copy's to keep current.
	const elsewhere = tmp("pi-loops-other-");
	fs.writeFileSync(path.join(elsewhere, "cli-entry.mjs"), "");
	const theirs = launcherScript(elsewhere, node, agent, "linux");
	fs.writeFileSync(file, theirs, { mode: 0o755 });
	assert.deepEqual(launcherState(entryDir, node, agent, bin, "linux"), { file, state: "other" });
	assert.equal(refreshLauncher(entryDir, node, agent, bin, "linux"), undefined, "nothing to say and nothing to do");
	assert.equal(fs.readFileSync(file, "utf8"), theirs);
});

test("a launcher this version wrote for this copy is current, and is left byte for byte as it is", () => {
	const { bin, file, agent, entryDir, node } = launcherFixture();
	const script = launcherScript(entryDir, node, agent, "linux");
	fs.writeFileSync(file, script, { mode: 0o755 });
	assert.deepEqual(launcherState(entryDir, node, agent, bin, "linux"), { file, state: "current" });
	assert.equal(refreshLauncher(entryDir, node, agent, bin, "linux"), undefined, "nothing to say and nothing to do");
	assert.equal(fs.readFileSync(file, "utf8"), script);
});

test("a `pi-loops` somebody else wrote is foreign: it is not ours to rewrite", () => {
	const { bin, file, agent, entryDir, node } = launcherFixture();
	// A wrapper someone put there themselves — an env var, a different node, a `nix run`. It carries
	// no marker of ours, so the only safe thing to do with it is nothing.
	const theirs = '#!/bin/sh\nPI_LOOPS_DIR=/srv/loops exec /usr/bin/pi-loops "$@"\n';
	fs.writeFileSync(file, theirs, { mode: 0o755 });
	assert.deepEqual(launcherState(entryDir, node, agent, bin, "linux"), { file, state: "foreign" });
	assert.equal(refreshLauncher(entryDir, node, agent, bin, "linux"), undefined);
	assert.equal(fs.readFileSync(file, "utf8"), theirs, "untouched");
});

/** A file's bytes as a sha256, so "unchanged" means the same bytes and not the same length. */
function sha256(file: string): string {
	return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

test("a session start writes only where nothing at all is named `pi-loops`, and never through a link", () => {
	// With no dialog in front of it, the write itself is the only guard: a dangling link once got
	// the launcher written at the place it pointed to, and a file nobody could read was replaced.
	const { bin, file, agent, entryDir, node } = launcherFixture();
	const elsewhere = tmp("pi-loops-elsewhere-");

	const notes = path.join(elsewhere, "notes.txt");
	fs.symlinkSync(notes, file);
	assert.deepEqual(launcherState(entryDir, node, agent, bin, "linux"), { file, state: "foreign" }, "a dangling link");
	assert.deepEqual(addLauncher(entryDir, node, agent, bin, "linux"), { kind: "none" });
	assert.equal(fs.existsSync(notes), false, "nothing written where the link points");
	assert.ok(fs.lstatSync(file).isSymbolicLink(), "and the link is still a link");
	fs.rmSync(file);

	const ours = path.join(elsewhere, "pi-loops");
	fs.writeFileSync(ours, launcherScript(entryDir, "/opt/some-old-node/bin/node", agent, "linux"), { mode: 0o755 });
	const oursHash = sha256(ours);
	fs.symlinkSync(ours, file);
	assert.deepEqual(launcherState(entryDir, node, agent, bin, "linux"), { file, state: "foreign" }, "a link to a launcher of ours");
	assert.equal(refreshLauncher(entryDir, node, agent, bin, "linux"), undefined, "not refreshed through the link");
	assert.deepEqual(addLauncher(entryDir, node, agent, bin, "linux"), { kind: "none" });
	assert.equal(sha256(ours), oursHash);
	fs.rmSync(file);

	fs.writeFileSync(file, "secret-foreign", { mode: 0o200 });
	fs.chmodSync(file, 0o200);
	assert.deepEqual(launcherState(entryDir, node, agent, bin, "linux"), { file, state: "foreign" }, "a file this user cannot read");
	assert.deepEqual(addLauncher(entryDir, node, agent, bin, "linux"), { kind: "none" });
	fs.chmodSync(file, 0o600);
	assert.equal(sha256(file), createHash("sha256").update("secret-foreign").digest("hex"));
	fs.rmSync(file);

	fs.mkdirSync(file);
	const inside = path.join(file, "keep.txt");
	fs.writeFileSync(inside, "kept");
	const insideHash = sha256(inside);
	assert.deepEqual(launcherState(entryDir, node, agent, bin, "linux"), { file, state: "foreign" }, "a directory named pi-loops");
	assert.deepEqual(addLauncher(entryDir, node, agent, bin, "linux"), { kind: "none" });
	assert.equal(sha256(inside), insideHash);
	assert.deepEqual(fs.readdirSync(file), ["keep.txt"]);
	fs.rmSync(file, { recursive: true });

	const theirs = '#!/bin/sh\nexec /opt/pi-loops "$@"\n';
	fs.writeFileSync(file, theirs, { mode: 0o755 });
	assert.deepEqual(addLauncher(entryDir, node, agent, bin, "linux"), { kind: "none" }, "a file that appeared after the check is not replaced");
	assert.equal(fs.readFileSync(file, "utf8"), theirs);
	fs.rmSync(file);

	assert.deepEqual(addLauncher(entryDir, node, agent, bin, "linux"), { kind: "added", file });
	assert.equal(fs.readFileSync(file, "utf8"), launcherScript(entryDir, node, agent, "linux"));
	if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o755);
	assert.equal(launcherState(entryDir, node, agent, bin, "linux").state, "current");
});

test("a launcher is ours only when it opens with the two lines this project writes", async () => {
	// `includes` once made a script that only quoted the marker ours, and uninstall-launcher removed it.
	const { bin, file, agent, entryDir, node } = launcherFixture();
	const quoting = `#!/bin/sh\n# my wrapper; unlike "# pi-loops launcher, written by" this one is mine\nexec /opt/pi-loops "$@"\n`;
	fs.writeFileSync(file, quoting, { mode: 0o755 });
	assert.deepEqual(launcherState(entryDir, node, agent, bin, "linux"), { file, state: "foreign" });
	const moved = `#!/bin/sh\nset -e\n# pi-loops launcher, written by \`pi-loops install-launcher\`.\nexec /opt/pi-loops "$@"\n`;
	fs.writeFileSync(file, moved, { mode: 0o755 });
	assert.deepEqual(launcherState(entryDir, node, agent, bin, "linux"), { file, state: "foreign" }, "the marker on another line");
	await withEnv({ PI_LOOPS_DIR: tmp("pi-loops-ui-") }, async () => {
		assert.equal(await runCli(["uninstall-launcher", "--dir", bin], () => {}), 1);
	});
	assert.equal(fs.readFileSync(file, "utf8"), moved, "left byte for byte");
	fs.writeFileSync(file, launcherScript(entryDir, "/opt/some-old-node/bin/node", agent, "linux"), { mode: 0o755 });
	assert.equal(launcherState(entryDir, node, agent, bin, "linux").state, "stale", "and the header this project writes still is ours");
});

test("a session start writes only into a directory that is there, and install-launcher by hand makes one", async () => {
	// PATH can name ~/.local/bin before anything made it. The session start used to make it, but the
	// promise is a directory already on your PATH.
	const { agent, entryDir, node } = launcherFixture();
	const home = tmp("pi-loops-home-");
	const missing = path.join(home, ".local", "bin");
	assert.deepEqual(addLauncher(entryDir, node, agent, missing, "linux"), { kind: "none" });
	assert.equal(fs.existsSync(path.join(home, ".local")), false, "no directory made");

	const notDir = path.join(home, "bin");
	fs.writeFileSync(notDir, "a file, not a directory");
	assert.deepEqual(addLauncher(entryDir, node, agent, notDir, "linux"), { kind: "none" });
	assert.equal(fs.readFileSync(notDir, "utf8"), "a file, not a directory");

	await withEnv({ PI_LOOPS_DIR: tmp("pi-loops-ui-") }, async () => {
		assert.equal(await runCli(["install-launcher", "--dir", missing], () => {}), 0);
	});
	assert.ok(fs.statSync(path.join(missing, launcherFileName(process.platform))).isFile(), "asked for by hand, the directory is made");
});

test("a directory with no `pi-loops` in it is absent, and that is a question to ask, not a file to write", () => {
	const { bin, file, agent, entryDir, node } = launcherFixture();
	assert.deepEqual(launcherState(entryDir, node, agent, bin, "linux"), { file, state: "absent" });
	assert.equal(refreshLauncher(entryDir, node, agent, bin, "linux"), undefined);
	assert.equal(fs.existsSync(file), false, "refreshing writes no launcher nobody asked for");
});

test("the browser window reads the loops directory the extension writes, wherever pi's agent directory is", async () => {
	// `PI_CODING_AGENT_DIR` moves everything pi keeps, and the extension follows it. The launcher did
	// not: it read `ui.json` from ~/.pi/agent/loops, so a session in a moved agent directory opened on
	// the model remembered by a different setup.
	await withEnv({ PI_LOOPS_DIR: undefined, PI_CODING_AGENT_DIR: "/tmp/elsewhere/agent" }, () => {
		assert.equal(loopsDir([]), path.join("/tmp/elsewhere/agent", "loops"));
	});
	await withEnv({ PI_LOOPS_DIR: undefined, PI_CODING_AGENT_DIR: "~/moved" }, () => {
		assert.equal(loopsDir([]), path.join(os.homedir(), "moved", "loops"), "a ~ is expanded the way pi expands it");
	});
	await withEnv({ PI_LOOPS_DIR: "/tmp/explicit", PI_CODING_AGENT_DIR: "/tmp/elsewhere/agent" }, () => {
		assert.equal(loopsDir([]), "/tmp/explicit", "PI_LOOPS_DIR still says where the loops are");
		assert.equal(loopsDir(["--loops-dir", "/tmp/flag"]), "/tmp/flag", "and the flag says it louder");
	});
});

test("which release is the newest one to offer", () => {
	// git ls-remote output, including the shapes that are not releases.
	const refs = [
		"709d8cd\trefs/tags/v0.5.0",
		"91c5cf7\trefs/tags/v0.6.0",
		"f8d9155\trefs/tags/v0.10.0",
		"aaaaaaa\trefs/tags/v0.9.0",
		"bbbbbbb\trefs/tags/v1.0.0-rc1",
		"ccccccc\trefs/tags/nightly",
		"ddddddd\trefs/tags/v0.6.1^{}",
	].join("\n");
	// Numeric, not lexical: v0.10.0 is later than v0.9.0, and a string sort disagrees.
	assert.equal(newestReleaseTag(refs), "v0.10.0");
	// A release candidate, a branch-shaped tag and a peeled ref are not things to upgrade someone to.
	assert.equal(newestReleaseTag("bbbbbbb\trefs/tags/v1.0.0-rc1"), undefined);
	assert.equal(newestReleaseTag("ccccccc\trefs/heads/main"), undefined);
	assert.equal(newestReleaseTag(""), undefined);

	assert.equal(isNewerVersion("v0.10.0", "v0.9.0"), true);
	assert.equal(isNewerVersion("v0.6.1", "v0.6.1"), false, "the same version is not an upgrade");
	assert.equal(isNewerVersion("v0.6.0", "v0.6.1"), false);
	assert.equal(isNewerVersion("v1.0.0", "v0.99.99"), true);
	assert.equal(isNewerVersion("nightly", "v0.6.1"), false, "unparseable is never newer");
});

// The four below are about one question: `upgrade` offers a `pi install` argument, and an argument
// naming a source this copy did not come from installs a *second* package rather than replacing
// this one. Both then register `cron_create`, pi refuses to load the second and exits — the failure
// both READMEs and docs/troubleshooting.md are about.
const AGENT_DIR = "/home/u/.pi/agent";
const NAME = "@alphacoder-v0/pi-loops";

test("a copy pi installed from npm is upgraded by the npm spec, with the tag spelled as a version", () => {
	// `pi install npm:<name>` lands in the managed `<agent dir>/npm/node_modules/<name>`, scope
	// segment and all. Release tags are `v0.17.0`; npm knows the same release as `0.17.0`.
	const managed = `${AGENT_DIR}/npm/node_modules/@alphacoder-v0/pi-loops`;
	assert.equal(upgradeSpec(managed, NAME, AGENT_DIR, "v0.17.0"), "npm:@alphacoder-v0/pi-loops@0.17.0");
	// An older pi installed into the global node_modules instead, which is still an npm install.
	assert.equal(upgradeSpec("/usr/lib/node_modules/@alphacoder-v0/pi-loops", NAME, AGENT_DIR, "v0.17.0"), "npm:@alphacoder-v0/pi-loops@0.17.0");
	// An unscoped name is one segment, and works the same.
	assert.equal(upgradeSpec(`${AGENT_DIR}/npm/node_modules/pi-loops`, "pi-loops", AGENT_DIR, "v1.0.0"), "npm:pi-loops@1.0.0");
});

test("an npm install that follows the latest release is not pinned by upgrading it", () => {
	// pi skips an exact npm version in `pi update --extensions`, and treats anything else — a bare
	// name, `@latest`, a range — as a package that moves. Answering a bare install with
	// `npm:<name>@0.17.4` would pin it: the upgrade works once, and every update after it is skipped.
	// Nor can the answer be the bare name: `npm install <name>` over an existing install keeps the
	// range npm saved the first time and installs nothing, so "upgraded" would be printed over the
	// same version. `@latest` is what pi's own update asks npm for, and pi does not count it as a pin.
	const managed = `${AGENT_DIR}/npm/node_modules/@alphacoder-v0/pi-loops`;
	for (const configured of ["npm:@alphacoder-v0/pi-loops", "npm:@alphacoder-v0/pi-loops@latest", "npm:@alphacoder-v0/pi-loops@^0.17"]) {
		assert.equal(upgradeSpec(managed, NAME, AGENT_DIR, "v0.17.4", configured), "npm:@alphacoder-v0/pi-loops@latest", configured);
	}
	// An exact pin was a decision, so it stays one, moved to the new release.
	assert.equal(upgradeSpec(managed, NAME, AGENT_DIR, "v0.17.4", "npm:@alphacoder-v0/pi-loops@0.17.3"), "npm:@alphacoder-v0/pi-loops@0.17.4");
	assert.equal(upgradeSpec(managed, NAME, AGENT_DIR, "v0.17.4", "npm:@alphacoder-v0/pi-loops@v0.17.3"), "npm:@alphacoder-v0/pi-loops@0.17.4");
	// A git copy is a git copy whatever is passed: the route is the path's to decide.
	assert.equal(upgradeSpec(`${AGENT_DIR}/git/github.com/alphacoder-v0/pi-loops`, NAME, AGENT_DIR, "v0.17.4", "npm:@alphacoder-v0/pi-loops"), "git:github.com/alphacoder-v0/pi-loops@v0.17.4");
});

test("the npm source an install was made from is read from the settings beside its install root", () => {
	// `<agent dir>/npm` records into `<agent dir>/settings.json`, and a project's `.pi/npm` into
	// `.pi/settings.json` — one rule, the directory above the install root.
	const root = tmp("pi-loops-upgrade-");
	const agentDir = path.join(root, "agent");
	const packageDir = path.join(agentDir, "npm", "node_modules", "@alphacoder-v0", "pi-loops");
	fs.mkdirSync(packageDir, { recursive: true });
	const settings = (packages: unknown[]) => fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages }));

	settings(["npm:other-pkg@1.0.0", "npm:@alphacoder-v0/pi-loops"]);
	assert.equal(configuredNpmSource(packageDir, NAME), "npm:@alphacoder-v0/pi-loops");
	// A filtered entry is an object, and its source is the same fact.
	settings([{ source: "npm:@alphacoder-v0/pi-loops@0.17.3", extensions: [] }]);
	assert.equal(configuredNpmSource(packageDir, NAME), "npm:@alphacoder-v0/pi-loops@0.17.3");
	// A name that merely starts with ours is somebody else's package.
	settings(["npm:@alphacoder-v0/pi-loops-extra"]);
	assert.equal(configuredNpmSource(packageDir, NAME), undefined);
	// A project's `.pi/settings.json` can come from a cloned repository. An entry built to make a
	// backtracking spec parser go quadratic has to cost what its length costs, not a hung upgrade.
	const started = Date.now();
	settings([`npm:${"a/".repeat(500_000)}@`, `npm:${NAME}${"a/".repeat(500_000)}@`]);
	assert.equal(configuredNpmSource(packageDir, NAME), undefined);
	assert.ok(Date.now() - started < 2000, `took ${Date.now() - started}ms`);

	const projectPackage = path.join(root, "project", ".pi", "npm", "node_modules", "@alphacoder-v0", "pi-loops");
	fs.mkdirSync(projectPackage, { recursive: true });
	fs.writeFileSync(path.join(root, "project", ".pi", "settings.json"), JSON.stringify({ packages: ["npm:@alphacoder-v0/pi-loops@^0.17"] }));
	assert.equal(configuredNpmSource(projectPackage, NAME), "npm:@alphacoder-v0/pi-loops@^0.17");

	// No settings, or settings that do not parse: nothing is known, and the caller keeps the exact pin.
	fs.rmSync(path.join(agentDir, "settings.json"));
	assert.equal(configuredNpmSource(packageDir, NAME), undefined);
	fs.writeFileSync(path.join(agentDir, "settings.json"), "{ not json");
	assert.equal(configuredNpmSource(packageDir, NAME), undefined);
	fs.rmSync(root, { recursive: true, force: true });
});

test("a copy pi installed from git is upgraded by the git spec, host and owner intact", () => {
	// `<agent dir>/git/<host>/<owner>/<repo>` is the spec it was installed by, spelled as a path, so
	// a fork on another host gets its own repository back rather than this project's.
	assert.equal(upgradeSpec(`${AGENT_DIR}/git/github.com/alphacoder-v0/pi-loops`, NAME, AGENT_DIR, "v0.17.0"), "git:github.com/alphacoder-v0/pi-loops@v0.17.0");
	assert.equal(upgradeSpec(`${AGENT_DIR}/git/gitlab.example.com/team/loops`, NAME, AGENT_DIR, "v2.3.4"), "git:gitlab.example.com/team/loops@v2.3.4");
	// The tag keeps its `v` here: that is what the ref is called.
	assert.match(upgradeSpec(`${AGENT_DIR}/git/github.com/alphacoder-v0/pi-loops`, NAME, AGENT_DIR, "v0.17.0")!, /@v0\.17\.0$/);
});

test("a local checkout is offered no install spec at all", () => {
	// There is nothing for `pi install` to redo: the user has a remote, and `git pull` is the
	// upgrade. Installing on top of a checkout is how you end up running two of these.
	assert.equal(upgradeSpec("/home/u/code/piz", NAME, AGENT_DIR, "v0.17.0"), undefined);
	// A checkout that happens to live under some other directory called `git` is still a checkout.
	assert.equal(upgradeSpec("/home/u/git/github.com/alphacoder-v0/pi-loops", NAME, AGENT_DIR, "v0.17.0"), undefined);
	// And a path under pi's git root that is not host/owner/repo is not a package pi installed.
	assert.equal(upgradeSpec(`${AGENT_DIR}/git/github.com/alphacoder-v0`, NAME, AGENT_DIR, "v0.17.0"), undefined);
});

test("an npm install is never offered a git spec, and a git install never an npm one", () => {
	// The regression that matters. `upgrade` used to answer every copy with a git spec, whatever it
	// had been installed from, so a copy from anywhere else ended up installed twice and pi stopped
	// loading it: `Tool "cron_create" conflicts with …`.
	for (const dir of [`${AGENT_DIR}/npm/node_modules/@alphacoder-v0/pi-loops`, "/usr/lib/node_modules/@alphacoder-v0/pi-loops"]) {
		const spec = upgradeSpec(dir, NAME, AGENT_DIR, "v0.17.0");
		assert.equal(spec?.startsWith("npm:"), true, dir);
		assert.equal(spec?.includes("git:"), false, dir);
	}
	const fromGit = upgradeSpec(`${AGENT_DIR}/git/github.com/alphacoder-v0/pi-loops`, NAME, AGENT_DIR, "v0.17.0");
	assert.equal(fromGit?.startsWith("git:"), true);
	assert.equal(fromGit?.includes("npm:"), false);
});

test("the model you chose last time starts the next session, unless you said otherwise", () => {
	/**
	 * A session opens on pi's default, which is why picking the same model every morning was the
	 * first thing anybody asked for. It is applied to a session that has no opinion of its own —
	 * not to one being resumed, which already has the model it was talking to.
	 */
	const prefs = { model: "anthropic/claude-opus-5", thinking: "high" };
	assert.deepEqual(applyRememberedModel([], prefs), ["--model", "anthropic/claude-opus-5", "--thinking", "high"]);
	assert.deepEqual(applyRememberedModel(["-e", "."], prefs), ["-e", ".", "--model", "anthropic/claude-opus-5", "--thinking", "high"]);

	// You said which one: that is the answer, in either spelling.
	assert.deepEqual(applyRememberedModel(["--model", "openai/gpt-5"], prefs), ["--model", "openai/gpt-5", "--thinking", "high"]);
	assert.deepEqual(applyRememberedModel(["--model=openai/gpt-5"], prefs), ["--model=openai/gpt-5", "--thinking", "high"]);

	// A session that already exists brought its own model with it.
	for (const resume of [["--continue"], ["-c"], ["--resume"], ["-r"], ["--session", "01a0"], ["--session-id", "x"]]) {
		assert.deepEqual(applyRememberedModel(resume, prefs), resume, `${resume[0]} keeps the session's own model`);
	}

	// Nothing remembered yet is nothing to apply.
	assert.deepEqual(applyRememberedModel(["-e", "."], {}), ["-e", "."]);
});

test("pi-loops recipe: list, show, and an add that copies but creates no job", async () => {
	const root = tmp("pi-loops-recipe-cli-");
	const project = path.join(root, "project");
	fs.mkdirSync(project);
	const lines: string[] = [];
	const out = (l: string) => lines.push(l);
	await withEnv({ PI_LOOPS_DIR: path.join(root, "loops"), PI_CODING_AGENT_DIR: path.join(root, "agent") }, async () => {
		assert.equal(await runCli(["recipe", "list", "--cwd", project], out), 0);
		assert.match(lines.join("\n"), /^issue-loop {8}Turns new issues/m, "packaged, not installed");
		assert.match(lines.join("\n"), /^changelog-draft\s/m);
		lines.length = 0;
		assert.equal(await runCli(["recipe", "show", "issue-loop", "--cwd", project], out), 0);
		assert.match(lines.join("\n"), /\/cron add --stateful --name issue-triage/);
		assert.match(lines.join("\n"), /needs docs\/agents\/issue-tracker\.md/);
		assert.match(lines.join("\n"), /useful when: /, "the situations it is for print, as the pi wizard shows them");
		lines.length = 0;
		assert.equal(await runCli(["recipe", "add", "issue-loop", "--cwd", project], out), 0);
		const text = lines.join("\n");
		assert.match(text, /copied \d+ files/);
		assert.match(text, /level propose, the lowest/);
		assert.match(text, /not a git repository/);
		assert.match(text, /has none: \/recipe add issue-loop in pi/, "the tracker step is pointed at, not skipped");
		assert.match(text, /no jobs created/);
		assert.ok(fs.existsSync(path.join(project, ".agents", "skills", "issue-loop", "triage.md")));
		assert.ok(fs.existsSync(path.join(project, ".agents", "skills", "issue-loop", "labels.sh")));
		assert.ok(!fs.existsSync(path.join(root, "loops", "jobs.json")), "nothing scheduled from the shell");
		// A recipe in a directory is pointed at by its directory as pi will resolve it — ./-prefixed
		// inside the project, absolute outside it — never by a bare name pi cannot resolve.
		for (const [dir, ref] of [[path.join(project, "myrecipe"), "./myrecipe"], [path.join(root, "outside"), path.join(root, "outside")]]) {
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(path.join(dir, "recipe.toml"), 'name = "myrecipe"\nsummary = "s"\nline = "l"\nlevels = ["report"]\n[[job]]\nname = "x"\nschedule = "every day at 9am"\nplaybook = "p.md"\n');
			fs.writeFileSync(path.join(dir, "p.md"), "hi\n");
			lines.length = 0;
			assert.equal(await runCli(["recipe", "add", dir, "--cwd", project], out), 0);
			const instruction = lines.find((l) => l.includes("no jobs created")) ?? "";
			assert.ok(instruction.includes(`run /recipe add ${ref} `), `the command names ${ref}: ${instruction}`);
		}
		lines.length = 0;
		assert.equal(await runCli(["recipe", "list", "--cwd", project], out), 0);
		assert.match(lines.join("\n"), /^issue-loop {8}\[installed: propose, 0 loops\] \S/m);
		assert.ok(lines.includes("pr-watch          Reports what changed on open pull requests: red checks, conflicts, unanswered reviews."), "a recipe not installed is its name and its one line, with no filler column");
		await assert.rejects(runCli(["recipe", "add", "issue-loop", "--cwd", project, "--level", "report"], out), /supports propose, act, not "report"/);
		lines.length = 0;
		await assert.rejects(runCli(["recipe", "nope", "--cwd", project], out), (err: unknown) => err instanceof UsageError && /unknown recipe command "nope"/.test(err.message));
		lines.length = 0;
		assert.equal(await runCli(["help"], out), 0);
		assert.match(lines.join("\n"), /pi-loops recipe list/);
	});
});

test("pi-loops sessions prints one line a person can tell sessions apart by", async () => {
	const root = tmp("pi-loops-sessions-out-");
	const agent = path.join(root, "agent");
	const proj = path.join(agent, "sessions", "--work-api--");
	fs.mkdirSync(proj, { recursive: true });
	const loops = path.join(root, "loops");
	fs.mkdirSync(loops);
	const id = "01a08416-1111-2222-3333-444444444444";
	fs.writeFileSync(path.join(proj, "a.jsonl"), [
		JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-09-14T13:48:39.061Z", cwd: "/work/api" }),
		JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: "check the\nlogin flow, please, and tell me what is off about the redirect after a password reset on mobile" } }),
	].join("\n") + "\n");
	fs.writeFileSync(path.join(loops, "jobs.json"), JSON.stringify({ version: 2, jobs: [{ id: "cron-" + "a".repeat(32), schedule: { kind: "every", everyMs: 60_000 }, stateful: false, prompt: "p", cwd: "/work/api", enabled: true, catchUp: false, createdAt: "t", runCount: 0, skippedOverlap: 0, sessionId: id }] }));
	const lines: string[] = [];
	await withEnv({ PI_LOOPS_DIR: loops, PI_CODING_AGENT_DIR: agent }, async () => {
		assert.equal(await runCli(["sessions", "--cwd", "/work/api"], (l) => lines.push(l)), 0);
		const limited: string[] = [];
		assert.equal(await runCli(["sessions", "--cwd", "/work/api", "--limit", "3"], (l) => limited.push(l)), 0, "a whole number is accepted and limits the list");
		assert.deepEqual(limited, lines);
	});
	assert.equal(lines.length, 1);
	const startedLocal = formatLocal(Date.parse("2026-09-14T13:48:39.061Z"));
	assert.equal(lines[0], `01a08416-1111-22  ${startedLocal}  [1 cron]  check the login flow, please, and tell me what is off about the redirect after a…`, "the header is UTC, but the line says it in the machine's clock, as the mtime fallback does");
	const all: string[] = [];
	await withEnv({ PI_LOOPS_DIR: loops, PI_CODING_AGENT_DIR: agent }, async () => {
		assert.equal(await runCli(["sessions", "--all"], (l) => all.push(l)), 0);
	});
	assert.match(all[0], new RegExp(`^01a08416-1111-22  /work/api  ${startedLocal}`), "--all puts the cwd after the id");
	const file = path.join(proj, "a.jsonl");
	const goalEntry = (status: string) => ({ type: "custom", customType: "goal_state", data: { condition: "internal goal", status, lastReason: "internal reason" } });
	const list = async () => {
		const next: string[] = [];
		await withEnv({ PI_LOOPS_DIR: loops, PI_CODING_AGENT_DIR: agent }, async () => {
			assert.equal(await runCli(["sessions", "--cwd", "/work/api"], (l) => next.push(l)), 0);
		});
		return next;
	};
	fs.appendFileSync(file, `${JSON.stringify(goalEntry("waiting"))}\n`);
	assert.deepEqual(await list(), [lines[0].replace("[1 cron]", "[1 cron]  [goal: waiting on you]")]);
	fs.appendFileSync(file, `${JSON.stringify(goalEntry("cleared"))}\n`);
	assert.deepEqual(await list(), lines);
});

test("pi-loops sessions refuses a --limit that is not a whole number of sessions", async () => {
	const root = tmp("pi-loops-sessions-limit-");
	const agent = path.join(root, "agent");
	fs.mkdirSync(path.join(agent, "sessions"), { recursive: true });
	const loops = path.join(root, "loops");
	fs.mkdirSync(loops);
	await withEnv({ PI_LOOPS_DIR: loops, PI_CODING_AGENT_DIR: agent }, async () => {
		for (const args of [["--limit", "abc"], ["--limit", "0"], ["--limit", "-1"], ["--limit", "2.5"], ["--limit", "10x"], ["--limit=abc"]])
			await assert.rejects(runCli(["sessions", ...args], () => undefined), /--limit takes a whole number/, args.join(" "));
		await assert.rejects(runCli(["sessions", "--limit"], () => undefined), /--limit takes a whole number/, "a flag with no value");
	});
});

test("sessions and recipe jobs are found when the command runs from a subdirectory of their project", async () => {
	const root = tmp("pi-loops-subdir-");
	const project = path.join(root, "project");
	const sub = path.join(project, "sub");
	fs.mkdirSync(sub, { recursive: true });
	const agent = path.join(root, "agent");
	const proj = path.join(agent, "sessions", "--project--");
	fs.mkdirSync(proj, { recursive: true });
	const id = "01a08416-1111-2222-3333-444444444444";
	fs.writeFileSync(path.join(proj, "a.jsonl"), [
		JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-09-14T13:48:39.061Z", cwd: project }),
		JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: "hi" } }),
	].join("\n") + "\n");
	const loops = path.join(root, "loops");
	fs.mkdirSync(loops);
	const job = { id: "cron-" + "a".repeat(32), schedule: { kind: "every", ms: 60_000 }, stateful: false, prompt: "p", cwd: project, enabled: true, catchUp: false, createdAt: "t", runCount: 0, skippedOverlap: 0, recipe: "issue-loop" };
	fs.writeFileSync(path.join(loops, "jobs.json"), JSON.stringify({ version: 2, jobs: [job] }));
	// The record is under the subdirectory the command runs in, so the listing reaches the count.
	const install = path.join(sub, ".agents", "skills", "issue-loop");
	fs.mkdirSync(install, { recursive: true });
	fs.writeFileSync(path.join(install, ".recipe.json"), JSON.stringify({ recipe: "issue-loop", version: "0", level: "propose", installedAt: "t", source: "issue-loop", files: [] }));
	const lines: string[] = [];
	await withEnv({ PI_LOOPS_DIR: loops, PI_CODING_AGENT_DIR: agent }, async () => {
		assert.equal(await runCli(["sessions", "--cwd", sub], (l) => lines.push(l)), 0, "the project's session is found from its subdirectory");
	});
	assert.equal(lines.length, 1);
	lines.length = 0;
	await withEnv({ PI_LOOPS_DIR: loops, PI_CODING_AGENT_DIR: agent }, async () => {
		assert.equal(await runCli(["recipe", "list", "--cwd", sub], (l) => lines.push(l)), 0);
	});
	assert.match(lines.join("\n"), /^issue-loop {8}\[installed: propose, 1 loop\] \S/m);
});

test("pi-loops export carries what the picked session created, not everything in the project", async () => {
	const root = tmp("pi-loops-export-cli-");
	const agent = path.join(root, "agent");
	const project = path.join(root, "project");
	fs.mkdirSync(project);
	const proj = path.join(agent, "sessions", "--project--");
	fs.mkdirSync(proj, { recursive: true });
	const mine = "01a08416-1111-2222-3333-4444444444aa";
	const theirs = "01a08416-1111-2222-3333-4444444444bb";
	fs.writeFileSync(path.join(proj, "a.jsonl"), [
		JSON.stringify({ type: "session", version: 3, id: mine, timestamp: "2026-09-15T10:00:00.000Z", cwd: project }),
		JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: "hi" } }),
	].join("\n") + "\n");
	const loops = path.join(root, "loops");
	fs.mkdirSync(loops);
	const job = (id: string, sessionId: string) => ({ id, schedule: { kind: "every", ms: 60_000 }, stateful: false, prompt: id, cwd: project, enabled: true, catchUp: false, createdAt: "t", runCount: 0, skippedOverlap: 0, createdBy: { sessionId, cwd: project } });
	fs.writeFileSync(path.join(loops, "jobs.json"), JSON.stringify({ version: 2, jobs: [job("cron-mine", mine), job("cron-theirs", theirs)] }));
	const out = path.join(root, "one.pisession");
	const lines: string[] = [];
	olderRunsIn(loops);
	await withEnv({ PI_LOOPS_DIR: loops, PI_CODING_AGENT_DIR: agent }, async () => {
		assert.equal(await runCli(["export", "--cwd", project, "--output", out], (l) => lines.push(l)), 0);
	});
	const { inspectArchive } = await import("../src/archive.ts");
	assert.deepEqual(inspectArchive(out).jobs.map((j) => j.prompt), ["cron-mine"], "another session's loop stays where it is");
	const { readTar } = await import("../src/archive.ts");
	const { VERSION } = await import("@earendil-works/pi-coding-agent");
	assert.equal(JSON.parse(readTar(fs.readFileSync(out)).get("manifest.json")!.toString("utf8")).pi_version, VERSION, "the archive names the pi it was made beside, as /session-export does");
	assert.match(lines.join("\n"), /cron=1/);
	assert.equal(lines.at(-1), holdLine([process.pid]), "the first command after an upgrade converted the directory and says the pause, with the pid that holds it");
	// The older pi-loops has gone: the next export ends the pause and says nothing of it.
	fs.rmSync(path.join(loops, "presence"), { recursive: true });
	const again: string[] = [];
	await withEnv({ PI_LOOPS_DIR: loops, PI_CODING_AGENT_DIR: agent }, async () => {
		assert.equal(await runCli(["export", "--cwd", project, "--output", path.join(root, "two.pisession")], (l) => again.push(l)), 0);
	});
	assert.equal(again.some((l) => l.startsWith(HOLD_FIRST)), false, again.join("\n"));
	assert.equal(upgradeHeld(loops), false);
});

test("pi-loops import refuses an --activate-triggers it does not know, before it writes anything", async () => {
	const root = tmp("pi-loops-import-mode-");
	const loops = path.join(root, "loops");
	fs.mkdirSync(loops);
	await withEnv({ PI_LOOPS_DIR: loops, PI_CODING_AGENT_DIR: path.join(root, "agent") }, async () => {
		// The two-word form, which the slash command takes too.
		await assert.rejects(runCli(["import", path.join(root, "x.pisession"), "--activate-triggers", "bogus"], () => undefined), /off, ask or on/);
	});
	assert.deepEqual(fs.readdirSync(loops), [], "an argument nobody understands writes nothing");
});

test("[import-gates-first] pi-loops import --activate-triggers=on prints each gate before anything is enabled; inspect shows each gate", async () => {
	const { exportSession } = await import("../src/archive.ts");
	const root = tmp("pi-loops-import-gates-");
	const loops = path.join(root, "loops");
	const project = path.join(root, "project");
	fs.mkdirSync(loops);
	fs.mkdirSync(project);
	const sessionFile = path.join(root, "s.jsonl");
	fs.writeFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: "01a08416-0000-0000-0000-00000000000c", cwd: "/old" })}\n`);
	const job: any = { id: "cron-" + "c".repeat(32), name: "prs", schedule: { kind: "every", ms: 3_600_000 }, stateful: true, prompt: "look", cwd: "/old", enabled: true, catchUp: true, createdAt: "2026-01-01T00:00:00.000Z", gate: { kind: "command", command: "gh pr list" } };
	const rule: any = { id: "dyn-" + "c".repeat(32), condition: "a pull request opens", action: "a", enabled: true, fireOnce: true, promoteToChat: false, createdAt: "t", cwd: "/old", gate: { kind: "command", command: "git log -1" } };
	const archive = path.join(root, "a.pisession");
	exportSession({ sessionFile, cwd: "/old", jobs: [job], clock: { v: 1, jobs: {} }, rules: [rule], states: {}, outputPath: archive, piVersion: "x", piLoopsVersion: "y" });
	const inspected: string[] = [];
	assert.equal(await runCli(["inspect", archive], (l) => void inspected.push(l)), 0);
	assert.ok(inspected.includes("  cron  enabled  every 1h  look  gate: gh pr list"), inspected.join("\n"));
	assert.ok(inspected.includes("  rule  enabled  when a pull request opens -> a  gate: git log -1"), inspected.join("\n"));
	const lines: string[] = [];
	const enabledWhenSaid: boolean[] = [];
	await withEnv({ PI_LOOPS_DIR: loops, PI_CODING_AGENT_DIR: path.join(root, "agent"), PI_LOOPS_HOST: "off" }, async () => {
		assert.equal(await runCli(["import", archive, "--cwd", project, "--activate-triggers=on"], (l) => {
			if (/runs first: /.test(l)) enabledWhenSaid.push(new JobStore(loops).load().some((j) => j.enabled) || new TriggerStore(loops).load().some((r) => r.enabled));
			lines.push(l);
		}), 0);
	});
	assert.deepEqual(lines.slice(0, 3), ["These gates run a command in the background before each run:", '- loop "prs" runs first: gh pr list', `- rule ${rule.id} runs first: git log -1`], lines.join("\n"));
	assert.deepEqual(enabledWhenSaid, [false, false], "each gate is said before anything is enabled");
	assert.deepEqual([new JobStore(loops).load().map((j) => j.enabled), new TriggerStore(loops).load().map((r) => r.enabled)], [[true], [true]], "and then the flag enables them");
});

test("[upgrade-hold] pi-loops import says the pause after its lines while the upgrade's pause holds", async () => {
	const { exportSession } = await import("../src/archive.ts");
	const root = tmp("pi-loops-import-held-");
	const loops = path.join(root, "loops");
	const project = path.join(root, "project");
	fs.mkdirSync(loops);
	fs.mkdirSync(project);
	holdWithOlder(loops);
	const sessionFile = path.join(root, "s.jsonl");
	fs.writeFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: "01a08416-0000-0000-0000-00000000000d", cwd: "/old" })}\n`);
	const archive = path.join(root, "a.pisession");
	exportSession({ sessionFile, cwd: "/old", jobs: [], clock: { v: 1, jobs: {} }, rules: [], states: {}, outputPath: archive, piVersion: "x", piLoopsVersion: "y" });
	const lines: string[] = [];
	await withEnv({ PI_LOOPS_DIR: loops, PI_CODING_AGENT_DIR: path.join(root, "agent"), PI_LOOPS_HOST: "off" }, async () => {
		assert.equal(await runCli(["import", archive, "--cwd", project, "--activate-triggers=off"], (l) => void lines.push(l)), 0);
	});
	assert.match(lines[0], /^imported /);
	assert.equal(lines.at(-1), holdLine([process.pid]), lines.join("\n"));
	// With the pause and nothing older running, the import ends it and says nothing of it.
	const quiet = path.join(root, "quiet");
	fs.mkdirSync(quiet);
	holdUpgrade(quiet);
	const none: string[] = [];
	await withEnv({ PI_LOOPS_DIR: quiet, PI_CODING_AGENT_DIR: path.join(root, "agent2"), PI_LOOPS_HOST: "off" }, async () => {
		assert.equal(await runCli(["import", archive, "--cwd", project, "--activate-triggers=off"], (l) => void none.push(l)), 0);
	});
	assert.match(none[0], /^imported /);
	assert.equal(none.some((l) => l.startsWith(HOLD_FIRST)), false, none.join("\n"));
	assert.equal(upgradeHeld(quiet), false);
});

test("pi-loops start, stop and restart with --help print the usage and do nothing else", async () => {
	// `pi-loops stop --help` stopped pi-loops: the service verbs ignored every flag they did not know.
	const root = tmp("pi-loops-help-cli-");
	const loops = path.join(root, "loops");
	await withEnv({ PI_LOOPS_DIR: loops, PI_CODING_AGENT_DIR: path.join(root, "agent") }, async () => {
		for (const verb of ["start", "stop", "restart"]) {
			const lines: string[] = [];
			assert.equal(await runCli([verb, "--help"], (l) => lines.push(l)), 0);
			assert.match(lines[0] ?? "", /^pi-loops start \| stop \| restart \| status/, `${verb} --help prints the usage`);
		}
		assert.equal(readUiPrefs(loops).host, undefined, "no stop was recorded");
		assert.equal(fs.existsSync(path.join(loops, "host-spawns.json")), false, "and nothing was started");
	});
});

test("pi-loops host stop, the 0.22.8 spelling, says that it now stops everything until pi-loops start", async () => {
	// 0.22.8's `host stop` with nothing running printed an error, exited 1 and recorded nothing. Now it
	// records a stop that pauses every loop and rule; the exit code stays that of `pi-loops stop`.
	const root = tmp("pi-loops-host-stop-cli-");
	const loops = path.join(root, "loops");
	await withEnv({ PI_LOOPS_DIR: loops, PI_CODING_AGENT_DIR: path.join(root, "agent") }, async () => {
		const legacy: string[] = [];
		assert.equal(await runCli(["host", "stop"], (l) => legacy.push(l)), 0);
		assert.match(legacy.join("\n"), /pi-loops host stop: stopped; nothing runs until `pi-loops start`/);
		assert.equal(readUiPrefs(loops).host, "stopped");
		const current: string[] = [];
		assert.equal(await runCli(["stop"], (l) => current.push(l)), 0);
		assert.doesNotMatch(current.join("\n"), /host stop/, "the current spelling needs no note");
		const help: string[] = [];
		assert.equal(await runCli(["host", "stop", "--help"], (l) => help.push(l)), 0);
		assert.doesNotMatch(help.join("\n"), /host stop:/, "asking how it works is not a stop");
	});
});

const liveWindow = () => ({ kind: "terminal" as const, pid: process.pid, instance: "w", acquiredAt: new Date().toISOString(), pushServers: [] });

test("pi-loops abort of a session takes effect with the socket closed", { timeout: 30_000 }, async () => {
	const root = tmp("pi-loops-abort-");
	const loops = path.join(root, "loops");
	const sessionId = "01aa0000-0000-4000-8000-00000000abcd";
	const file = path.join(root, "session.jsonl");
	fs.writeFileSync(file, "");
	// A live window holds the conversation, a turn running in it, and drains its requests as the
	// extension does. No pi-loops runs in the background: nothing listens on the socket.
	const leases = new LeaseStore(loops);
	assert.ok("lease" in leases.acquire(sessionId, liveWindow(), { sessionFile: file, cwd: root }));
	const requests = new RequestStore(loops);
	const sinks: EngineSinks = { jobs: { exists: () => true, enabled: () => true, goalActive: () => false }, inbox: new Inbox(loops), audit: new TriggerStore(loops) };
	let running: ExecutorView["running"] = { startedAt: stamp(Date.now() - 5_000) };
	let aborted = 0;
	const holder: Executor = { holds: () => true, proof: () => ({ has: () => false, personEntries: () => 0, ran: () => undefined }), view: () => ({ kind: "window", blocked: () => undefined, claimLive: () => false, idle: false, running, inFlight: new Set(), producerAlive: () => true, mine: () => false }), turn: () => undefined, append: () => undefined, abort: () => void aborted++, abortWhenStarted: () => undefined, refused: () => undefined };
	const poll = setInterval(() => void drain(sessionId, requests, holder, Date.now(), sinks).catch(() => undefined), 50);
	try {
		const lines: string[] = [];
		await withEnv({ PI_LOOPS_DIR: loops, PI_CODING_AGENT_DIR: path.join(root, "agent") }, async () => {
			assert.equal(await runCli(["abort", "01aa0000"], (l) => void lines.push(l)), 0, "a unique prefix names the session");
			assert.deepEqual(lines, [`stopped the turn in session ${sessionId.slice(0, 13)}`]);
			assert.equal(aborted, 1, "the holder stopped its turn");
			running = undefined;
			lines.length = 0;
			assert.equal(await runCli(["abort", sessionId], (l) => void lines.push(l)), 1);
			assert.deepEqual(lines, [`nothing was running in session ${sessionId.slice(0, 13)}`]);
			assert.equal(aborted, 1, "nothing ran, nothing was stopped");
		});
		assert.deepEqual(requests.list(sessionId), [], "both stop rows were read and removed");
	} finally {
		clearInterval(poll);
	}
});

test("pi-loops abort refuses a session id that could leave the directory", async () => {
	const root = tmp("pi-loops-abort-");
	const loops = path.join(root, "loops");
	new LeaseStore(loops).acquire("01bb0000-0000-4000-8000-000000000001", liveWindow(), { sessionFile: path.join(root, "a.jsonl"), cwd: root });
	// Every file under the test's root before: a stop written anywhere, inside the loops dir or beside it, shows up here.
	const tree = (d: string): string[] => fs.readdirSync(d, { recursive: true, encoding: "utf8" }).sort();
	const before = tree(root);
	await withEnv({ PI_LOOPS_DIR: loops, PI_CODING_AGENT_DIR: path.join(root, "agent") }, async () => {
		for (const ref of ["../01bb0000", "a/b", "..", "01bb0000/../x", "../../01bb0000-0000-4000-8000-000000000001"]) await assert.rejects(runCli(["abort", ref], () => undefined), /is not a run id, a trigger trace id or a session id/, ref);
	});
	assert.deepEqual(tree(root), before, "no row was written anywhere");
	assert.equal(fs.existsSync(path.join(loops, "requests")), false);
});

test("an ambiguous prefix lists the matches", async () => {
	const root = tmp("pi-loops-abort-");
	const loops = path.join(root, "loops");
	const ids = ["01bb0000-0000-4000-8000-000000000002", "01bb0000-0000-4000-8000-000000000001"];
	for (const id of ids) new LeaseStore(loops).acquire(id, liveWindow(), { sessionFile: path.join(root, `${id}.jsonl`), cwd: root });
	const lines: string[] = [];
	await withEnv({ PI_LOOPS_DIR: loops, PI_CODING_AGENT_DIR: path.join(root, "agent") }, async () => {
		assert.equal(await runCli(["abort", "01bb0000"], (l) => void lines.push(l)), 1);
	});
	assert.match(lines[0], /2 sessions/);
	assert.deepEqual(lines.slice(1).map((l) => l.trim()), [...ids].sort(), "every match, so the person can pick one");
	assert.equal(fs.existsSync(path.join(loops, "requests")), false, "no stop was written for either");
});

test("a session prefix shorter than 8 characters is a trace id, not a session", () => {
	const sessions = ["01cc0000-0000-4000-8000-000000000001"];
	assert.deepEqual(abortTarget("01cc000", sessions), { kind: "trace", traceId: "01cc000" }, "7 characters: a trace");
	assert.deepEqual(abortTarget("01cc0000", sessions), { kind: "session", sessionId: sessions[0] }, "8: a session");
	assert.deepEqual(abortTarget(sessions[0], sessions), { kind: "session", sessionId: sessions[0] }, "a full id always");
	assert.deepEqual(abortTarget("run-1", sessions), { kind: "run", runId: "run-1" });
});

test("stopReport names every state a stop row can end in", () => {
	const id = "01dd0000-0000-4000-8000-000000000001";
	assert.deepEqual(stopReport("done", id), { line: "stopped the turn in session 01dd0000-0000", code: 0 });
	assert.deepEqual(stopReport("stale", id), { line: "nothing was running in session 01dd0000-0000", code: 1 });
	assert.deepEqual(stopReport(undefined, id).code, 0, "still queued");
	assert.deepEqual(stopReport("dead", id), { line: "the stop for session 01dd0000-0000 ended as dead; see /triggers audit", code: 1 }, "never read as queued");
});

test("pi-loops status lists the request queues with pi-loops down", async () => {
	const root = tmp("pi-loops-status-");
	const loops = path.join(root, "loops");
	const open = "01cc0001-0000-4000-8000-000000000001";
	const closed = "01cc0002-0000-4000-8000-000000000002";
	// One conversation a live window holds, one nobody does; nothing listens on the socket.
	new LeaseStore(loops).acquire(open, liveWindow(), { sessionFile: path.join(root, "a.jsonl"), cwd: root });
	const requests = new RequestStore(loops);
	const row = (id: string, sessionId: string, ageMs: number) => plainJobRow({ id: "cron-1", sessionId, prompt: "p", cwd: root, model: undefined, thinking: undefined }, id, "cron:cron-1", "", { pid: 1, instance: "w", version: "0" }, Date.now() - ageMs);
	requests.append(row("run-1", open, 5 * 60_000));
	requests.append({ ...row("run-2", open, 60_000), attempts: 3, last_error: "boom" });
	requests.append(row("run-3", closed, 30_000));
	const lines: string[] = [];
	await withEnv({ PI_LOOPS_DIR: loops, PI_CODING_AGENT_DIR: path.join(root, "agent"), PI_LOOPS_HOST: undefined }, async () => {
		assert.equal(await runCli(["status"], (l) => void lines.push(l)), 1, "down is still exit 1");
	});
	assert.match(lines[0], /^pi-loops is not running/);
	assert.deepEqual(lines.slice(1), ["  3 messages waiting for 2 conversations, 1 could not be delivered", `    01cc0001-0000: 2 waiting · oldest 5m · 1 could not be delivered · open in pid ${process.pid}`, "    01cc0002-0000: 1 waiting · oldest 30s · closed"]);
	// With nothing queued the command says what it always said, and no more.
	fs.rmSync(path.join(loops, "requests"), { recursive: true });
	lines.length = 0;
	await withEnv({ PI_LOOPS_DIR: loops, PI_CODING_AGENT_DIR: path.join(root, "agent"), PI_LOOPS_HOST: undefined }, () => runCli(["status"], (l) => void lines.push(l)));
	assert.equal(lines.length, 1, lines.join("\n"));
});

test("pi-loops status says when pi-loops tries again in local time, as every other stamp it prints", async () => {
	const root = tmp("pi-loops-status-");
	const loops = path.join(root, "loops");
	fs.mkdirSync(loops, { recursive: true });
	recordSpawn(loops, { kind: "attempt", by: 1 });
	const log = recordSpawn(loops, { kind: "outcome", by: 1, outcome: "died", error: "boom" });
	const lines: string[] = [];
	await withEnv({ PI_LOOPS_DIR: loops, PI_CODING_AGENT_DIR: path.join(root, "agent"), PI_LOOPS_HOST: undefined }, async () => {
		assert.equal(await runCli(["status"], (l) => void lines.push(l)), 1);
	});
	assert.equal(lines[0], `pi-loops is not running: it could not start (boom); retrying after ${formatLocal(Date.parse(log.notBefore!))}`);
});

test("[handover] pi-loops status says why pi-loops last went away, for an hour after a crash and when nothing else explains it", async () => {
	// A version that crashes after it took over leaves no background until a pi opens: with no window
	// open, this line is the only word of it.
	const status = async (loops: string) => {
		const lines: string[] = [];
		await withEnv({ PI_LOOPS_DIR: loops, PI_CODING_AGENT_DIR: path.join(path.dirname(loops), "agent"), PI_LOOPS_HOST: undefined }, async () => {
			assert.equal(await runCli(["status"], (l) => void lines.push(l)), 1);
		});
		return lines;
	};
	const plain = "pi-loops is not running (a pi window starts it when there is work to run)";
	const crashed = path.join(tmp("pi-loops-status-"), "loops");
	fs.mkdirSync(crashed, { recursive: true });
	recordCrash(crashed, "pi-loops crashed: boom; see host.log", Date.now() - 5 * 60_000);
	assert.deepEqual(await status(crashed), [`${plain} (last: pi-loops crashed: boom; see host.log)`]);
	// An hour later it is history, and the line is the one it always was.
	const old = path.join(tmp("pi-loops-status-"), "loops");
	fs.mkdirSync(old, { recursive: true });
	recordCrash(old, "pi-loops crashed: boom; see host.log", Date.now() - CRASH_SAID_MS - 1000);
	assert.deepEqual(await status(old), [plain]);
	// Another reason is said alone: a stop by hand needs no crash beside it.
	fs.writeFileSync(path.join(crashed, "ui.json"), JSON.stringify({ host: "stopped" }));
	const stopped = await status(crashed);
	assert.equal(stopped.length, 1);
	assert.equal(stopped[0].includes("(last:"), false, stopped[0]);
	// The rule by itself.
	const at = Date.parse("2026-11-29T10:00:00Z");
	const log = (ageMs: number, lastError?: string) => ({ crashes: ["2026-11-01T00:00:00.000+00:00", new Date(at - ageMs).toISOString()], lastError });
	assert.equal(recentCrashReason(log(0, "why"), at), "why");
	assert.equal(recentCrashReason(log(CRASH_SAID_MS - 1, "why"), at), "why");
	assert.equal(recentCrashReason(log(CRASH_SAID_MS, "why"), at), undefined);
	assert.equal(recentCrashReason(log(1000), at), undefined, "a start that came up since cleared the reason");
	assert.equal(recentCrashReason({ lastError: "a start that failed" }, at), undefined, "no crash: the backoff's own line says that one");
	assert.equal(recentCrashReason({ crashes: [], lastError: "why" }, at), undefined);
	assert.equal(CRASH_SAID_MS, 60 * 60_000);
});

test("a FIFO in requests/ or leases/ does not hang a reader", { timeout: 10_000 }, () => {
	const dir = tmp("pi-loops-fifo-");
	fs.mkdirSync(path.join(dir, "requests"), { recursive: true });
	fs.mkdirSync(path.join(dir, "leases"), { recursive: true });
	const sid = "01aa0000-0000-7000-8000-000000000001";
	spawnSync("mkfifo", [path.join(dir, "requests", `${sid}.jsonl`), path.join(dir, "leases", `${sid}.json`)]);
	assert.deepEqual(new RequestStore(dir).list(sid), []);
	assert.equal(new LeaseStore(dir).read(sid), undefined);
});

test("what pi-loops prints once the page has the conversation: one link, and what the browser did", () => {
	const url = "http://127.0.0.1:4173/c/424aba43/";
	// No pairing code: one armed on every launch could be burned by any local process. pi-loops pair arms one.
	// No token either: what is printed stays in scrollback, and the token is a shell (found in round 3).
	assert.equal(pageLink({ url, copyKey: "c0ffee00", key: true }), "http://127.0.0.1:4173/c/424aba43/?open=c0ffee00", "the link a new browser gets in with");
	assert.deepEqual(pageOutcomeLines({ outcome: "opened", key: true }), ["  opened in your browser"]);
	assert.deepEqual(pageOutcomeLines({ outcome: "failed", key: true }), ["  could not open a browser here; open the link above (it works once, for 10 minutes)"]);
	assert.deepEqual(pageOutcomeLines({ outcome: "remote", key: true }), ["  open the link above in a browser on this machine"]);
	assert.deepEqual(pageOutcomeLines({ outcome: "unconfirmed", key: true }), ["  if no browser opened, open the link above (it works once, for 10 minutes)"], "an opener that exits 0 without loading the page, as rundll32 does");
	assert.deepEqual(pageOutcomeLines({ outcome: "not-asked", key: true }), ["  open the link above in a browser (it works once, for 10 minutes)"], "--no-open");
	// No key: bare pi-loops with no terminal, where a redirected stdout would keep it.
	assert.equal(pageLink({ url, copyKey: "c0ffee00", key: false }), url);
	assert.deepEqual(pageOutcomeLines({ outcome: "not-asked", key: false, ignoredArgs: ["--model", "x"] }), [
		"  pi-loops open prints a link that signs a browser in",
		"  this conversation was already open; --model was not applied",
	]);
	assert.equal(pageOutcomeLines({ outcome: "opened", key: true, ignoredArgs: ["--model", "x", "--thinking", "high"] }).at(-1), "  this conversation was already open; --model --thinking were not applied");
});

test("/pi-loops web asks for this conversation once pi has saved it, and for the project's page before", () => {
	const cwd = tmp("pi-loops-web-here-");
	const file = path.join(cwd, "2026-11-10T00-00-00-000Z_01aa.jsonl");
	const here = { cwd, sessionId: "01aa", sessionFile: file };
	// Before the first answer pi has a path and no file; under --no-session it has neither. The id
	// would open "nothing saved yet" or a second, empty conversation under the same id.
	assert.deepEqual(webPageRequest(here), { cwd, piArgs: [] }, "nothing saved yet");
	assert.deepEqual(webPageRequest({ cwd, sessionId: "01aa" }), { cwd, piArgs: [] }, "--no-session");
	fs.writeFileSync(file, "{}\n");
	assert.deepEqual(webPageRequest(here), { cwd, sessionId: "01aa", sessionFile: file, piArgs: [] }, "saved: this conversation");
	assert.deepEqual(webPageRequest({ cwd, sessionFile: file }), { cwd, piArgs: [] }, "no id to ask for");
});

test("pi-loops open is a word of its own: it takes no pi arguments and has its usage", async () => {
	assert.equal(cliRoute(["open"]), "subcommand");
	assert.equal(cliRoute(["open", "--help"]), "help");
	await assert.rejects(runCli(["open", "--model", "x"], () => {}), /open does not take --model/);
	await assert.rejects(runCli(["open", "now"], () => {}), /open: unexpected argument "now"/);
	const said: string[] = [];
	assert.equal(await runCli(["open", "--help"], (l) => said.push(l)), 0);
	assert.match(said.join("\n"), /^pi-loops open \[--cwd <dir>\] \[--loops-dir <dir>\]\n {4}Open the page/);
});

test("the page's address flags are refused with the config.toml lines that replace them", async () => {
	assert.deepEqual(pageFlagRefusal(["--web", "--port", "4200"]), ["pi-loops: the page outlives this command, so its address is set in config.toml:", "  [page]", "  port = 4200", "then: pi-loops restart"]);
	assert.deepEqual(pageFlagRefusal(["--host=0.0.0.0", "--allow-host", "box.example,pi.example"]), ["pi-loops: the page outlives this command, so its address is set in config.toml:", "  [page]", '  host = "0.0.0.0"', '  allow_host = ["box.example", "pi.example"]', "then: pi-loops restart"]);
	assert.deepEqual(pageFlagRefusal(["--port", "--allow-host"]), ["pi-loops: the page outlives this command, so its address is set in config.toml:", "  [page]", "  port = 4200", '  allow_host = ["name"]', "then: pi-loops restart"], "a flag with no value gets the example");
	assert.deepEqual(pageFlagRefusal(["--no-auth"]), ["pi-loops: --no-auth is gone in 0.24: the page is always on and always behind its token"]);
	assert.equal(pageFlagRefusal(["--web", "--no-open", "--loops-dir", "/l"]), undefined);

	const root = tmp("pi-loops-launch-");
	await withEnv({ PI_LOOPS_DIR: path.join(root, "loops"), PI_CODING_AGENT_DIR: path.join(root, "agent") }, async () => {
		const said = async (argv: string[]) => {
			const lines: string[] = [];
			const code = await runCli(argv, (l) => void lines.push(l));
			return { code, lines };
		};
		assert.deepEqual(await said(["--web", "--port", "4200"]), { code: 2, lines: ["pi-loops: the page outlives this command, so its address is set in config.toml:", "  [page]", "  port = 4200", "then: pi-loops restart"] });
		assert.deepEqual(await said(["--web", "--no-auth"]), { code: 2, lines: ["pi-loops: --no-auth is gone in 0.24: the page is always on and always behind its token"] });
		assert.deepEqual(await said(["--web", "--session", "abc", "--", "--model", "x"]), { code: 2, lines: ["pi-loops: --session goes to pi, so it belongs after --: pi-loops --web -- --session abc --model x"] });
		assert.deepEqual(await said(["--web", "--resume"]), { code: 2, lines: ["pi-loops: --resume is pi's picker, which the page has as /resume; pi-loops --session <id> opens one by id"] });
		assert.deepEqual(await said(["--web", "-r"]), { code: 2, lines: ["pi-loops: --resume is pi's picker, which the page has as /resume; pi-loops --session <id> opens one by id"] });
		assert.deepEqual(await said(["--web", "--", "--session", "nope"]), { code: 1, lines: ["pi-loops: no session with id nope"] });
		assert.equal(fs.existsSync(path.join(root, "loops", HOST_SERVICE_FILE)), false, "nothing was started for any of them");
	});
});

test("--continue and --session name a conversation pi already has, and leave pi's other arguments", () => {
	const root = tmp("pi-loops-target-");
	const dir = path.join(root, "proj");
	fs.mkdirSync(dir);
	const session = (id: string, cwd: string, ageMs: number) => {
		const f = path.join(dir, `${id}.jsonl`);
		fs.writeFileSync(f, `${JSON.stringify({ type: "session", version: 3, id, cwd })}\n`);
		const t = new Date(Date.now() - ageMs);
		fs.utimesSync(f, t, t);
		return f;
	};
	const older = session("0b000000-0000-4000-8000-000000000001", "/work/api", 60_000);
	const newer = session("0b000000-0000-4000-8000-000000000002", "/work/api", 1_000);
	assert.deepEqual(pageTarget(["--model", "x"], "/work/api", root), { piArgs: ["--model", "x"] });
	assert.deepEqual(pageTarget(["-c", "--model", "x"], "/work/api", root), { sessionId: "0b000000-0000-4000-8000-000000000002", sessionFile: newer, piArgs: ["--model", "x"] });
	assert.deepEqual(pageTarget(["--continue"], "/work/api", root), { sessionId: "0b000000-0000-4000-8000-000000000002", sessionFile: newer, piArgs: [] });
	assert.deepEqual(pageTarget(["--session", "0b000000-0000-4000-8000-000000000001"], "/elsewhere", root), { sessionId: "0b000000-0000-4000-8000-000000000001", sessionFile: older, piArgs: [] });
	assert.deepEqual(pageTarget(["--session=0b000000-0000-4000-8000-00000000000"], "/elsewhere", root), { error: "session id 0b000000-0000-4000-8000-00000000000 is ambiguous (2 matches)" });
	assert.deepEqual(pageTarget(["--session", "nope"], "/work/api", root), { error: "no session with id nope" });
});

/**
 * A pi-loops in the background as the CLI sees one: a live process whose argv carries the record's
 * entry, its record, and the socket answering with `handlers`.
 */
async function fakeBackground(dir: string, record: Partial<HostServiceRecord>, handlers: Partial<HostChannelHandlers> = {}) {
	fs.mkdirSync(dir, { recursive: true });
	const entry = path.join(dir, "fake-host-entry.mjs");
	fs.writeFileSync(entry, "setInterval(() => {}, 1e9);\n");
	const proc = spawn(process.execPath, [entry], { stdio: "ignore" });
	await new Promise((r) => proc.once("spawn", r));
	const exited = new Promise((r) => proc.once("exit", r));
	const rec: HostServiceRecord = { v: 1, pid: proc.pid!, startedAt: new Date().toISOString(), version: PI_LOOPS_VERSION, entry, node: process.execPath, dir, socket: path.join(dir, "host-service.sock"), token: "t".repeat(32), managed: "spawned", ...record };
	const write = () => fs.writeFileSync(path.join(dir, HOST_SERVICE_FILE), JSON.stringify(rec));
	const server = serveHostChannel(dir, {
		status: () => ({ pid: rec.pid }) as any,
		stopRun: () => ({ finished: true }),
		abortCheck: () => false,
		stop: () => undefined,
		run: async () => true,
		ring: () => undefined,
		pageOpen: async () => ({ error: "not in this test" }),
		pair: () => ({ error: "not in this test" }),
		...handlers,
	});
	await new Promise((r) => setTimeout(r, 60));
	return {
		rec,
		write,
		kill: () => proc.kill("SIGKILL"),
		close: async () => {
			server.close();
			proc.kill("SIGKILL");
			await exited;
		},
	};
}

test("a page launch under [host] auto = false starts pi-loops, which stays while a page pi or tab is open and leaves with the last of them", () => {
	// Found on a75ea1c: the launch passed `asked`, so the process it started carried PI_LOOPS_HOST_ASKED
	// and stayed after the last window, tab and page pi were gone.
	const launch = pageLaunchHost("/loops");
	const ensure = (spawns: { attempts: never[]; notBefore?: string }) => decideEnsure({ automation: launch.automation, auto: false, stopped: launch.stopped, envOff: false, now: Date.now(), spawns, myVersion: launch.myVersion, asked: launch.asked, page: launch.page });
	assert.deepEqual(ensure({ attempts: [] }), { kind: "spawn" }, "the page is the work it starts for");
	assert.deepEqual(ensure({ attempts: [], notBefore: new Date(Date.now() + 60_000).toISOString() }), { kind: "spawn" }, "a person asking for the page is not held back by a backoff");
	const asked = hostCommand(launch).env.PI_LOOPS_HOST_ASKED === "1";
	const leaves = (w: { terminalPids?: number[]; pageChildPids?: number[]; tabs?: number }) =>
		leavesWithWindows({ auto: false, managed: "spawned", upForMs: WINDOWS_GRACE_MS, asked, windows: openWindows({ terminalPids: w.terminalPids ?? [], pageChildPids: w.pageChildPids ?? [], tabs: w.tabs ?? 0 }) });
	assert.equal(leaves({ pageChildPids: [4242] }), false, "a conversation open in the page keeps it running");
	assert.equal(leaves({ tabs: 1 }), false, "a tab on the page keeps it running");
	assert.equal(leaves({ terminalPids: [77] }), false, "a terminal window keeps it running");
	assert.equal(leaves({}), true, "the last terminal window, page pi and tab are gone: it leaves");
	assert.equal(openWindows({ terminalPids: [4242], pageChildPids: [4242], tabs: 0 }), 1, "a page pi that holds a lease is one window, not two");
});

test("a stop by hand stays when opening the page cannot start pi-loops, and nothing says loops resume", { timeout: 30_000 }, async () => {
	// Found in round 3: the launch printed "it runs again now" and cleared the stop before anything
	// could fail, then said it did not start.
	const root = tmp("pi-loops-launch-");
	const loops = path.join(root, "loops");
	fs.mkdirSync(loops, { recursive: true });
	writeUiPref(loops, "host", "stopped");
	await withEnv({ PI_LOOPS_DIR: loops, PI_CODING_AGENT_DIR: path.join(root, "agent"), PI_LOOPS_HOST: "off" }, async () => {
		const lines: string[] = [];
		assert.equal(await runCli(["--web"], (l) => void lines.push(l)), 1);
		assert.equal(lines.some((l) => l.includes("runs again now")), false, "nothing resumed, so nothing says so");
		assert.match(lines.join("\n"), /did not start/);
		assert.equal(readUiPrefs(loops).host, "stopped", "and the stop is as it was");
	});
});

test("pi-loops asks the running pi-loops to open the conversation, prints its page and exits 0", { timeout: 30_000 }, async () => {
	const root = tmp("pi-loops-launch-");
	const loops = path.join(root, "loops");
	const agent = path.join(root, "agent");
	const sessionId = "0c000000-0000-4000-8000-000000000001";
	fs.mkdirSync(path.join(agent, "sessions", "proj"), { recursive: true });
	const sessionFile = path.join(agent, "sessions", "proj", `${sessionId}.jsonl`);
	fs.writeFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: sessionId, cwd: process.cwd() })}\n`);
	const asked: unknown[] = [];
	let answer: Awaited<ReturnType<HostChannelHandlers["pageOpen"]>> = { url: "http://127.0.0.1:4173/c/new1/", sessionId: "new1", openKey: "k1" };
	const bg = await fakeBackground(loops, { url: "http://127.0.0.1:4173/" }, {
		pageOpen: async (req) => {
			asked.push(req);
			return { ...answer, ...(req.copyKey ? { copyKey: "c1" } : {}) };
		},
	});
	bg.write();
	try {
		await withEnv({ PI_LOOPS_DIR: loops, PI_CODING_AGENT_DIR: agent, PI_LOOPS_HOST: undefined }, async () => {
			const lines: string[] = [];
			assert.equal(await runCli(["--web", "--model", "x"], (l) => void lines.push(l)), 0);
			assert.deepEqual(lines, ["pi-loops: http://127.0.0.1:4173/c/new1/", "  pi-loops open prints a link that signs a browser in"]);
			assert.deepEqual(asked, [{ cwd: process.cwd(), sessionId: undefined, sessionFile: undefined, piArgs: ["--model", "x"] } satisfies Omit<PageOpenRequest, "op">]);

			// pi-loops open: the same page-open; a project with no conversation yet gets a new one. Its
			// keyed link is printed with no terminal too: printing it is what the command is for.
			lines.length = 0;
			asked.length = 0;
			assert.equal(await runCli(["open", "--cwd", root], (l) => void lines.push(l)), 0);
			assert.deepEqual(lines, ["pi-loops: http://127.0.0.1:4173/c/new1/?open=c1", "  open the link above in a browser (it works once, for 10 minutes)"]);
			assert.deepEqual(asked, [{ cwd: root, sessionId: undefined, sessionFile: undefined, piArgs: [], copyKey: true }]);
			lines.length = 0;
			asked.length = 0;
			assert.equal(await runCli(["open"], (l) => void lines.push(l)), 0);
			assert.deepEqual(asked, [{ cwd: process.cwd(), sessionId, sessionFile, piArgs: [], copyKey: true }], "a project with a conversation gets its newest, not a new one");

			lines.length = 0;
			asked.length = 0;
			answer = { url: `http://127.0.0.1:4173/c/${sessionId}/`, sessionId, openKey: "k2", reused: true, ignoredArgs: ["--model", "x"] };
			assert.equal(await runCli(["--web", "--", "--session", sessionId.slice(0, 12), "--model", "x"], (l) => void lines.push(l)), 0);
			assert.deepEqual(asked, [{ cwd: process.cwd(), sessionId, sessionFile, piArgs: ["--model", "x"] }], "the id is resolved here and taken out of pi's arguments");
			assert.deepEqual(lines, [`pi-loops: http://127.0.0.1:4173/c/${sessionId}/`, "  pi-loops open prints a link that signs a browser in", "  this conversation was already open; --model was not applied"]);

			lines.length = 0;
			asked.length = 0;
			assert.equal(await runCli(["--web", "--mode", "json"], (l) => void lines.push(l)), 1);
			assert.deepEqual(lines, ["pi-loops: --mode would make the child something other than a window"], "the refusal is printed as pi-loops said it");
			assert.deepEqual(asked, [], "and nothing was opened");

			// --api-key: refused here, before pi-loops is asked for anything.
			lines.length = 0;
			asked.length = 0;
			assert.equal(await runCli(["--web", "--", "--api-key", "sk-x"], (l) => void lines.push(l)), 1);
			assert.deepEqual(lines, [`pi-loops: ${API_KEY_REFUSAL}`]);
			assert.deepEqual(asked, [], "nothing was asked of pi-loops");

			// A stop by hand: opening the page starts pi-loops again, and says so before the address.
			lines.length = 0;
			answer = { url: "http://127.0.0.1:4173/c/new1/", sessionId: "new1", openKey: "k3" };
			writeUiPref(loops, "host", "stopped");
			assert.equal(await runCli(["--web"], (l) => void lines.push(l)), 0);
			assert.deepEqual(lines, ["pi-loops was stopped by hand; it runs again now (loops and rules resume)", "pi-loops: http://127.0.0.1:4173/c/new1/", "  pi-loops open prints a link that signs a browser in"]);
			assert.equal(readUiPrefs(loops).host, undefined, "the stop is lifted");

			lines.length = 0;
			answer = { error: "6 conversations are open in the page and none of them is idle; close one to open another" };
			assert.equal(await runCli(["--web"], (l) => void lines.push(l)), 1);
			assert.deepEqual(lines, ["pi-loops: 6 conversations are open in the page and none of them is idle; close one to open another"]);
		});
		// --loops-dir names the directory as it does for pi-loops itself, over PI_LOOPS_DIR.
		answer = { url: "http://127.0.0.1:4173/c/new1/", sessionId: "new1", openKey: "k4" };
		await withEnv({ PI_LOOPS_DIR: path.join(root, "elsewhere"), PI_CODING_AGENT_DIR: agent, PI_LOOPS_HOST: "off" }, async () => {
			const lines: string[] = [];
			asked.length = 0;
			assert.equal(await runCli(["open", "--cwd", root, "--loops-dir", loops], (l) => void lines.push(l)), 0);
			assert.deepEqual(lines, ["pi-loops: http://127.0.0.1:4173/c/new1/?open=c1", "  open the link above in a browser (it works once, for 10 minutes)"]);
			assert.equal(asked.length, 1, "the page in --loops-dir was asked");
		});
	} finally {
		await bg.close();
	}
});

test("pi-loops asks for the conversation as soon as pi-loops has its record, before the page has an address, and prints the address the answer carries", { timeout: 30_000 }, async () => {
	const root = tmp("pi-loops-launch-");
	const loops = path.join(root, "loops");
	let waiting: (() => void) | undefined;
	const bg = await fakeBackground(loops, {}, {
		pageOpen: async () => {
			if (!waiting) return { url: "http://127.0.0.1:4173/c/new1/", sessionId: "new1", openKey: "k1" };
			waiting();
			return { error: "the page is waiting for 127.0.0.1:4173 (an older pi-loops page holds it)" };
		},
	});
	// A moved loops directory binds 4173 only when config.toml says so.
	fs.writeFileSync(path.join(loops, "config.toml"), "[page]\nport = 4173\n");
	bg.write();
	try {
		await withEnv({ PI_LOOPS_DIR: loops, PI_CODING_AGENT_DIR: path.join(root, "agent"), PI_LOOPS_PAGE_PORT: undefined, PI_LOOPS_HOST: undefined }, async () => {
			const lines: string[] = [];
			const t0 = Date.now();
			assert.equal(await runCli(["--web"], (l) => void lines.push(l)), 0);
			assert.ok(Date.now() - t0 < 3_000, "no wait for the record to carry the page's address");
			assert.deepEqual(lines, ["pi-loops: http://127.0.0.1:4173/c/new1/", "  pi-loops open prints a link that signs a browser in"]);

			// The bind lost the port while the conversation was asked for: the record says why, as before.
			waiting = () => {
				bg.rec.pageWaiting = { reason: "older-page", since: new Date().toISOString() };
				bg.write();
			};
			lines.length = 0;
			assert.equal(await runCli(["--web"], (l) => void lines.push(l)), 1);
			assert.deepEqual(lines, ["pi-loops: an older pi-loops page is still open on 127.0.0.1:4173; quit it (Ctrl-C in its terminal) and this page takes its place within 30 seconds"]);
		});
	} finally {
		await bg.close();
	}
});

test("pi-loops says what it waits for when opening the conversation takes more than 3 s", { timeout: 30_000 }, async () => {
	const root = tmp("pi-loops-launch-");
	const loops = path.join(root, "loops");
	const answer = { url: "http://127.0.0.1:4173/c/new1/", sessionId: "new1", openKey: "k1" };
	const bg = await fakeBackground(loops, { url: "http://127.0.0.1:4173/" }, { pageOpen: () => new Promise((r) => setTimeout(() => r(answer), 3_300)) });
	bg.write();
	const said: string[] = [];
	const write = process.stderr.write;
	process.stderr.write = ((chunk: string | Uint8Array) => (said.push(String(chunk)), true)) as typeof process.stderr.write;
	try {
		await withEnv({ PI_LOOPS_DIR: loops, PI_CODING_AGENT_DIR: path.join(root, "agent"), PI_LOOPS_HOST: undefined }, async () => {
			const lines: string[] = [];
			assert.equal(await runCli(["--web"], (l) => void lines.push(l)), 0);
			assert.equal(lines[0], "pi-loops: http://127.0.0.1:4173/c/new1/");
		});
	} finally {
		process.stderr.write = write;
		await bg.close();
	}
	assert.deepEqual(said, ["waiting for pi-loops to open the conversation…\n"]);
});

test("the address a held-port line names is the one pi-loops binds, and no port it does not bind", async () => {
	const root = tmp("pi-loops-address-");
	const agent = path.join(root, "agent");
	const loops = path.join(root, "loops");
	fs.mkdirSync(loops, { recursive: true });
	await withEnv({ PI_CODING_AGENT_DIR: agent, PI_LOOPS_PAGE_PORT: undefined }, () => {
		assert.equal(pageAddress(loops), "127.0.0.1 (on a free port; pi-loops status names it)", "a moved loops directory does not bind 4173");
		fs.mkdirSync(path.join(agent, "loops"), { recursive: true });
		assert.equal(pageAddress(path.join(agent, "loops")), "127.0.0.1:4173", "the default one does");
		fs.writeFileSync(path.join(loops, "config.toml"), "[page]\nport = 4200\n");
		assert.equal(pageAddress(loops), "127.0.0.1:4200", "[page] port, for any directory");
	});
	await withEnv({ PI_CODING_AGENT_DIR: agent, PI_LOOPS_PAGE_PORT: "4300" }, () => assert.equal(pageAddress(loops), "127.0.0.1:4300", "the environment wins"));
});

test("a port another page or another program holds is said, with nothing opened", { timeout: 30_000 }, async () => {
	for (const [reason, line] of [
		["older-page", "pi-loops: an older pi-loops page is still open on 127.0.0.1:4173; quit it (Ctrl-C in its terminal) and this page takes its place within 30 seconds"],
		["other-program", "pi-loops: 127.0.0.1:4173 is used by another program; set [page] port in config.toml, then pi-loops restart"],
	] as const) {
		const root = tmp("pi-loops-launch-");
		const loops = path.join(root, "loops");
		let opened = 0;
		const bg = await fakeBackground(loops, { pageWaiting: { reason, since: new Date().toISOString() } }, { pageOpen: async () => (opened++, { error: "no" }) });
		// A moved loops directory binds 4173 only when config.toml says so.
		fs.writeFileSync(path.join(loops, "config.toml"), "[page]\nport = 4173\n");
		bg.write();
		try {
			await withEnv({ PI_LOOPS_DIR: loops, PI_CODING_AGENT_DIR: path.join(root, "agent"), PI_LOOPS_PAGE_PORT: undefined, PI_LOOPS_HOST: undefined }, async () => {
				const lines: string[] = [];
				assert.equal(await runCli(["--web"], (l) => void lines.push(l)), 1);
				assert.deepEqual(lines, [line]);
				assert.equal(opened, 0, "no conversation was asked for");
			});
		} finally {
			await bg.close();
		}
	}
});

test("pi-loops start while a window is starting it waits for that start and reports it running", { timeout: 30_000 }, async () => {
	const root = tmp("pi-loops-start-");
	const loops = path.join(root, "loops");
	fs.mkdirSync(loops, { recursive: true });
	recordSpawn(loops, { kind: "attempt", by: process.pid });
	const bg = await fakeBackground(loops, {});
	setTimeout(bg.write, 500);
	try {
		await withEnv({ PI_LOOPS_DIR: loops, PI_CODING_AGENT_DIR: path.join(root, "agent"), PI_LOOPS_HOST: undefined }, async () => {
			const lines: string[] = [];
			assert.equal(await runCli(["start"], (l) => void lines.push(l)), 0);
			assert.deepEqual(lines, ["pi-loops is running"]);
		});
	} finally {
		await bg.close();
	}
});

test("[upgrade-hold] pi-loops start after an upgrade says the pause after its line while an older pi-loops runs here, whether it started pi-loops or found it running; with nothing older it ends the pause and says nothing of it", { timeout: 30_000 }, async () => {
	for (const [already, older] of [[false, true], [true, true], [false, false], [true, false]] as const) {
		const root = tmp("pi-loops-start-held-");
		const loops = path.join(root, "loops");
		fs.mkdirSync(loops, { recursive: true });
		if (older) holdWithOlder(loops);
		else holdUpgrade(loops);
		if (!already) recordSpawn(loops, { kind: "attempt", by: process.pid });
		const bg = await fakeBackground(loops, {});
		if (already) bg.write();
		else setTimeout(bg.write, 500);
		try {
			await withEnv({ PI_LOOPS_DIR: loops, PI_CODING_AGENT_DIR: path.join(root, "agent"), PI_LOOPS_HOST: undefined }, async () => {
				const lines: string[] = [];
				assert.equal(await runCli(["start"], (l) => void lines.push(l)), 0);
				assert.deepEqual(lines, [already ? "pi-loops is already running" : "pi-loops is running", ...(older ? [holdLine([process.pid])] : [])]);
				assert.equal(upgradeHeld(loops), older);
			});
		} finally {
			await bg.close();
		}
	}
});

test("pi-loops stop says the page's conversations closed with it", { timeout: 30_000 }, async () => {
	const root = tmp("pi-loops-stop-");
	const loops = path.join(root, "loops");
	let kill = () => undefined as unknown;
	const bg = await fakeBackground(loops, { url: "http://127.0.0.1:4173/" }, { status: () => ({ pid: 1, pageOpen: 2 }) as any, stop: () => void kill() });
	kill = bg.kill;
	bg.write();
	try {
		await withEnv({ PI_LOOPS_DIR: loops, PI_CODING_AGENT_DIR: path.join(root, "agent"), PI_LOOPS_HOST: undefined }, async () => {
			const lines: string[] = [];
			assert.equal(await runCli(["stop"], (l) => void lines.push(l)), 0);
			assert.deepEqual(lines, ["asked pi-loops to stop; nothing starts it again until pi-loops start, /pi-loops start or pi-loops opening the page", "  the page and its 2 open conversations closed with it; pi-loops start opens it again"]);
		});
	} finally {
		await bg.close();
	}
});

test("pi-loops restart asks for a restart and pi-loops stop for a plain stop", { timeout: 30_000 }, async () => {
	const said = async (verb: string) => {
		const root = tmp("pi-loops-restart-");
		const loops = path.join(root, "loops");
		const reasons: string[] = [];
		const lines: string[] = [];
		let kill = () => undefined as unknown;
		const bg = await fakeBackground(loops, {}, { stop: (reason) => void (reasons.push(reason), kill()) });
		kill = bg.kill;
		bg.write();
		try {
			// PI_LOOPS_HOST=off: the start after the restart's stop starts nothing real.
			await withEnv({ PI_LOOPS_DIR: loops, PI_CODING_AGENT_DIR: path.join(root, "agent"), PI_LOOPS_HOST: "off" }, () => runCli([verb], (l) => void lines.push(l)));
		} finally {
			await bg.close();
		}
		return { reasons, lines };
	};
	const restart = await said("restart");
	assert.deepEqual(restart.reasons, ["restart"], "it lets a turn in the page finish");
	assert.equal(restart.lines[0], "waiting up to 2 min for a turn in the browser page to finish…", "and says so before it waits");
	assert.equal(RESTART_WAIT_LINE, restart.lines[0]);
	const stop = await said("stop");
	assert.deepEqual(stop.reasons, ["stop"], "it does not");
	assert.ok(!stop.lines.includes(RESTART_WAIT_LINE));
});

test("pi-loops pair prints a code and the addresses another device can open", { timeout: 30_000 }, async () => {
	const root = tmp("pi-loops-pair-");
	const loops = path.join(root, "loops");
	let addresses = ["http://192.168.1.5:4173/", "http://100.101.1.2:4173/"];
	let asked = 0;
	const bg = await fakeBackground(loops, { url: "http://127.0.0.1:4173/" }, {
		pair: () => {
			asked++;
			return { code: "482913", addresses };
		},
	});
	try {
		await withEnv({ PI_LOOPS_DIR: loops, PI_CODING_AGENT_DIR: path.join(root, "agent"), PI_LOOPS_HOST: undefined }, async () => {
			const said = async () => {
				const lines: string[] = [];
				const code = await runCli(["pair"], (l) => void lines.push(l));
				return { code, lines };
			};
			assert.deepEqual(await said(), { code: 1, lines: ["pi-loops is not running; pi-loops start starts it"] });
			assert.equal(asked, 0, "nothing armed a code");
			bg.write();
			assert.deepEqual(await said(), {
				code: 0,
				lines: ["pairing code for another device: 482913 (10 minutes)", "  on that device, open http://192.168.1.5:4173/ and type it", "  on that device, open http://100.101.1.2:4173/ and type it"],
			});
			addresses = [];
			assert.deepEqual(await said(), {
				code: 0,
				lines: ["pairing code for another device: 482913 (10 minutes)", "  only this machine can reach http://127.0.0.1:4173/: tailscale serve, or [page] host in config.toml, gives that device an address"],
			});
		});
	} finally {
		await bg.close();
	}
});

test("a launch says opened only when a browser spent the key, and does not wait on a slow opener to say so", async () => {
	const dir = tmp("pi-loops-outcome-");
	const file = () => { const f = path.join(dir, `${Math.random()}.html`); fs.writeFileSync(f, "x"); return f; };
	const sleep = (ms: number) => delay(ms);
	const a = file();
	const t0 = Date.now();
	assert.equal(await openOutcome("t", a, async () => { setTimeout(() => fs.rmSync(a), 50); await sleep(3000); return true; }, 2000), "opened", "the key is spent while the opener still runs");
	assert.ok(Date.now() - t0 < 1000, "opened is said as soon as the key is spent");
	assert.equal(await openOutcome("t", file(), async () => true, 300), "unconfirmed", "an opener that exits 0 and loads nothing, as rundll32 does");
	assert.equal(await openOutcome("t", file(), async () => false, 300), "failed", "every opener failed");
	const t1 = Date.now();
	assert.equal(await keySpent(file(), 3000, () => true), false);
	assert.ok(Date.now() - t1 < 500, "the key watch stops once told to, so a failed opener does not hold the prompt");
});

test("--tui --loops-dir hands the directory to pi's extension, and --open and --version are not swallowed", { skip: process.platform === "win32" && "Windows cannot spawn a shell-script PI_BIN without a shell" }, async () => {
	const dir = tmp("pi-loops-cli-");
	const record = path.join(dir, "argv");
	const fakePi = path.join(dir, "pi");
	fs.writeFileSync(fakePi, `#!/bin/sh\necho "PI_LOOPS_DIR=\${PI_LOOPS_DIR:-unset} args=$*" > ${JSON.stringify(record)}\n`, { mode: 0o755 });
	const scratch = path.join(dir, "loops");
	// With PI_LOOPS_DIR unset the launcher reads the default loops directory: point pi's agent
	// directory at this test's own, or the developer's saved model and thinking level join pi's argv.
	await withEnv({ PI_BIN: fakePi, PI_LOOPS_DIR: undefined, PI_CODING_AGENT_DIR: path.join(dir, "agent") }, async () => {
		assert.equal(await runCli(["--tui", "--loops-dir", scratch, "--open", "--model", "x"], () => undefined), 0);
		assert.equal(fs.readFileSync(record, "utf8").trim(), `PI_LOOPS_DIR=${scratch} args=--open --model x`);
		const said: string[] = [];
		assert.equal(await runCli(["--version"], (l) => said.push(l)), 0);
		assert.equal(await runCli(["-v"], (l) => said.push(l)), 0);
		assert.deepEqual(said, [`pi-loops v${PI_LOOPS_VERSION}`, `pi-loops v${PI_LOOPS_VERSION}`]);
		assert.equal(await runCli(["--tui", "--", "--version"], () => undefined), 0);
		assert.equal(fs.readFileSync(record, "utf8").trim(), "PI_LOOPS_DIR=unset args=--version", "after -- it is still pi's");
	});
});

test("the usage and docs/cli.md name sessions --cwd and pi-loops help", async () => {
	const usage: string[] = [];
	assert.equal(await runCli(["help"], (l) => usage.push(l)), 0);
	const docs = fs.readFileSync(path.join(process.cwd(), "docs", "cli.md"), "utf8");
	assert.match(usage.join("\n"), /pi-loops sessions \[--all\] \[--limit <n>\] \[--cwd <dir>\]/);
	assert.match(docs, /pi-loops sessions \[--all\] \[--limit <n>\] \[--cwd <dir>\]/);
	assert.match(docs, /`pi-loops help`/);
	assert.match(docs, /`pi-loops --version`/);
});

test("the CLI loads without pi's SDK: only the verb that needs it imports it, so every command answers in a fraction of a second", () => {
	// Run without the hook that resolves pi's packages: an import of the SDK anywhere on the CLI's
	// load path fails here instead of costing every `pi-loops status` about a second.
	const r = spawnSync(process.execPath, ["--input-type=module", "-e", 'const { runCli } = await import("./src/cli.ts"); process.exitCode = await runCli(["--version"]);'], { cwd: process.cwd(), encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "" } });
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.stdout.trim(), `pi-loops v${PI_LOOPS_VERSION}`);
});

test("[upgrade-hold] pi-loops status says the upgrade's pause first; pi-loops resume refuses while pi-loops 0.22 still runs here, then ends it", async () => {
	const root = tmp("pi-loops-resume-cli-");
	const loops = path.join(root, "loops");
	fs.mkdirSync(loops, { recursive: true });
	fs.writeFileSync(path.join(loops, "upgrade-hold.json"), JSON.stringify({ at: new Date().toISOString() }));
	// pi-loops 0.22 running here: this test's own pid stands for its process.
	fs.mkdirSync(path.join(loops, "presence"));
	fs.writeFileSync(path.join(loops, "presence", "old.json"), JSON.stringify({ pid: process.pid, host: os.hostname(), instance: "i", cwd: root, kind: "interactive", heartbeatAt: new Date().toISOString() }));
	await withEnv({ PI_LOOPS_DIR: loops, PI_CODING_AGENT_DIR: path.join(root, "agent"), PI_LOOPS_HOST: "off" }, async () => {
		const status: string[] = [];
		await runCli(["status"], (l) => status.push(l));
		assert.equal(status[0], holdLine([process.pid]));
		const refused: string[] = [];
		assert.equal(await runCli(["resume"], (l) => refused.push(l)), 1);
		assert.deepEqual(refused, [`an older pi-loops still runs here (pid ${process.pid}): close that pi, or end it (kill ${process.pid}). The pause ends by itself once no older pi-loops is seen here.`]);
		assert.equal(fs.existsSync(path.join(loops, "upgrade-hold.json")), true);
		fs.rmSync(path.join(loops, "presence"), { recursive: true });
		const done: string[] = [];
		assert.equal(await runCli(["resume"], (l) => done.push(l)), 0);
		assert.equal(done[0], "pi-loops resumed: loops, plain jobs and rules run again; a loop whose slots came due during the pause runs as a loop turned on again does");
		assert.equal(fs.existsSync(path.join(loops, "upgrade-hold.json")), false);
		const again: string[] = [];
		assert.equal(await runCli(["resume"], (l) => again.push(l)), 0);
		assert.deepEqual(again, ["pi-loops is not paused"]);
		const after: string[] = [];
		await runCli(["status"], (l) => after.push(l));
		assert.equal(after.some((l) => /paused after the upgrade/.test(l)), false);
		// A pause with nothing older running: status ends it, with no resume, and says nothing of it.
		holdUpgrade(loops);
		const ended: string[] = [];
		await runCli(["status"], (l) => ended.push(l));
		assert.equal(ended.some((l) => /paused after the upgrade/.test(l)), false, ended.join("\n"));
		assert.equal(fs.existsSync(path.join(loops, "upgrade-hold.json")), false);
	});
});

test("[handover] pi-loops upgrade with nothing newer to install still asks a background that runs an older version than the copy on disk to hand over, and exits with the result", { timeout: 30_000, skip: process.platform === "win32" }, async () => {
	const root = tmp("pi-loops-upgrade-again-");
	const loops = path.join(root, "loops");
	// This copy is a checkout, so the newest release is asked of its repository: a `git` that names this version.
	const bin = path.join(root, "bin");
	fs.mkdirSync(bin);
	fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\nprintf 'aaaaaaa\\trefs/tags/v${PI_LOOPS_VERSION}\\n'\n`, { mode: 0o755 });
	// The background runs an older version: it started the copy on disk and that did not take over, or it has not looked yet.
	let asked = 0;
	const bg = await fakeBackground(loops, { version: "0.0.1" }, { handover: () => (asked++, "none") });
	bg.write();
	const upgrade = async (...flags: string[]) => {
		const lines: string[] = [];
		const code = await withEnv({ PI_LOOPS_DIR: loops, PI_CODING_AGENT_DIR: path.join(root, "agent"), PATH: `${bin}${path.delimiter}${process.env.PATH}`, PI_LOOPS_HOST: "off" }, () => runCli(["upgrade", ...flags], (l) => void lines.push(l)));
		return { code, lines };
	};
	const upToDate = [`installed: v${PI_LOOPS_VERSION}    latest: v${PI_LOOPS_VERSION}`, "already up to date"];
	try {
		assert.deepEqual(await upgrade("--check"), { code: 0, lines: upToDate });
		assert.equal(asked, 0, "--check asks nothing");
		const again = await upgrade();
		assert.equal(asked, 1, "the background is asked to hand over now");
		// This background answers that it starts nothing: the report says so, and the exit status is the report's.
		assert.deepEqual(again, { code: 1, lines: [...upToDate, `pi-loops in the background (pid ${bg.rec.pid}) still runs 0.0.1 and did not start ${PI_LOOPS_VERSION}; see ${path.join(loops, "host.log")}, or run pi-loops restart`] });
		// A background that runs this version already: nothing to ask.
		bg.rec.version = PI_LOOPS_VERSION;
		bg.write();
		assert.deepEqual(await upgrade(), { code: 0, lines: upToDate });
		assert.equal(asked, 1);
	} finally {
		await bg.close();
	}
});

// `upgrade` asks where this copy came from for its newest release. An npm install asks npm, as
// `pi update --extensions` does, so a machine that reaches npm and not GitHub still upgrades.
test("upgrade asks npm for an npm install's newest release, and GitHub for a git install or a checkout", () => {
	const repo = "https://github.com/alphacoder-v0/pi-loops";
	const npm = releaseLookup(`${AGENT_DIR}/npm/node_modules/@alphacoder-v0/pi-loops`, NAME, repo, "linux")!;
	assert.deepEqual([npm.command, ...npm.args], ["npm", "view", NAME, "version", "--json"]);
	assert.equal(npm.from, "npm");
	const npmCwd = process.platform === "win32" ? path.resolve(`${AGENT_DIR}/npm`) : `${AGENT_DIR}/npm`;
	assert.equal(npm.cwd, npmCwd, "run where the install is, so npm reads the config pi install uses");
	assert.equal(releaseLookup(`${AGENT_DIR}/npm/node_modules/@alphacoder-v0/pi-loops`, NAME, repo, "darwin")!.command, "npm");
	const win = releaseLookup(`${AGENT_DIR}/npm/node_modules/@alphacoder-v0/pi-loops`, NAME, repo, "win32")!;
	assert.deepEqual([win.command, ...win.args], ["git", "ls-remote", "--tags", "--refs", repo], "Windows asks the repository: npm there is npm.cmd, which only a shell runs");
	assert.equal(npm.fallback?.command, "git", "npm missing (pi may run another package manager): the repository is asked");
	assert.equal(npm.parse('"0.24.3"\n'), "v0.24.3", "npm's version, spelled as the release tag");
	assert.equal(npm.parse("0.24.3\n"), undefined, "not JSON: not the answer to --json");
	assert.equal(npm.parse('"0.25.0-rc.1"\n'), undefined, "a release candidate is not a release");
	assert.equal(npm.parse('["0.24.3"]'), undefined);
	assert.equal(npm.parse(""), undefined);
	for (const dir of [`${AGENT_DIR}/git/github.com/alphacoder-v0/pi-loops`, "/home/u/code/piz"]) {
		const git = releaseLookup(dir, NAME, repo)!;
		assert.deepEqual([git.command, ...git.args], ["git", "ls-remote", "--tags", "--refs", repo], dir);
		assert.equal(git.from, repo);
		assert.equal(git.parse("abc\trefs/tags/v0.24.2\ndef\trefs/tags/v0.24.3\n"), "v0.24.3");
	}
	assert.equal(releaseLookup("/home/u/code/piz", NAME, undefined), undefined, "a checkout with no repository has nowhere to ask");
});

test("upgrade's lookup is bounded: a source that does not answer in time says so instead of waiting", () => {
	const lookup = releaseLookup(`${AGENT_DIR}/npm/node_modules/@alphacoder-v0/pi-loops`, NAME, "https://github.com/alphacoder-v0/pi-loops", "linux")!;
	const seen: Array<{ command: string; timeout?: number; cwd?: string }> = [];
	const run = (answer: { status: number | null; stdout?: string; stderr?: string; error?: NodeJS.ErrnoException }) => (command: string, _args: string[], opts: { timeout: number; cwd?: string }) => {
		seen.push({ command, timeout: opts.timeout, cwd: opts.cwd });
		return { stdout: "", stderr: "", ...answer };
	};
	assert.deepEqual(readLatest(lookup, run({ status: 0, stdout: '"0.24.4"\n' })), { tag: "v0.24.4" });
	assert.equal(seen[0].timeout, RELEASE_LOOKUP_TIMEOUT_MS, "the command runs with a time limit");
	assert.equal(seen[0].cwd, lookup.cwd, "in the install's directory");
	assert.deepEqual(readLatest(lookup, run({ status: null, error: Object.assign(new Error("spawnSync npm ETIMEDOUT"), { code: "ETIMEDOUT" }) })), { error: `could not reach npm within ${RELEASE_LOOKUP_TIMEOUT_MS / 1000} s; try again, or run pi update --extensions` });
	assert.deepEqual(readLatest(lookup, run({ status: 1, stderr: "npm error 404\n" })), { error: "could not read the newest release from npm: npm error 404" });
	// npm missing: the repository answers instead, as before this change.
	const answers = [{ status: null, error: Object.assign(new Error("spawnSync npm ENOENT"), { code: "ENOENT" }) }, { status: 0, stdout: "abc\trefs/tags/v0.24.5\n" }];
	assert.deepEqual(readLatest(lookup, (c, a, o) => run(answers.shift()!)(c, a, o)), { tag: "v0.24.5" });
	assert.equal(seen.at(-1)?.command, "git");
	const noRepo = releaseLookup(`${AGENT_DIR}/npm/node_modules/@alphacoder-v0/pi-loops`, NAME, undefined, "linux")!;
	assert.deepEqual(readLatest(noRepo, run({ status: null, error: Object.assign(new Error("spawnSync npm ENOENT"), { code: "ENOENT" }) })), { error: "could not read the newest release from npm: npm is not on PATH" });
	assert.deepEqual(readLatest(lookup, run({ status: 0, stdout: "garbage\n" })), { error: "no release at npm" });
	// A git install is not moved by pi update --extensions: the hint is not given there.
	const git = releaseLookup(`${AGENT_DIR}/git/github.com/alphacoder-v0/pi-loops`, NAME, "https://github.com/alphacoder-v0/pi-loops")!;
	assert.deepEqual(readLatest(git, run({ status: null, error: Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" }) })), { error: `could not reach https://github.com/alphacoder-v0/pi-loops within ${RELEASE_LOOKUP_TIMEOUT_MS / 1000} s; try again` });
});

test("a launcher written from a pi that is not node names the node on PATH, never that pi's binary", () => {
	// A pi-loops loaded by Raft's agent runner, a single executable application, wrote its binary into
	// the launcher, and every `pi-loops` then failed with `unknown command '<entry>'`.
	const sea = { execPath: "/home/u/.local/bin/raft-computer", version: "v24.22.3", notNode: "a single executable application" } as const;
	assert.equal(launcherSource(sea).node, fs.realpathSync(nodeOnPath()!));
	assert.equal(launcherSource().node, process.execPath, "a pi that is node names itself, as before");
	assert.equal(launcherSource({ execPath: "/opt/bun/bin/bun", version: "v24.3.0", notNode: "bun" }).node, "/opt/bun/bin/bun", "bun runs a script it is given: the launcher names it, as before");
	// With no node on PATH that pi-loops trusts, there is none to write, and no launcher is written.
	const { PATH } = process.env;
	try {
		process.env.PATH = "node_modules/.bin:.";
		const none = launcherSource(sea);
		assert.equal(none.node, undefined);
		assert.match(none.why ?? "", /pi is running under a single executable application with no node on PATH/);
	} finally {
		process.env.PATH = PATH;
	}
});
