import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { errorText } from "../src/error-text.ts";

test("[error-text] an Error's message, anything else thrown as String() makes it", () => {
	assert.equal(errorText(new Error("disk full")), "disk full");
	assert.equal(errorText("no such job"), "no such job");
	assert.equal(errorText(42), "42");
	assert.equal(errorText(undefined), "undefined");
	assert.equal(errorText({ message: "not an Error" }), "[object Object]", "a plain object is not read as an Error");
});

test("[error-text] the `instanceof Error` form is written once: no inline `e instanceof Error ? e.message : String(e)`, no `(e as Error).message` (the `err?.message ?? err` form is another rule, not yet one)", () => {
	const dir = path.join(process.cwd(), "src");
	const found: string[] = [];
	for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".ts") && f !== "error-text.ts")) {
		const text = fs.readFileSync(path.join(dir, f), "utf8");
		if (/\b(\w+) instanceof Error \? \1\.message : String\(\1\)/.test(text) || /\(\w+ as Error\)\.message/.test(text)) found.push(f);
	}
	assert.deepEqual(found, [], "use errorText from src/error-text.ts");
});
