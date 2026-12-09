import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function assertNamed(doc: string, file: string, name: string): void {
	const full = path.join(root, file);
	assert.ok(fs.existsSync(full), `${doc} names ${file}, which is not there`);
	const declared = [...fs.readFileSync(full, "utf8").matchAll(/^test\(\s*"((?:[^"\\]|\\.)*)"/gm)].map((m) => m[1]);
	assert.ok(declared.some((d) => d === name || d.startsWith(name)), `${doc} names "${name}", which ${file} does not have`);
}

test("every test a document names exists in the file it names", () => {
	const docs = fs.readdirSync(path.join(root, "docs")).filter((f) => f.endsWith(".md")).sort();
	let seen = 0;
	for (const doc of docs) {
		const text = fs.readFileSync(path.join(root, "docs", doc), "utf8");
		for (const m of text.matchAll(/`(test\/[^`]+)`:((?:\s*[,;]?\s*\*[^*]+\*)+)/g)) {
			for (const name of m[2].matchAll(/\*([^*]+)\*/g)) {
				assertNamed(doc, m[1], name[1].replace(/\s+/g, " ").trim());
				seen++;
			}
		}
	}
	assert.ok(seen >= 40, `the documents name their tests; found ${seen}`);
});
