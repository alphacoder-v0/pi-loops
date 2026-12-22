/**
 * No `mkdirSync` of a fixed name under the shared temp directory in `src/`.
 *
 * A directory under a shared temp directory is made with `mkdtemp`, never by `mkdir` of a fixed
 * name: `mkdir` with mode 0700 does not change a directory another user made first, and the hook
 * payload incident (#289) wrote message summaries into `$TMPDIR/pi-hooks/` exactly that way while
 * three other places in the code already checked for the class. AGENT-LESSONS.md owed this scan.
 * `mkdtempSync` never matches it — the string does not contain `mkdirSync` — and making the temp
 * directory itself (`mkdirSync(os.tmpdir(), …)`) creates nothing another user could own first, so
 * neither counts. The scan reads the direct spelling; a name assembled in a variable first is for
 * the reviewer, not a regex.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The text of the call whose parenthesis opens at `start`: balanced, so it ends at its own close. */
function callText(text: string, start: number): string {
	let depth = 0;
	for (let end = start; end < text.length; end++) {
		if (text[end] === "(") depth++;
		else if (text[end] === ")" && --depth === 0) return text.slice(start, end + 1);
	}
	return text.slice(start);
}

/** The call names a fixed directory under the shared temp one: a literal after the tmpdir, or /tmp itself. */
function fixedUnderTmp(call: string): boolean {
	// path.join(os.tmpdir(), "a-name") — the literal after the tmpdir is the fixed name.
	if (/path\.join\(\s*os\.tmpdir\(\)\s*,\s*["'`]/.test(call)) return true;
	// A hardcoded /tmp/something.
	if (/["'`]\/tmp\//.test(call)) return true;
	// process.env.TMPDIR with a literal child.
	return /path\.join\(\s*process\.env\.TMPDIR\b[^)]*,\s*["'`]/.test(call);
}

/** Each mkdirSync of a fixed temp path in the file, as `file: call` for the failure message. */
function offendersIn(file: string): string[] {
	const text = fs.readFileSync(file, "utf8");
	return [...text.matchAll(/mkdirSync\(/g)]
		.map((m) => callText(text, m.index ?? 0))
		.filter(fixedUnderTmp)
		.map((call) => `${path.relative(root, file)}: ${call.slice(0, 80).replace(/\s+/g, " ")}`);
}

test("no mkdirSync of a fixed name under the temp directory in src/", () => {
	const srcDir = path.join(root, "src");
	const files = fs.readdirSync(srcDir, { recursive: true })
		.filter((name) => name.endsWith(".ts") || name.endsWith(".js"))
		.map((name) => path.join(srcDir, name));
	assert.ok(files.length > 20, `the scan reads src/; found ${files.length} files`);
	const offenders = files.flatMap((file) => offendersIn(file));
	assert.deepEqual(offenders, [], "make the directory with mkdtempSync instead — mkdir of a fixed name under the shared temp directory keeps a directory another user made first");
});
