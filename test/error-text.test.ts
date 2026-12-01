import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { errorText } from "../src/error-text.ts";

test("[error-text] a caught error's message when it has one, an Error's or a plain object's; anything else as String() makes it", () => {
	assert.equal(errorText(new Error("disk full")), "disk full");
	assert.equal(errorText({ message: "rate limited" }), "rate limited", "a library's plain object says its message, not [object Object]");
	assert.equal(errorText({ code: 7 }), "[object Object]");
	assert.equal(errorText("no such job"), "no such job");
	assert.equal(errorText(42), "42");
	assert.equal(errorText(null), "null");
	assert.equal(errorText(undefined), "undefined");
});

test("[error-text] src/ reads a caught error's text one way: no inline `e instanceof Error ? e.message : String(e)`, `(e as Error).message`, `e?.message ?? e` or `e?.message ?? String(e)`", () => {
	const dir = path.join(process.cwd(), "src");
	const forms = [/\b(\w+) instanceof Error \? \1\.message : String\(\1\)/, /\(\w+ as Error\)\.message/, /\b(\w+)\?\.message \?\? (\1|String\(\1\))\b/];
	const found = fs.readdirSync(dir).filter((f) => f.endsWith(".ts") && f !== "error-text.ts").filter((f) => {
		const text = fs.readFileSync(path.join(dir, f), "utf8");
		return forms.some((form) => form.test(text));
	});
	assert.deepEqual(found, [], "use errorText from src/error-text.ts");
});
