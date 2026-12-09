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

const ON_THE_USAGE_LINE = ["--stateful", "--verify"];
const LEFT_TO_CRON_HELP = ["--loop", "--inject", "--catchup", "--no-catchup", "--name", "--cwd", "--model", "--thinking", "--tools", "--timeout", "--checker-model", "--gate"];

test("every flag /cron add accepts is either on the usage line or left to /cron help on purpose", () => {
	const source = fs.readFileSync(path.join(import.meta.dirname, "..", "src", "args.ts"), "utf8");
	const parser = source.slice(source.indexOf("export function parseAddArgs"), source.indexOf("export function splitCommand"));
	const accepted = [...new Set([...parser.matchAll(/"(--[a-z][a-z-]*)"/g)].map((m) => m[1]))].sort();
	assert.deepEqual(accepted, [...ON_THE_USAGE_LINE, ...LEFT_TO_CRON_HELP].sort(), "a flag /cron add accepts belongs on one of the two lists above");
	const value: Record<string, string> = { "--name": "n", "--cwd": "/tmp", "--model": "openai/gpt-5", "--thinking": "high", "--tools": "read", "--timeout": "20m", "--checker-model": "openai/gpt-5", "--gate": "'gh pr list'" };
	for (const flag of accepted) assert.doesNotThrow(() => parseAddArgs(`${flag} ${value[flag] ?? ""} every 1h x`), `${flag} should parse`);

	const named = [...new Set([...CRON_ADD_USAGE.matchAll(/--[a-z][a-z-]*/g)].map((m) => m[0]))].sort();
	assert.deepEqual(named, [...ON_THE_USAGE_LINE].sort(), "the usage line names those two flags and no others");
	assert.match(CRON_ADD_USAGE, /\/cron help/, "and points at where the rest are written down");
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


test("a thinking level is a level pi knows, wherever it is typed", () => {
	assert.equal(parseAddArgs("--thinking high every 1m x").thinking, "high");
	assert.throws(() => parseAddArgs("--thinking hgih every 1m x"), /unknown thinking level "hgih"; pick one of off, minimal, low/);
	assert.throws(() => parseAddArgs("--thinking HIGH every 1m x"), /unknown thinking level/);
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
	const q = parseSetArgs(`3 --prompt "say \\"hi\\" politely" --name nightly`, { job: true });
	assert.equal(q.prompt, `say "hi" politely`);
	assert.equal(q.name, "nightly");
	assert.deepEqual(parseSetArgs(`issues --schedule "0 9 * * 1-5"`, { job: true }).schedule, { kind: "cron", expr: "0 9 * * 1-5" });
	assert.deepEqual(parseSetArgs("issues --schedule @daily", { job: true }).schedule, { kind: "cron", expr: "0 0 * * *" });
	assert.deepEqual(parseSetArgs("issues --schedule daily", { job: true }).schedule, { kind: "cron", expr: "0 9 * * *" });
	assert.deepEqual(parseSetArgs(`issues --schedule "every 30m"`, { job: true }).schedule, { kind: "every", ms: 1_800_000 });
	assert.throws(() => parseSetArgs(`issues --schedule "0 9 * * funday"`, { job: true }), /invalid cron field/);
	assert.throws(() => parseSetArgs(`issues --schedule "in 10m"`, { job: true }), /recurring schedule/);
	assert.throws(() => parseSetArgs(`issues --schedule "at 2026-09-08T18:00"`, { job: true }), /recurring schedule/);
	assert.throws(() => parseSetArgs(`issues --prompt "x"`), /unknown flag --prompt/);
	assert.throws(() => parseSetArgs("issues --schedule @daily"), /unknown flag --schedule/);
});

test("/cron set: `-` never silently erases a prompt or a schedule", () => {
	assert.throws(() => parseSetArgs("issues --prompt -", { job: true }), /cannot be cleared/);
	assert.throws(() => parseSetArgs("issues --prompt current", { job: true }), /cannot be cleared/);
	assert.throws(() => parseSetArgs("issues --schedule -", { job: true }), /cannot be cleared/);
	assert.equal(parseSetArgs(`issues --prompt "-"`, { job: true }).prompt, "-");
	assert.throws(() => parseSetArgs(`issues --prompt ""`, { job: true }), /cannot be empty/);
	assert.throws(() => parseSetArgs("issues --prompt check the CI", { job: true }), /quote/);
});

test("a job's name has to be usable as a reference, on the edit path as much as on the create path", async () => {
	const { checkJobName } = await import("../src/tools.ts");
	const jobs = [{ id: "cron-a", name: "ci" }, { id: "cron-b", name: "nightly" }] as any;
	assert.throws(() => checkJobName("ci", jobs), /already exists/);
	assert.throws(() => checkJobName("my job", jobs), /1-40 chars/);
	assert.throws(() => checkJobName("a".repeat(41), jobs), /1-40 chars/);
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
