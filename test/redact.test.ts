import { test } from "node:test";
import assert from "node:assert/strict";
import { firstChars, fitChars, previewRedacted, redact } from "../src/redact.ts";

test("redacts known secret shapes, leaves normal text alone", () => {
	const s = "key=sk-abcdefghij1234567890abcd aws=AKIAEXAMPLEEXAMPLE1A gh=ghp_abcdefghijklmnopqrstuvwxyz0123456789 slack=xoxb-1234567890-abcdef Authorization: Bearer eyJabc.defghijklmnopqr url=https://user:pass1234@host/x GITHUB_TOKEN=abcdefgh12345678";
	const r = redact(s);
	for (const leak of ["sk-abcdefghij", "AKIAEXAMPLE", "ghp_", "xoxb-", "eyJabc.defghijklmnopqr", "user:pass1234@", "abcdefgh12345678"]) {
		assert.ok(!r.includes(leak), `${leak} leaked: ${r}`);
	}
	assert.ok(r.includes("[REDACTED:openai_anthropic_key]"));
	assert.ok(r.includes("https://[REDACTED:url_credentials]@host/x"));
	assert.ok(r.includes("GITHUB_TOKEN=[REDACTED:env_assignment]"));
	assert.equal(redact("check the repo issues since last run"), "check the repo issues since last run");
	assert.equal(previewRedacted("  a  \n b ".repeat(50), 10), "a b a b a …");
});

test("[redact-shapes] a key is masked wherever it sits: after a dash, URL-encoded, JSON-escaped, or behind a bearer", () => {
	const sk = "sk-ant-api03-" + "a".repeat(40);
	const shapes = [`Authorization%3A%20Bearer%20${sk}`, `?q=x%20${sk}`, `api_key%3D${sk}`, `"key:\\n${sk}"`, `"\\t${sk}"`, `-${sk}`, "-AKIAIOSFODNN7EXAMPLE", "--ghp_" + "a".repeat(36), "id-xoxb-" + "1".repeat(12)];
	for (const s of shapes) assert.match(redact(s), /\[REDACTED:/, `masked: ${s}`);
});

test("[fit-chars] a cut for a fixed width counts characters, and its ellipsis is inside the count", () => {
	assert.equal(fitChars("abcdef", 6), "abcdef");
	assert.equal(fitChars("abcdefg", 6), "abcde…");
	assert.equal(fitChars("😀😀😀😀", 3), "😀😀…", "never half an emoji");
	assert.equal(Array.from(fitChars("😀".repeat(30), 24)).length, 24);
});

test("[first-chars] a value kept without a mark is cut in characters", () => {
	assert.equal(firstChars("abc", 5), "abc");
	assert.equal(firstChars("abcdef", 4), "abcd");
	assert.equal(firstChars("😀😀😀", 2), "😀😀", "never half an emoji");
});
