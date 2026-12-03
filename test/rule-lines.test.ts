import { test } from "node:test";
import assert from "node:assert/strict";
import { auditLines, ruleLines, runningLines, triggerStatusLines } from "../src/rule-lines.ts";
import { formatLocal } from "../src/schedule.ts";
import type { AuditRecord, DynamicTriggerRule } from "../src/triggers.ts";
import { checkLane } from "../src/lane.ts";
import { runHistory } from "../src/job-status.ts";
import type { RunRecord } from "../src/store.ts";

const HOME = "/home/dev";
const HERE = "/home/dev/code/acme-api";
const SESSION = "01a09fef-2222-7abc-8def-0123456789ab";

const rule = (over: Partial<DynamicTriggerRule> = {}): DynamicTriggerRule =>
	({ id: "dyn-0123abcd", condition: "the file /tmp/ready exists", action: "tell me", cwd: HERE, enabled: true, fireOnce: true, promoteToChat: true, createdAt: "2026-09-15T08:00:00.000+08:00", createdBy: { sessionId: SESSION, cwd: HERE }, ...over }) as DynamicTriggerRule;

const opts = { numbered: true, sessionId: SESSION, cwd: HERE, home: HOME, sameProject: (a: string, b: string) => a === b };

test("/triggers running prints elapsed time, prompt, transcript and slot count", () => {
	const startedAt = "2026-09-15T08:00:00.000Z";
	const base = { traceId: "trace-12345678", sourceLabel: "source", eventLabel: "changed", startedAt, promptPreview: "check the file" };
	const thirty = runningLines([{ ...base, sessionFile: "/sessions/one.jsonl" }], { now: Date.parse(startedAt) + 30_000, slotLimit: 3 });
	assert.equal(thirty.title, "Running triggers (1):  1 of 3 sub-agent slots in use");
	assert.deepEqual(thirty.lines, [
		`  - trace-12345678  source / changed  running 30s (since ${formatLocal(Date.parse(startedAt))})`,
		"      prompt: check the file",
		"      watch: pi --session /sessions/one.jsonl",
	]);
	const twoHundred = runningLines([base], { now: Date.parse(startedAt) + 200_000, slotLimit: 3 });
	assert.deepEqual(twoHundred.lines, [
		`  - trace-12345678  source / changed  running 3m (since ${formatLocal(Date.parse(startedAt))})`,
		"      prompt: check the file",
	]);
	assert.deepEqual(runningLines([], { now: 0, slotLimit: 3 }), { title: "(no running triggers)  0 of 3 sub-agent slots in use", lines: [] });
});

test("/triggers audit prints the summary and every supported detail", () => {
	const row: AuditRecord = {
		ts: "2026-09-15T08:00:00.000Z", type: "trigger_result", state: "matched", traceId: "trace-12345678-rest",
		sourceLabel: "source", eventLabel: "changed", summary: "Two rules matched",
		details: { evaluator_decision: { outcome: "allow", permission: "read" }, previous_trace_id: "previous-12345678-rest", matched_rule_ids: ["rule-a", "rule-b"], session_file: "/sessions/run.jsonl" },
	};
	assert.deepEqual(auditLines([row]), {
		title: "Recent trigger audit (1):",
		lines: [
			"  - 2026-09-15T08:00:00.000Z  trigger_result/matched  trace=trace-12  source / changed",
			"      Two rules matched",
			"      decision: allow, permission: read",
			"      previous_trace_id: previous",
			"      matched: rule-a, rule-b",
			"      transcript: pi --session /sessions/run.jsonl",
		],
	});
	assert.deepEqual(auditLines([]), { title: "(no trigger audit entries)", lines: [] });
});

test("a rule row carries marks only where the rule differs from the Watch card's first answers: here, once", () => {
	assert.deepEqual(ruleLines([rule()], opts), [" 1. dyn-0123abcd when the file /tmp/ready exists -> tell me"]);
	const fired = "2026-09-15T09:30:00.000+08:00";
	assert.deepEqual(ruleLines([rule({ enabled: false, fireOnce: false, promoteToChat: false, firedAt: fired })], opts), [` 1. dyn-0123abcd [disabled, every time, to inbox, fired ${formatLocal(Date.parse(fired))}] when the file /tmp/ready exists -> tell me`]);
	assert.deepEqual(ruleLines([rule()], { ...opts, history: new Map([[checkLane(HERE)!, { streak: 5 }]]) }), [" 1. dyn-0123abcd [failing ×5] when the file /tmp/ready exists -> tell me"]);
	assert.deepEqual(ruleLines([rule({ cwd: "/home/dev/other", createdBy: { sessionId: "01a09fef-9999-7abc", cwd: "/home/dev/other" } })], { ...opts, numbered: false }), ["  - dyn-0123abcd when the file /tmp/ready exists -> tell me  (~/other)  (session 01a09fef-9999)"], "another project's and another conversation's are named");
	assert.ok(!ruleLines([rule()], opts).join("\n").match(/fire_once|promote_to_chat|audit_only|enabled/), "no code words");
});

test("/triggers status says in plain words what checks the rules, what it last found, and where the files are", () => {
	const at = "2026-09-15T09:30:00.000+08:00";
	const input = {
		now: Date.parse(at),
		rules: [rule(), rule({ enabled: false })],
		pollIntervalSecs: 60,
		running: true,
		lastCheck: { at, cwd: HERE, outcome: "no match" },
		home: HOME,
		pushSources: 1,
		sources: { total: 3, connected: 3, attention: 0 },
		runningCount: 0,
		deduplicated: 2,
		rulesFile: `${HOME}/.pi/agent/loops/triggers.json`,
		auditFile: `${HOME}/.pi/agent/loops/triggers-audit.jsonl`,
	};
	assert.deepEqual(triggerStatusLines(input), [
		"Rules: 2, 1 disabled",
		"Checks: every 60s while a rule is on, by pi-loops in the background",
		`Last check: ${formatLocal(Date.parse(at)).slice(11)} in ~/code/acme-api — no match`,
		"MCP push sources: 1",
		"Sources: 3, 3 connected",
		"Running 0 · deduplicated 2",
		"Files: ~/.pi/agent/loops/triggers.json, ~/.pi/agent/loops/triggers-audit.jsonl (/triggers audit [N])",
	]);
	assert.ok(triggerStatusLines({ ...input, now: Date.parse(at) + 3 * 86_400_000 }).includes(`Last check: ${formatLocal(Date.parse(at))} in ~/code/acme-api — no match`), "a check on another day says its date (timeWords)");
	assert.deepEqual(triggerStatusLines({ ...input, rules: [rule()], running: false, lastCheck: undefined, configError: "bad toml", sources: { total: 3, connected: 1, attention: 2 }, persistenceError: "disk full" }), [
		"Rules: 1",
		"Checks: every 60s while a rule is on, by pi-loops in the background — not running",
		"Last check: none yet",
		"MCP push sources: 1 (config error: bad toml)",
		"Sources: 3, 1 connected, 2 need attention",
		"Running 0 · deduplicated 2",
		"Files: ~/.pi/agent/loops/triggers.json, ~/.pi/agent/loops/triggers-audit.jsonl (/triggers audit [N])",
		"  ! disk full",
	]);
});

test("[clean-at-sink] no /triggers rules line carries a control or format character, whichever field held it", () => {
	const nasty = "a\u001b[2J‮b​c\u009bd";
	const rules = [
		rule({ id: `dyn-${nasty}`, condition: `c ${nasty}`, action: `x ${nasty}`, gate: { kind: "command", command: `gh ${nasty}` } } as Partial<DynamicTriggerRule>),
		rule({ cwd: `/home/dev/o ${nasty}`, createdBy: { sessionId: `s ${nasty}`, cwd: "/" }, proposed: { at: "", session: SESSION } } as Partial<DynamicTriggerRule>),
	];
	const lines = [...ruleLines(rules, opts), ...ruleLines(rules, { ...opts, numbered: false })];
	const text = lines.join("\n");
	for (const word of ["c a", "x a", "o a", "s a"]) assert.ok(text.includes(word), `${word}: ${text}`);
	for (const line of lines) assert.equal(/[\p{Cc}\p{Cf}]/u.test(line), false, JSON.stringify(line));
});

test("[rule-fields-dropped] a rule whose project has three failed check records is marked [failing ×3]; one with the failure fields 0.24.2 left and no failed records is not", () => {
	const lane = checkLane(HERE)!;
	const failed = (n: number): RunRecord => ({ runId: `chk-${n}`, jobId: lane, stateful: false, cwd: HERE, pid: 1, startedAt: `2026-09-15T0${n}:00:00.000Z`, finishedAt: `2026-09-15T0${n}:01:00.000Z`, ok: false, error: "the model refused", findings: 0, droppedFindings: 0, stateUpdated: false, cause: "check" }) as RunRecord;
	const history = runHistory([failed(1), failed(2), failed(3)]);
	assert.deepEqual(ruleLines([rule()], { ...opts, history }), [" 1. dyn-0123abcd [failing ×3] when the file /tmp/ready exists -> tell me"]);
	const left = rule({ consecutiveFailures: 7, lastCheckFailedAt: "2026-09-15T01:00:00.000Z" } as Partial<DynamicTriggerRule>);
	assert.deepEqual(ruleLines([left], { ...opts, history: runHistory([]) }), [" 1. dyn-0123abcd when the file /tmp/ready exists -> tell me"], "the fields on the rule count for nothing");
});

test("[check-card] a window's card for its project's last rule check: only a failure is news, with the summary's first eight lines and the trace", async () => {
	const { checkFailureCard } = await import("../src/rule-lines.ts");
	const base = { sourceLabel: "local:dynamic", traceId: "0123456789abcdef", summary: undefined as string | undefined };
	assert.equal(checkFailureCard({ ...base, outcome: "no match" }), undefined);
	assert.equal(checkFailureCard({ ...base, outcome: "matched 2" }), undefined);
	assert.equal(checkFailureCard({ ...base, outcome: "empty reply" }), undefined, "an ok check that said nothing is not a failure");
	const summary = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n");
	assert.deepEqual(checkFailureCard({ ...base, outcome: "failed", summary }), { title: "trigger local:dynamic FAILED (failed)", lines: [...Array.from({ length: 8 }, (_, i) => `line ${i + 1}`), "trace 01234567 · /triggers audit"] });
	assert.deepEqual(checkFailureCard({ ...base, outcome: "timed out" })?.lines, ["trace 01234567 · /triggers audit"]);
});

test("[summary-lines] a check's summary on a card is redacted and screened line by line: no escape sequence reaches the terminal, no secret is shown", async () => {
	const { summaryLines, checkFailureCard } = await import("../src/rule-lines.ts");
	const secret = `sk-ant-api03-${"a".repeat(40)}`;
	const lines = summaryLines(`first \u001b[2J\u001b]0;pwn\u0007 line\nkey ${secret}`);
	assert.equal(lines.length, 2);
	assert.ok(!lines.some((line) => /[\u001b\u0007]/.test(line)), JSON.stringify(lines));
	assert.ok(!lines.join("\n").includes(secret), "redacted");
	assert.deepEqual(checkFailureCard({ sourceLabel: "s", outcome: "failed", summary: "a\u001b[31m", traceId: "0123456789" })?.lines[0].includes("\u001b"), false, "the failure card uses them");
	assert.deepEqual(summaryLines(undefined), []);
});

test("[push-card] the card for a push a window delivered: its title and lines as before, and an event name a server sent screened, so it cannot repaint the terminal", async () => {
	const { pushCard } = await import("../src/rule-lines.ts");
	const outcome = { trigger: { sourceLabel: "mcp:srv", eventLabel: "build/failed", traceId: "0123456789abcdef" }, delivery: "inject_summary", ok: true, matchedRules: [], summary: "the build failed on main", durationMs: 1200, cost: 0, promoted: true } as never;
	assert.deepEqual(pushCard(outcome), { title: "trigger mcp:srv · build/failed · 1s · promoted to chat", lines: ["the build failed on main", "trace 01234567 · /triggers audit"], level: "info" });
	const hostile = pushCard({ ...(outcome as object), trigger: { sourceLabel: "mcp:srv", eventLabel: "evt\u001b]0;pwned\u0007\u001b[2J", traceId: "0123456789abcdef" } } as never);
	assert.ok(!/[\u001b\u0007]/.test(hostile.title), JSON.stringify(hostile.title));
	const failed = pushCard({ ...(outcome as object), ok: false, error: `token sk-ant-api03-${"a".repeat(40)}\u001b[2J` } as never);
	assert.equal(failed.level, "warning");
	assert.ok(failed.lines[0].startsWith("! token ") && !failed.lines[0].includes("sk-ant-api03-a") && !failed.lines[0].includes("\u001b"), failed.lines[0]);
});

test("[push-failed-line] a failed delivery is said redacted and screened; a matched rule's words on a push card are screened", async () => {
	const { pushFailedLine, pushCard } = await import("../src/rule-lines.ts");
	const line = pushFailedLine(`bad\u001b[2J token ghp_${"A".repeat(36)}`);
	assert.ok(line.startsWith("[triggers] bad") && !line.includes("\u001b") && !line.includes(`ghp_${"A".repeat(36)}`), line);
	const card = pushCard({ trigger: { sourceLabel: "mcp:s", eventLabel: "e", traceId: "0123456789" }, delivery: "inject_summary", ok: true, matchedRules: [{ id: "dyn-\u001b[2Jx", condition: "c\u001b]0;t\u0007", action: "a\u202e", fireOnce: false }], summary: "", durationMs: 0, cost: 0, promoted: false } as never);
	assert.ok(!card.lines.some((l) => /[\u001b\u0007\u202e]/.test(l)), JSON.stringify(card.lines));
});
