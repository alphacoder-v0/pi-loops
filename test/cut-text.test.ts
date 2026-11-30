import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

// A text a person sees is cut in characters, through redact.ts fitChars or capRedacted (or
// protocol.ts capChars), never by `.slice` on UTF-16 code units: that cut ends on half an emoji. The
// same bug was fixed five times before this check (AGENT-LESSONS.md). A value kept without a mark goes
// through firstChars. This reads the source text: a template that slices and appends an ellipsis is
// the shape the bug took each time; a cut written another way (substring, a slice put in a variable)
// is not seen here, and is the reviewer's to catch.
test("[cut-text] no file of src/ cuts a text with .slice and an ellipsis", () => {
	const dir = path.join(process.cwd(), "src");
	const cut = /\.slice\(0, [^)]*\)\}…/;
	const files = fs.readdirSync(dir).filter((f) => /\.(ts|mjs)$/.test(f));
	assert.ok(files.length > 90, "the control: the files of src/ are read");
	assert.ok(cut.test("`${label.slice(0, 23)}…`"), "the control: the shape is recognised");
	const found = files.flatMap((f) => fs.readFileSync(path.join(dir, f), "utf8").split("\n").flatMap((line, i) => (cut.test(line) ? [`src/${f}:${i + 1}`] : [])));
	assert.deepEqual(found, [], "cut through fitChars (a slot of a fixed width) or capRedacted");
});
