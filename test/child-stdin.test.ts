import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

test("every file of src/ that writes to a child's stdin listens for its error", () => {
	const dir = path.join(process.cwd(), "src");
	const writes = /\bstdin[!?]?\.(write|end)\(|\.pipe\([^)]*stdin/;
	const listens = /\bstdin[!?]?\.(on|once)\(\s*"error"/;
	const files = (fs.readdirSync(dir, { recursive: true }) as string[]).filter((f) => /\.(ts|mjs|js)$/.test(f)).filter((f) => writes.test(fs.readFileSync(path.join(dir, f), "utf8").replaceAll("process.stdin", "")));
	assert.ok(files.length >= 3, `the control: the files that write to a child's stdin are found (${files.join(", ")})`);
	for (const f of files) assert.match(fs.readFileSync(path.join(dir, f), "utf8"), listens, `src/${f} writes to a child's stdin and has no error listener on it`);
});
