import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { hashId, isId, newId } from "../src/id.ts";

test("newId creates distinct ids with 32 lowercase hex digits", () => {
	const first = newId("x");
	const second = newId("x");
	assert.match(first, /^x-[0-9a-f]{32}$/);
	assert.notEqual(first, second);
});

test("hashId uses the prefix and first 32 SHA-256 hex digits", () => {
	for (const [prefix, seed] of [["run", "cron-a|2026-01-01T00:00:00.000Z"], ["goal", "condition|2|2026-01-01"]]) {
		assert.equal(hashId(prefix, seed), `${prefix}-${createHash("sha256").update(seed).digest("hex").slice(0, 32)}`);
	}
});

test("isId accepts only a whole lowercase id for the requested prefix", () => {
	assert.equal(isId("inb", `inb-${"a".repeat(32)}`), true);
	for (const value of [
		`inb-${"a".repeat(31)}`,
		`inb-${"a".repeat(33)}`,
		`inb-${"A".repeat(32)}`,
		`run-${"a".repeat(32)}`,
		` inb-${"a".repeat(32)}`,
		42,
		undefined,
	]) assert.equal(isId("inb", value), false);
});

// Each id below is stored, and compared with the one a later run or another version derives: a
// changed separator or order runs a slot twice, replays a push as a new row, or asks a person again.
// The values were made by 0.24.7 (37080af), before src/id.ts.
test("[id-seeds] every derived id is the one 0.24.7 made from the same input", async () => {
	const { plainRunId, goalRunId, requestFingerprint } = await import("../src/engine.ts");
	const { askId, answerRowId } = await import("../src/ask.ts");
	const { followupId } = await import("../src/clock.ts");
	const { pushRowId } = await import("../src/push.ts");
	const { receiptRowId } = await import("../src/watch-plan.ts");
	const { findingId } = await import("../src/protocol.ts");
	const at = "2026-01-01T00:00:00.000Z";
	assert.equal(plainRunId("cron-a", at), "run-bc11a2cc33e4141af26bcb1f03a73346");
	assert.equal(goalRunId({ condition: "done", iterations: 2, updatedAt: at }), "goal-a8951e23667fb021dfbadb7b50882f2c");
	assert.equal(requestFingerprint({ kind: "turn", source: "cron:cron-a", payload: { text: "look" } } as never), "fe3a6bc51f9eedeb22dffde4240bcbff");
	assert.equal(askId("s-1", "call-1"), "ask-cf4979900bc22a0880bcdb76b2c2a966");
	assert.equal(answerRowId("not-an-inb"), "ans-88338fed57f4f091b7259f6e62a97bf1");
	assert.equal(answerRowId(`inb-${"a".repeat(32)}`), `ans-${"a".repeat(32)}`, "a finding id's own hex");
	assert.equal(followupId("cron-a", "run-b", at), "fu-626c75f2adb66d511ea38852eb9d56d7");
	assert.equal(pushRowId("evt-1", "/"), "evt-099c7f760a7646ab9f3846fa6af5dacd");
	assert.equal(receiptRowId("cron-a"), "rcp-d17e4c337c83e374bae28685f3d02b08");
	assert.equal(findingId("seed"), "inb-19b25856e1c150ca834cffc8b59b23ad");
	const { RequestStore } = await import("../src/requests.ts");
	assert.equal(new RequestStore("/L").imageFile("01a08416-1111-2222-3333-4444444444aa" as never, "turn-1"), "/L/requests/01a08416-1111-2222-3333-4444444444aa.974cad2dd603827b06e9e6affa3de03d.images.json", "a queued row's images are found again after an upgrade");
});
