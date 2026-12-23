import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmp } from "./tmp.ts";
import { releaseJourneyArgs, releaseJourneyCheckout } from "./journey/release.mjs";
import { latestReleaseTag } from "./release-archive.mjs";

function git(repo: string, args: string[]): string {
	const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
	assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
	return result.stdout;
}

function write(repo: string, rel: string, text: string): void {
	const file = path.join(repo, rel);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text);
}

test("[release-journeys] the rehearsal tree is head's product with the release's journey suite", () => {
	const repo = tmp("pi-loops-release-journey-repo-");
	git(repo, ["init", "-q"]);
	write(repo, "package.json", "{\"version\":\"1.2.3\"}\n");
	write(repo, "src/runtime.ts", "export const runtime = \"release\";\n");
	write(repo, "test/journey/lanes.mjs", "// the release's runner\n");
	write(repo, "test/journey/browser.mjs", "// the release's browser helper\n");
	write(repo, "test/journey/journeys/j01-release.mjs", "// the release's journey\n");
	git(repo, ["add", "-A"]);
	git(repo, ["-c", "user.name=Rehearsal Test", "-c", "user.email=rehearsal@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "release"]);
	git(repo, ["tag", "v1.2.3"]);
	git(repo, ["tag", "v1.10.0"]);
	assert.equal(latestReleaseTag(repo), "v1.10.0", "version order, not text order");

	// Head is the checkout as it is now, including an uncommitted edit and an untracked file:
	// the same product tree a journey run of this checkout would boot.
	write(repo, "src/runtime.ts", "export const runtime = \"head\";\n");
	write(repo, "untracked-head.ts", "// head work not committed yet\n");
	write(repo, "test/journey/browser.mjs", "// head's browser helper\n");

	const made = releaseJourneyCheckout({ repo, tag: "v1.2.3" });
	try {
		assert.equal(made.tag, "v1.2.3");
		assert.equal(fs.readFileSync(path.join(made.tree, "src", "runtime.ts"), "utf8"), "export const runtime = \"head\";\n");
		assert.equal(fs.readFileSync(path.join(made.tree, "untracked-head.ts"), "utf8"), "// head work not committed yet\n");
		assert.equal(fs.readFileSync(path.join(made.tree, "test", "journey", "journeys", "j01-release.mjs"), "utf8"), "// the release's journey\n");
		assert.equal(fs.readFileSync(path.join(made.tree, "test", "journey", "browser.mjs"), "utf8"), "// the release's browser helper\n");
		assert.equal(fs.readFileSync(path.join(made.tree, "test", "journey", "lanes.mjs"), "utf8"), "// the release's runner\n");
		assert.match(git(made.tree, ["rev-parse", "HEAD"]).trim(), /^[0-9a-f]{40}$/, "the release runner can name a HEAD");
		const listed = git(made.tree, ["ls-files", "-co", "--exclude-standard"]);
		assert.ok(listed.includes("src/runtime.ts"), "the release runner's copy step can list head's product");
		assert.ok(listed.includes("test/journey/journeys/j01-release.mjs"), "and the release's journey");
	} finally {
		made.cleanup();
	}
	assert.equal(fs.existsSync(made.tree), false, "cleanup removes the rehearsal tree");
});

test("[release-journeys] the command defaults to every release journey and keeps the runner's flags", () => {
	assert.deepEqual(releaseJourneyArgs([]), { tag: undefined, args: ["all"] });
	assert.deepEqual(releaseJourneyArgs(["--lanes", "2"]), { tag: undefined, args: ["all", "--lanes", "2"] });
	assert.deepEqual(releaseJourneyArgs(["J1", "--lanes", "1"]), { tag: undefined, args: ["J1", "--lanes", "1"] });
	assert.deepEqual(releaseJourneyArgs(["--changed", "main"]), { tag: undefined, args: ["--changed", "main"] }, "--changed is already the selection");
	assert.deepEqual(releaseJourneyArgs(["--lanes", "1", "--changed", "main"]), { tag: undefined, args: ["--lanes", "1", "--changed", "main"] });
	assert.deepEqual(releaseJourneyArgs(["--tag", "v1.2.3", "J7", "--reply", "pong"]), { tag: "v1.2.3", args: ["J7", "--reply", "pong"] });
	assert.throws(() => releaseJourneyArgs(["--tag"]), /--tag needs a release tag/);
	assert.throws(() => releaseJourneyArgs(["J1", "--against", "v1.2.3"]), /always boots this checkout/);
});

test("[release-journeys] a command-line argument error is the error, not a stack", () => {
	const result = spawnSync(process.execPath, [path.join("test", "journey", "release.mjs"), "J1", "--against", "v1.2.3"], { encoding: "utf8" });
	assert.equal(result.status, 2);
	assert.equal(result.stderr.trim(), "--against compares another ref; the release rehearsal always boots this checkout");
});
