import { test } from "node:test";
import assert from "node:assert/strict";
import { tmp } from "./tmp.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { automationBadge, conversationLabel, previewText, readSessionHead, sessionTitle, shortSessionId } from "../src/session-head.ts";

test("the head of a session file: id, when, name, the first thing said, how many messages", () => {
	const dir = tmp("pi-loops-head-");
	const file = path.join(dir, "s.jsonl");
	const lines = [
		{ type: "session", version: 3, id: "01a0-abc", timestamp: "2026-09-14T13:48:39.061Z", cwd: "/work/api" },
		{ type: "model_change", id: "x" },
		{ type: "message", id: "m1", message: { role: "user", content: [{ type: "text", text: "  fix the\nlogin bug  " }] } },
		{ type: "message", id: "m2", message: { role: "assistant", content: "on it" } },
		{ type: "session_info", name: "login" },
		{ type: "message", id: "m3", message: { role: "user", content: "thanks" } },
	];
	fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
	const head = readSessionHead(file)!;
	assert.equal(head.id, "01a0-abc");
	assert.equal(head.startedAt, "2026-09-14T13:48:39.061Z");
	assert.equal(head.cwd, "/work/api");
	assert.equal(head.name, "login");
	assert.equal(head.first, "fix the\nlogin bug");
	assert.equal(head.messages, 3);
	assert.equal(head.truncated, false);
	fs.writeFileSync(path.join(dir, "not.jsonl"), "hello\n");
	assert.equal(readSessionHead(path.join(dir, "not.jsonl")), undefined);
	assert.equal(readSessionHead(path.join(dir, "missing.jsonl")), undefined);
	// A window smaller than the file: a floor on the count, and the half line at the end is not parsed.
	const small = readSessionHead(file, 200)!;
	assert.equal(small.truncated, true);
	assert.ok(small.messages <= 3);
});

test("a pi-loops turn counts as a message and can be the first thing said", () => {
	const dir = tmp("pi-loops-head-");
	const file = path.join(dir, "turn.jsonl");
	const lines = [
		{ type: "session", version: 3, id: "01a0-turn", cwd: "/work/api" },
		{ type: "custom_message", customType: "pi-loops:turn", content: [{ type: "text", text: "[Trigger row-1] inspect" }, { type: "text", text: "the change" }] },
		{ type: "message", id: "m1", message: { role: "user", content: "later user message" } },
	];
	fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
	const head = readSessionHead(file)!;
	assert.equal(head.messages, 2);
	assert.equal(head.first, "inspect the change");
});

test("a conversation pi-loops' own prompt began is titled by its words, not by its row's prefix", () => {
	const dir = tmp("pi-loops-head-");
	const file = path.join(dir, "s.jsonl");
	const lines = [
		{ type: "session", version: 3, id: "01a0-abc", timestamp: "2026-09-14T13:48:39.061Z", cwd: "/work/api" },
		{ type: "message", id: "m1", message: { role: "user", content: "[Trigger claim-0dd4cafdd60c222602de482ef2b8fbda] disk is full" } },
	];
	fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
	assert.equal(readSessionHead(file)!.first, "disk is full");
});

test("a conversation's title is its name, else the first thing said, on one line of at most 40 characters", () => {
	const dir = tmp("pi-loops-head-");
	const write = (name: string, entries: object[]) => {
		const file = path.join(dir, name);
		fs.writeFileSync(file, [{ type: "session", version: 3, id: name, cwd: "/w" }, ...entries].map((l) => JSON.stringify(l)).join("\n") + "\n");
		return file;
	};
	const said = { type: "message", id: "m1", message: { role: "user", content: "please look at\nthe flaky login test in the api package and fix it" } };
	assert.equal(sessionTitle(write("named", [said, { type: "session_info", name: "login" }])), "login");
	assert.equal(sessionTitle(write("first", [said])), "please look at the flaky login test in t…");
	assert.equal(sessionTitle(write("empty", [])), undefined, "nothing said yet");
	assert.equal(sessionTitle(path.join(dir, "missing.jsonl")), undefined);
});

test("a byte window is measured in bytes, so multi-byte text past it is still a floor", () => {
	const dir = tmp("pi-loops-head-");
	const file = path.join(dir, "wide.jsonl");
	const lines = [JSON.stringify({ type: "session", version: 3, id: "01a0-wide", timestamp: "2026-09-14T13:48:39.061Z", cwd: "/work/api" })];
	for (let i = 0; i < 50; i++) lines.push(JSON.stringify({ type: "message", id: `m${i}`, message: { role: "user", content: "漢".repeat(20) } }));
	fs.writeFileSync(file, lines.join("\n") + "\n");
	assert.ok(fs.statSync(file).size > 200, "the file is past the window in bytes");
	// Decoded, the 200-byte window is fewer than 200 UTF-16 units, so `text.length` would say the
	// whole file fitted and the count it printed would be a floor with no "+".
	const head = readSessionHead(file, 200)!;
	assert.equal(head.truncated, true);
	assert.ok(head.messages < 50);
});

test("a preview is one line, cut by characters, never inside one", () => {
	assert.equal(previewText("fix the\n  login bug"), "fix the login bug");
	const cjk = "汉".repeat(85);
	const p = previewText(cjk);
	assert.equal([...p].length, 81, "80 characters and an ellipsis, never a byte boundary");
	assert.ok(p.endsWith("…"));
	assert.equal(previewText("short"), "short");
});

test("the automation badge counts what the session has", () => {
	const job = (over: any) => ({ id: "j", schedule: { kind: "every", everyMs: 1 }, stateful: false, prompt: "p", cwd: "/", enabled: true, catchUp: false, createdAt: "t", runCount: 0, skippedOverlap: 0, ...over }) as any;
	const rule = (over: any) => ({ id: "r", condition: "c", action: "a", enabled: true, fireOnce: true, promoteToChat: false, createdAt: "t", cwd: "/", ...over }) as any;
	assert.equal(automationBadge("s1", [], []), undefined, "nothing → no badge");
	assert.equal(automationBadge("s1", [job({ sessionId: "s1" }), job({ sessionId: "s1" }), job({ sessionId: "s2" })], [rule({ createdBy: { sessionId: "s1" } })]), "2 cron, 1 trigger");
	assert.equal(automationBadge("s1", [job({ sessionId: "s1", enabled: false })], []), "automation off");
	assert.equal(automationBadge("s1", [job({ createdBy: { sessionId: "s1" }, stateful: true })], []), "1 cron", "a loop this session created counts too");
});

test("a conversation's short form is its id's first 13 characters, a prefix --session accepts", () => {
	// Two uuidv7s started a second apart share their first 8 characters; 12 hex digits hold the whole millisecond stamp.
	const a = "01a1c183-7467-7abc-8def-0123456789ab";
	const b = "01a1c183-74a2-7abc-8def-0123456789ab";
	assert.equal(shortSessionId(a), "01a1c183-7467");
	assert.notEqual(shortSessionId(a), shortSessionId(b));
	assert.ok(a.startsWith(shortSessionId(a)));
	assert.equal(conversationLabel(a), "01a1c183-7467");
	assert.equal(conversationLabel(a, "fix the flaky test"), '01a1c183-7467 "fix the flaky test"');
});

test("[session-file-name] a session file is named as pi names it: the start with : and . as -, then _<id>.jsonl", async () => {
	const { piSessionFileName } = await import("../src/session-head.ts");
	assert.equal(piSessionFileName("2026-01-01T10:20:30.456Z", "01a08416-1111-2222-3333-4444444444aa"), "2026-01-01T10-20-30-456Z_01a08416-1111-2222-3333-4444444444aa.jsonl");
});

test("[head-no-wait] a FIFO named like a transcript is no conversation, and reading it does not wait for a writer", { skip: process.platform === "win32" }, async () => {
	const { spawnSync } = await import("node:child_process");
	const dir = tmp("pi-loops-fifo-");
	const fifo = path.join(dir, "2026-01-01T00-00-00-000Z_x.jsonl");
	if (spawnSync("mkfifo", [fifo]).status !== 0) return; // no mkfifo here: nothing to hold
	// In a child with a deadline: an open that waits blocks its whole process, so a test of it in this
	// one would hang the run instead of failing.
	const read = `import { readSessionHead } from "./src/session-head.ts"; console.log(JSON.stringify(readSessionHead(${JSON.stringify(fifo)}) ?? null));`;
	const child = spawnSync(process.execPath, ["--import", "./src/register-pi.mjs", "--input-type=module", "-e", read], { cwd: process.cwd(), encoding: "utf8", timeout: 10_000 });
	assert.equal(child.signal, null, "it did not wait for a writer");
	assert.equal(child.stdout.trim(), "null");
});
