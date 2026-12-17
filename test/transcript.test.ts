import { test } from "node:test";
import assert from "node:assert/strict";
import { tmp } from "./tmp.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { composeLoopPrompt } from "../src/protocol.ts";
import { summarizeSessionFile } from "../src/transcript.ts";

test("summarizeSessionFile renders user/tool/result/assistant lines and skips junk", () => {
	const file = path.join(tmp("pi-loops-tr-"), "s.jsonl");
	const lines = [
		JSON.stringify({ type: "session", id: "x" }),
		JSON.stringify({ type: "message", id: "a", message: { role: "user", content: "intro\n[loop-state]\nold\n[/loop-state]\n\ncheck issues with sk-abcdefghij1234567890abcd\n\nOutput protocol (mandatory):\n- tags" } }),
		"{broken",
		JSON.stringify({ type: "message", id: "b", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "grep", arguments: { pattern: "TODO", path: "src" } }] } }),
		JSON.stringify({ type: "message", id: "c", message: { role: "toolResult", toolCallId: "c1", toolName: "grep", isError: true, content: [{ type: "text", text: "no matches\nline2" }] } }),
		JSON.stringify({ type: "message", id: "d", message: { role: "assistant", content: [{ type: "text", text: "done <inbox>x</inbox><loop-state>y</loop-state>" }] } }),
	];
	fs.writeFileSync(file, `${lines.join("\n")}\n`);
	const out = summarizeSessionFile(file);
	assert.deepEqual(out.map((l) => l.kind), ["user", "tool", "result", "assistant"]);
	assert.equal(out[0].text, "› check issues with [REDACTED:openai_anthropic_key]");
	assert.equal(out[1].text, "grep /TODO/ in src");
	assert.equal(out[2].text, "  ✗ no matches  (+1 lines)");
	assert.equal(out[3].text, "done");
	assert.equal(summarizeSessionFile("/nonexistent")[0].kind, "meta");
});

test("the › line is the job text of a prompt protocol.ts composed, not of one written out by hand here", () => {
	const file = path.join(tmp("pi-loops-tr-"), "s.jsonl");
	const prompt = composeLoopPrompt("check issues", "seen: 1", { name: "issues", runAt: "2026-09-12 09:00 +08:00" });
	fs.writeFileSync(file, `${JSON.stringify({ type: "message", id: "a", message: { role: "user", content: prompt } })}\n`);
	const out = summarizeSessionFile(file);
	assert.equal(out[0].text, "› check issues", "the state block and the protocol block are both trimmed away");
});

test("a message that is all protocol is never shown raw: what it filed is the line, and a state-only one is bookkeeping left out", () => {
	const file = path.join(tmp("pi-loops-tr-"), "s.jsonl");
	const lines = [
		JSON.stringify({ type: "message", id: "a", message: { role: "assistant", content: [{ type: "text", text: "<inbox>3 unchecked TODO items need a look before release</inbox><loop-state>baseline: 3 unchecked TODO items</loop-state>" }] } }),
		JSON.stringify({ type: "message", id: "b", message: { role: "assistant", content: [{ type: "text", text: "<loop-state>baseline: 3</loop-state>" }] } }),
		JSON.stringify({ type: "message", id: "c", message: { role: "assistant", content: [{ type: "text", text: "<decision>Ship it?</decision>" }] } }),
	];
	fs.writeFileSync(file, `${lines.join("\n")}\n`);
	const out = summarizeSessionFile(file);
	assert.deepEqual(out.map((l) => l.kind), ["assistant", "assistant"], "the state-only message leaves no line");
	assert.equal(out[0].text, "3 unchecked TODO items need a look before release", "what the run filed, not the tags it filed with");
	assert.equal(out[1].text, "Ship it?", "a decision the same");
	for (const l of out) assert.doesNotMatch(l.text, /<inbox>|<loop-state>|<decision>/, "no protocol markup");
});

test("a message that files several things shows each of them, in order, a question included", () => {
	const file = path.join(tmp("pi-loops-tr-"), "s.jsonl");
	const text = "<inbox>CI is red on main</inbox>\n<inbox>disk is 95% full</inbox>\n"
		+ "<decision>Should I revert abc?</decision>\n<loop-state>x</loop-state>";
	const msg = { role: "assistant", content: [{ type: "text", text }] };
	fs.writeFileSync(file, `${JSON.stringify({ type: "message", id: "a", message: msg })}\n`);
	const out = summarizeSessionFile(file);
	assert.deepEqual(
		out.map((l) => [l.kind, l.text]),
		[["assistant", "CI is red on main"], ["assistant", "disk is 95% full"], ["assistant", "Should I revert abc?"]],
	);
});

test("a held turn's [Trigger <id>] prefix is bookkeeping: the line is what the run was asked", () => {
	const file = path.join(tmp("pi-loops-tr-"), "s.jsonl");
	fs.writeFileSync(file, `${JSON.stringify({ type: "message", id: "a", message: { role: "user", content: "[Trigger ans-0504de5bf805d058a2be323bbc455c68] A person read a finding your earlier run reported and said yes to looking into it." } })}\n`);
	const out = summarizeSessionFile(file);
	assert.equal(out[0].text, "› A person read a finding your earlier run reported and said yes to looking into it.");
});
