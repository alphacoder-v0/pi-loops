/**
 * No test file defines a function with the name of a `src/` export.
 *
 * AGENT-LESSONS: tests import and call the production function, never a local copy — #246 tested
 * a copy of `handOver`, and the turn marks were tested on a copy of the mapping while the
 * extension's own line went untested. The owed lint is a name rule, because the name is what
 * tells a reader which thing is under test: a fixture builder called `closedConversation` reads
 * as lease.ts's predicate even when it builds a world instead, so the innocent collisions were
 * renamed (`writeClosedConversation`, `asClaimed`) when the scan was added. A definition inside
 * a test's own callback is a closure a line of code owns; the scan reads top-level declarations,
 * which are the ones a whole file — and its reader — shares.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The names `src/` exports, as `export function x` or `export const x`. */
function exportedNames(): Set<string> {
	const srcDir = path.join(root, "src");
	const names = new Set<string>();
	for (const name of fs.readdirSync(srcDir, { recursive: true })) {
		if (!name.endsWith(".ts") && !name.endsWith(".js")) continue;
		const text = fs.readFileSync(path.join(srcDir, name), "utf8");
		for (const m of text.matchAll(/^export (?:async )?(?:function|const|class) (\w+)/gm)) names.add(m[1]);
	}
	return names;
}

test("no test file defines a function with the name of a src/ export", () => {
	const exports = exportedNames();
	assert.ok(exports.size > 100, `the scan reads src/ exports; found ${exports.size}`);
	const offenders: string[] = [];
	for (const file of fs.readdirSync(path.join(root, "test")).filter((f) => f.endsWith(".test.ts")).sort()) {
		const text = fs.readFileSync(path.join(root, "test", file), "utf8");
		for (const m of text.matchAll(/^(?:async )?function (\w+)\(|^const (\w+) = (?:async )?\(/gm)) {
			const name = m[1] ?? m[2];
			if (exports.has(name)) offenders.push(`${file}: ${name}`);
		}
	}
	assert.deepEqual(offenders, [], "a test drives the production function it imports — rename the local one, or import the real one if the local is a copy of it");
});
