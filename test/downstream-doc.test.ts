import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");

function subsection(doc: string, n: string): string {
	const parts = doc.split(/^### /m);
	const found = parts.find((p) => p.startsWith(`${n} `));
	assert.ok(found, `CONTRACT.md has a section ${n}`);
	return found;
}

function bullet(text: string, label: string): string {
	const found = text.split(/^- /m).find((b) => b.startsWith(`**${label}**`));
	assert.ok(found, `CONTRACT.md §2.2 has a ${label} bullet`);
	return found.replace(/\([^)]*\)/g, "");
}

const names = (text: string) => [...new Set(text.match(/`[a-z_]+`/g) ?? [])].map((n) => n.slice(1, -1));

const prose = (doc: string) => doc.replace(/^```[\s\S]*?^```/gm, "");

function findingFields(): string[] {
	const list = /FINDING_FIELDS = \[([^\]]*)\]/.exec(read("src/inbox.ts"));
	assert.ok(list, "src/inbox.ts names the fields a finding carries");
	return [...list![1].matchAll(/"([a-z_]+)"/g)].map((m) => m[1]);
}

test("every name CONTRACT.md §2.2 fixes exists in src/", () => {
	const unitFormats = subsection(read("CONTRACT.md"), "2.2");
	const hooks = read("src/hooks.ts");
	const recipe = read("src/recipe.ts");

	const keys = names(bullet(unitFormats, "Recipe"));
	assert.ok(keys.includes("name") && keys.includes("schedule"), "the contract names the manifest keys");
	for (const k of keys) assert.match(recipe, new RegExp(`["'.]${k}\\b`), `${k} is a key src/recipe.ts reads`);

	const fields = [...new Set(bullet(unitFormats, "Event").match(/\brun_[a-z_]+/g))];
	assert.ok(fields.length >= 2, "the contract names the run events");
	for (const f of fields) {
		if (f === "run_start" || f === "run_end") assert.match(hooks, new RegExp(`"${f}"`), `${f} is a hook event`);
		else assert.match(hooks, new RegExp(`\\b${f}\\??:`), `${f} is a field of the hook payload`);
	}

	const written = findingFields();
	const fixed = names(bullet(unitFormats, "Finding"));
	assert.ok(fixed.includes("id") && fixed.includes("dismiss_reason"), "the contract names the fields of a finding");
	for (const f of fixed) assert.ok(written.includes(f), `${f} is a field a finding carries`);
});

test("docs/downstream.md shows the contract in use and does not restate it", () => {
	const doc = read("docs/downstream.md");
	const hooks = read("src/hooks.ts");

	const vars = [...new Set(doc.match(/\bPI_RUN_[A-Z_]+/g) ?? [])];
	for (const v of vars) assert.match(hooks, new RegExp(`\\b${v.slice(3)}:`), `${v} is a variable src/hooks.ts sets`);

	const example = /```json\n([\s\S]*?)```/.exec(doc);
	assert.ok(example, "the page shows a finding as JSON");
	assert.deepEqual(Object.keys(JSON.parse(example![1])), findingFields(), "the example is every field of a finding, in order");

	for (const name of ["needs_propose", "run_cost_usd", "dismiss_reason"])
		assert.ok(!prose(doc).includes(name), `docs/downstream.md leaves ${name} to CONTRACT.md §2.2, outside its examples`);
});
