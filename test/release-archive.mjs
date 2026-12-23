import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The newest release tag `repo` knows, undefined when the clone is shallow. */
export function latestReleaseTag(repo = REPO) {
	const tags = execFileSync("git", ["tag", "--list", "v*", "--sort=-v:refname"], { cwd: repo, encoding: "utf8" })
		.split("\n")
		.filter((tag) => /^v\d+\.\d+\.\d+$/.test(tag));
	return tags[0];
}

/** Extract `tag` from `repo` into `dest` as the release shipped it: the archive, with no `.git`. */
export function extractRelease(tag, dest, repo = REPO) {
	const archive = spawnSync("git", ["archive", "--format=tar", tag], { cwd: repo, encoding: null, maxBuffer: 128 * 1024 * 1024 });
	if (archive.error) throw archive.error;
	if (archive.status !== 0) throw new Error(`git archive ${tag} failed: ${archive.stderr?.toString()}`);
	fs.mkdirSync(dest, { recursive: true });
	const extracted = spawnSync("tar", ["-x", "-C", dest], { input: archive.stdout, encoding: null, maxBuffer: 128 * 1024 * 1024 });
	if (extracted.error) throw extracted.error;
	if (extracted.status !== 0) throw new Error(`tar could not unpack ${tag}: ${extracted.stderr?.toString()}`);
}
