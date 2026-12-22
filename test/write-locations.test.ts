/**
 * The files in `src/` that write to disk are exactly these.
 *
 * AGENT-LESSONS: an invariant written as "none, except these" needs a check, or each feature adds
 * one more — AGENTS.md said "no writes outside the loops directory" with two exceptions while the
 * code wrote to six more places, and the lessons owed this test. The scan cannot read where a
 * write points, so it reads which file writes at all: a file that writes is a file a reviewer
 * checks against the write-locations list, and a file joining the set is the moment that check
 * happens. A write added to a file already here is the reviewer's, as it always was.
 *
 * The scan reads code lines: a line that is only a comment may name a call it warns about. A
 * comment that shares its line with code is rare beside the false negative it would cost.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The files that write, pinned: the day a write call lands anywhere else, this test fails first. */
const WRITERS = [
	"src/archive.ts",
	"src/cli.ts",
	"src/events.ts",
	"src/hooks.ts",
	"src/host-control-channel.ts",
	"src/host-control.ts",
	"src/host-runtime.ts",
	"src/host.ts",
	"src/inbox.ts",
	"src/lock.ts",
	"src/log.ts",
	"src/open-file.ts",
	"src/page-server.ts",
	"src/pi-loops.ts",
	"src/recipe.ts",
	"src/requests.ts",
	"src/store.ts",
	"src/triggers.ts",
];

const WRITE_CALL = /\b(?:writeFileSync|appendFileSync|mkdirSync|renameSync|cpSync|copyFileSync|symlinkSync|createWriteStream)\s*\(/;

/** The file has a write call on a line that is code. */
function writes(file: string): boolean {
	for (const line of fs.readFileSync(file, "utf8").split("\n")) {
		const trimmed = line.trimStart();
		if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) continue;
		if (WRITE_CALL.test(line)) return true;
	}
	return false;
}

test("every file in src/ that writes to disk is one the list names", () => {
	const srcDir = path.join(root, "src");
	const files = fs.readdirSync(srcDir, { recursive: true })
		.filter((name) => name.endsWith(".ts") || name.endsWith(".js"))
		.map((name) => path.join("src", name));
	assert.ok(files.length > 20, `the scan reads src/; found ${files.length} files`);
	const writing = files.filter((file) => writes(path.join(root, file))).sort();
	assert.deepEqual(writing, WRITERS, [
		"a file in src/ started or stopped writing to disk.",
		"Write under the loops directory: when the new write belongs there, add the file to WRITERS here;",
		"when it does not, the destination is an exception the write-locations list in AGENTS.md must name in the same change.",
	].join(" "));
});
