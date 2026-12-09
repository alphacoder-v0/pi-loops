import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".github", "workflows");

export function workflowProblems(text: string): string[] {
	const problems: string[] = [];
	if (!/^permissions:/m.test(text)) problems.push("no top-level permissions: block");
	for (const m of text.matchAll(/^\s*-?\s*uses:\s*["']?([^\s"'#]+)/gm)) {
		const ref = m[1];
		if (ref.startsWith("./") || ref.startsWith("docker://")) continue;
		if (!/@[0-9a-f]{40}$/.test(ref)) problems.push(`${ref} is not pinned by a 40-character commit`);
	}
	return problems;
}

test("every workflow sets its token's permissions and pins each action by commit", () => {
	const files = fs.readdirSync(DIR).filter((f) => /\.ya?ml$/.test(f));
	assert.ok(files.length > 0, "the control: the workflows are found");
	for (const f of files) assert.deepEqual(workflowProblems(fs.readFileSync(path.join(DIR, f), "utf8")), [], `.github/workflows/${f}`);
});

test("the workflow check finds a missing permissions block and an action named by a tag or a branch", () => {
	const pinned = "permissions:\n  contents: read\njobs:\n  a:\n    steps:\n      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0\n      - uses: ./local-action\n";
	assert.deepEqual(workflowProblems(pinned), []);
	assert.deepEqual(workflowProblems(pinned.replace("permissions:\n  contents: read\n", "")), ["no top-level permissions: block"]);
	assert.deepEqual(workflowProblems(pinned.replace("@11d5960a326750d5838078e36cf38b85af677262", "@v4")), ["actions/checkout@v4 is not pinned by a 40-character commit"]);
	assert.deepEqual(workflowProblems(`${pinned}      - uses: "some/action@main"\n`), ["some/action@main is not pinned by a 40-character commit"]);
});
