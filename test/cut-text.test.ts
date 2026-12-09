import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

test("[cut-text] no file of src/ cuts a text with .slice and an ellipsis", () => {
	const dir = path.join(process.cwd(), "src");
	const cut = /\.slice\(0, [^)]*\)\}…/;
	const files = fs.readdirSync(dir).filter((f) => /\.(ts|mjs)$/.test(f));
	assert.ok(files.length > 90, "the control: the files of src/ are read");
	assert.ok(cut.test("`${label.slice(0, 23)}…`"), "the control: the shape is recognised");
	const found = files.flatMap((f) => fs.readFileSync(path.join(dir, f), "utf8").split("\n").flatMap((line, i) => (cut.test(line) ? [`src/${f}:${i + 1}`] : [])));
	assert.deepEqual(found, [], "cut through fitChars (a slot of a fixed width) or capRedacted");
});
