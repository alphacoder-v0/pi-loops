/**
 * The base/head differential's end-to-end pin: a controlled change in the head copy reaches the
 * report through a real boot of the release and a real boot of head (test/differential.mjs).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { runDifferential } from "../differential.mjs";
import { latestReleaseTag } from "../release-archive.mjs";
import { tmp } from "../tmp.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const TAG = latestReleaseTag();
const SKIP = process.platform === "win32" ? "POSIX signals" : false;

test("[differential] a controlled user-visible change in head is reported from real boots", { timeout: 180_000, skip: SKIP || (TAG === undefined && "the checkout does not know the release tags") }, async () => {
	const head = tmp("pi-loops-differential-head-");
	for (const entry of ["package.json", "src", "recipes"]) fs.cpSync(path.join(REPO, entry), path.join(head, entry), { recursive: true });
	const cli = path.join(head, "src", "cli.ts");
	const source = fs.readFileSync(cli, "utf8");
	assert.equal(source.split('out("pi-loops");').length - 1, 1, "the status line this scene changes is the shipped one");
	fs.writeFileSync(cli, source.replace('out("pi-loops");', 'out("pi-loops changed");'));

	const result = await runDifferential({ headTree: head });
	assert.deepEqual(Object.keys(result.base), Object.keys(result.head), "both boots answer the same probe set");
	for (const probe of ["snapshot", "cli.status", "cli.inbox.list", "cli.inbox.json", "http.inbox", "http.automation", "http.background"]) {
		assert.ok(probe in result.base, `${probe} ran against the release`);
	}
	for (const side of [result.base, result.head]) {
		for (const probe of ["cli.status", "cli.inbox.list", "cli.inbox.json"]) assert.equal(side[probe].exit, 0, `${probe} is a real CLI answer, not a shared error`);
		for (const probe of ["http.inbox", "http.automation", "http.background"]) assert.equal(side[probe].status, 200, `${probe} is a real endpoint answer, not a shared error`);
		assert.equal(side["http.inbox"].body.cards.length, 2, "the inbox probe reads the seeded findings");
		assert.equal(side["http.automation"].body.automation.jobs.length, 2, "the automation probe reads the seeded loops");
	}
	assert.ok(
		result.diffs.some((diff) => diff.probe === "cli.status" && diff.path === "stdout[0]" && diff.base === "pi-loops" && diff.head === "pi-loops changed"),
		`the controlled status difference is reported:\n${result.report}`,
	);
});
