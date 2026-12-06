import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".github", "workflows");

const indentOf = (line: string): number => line.length - line.trimStart().length;
const KEY = /^([ ]*)permissions\s*:\s*(.*?)\s*$/;
const WRITE = /(?:^|:\s*)["']?write(?:-all)?["']?(?=\s*(?:[,}]|$))/;
const FALSE_CREDENTIALS = /(?:^|[{,]\s*)persist-credentials\s*:\s*(?:false|"false"|'false')(?=\s*(?:[,}]|$))/;

/** Check the permission blocks and checkout settings of the workflow format used here. */
function workflowProblems(text: string): string[] {
	const problems: string[] = [];
	const lines = text.split("\n").map((line) => line.replace(/\s+#.*$/, "")).filter((line) => line.trim() && !line.trimStart().startsWith("#"));
	if (!lines.some((line) => /^permissions\s*:/.test(line))) problems.push("no top-level permissions: block");
	for (let i = 0; i < lines.length; i++) {
		const permission = KEY.exec(lines[i]);
		if (permission) {
			const [_, indent, value] = permission;
			const after = lines.slice(i + 1).findIndex((line) => indentOf(line) <= indent.length);
			const region = lines.slice(i + 1, after < 0 ? undefined : i + 1 + after);
			if (WRITE.test(value) || (!value && region.some((line) => WRITE.test(line)))) {
				problems.push(`${indent.length ? "job" : "top-level"} permissions grant write access`);
			}
		}

		const step = /^( *)(- +)?uses\s*:\s*["']?([^\s"'#]+)/.exec(lines[i]);
		if (!step) continue;
		const ref = step[3];
		if (!ref.startsWith("./") && !ref.startsWith("docker://") && !/@[0-9a-f]{40}$/.test(ref)) {
			problems.push(`${ref} is not pinned by a 40-character commit`);
		}
		if (!/^actions\/checkout@/.test(ref)) continue;
		const memberIndent = step[1].length + (step[2]?.length ?? 0);
		let start = i;
		if (!step[2]) {
			while (start > 0 && indentOf(lines[start - 1]) >= memberIndent) start--;
		}
		let settings = false;
		let credentialsOff = false;
		for (let j = start; j < lines.length && (j === start || indentOf(lines[j]) >= memberIndent); j++) {
			const indent = indentOf(lines[j]);
			const field = lines[j].trim();
			if (indent === memberIndent) {
				settings = /^with\s*:/.test(field);
				if (settings && FALSE_CREDENTIALS.test(field.slice(field.indexOf(":") + 1).trim())) credentialsOff = true;
			}
			if (settings && indent > memberIndent && FALSE_CREDENTIALS.test(field)) credentialsOff = true;
		}
		if (!credentialsOff) problems.push("actions/checkout must set persist-credentials: false");
	}
	return problems;
}

test("every workflow sets its token's permissions and pins each action by commit", () => {
	const files = fs.readdirSync(DIR).filter((f) => /\.ya?ml$/.test(f));
	assert.ok(files.length > 0, "the control: the workflows are found");
	for (const f of files) assert.deepEqual(workflowProblems(fs.readFileSync(path.join(DIR, f), "utf8")), [], `.github/workflows/${f}`);
});

test("the workflow check finds missing permissions and unpinned actions while allowing read and empty permissions", () => {
	const pinned = "permissions:\n  contents: read\njobs:\n  a:\n    steps:\n      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0\n        with:\n          persist-credentials: false\n      - uses: ./local-action\n";
	assert.deepEqual(workflowProblems(pinned), []);
	assert.deepEqual(workflowProblems("permissions: {}\njobs: {}\n"), []);
	assert.deepEqual(workflowProblems(pinned.replace("permissions:\n  contents: read\n", "")), ["no top-level permissions: block"]);
	assert.deepEqual(workflowProblems(pinned.replace("@11d5960a326750d5838078e36cf38b85af677262", "@v4")), ["actions/checkout@v4 is not pinned by a 40-character commit"]);
	assert.deepEqual(workflowProblems(`${pinned}      - uses: "some/action@main"\n`), ["some/action@main is not pinned by a 40-character commit"]);
});

test("the workflow check rejects write permissions and checkout credentials that persist", () => {
	assert.deepEqual(workflowProblems("permissions: write-all\n"), ["top-level permissions grant write access"]);
	assert.deepEqual(workflowProblems("permissions:\n  contents: write\n"), ["top-level permissions grant write access"]);
	assert.deepEqual(workflowProblems("permissions: 'write-all' # comments are allowed\n"), ["top-level permissions grant write access"]);
	assert.deepEqual(workflowProblems("permissions: {}\njobs:\n  publish:\n    permissions:\n      contents: 'write'\n"), ["job permissions grant write access"]);
	const checkout = "permissions: {}\njobs:\n  a:\n    steps:\n      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262\n";
	assert.deepEqual(workflowProblems(checkout), ["actions/checkout must set persist-credentials: false"]);
	assert.deepEqual(workflowProblems(checkout.replace("- uses:", "- name: Checkout\n        uses:") + "        with:\n          persist-credentials: false\n"), []);
	assert.deepEqual(workflowProblems(checkout + "      - uses: ./other\n        with:\n          persist-credentials: false\n"), ["actions/checkout must set persist-credentials: false"]);
	assert.deepEqual(workflowProblems(checkout.replace("      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262\n", "      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262\n        with: { persist-credentials: false }\n")), []);
});
