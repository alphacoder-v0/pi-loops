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
