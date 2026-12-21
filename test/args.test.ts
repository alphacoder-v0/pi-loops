import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { CRON_ADD_USAGE, parseAddArgs, parseInboxTarget, parseSetArgs, parseTraceArgs, splitCommand, tokenize } from "../src/args.ts";

test("tokenize handles quotes and offsets", () => {
	const t = tokenize(`--name x "0 9 * * *" say "hi there"`);
	assert.deepEqual(t.map((x) => x.value), ["--name", "x", "0 9 * * *", "say", "hi there"]);
	assert.equal(t[2].quoted, true);
});

test("parseAddArgs: quoted cron + flags, prompt kept verbatim", () => {
	const a = parseAddArgs(`--name issues --no-catchup --timeout 20m "0 9 * * 1-5" check issues, quote "this" please`);
	assert.equal(a.name, "issues");
	assert.equal(a.catchUp, false);
	assert.equal(a.timeoutMs, 20 * 60_000);
	assert.deepEqual(a.schedule, { kind: "cron", expr: "0 9 * * 1-5" });
	assert.equal(a.prompt, `check issues, quote "this" please`);
	assert.equal(a.stateful, false);
});

test("parseAddArgs: bare cron tokens, every, in, @alias, --stateful", () => {
	assert.equal(parseAddArgs("*/30 * * * * summarize repo").prompt, "summarize repo");
	assert.deepEqual(parseAddArgs("every 30m ping").schedule, { kind: "every", ms: 1_800_000 });
	assert.equal(parseAddArgs("--inject in 10m remind me to check the tests").stateful, false);
	assert.equal(parseAddArgs("--stateful \"0 9 * * *\" watch").stateful, true);
	// The aliases the usage block now lists: `--loop` is `--stateful`, `--catchup` the counterpart of
	// `--no-catchup`, and both were parsed but written down nowhere.
	assert.equal(parseAddArgs("--loop \"0 9 * * *\" watch").stateful, true);
	assert.equal(parseAddArgs("--catchup every 1h x").catchUp, true);
	assert.deepEqual(parseAddArgs("@hourly do it").schedule, { kind: "cron", expr: "0 * * * *" });
	assert.deepEqual(parseAddArgs("--tools read,grep every 1h x").tools, ["read", "grep"]);
});

test("parseAddArgs errors", () => {
	assert.throws(() => parseAddArgs(""), /missing schedule; usage: \/cron add \[--stateful\]/);
	assert.throws(() => parseAddArgs("every 30m"), /missing prompt/);
	assert.throws(() => parseAddArgs("0 9 * * *"), /incomplete schedule|missing prompt/);
	assert.throws(() => parseAddArgs("--bogus every 1m x"), /unknown flag/);
	assert.throws(() => parseAddArgs("--name"), /needs a value/);
});

/**
 * Every flag `/cron add` accepts, split the way `CRON_ADD_USAGE` splits them: the ones the usage
 * line names, and the ones it deliberately leaves to the flag block at the top of `src/args.ts` and
 * to `/cron help`. A flag on neither list fails the test below, which is the point — adding one is a
 * decision about what the person who just mistyped the command is told, not only a case in the parser.
 */
const ON_THE_USAGE_LINE = ["--stateful", "--verify"];
const LEFT_TO_CRON_HELP = ["--loop", "--inject", "--catchup", "--no-catchup", "--name", "--cwd", "--model", "--thinking", "--tools", "--timeout", "--checker-model", "--gate"];

test("every flag /cron add accepts is either on the usage line or left to /cron help on purpose", () => {
	// Read the accepted flags out of the parser rather than keeping a third list by hand: the usage
	// line said `--stateful` was the only one for as long as the two could drift silently.
	const source = fs.readFileSync(path.join(import.meta.dirname, "..", "src", "args.ts"), "utf8");
	const parser = source.slice(source.indexOf("const ADD_BOOLEAN_FLAGS"), source.indexOf("export function splitCommand"));
	const accepted = [...new Set([...parser.matchAll(/"(--[a-z][a-z-]*)"/g)].map((m) => m[1]))].sort();
	assert.deepEqual(accepted, [...ON_THE_USAGE_LINE, ...LEFT_TO_CRON_HELP].sort(), "a flag /cron add accepts belongs on one of the two lists above");
	// And each of them really parses, so a stale list cannot pass by naming a flag nothing accepts.
	const value: Record<string, string> = { "--name": "n", "--cwd": "/tmp", "--model": "openai/gpt-5", "--thinking": "high", "--tools": "read", "--timeout": "20m", "--checker-model": "openai/gpt-5", "--gate": "'gh pr list'" };
	for (const flag of accepted) assert.doesNotThrow(() => parseAddArgs(`${flag} ${value[flag] ?? ""} every 1h x`), `${flag} should parse`);

	const named = [...new Set([...CRON_ADD_USAGE.matchAll(/--[a-z][a-z-]*/g)].map((m) => m[0]))].sort();
	assert.deepEqual(named, [...ON_THE_USAGE_LINE].sort(), "the usage line names those two flags and no others");
	assert.match(CRON_ADD_USAGE, /\/cron help/, "and points at where the rest are written down");
	// It is printed inside a notification (`cron: missing schedule; …`), so pasting every flag there is here
	// would wrap in any terminal and be read by nobody.
	assert.ok(!CRON_ADD_USAGE.includes("\n") && CRON_ADD_USAGE.length <= 110, "one line, short enough to survive the prefix the error adds");
});

test("splitCommand", () => {
	assert.deepEqual(splitCommand("  Add  every 1m hi "), { sub: "add", rest: "every 1m hi" });
	assert.deepEqual(splitCommand(""), { sub: "", rest: "" });
});

test("parseAddArgs: single-token aliases and 'every hour'", () => {
	assert.deepEqual(parseAddArgs("daily summarize the repo").schedule, { kind: "cron", expr: "0 9 * * *" });
	assert.equal(parseAddArgs("daily summarize the repo").prompt, "summarize the repo");
	assert.deepEqual(parseAddArgs("every hour check CI").schedule, { kind: "cron", expr: "0 * * * *" });
	assert.equal(parseAddArgs("every hour check CI").prompt, "check CI");
	assert.deepEqual(parseAddArgs("每天 看一下 issues").schedule, { kind: "cron", expr: "0 9 * * *" });
});

test("parseAddArgs reads the time on the card and keeps the full prompt", () => {
	for (const [words, expr] of [
		["daily 18:30", "30 18 * * *"],
		["weekdays 09:00", "0 9 * * 1-5"],
		["weekdays at 6 pm", "0 18 * * 1-5"],
		["weekly Mon 09:00", "0 9 * * 1"],
		["every morning at 9", "0 9 * * *"],
		["every day at 9am", "0 9 * * *"],
		["every Monday at 5:30 PM", "30 17 * * 1"],
		["every 15 minutes", "*/15 * * * *"],
		["once an hour", "0 * * * *"],
		["每天下午3点", "0 15 * * *"],
		["每天 下午3点", "0 15 * * *"],
		["每周三下午2点", "0 14 * * 3"],
		["工作日18点", "0 18 * * 1-5"],
		["周末 晚上 8 点 半", "30 20 * * 0,6"],
		["每周一 09:30", "30 9 * * 1"],
		["每天 上午 9 点 30 分", "30 9 * * *"],
		["每 15 分钟", "*/15 * * * *"],
	]) {
		const args = parseAddArgs(`--stateful ${words} 提醒我  "喝水"`);
		assert.deepEqual(args.schedule, { kind: "cron", expr }, words);
		assert.equal(args.scheduleText, words);
		assert.equal(args.prompt, '提醒我  "喝水"');
	}
});

test("parseAddArgs keeps local dates and compound durations whole", () => {
	for (const head of ["at", "once"]) {
		const args = parseAddArgs(`${head} 2027-01-07 18:00 remind me`);
		assert.deepEqual(args.schedule, { kind: "once", at: new Date(2027, 0, 7, 18).getTime() });
		assert.equal(args.prompt, "remind me");
	}
	assert.deepEqual(parseAddArgs("in half an hour check", 42).schedule, { kind: "once", at: 1_800_042 });
	assert.deepEqual(parseAddArgs("in an hour check", 42).schedule, { kind: "once", at: 3_600_042 });
	assert.deepEqual(parseAddArgs("in 1h30m check", 42).schedule, { kind: "once", at: 5_400_042 });
	const args = parseAddArgs("every 1 hour 30 minutes 15 seconds check 2 items");
	assert.deepEqual(args.schedule, { kind: "every", ms: 5_415_000 });
	assert.equal(args.prompt, "check 2 items");
});

test("parseAddArgs respects quotes and leaves ordinary words in the prompt", () => {
	for (const [words, prompt] of [
		['"every day"', "at 9am check"],
		['"daily"', "18:30 is the cutoff"],
		["daily", '"18:30" is the cutoff'],
		["every 1h", '"30m" is the cutoff'],
		['every "1 hour"', "30m is the cutoff"],
		["每天", "分析一下 每周 的报告"],
		["每天 9点", "3 件事"],
		["工作日", "汇总 18:30 的结果"],
		["daily", "9 issues need review"],
		["every 1h", "2 items need review"],
		["@daily", "18:30 is the cutoff"],
	]) assert.equal(parseAddArgs(`${words} ${prompt}`).prompt, prompt, words);
});

test("parseAddArgs rejects bad clocks before it can save a shorter schedule", () => {
	for (const words of [
		"daily 26:00", "weekdays 9:60", "weekly Mon 25:61", "every day at 9:60",
		"每天 26:00", "工作日 25:00", "每周一 下午16点", "at 2027-01-07 25:00",
		"工作日 ２５：００", "每天 下午3:30",
	]) assert.throws(() => parseAddArgs(`${words} report`), /no such (local )?time/, words);
	assert.throws(() => parseAddArgs("every 30s report"), /minimum every interval/);
	assert.throws(() => parseAddArgs("daily 18:3 report"), /invalid schedule/);
	assert.throws(() => parseAddArgs("daily 18:30"), /missing prompt/);
});

test("a thinking level is a level pi knows, wherever it is typed", () => {
	// `--thinking hgih` was stored as typed and cast into `createAgentSession` at run time, so the
	// typo surfaced hours later as a failed run instead of at the command that made it.
	assert.equal(parseAddArgs("--thinking high every 1m x").thinking, "high");
	assert.throws(() => parseAddArgs("--thinking hgih every 1m x"), /unknown thinking level "hgih"; pick one of off, minimal, low/);
	assert.throws(() => parseAddArgs("--thinking HIGH every 1m x"), /unknown thinking level/);
	// `/cron set` and `/triggers set` share this parser, so both refuse it.
	assert.throws(() => parseSetArgs("issues --thinking hgih"), /unknown thinking level "hgih"/);
	assert.equal(parseSetArgs("issues --thinking minimal").thinking, "minimal");
	assert.equal(parseSetArgs("issues --thinking -").thinking, null, "clearing the pin is not a level");
});

test("catch-up flags: default undefined (job kind decides), --catchup / --no-catchup explicit", () => {
	assert.equal(parseAddArgs("every 1m x").catchUp, undefined);
	assert.equal(parseAddArgs("--catchup every 1m x").catchUp, true);
	assert.equal(parseAddArgs("--no-catchup every 1m x").catchUp, false);
});

test("parseSetArgs: /cron set and /triggers set flags; `-` clears a pinned value", () => {
	const s = parseSetArgs(`issues --model openai/gpt-5.5 --thinking high --timeout 20m --name nightly`);
	assert.equal(s.ref, "issues");
	assert.equal(s.model, "openai/gpt-5.5");
	assert.equal(s.thinking, "high");
	assert.equal(s.timeoutMs, 20 * 60_000);
	assert.equal(s.name, "nightly");
	assert.equal(parseSetArgs("issues --cwd ../x", { job: true }).cwd, "../x");
	assert.equal(parseSetArgs("rule --cwd ../x").cwd, "../x");
	assert.throws(() => parseSetArgs("issues --cwd -"), /--cwd cannot be cleared: every job and rule has a directory/);
	const c = parseSetArgs(`3 --model - --thinking current --timeout -`);
	assert.equal(c.ref, "3");
	assert.equal(c.model, null, "`-` means: use the running session's model");
	assert.equal(c.thinking, null);
	assert.equal(c.timeoutMs, null);
	assert.throws(() => parseSetArgs(`--model x`), /usage: .* set <id>/);
	assert.throws(() => parseSetArgs(`x --bogus 1`), /unknown flag --bogus/);
	assert.throws(() => parseSetArgs(`x`), /nothing to change/);
});

test("parseSetArgs: /cron set --tools names a list or clears it with -; a rule has no tools", () => {
	assert.deepEqual(parseSetArgs("nightly --tools read,grep,", { job: true }).tools, ["read", "grep"]);
	assert.equal(parseSetArgs("nightly --tools -", { job: true }).tools, null, "a 0.22 plain job's --tools, inert then, caps its turns now: this is how it is uncapped");
	assert.throws(() => parseSetArgs("rule-1 --tools read"), /unknown flag --tools/);
});

test("/cron set --prompt / --schedule: reword a loop or move it without minting a new job id", () => {
	const p = parseSetArgs(`3 --prompt "check the CI and report only what changed"`, { job: true });
	assert.equal(p.ref, "3");
	assert.equal(p.prompt, "check the CI and report only what changed");
	// A prompt is free text: quotes inside it survive, and other flags still parse around it.
	const q = parseSetArgs(`3 --prompt "say \\"hi\\" politely" --name nightly`, { job: true });
	assert.equal(q.prompt, `say "hi" politely`);
	assert.equal(q.name, "nightly");
	// The schedule is parsed here, so a typo never reaches the store.
	assert.deepEqual(parseSetArgs(`issues --schedule "0 9 * * 1-5"`, { job: true }).schedule, { kind: "cron", expr: "0 9 * * 1-5" });
	assert.deepEqual(parseSetArgs("issues --schedule @daily", { job: true }).schedule, { kind: "cron", expr: "0 0 * * *" });
	assert.deepEqual(parseSetArgs("issues --schedule daily", { job: true }).schedule, { kind: "cron", expr: "0 9 * * *" });
	assert.deepEqual(parseSetArgs(`issues --schedule "every 30m"`, { job: true }).schedule, { kind: "every", ms: 1_800_000 });
	assert.throws(() => parseSetArgs(`issues --schedule "0 9 * * funday"`, { job: true }), /invalid cron field/);
	// A one-shot would be fired and then removed, taking the notes this edit exists to keep.
	assert.throws(() => parseSetArgs(`issues --schedule "in 10m"`, { job: true }), /recurring schedule/);
	assert.throws(() => parseSetArgs(`issues --schedule "at 2026-09-08T18:00"`, { job: true }), /recurring schedule/);
	// A rule has neither, so /triggers set (which passes no options) must not accept them.
	assert.throws(() => parseSetArgs(`issues --prompt "x"`), /unknown flag --prompt/);
	assert.throws(() => parseSetArgs("issues --schedule @daily"), /unknown flag --schedule/);
});

test("/cron set: `-` never silently erases a prompt or a schedule", () => {
	assert.throws(() => parseSetArgs("issues --prompt -", { job: true }), /cannot be cleared/);
	assert.throws(() => parseSetArgs("issues --prompt current", { job: true }), /cannot be cleared/);
	assert.throws(() => parseSetArgs("issues --schedule -", { job: true }), /cannot be cleared/);
	// Quoted, it is the text the user meant.
	assert.equal(parseSetArgs(`issues --prompt "-"`, { job: true }).prompt, "-");
	assert.throws(() => parseSetArgs(`issues --prompt ""`, { job: true }), /cannot be empty/);
	// An unquoted multi-word prompt looks like a second job ref; say what to do about it.
	assert.throws(() => parseSetArgs("issues --prompt check the CI", { job: true }), /quote/);
});

test("a job's name has to be usable as a reference, on the edit path as much as on the create path", async () => {
	const { checkJobName } = await import("../src/tools.ts");
	const jobs = [{ id: "cron-a", name: "ci" }, { id: "cron-b", name: "nightly" }] as any;
	// A name is how a job is referred to, so a duplicate makes every later `/cron run ci` ambiguous.
	assert.throws(() => checkJobName("ci", jobs), /already exists/);
	assert.throws(() => checkJobName("my job", jobs), /1-40 chars/);
	assert.throws(() => checkJobName("a".repeat(41), jobs), /1-40 chars/);
	// Renaming a job to what it is already called is not a collision: the caller excludes it.
	assert.doesNotThrow(() => checkJobName("ci", jobs.filter((j: any) => j.id !== "cron-a")));
	assert.doesNotThrow(() => checkJobName("build.2_x-y", jobs));
	assert.doesNotThrow(() => checkJobName("检查新issue", jobs));
	assert.doesNotThrow(() => checkJobName(undefined, jobs));
});

test("parseAddArgs: --gate takes one quoted command and makes the job a loop; with --inject after it, it is refused", () => {
	const a = parseAddArgs(`--gate 'gh pr list --json number,updatedAt' "every 10m" report new pull requests`);
	assert.deepEqual([a.gate, a.stateful, a.prompt], ["gh pr list --json number,updatedAt", true, "report new pull requests"]);
	assert.equal(parseAddArgs(`--gate "grep -c \\"x\\" log" every 1h x`).gate, 'grep -c "x" log');
	assert.throws(() => parseAddArgs("--gate true --inject every 1h x"), /--gate is for a loop/);
	assert.throws(() => parseAddArgs("--gate"), /--gate needs a value/);
});

test("[inbox-target] /inbox dismiss: the first word is the finding, the rest is why, and --all counts only before the reason", () => {
	assert.deepEqual(parseInboxTarget("dismiss", "3 that file is generated"), { target: "3", reason: "that file is generated", machineWide: false });
	assert.deepEqual(parseInboxTarget("dismiss", "--all 3 old"), { target: "3", reason: "old", machineWide: true });
	assert.deepEqual(parseInboxTarget("dismiss", "3 --all old"), { target: "3", reason: "old", machineWide: true });
	assert.deepEqual(parseInboxTarget("dismiss", "3 not for --all of us"), { target: "3", reason: "not for --all of us", machineWide: false }, "a reason that mentions --all keeps this project's numbers");
	assert.deepEqual(parseInboxTarget("dismiss", ""), { target: "", reason: "", machineWide: false });
	assert.deepEqual(parseInboxTarget("claim", "3 --all"), { target: "3", reason: "", machineWide: true }, "a claim takes the whole argument, less --all");
	assert.deepEqual(parseInboxTarget("open", "inb-ab cd"), { target: "inb-ab cd", reason: "", machineWide: false });
});

test("[trace-args] /cron trace [job] [k] [checker]: the last word is k when there are two, checker comes last", () => {
	assert.deepEqual(parseTraceArgs(""), { ref: "", k: 1, checker: false });
	assert.deepEqual(parseTraceArgs("prs"), { ref: "prs", k: 1, checker: false });
	assert.deepEqual(parseTraceArgs("prs 3"), { ref: "prs", k: 3, checker: false });
	assert.deepEqual(parseTraceArgs("my loop 2 Checker"), { ref: "my loop", k: 2, checker: true });
	assert.ok(Number.isNaN(parseTraceArgs("my loop").k), "two words: the second is read as k, and the caller refuses it");
});
