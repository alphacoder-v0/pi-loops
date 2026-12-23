/**
 * What the upgrade rehearsals share (test/slow/upgrade-*.test.ts): the previous release is a real
 * copy on disk, its own code writes the state, and head boots on what it left (AGENT-LESSONS:
 * a rewrite of the request engine runs the previous release beside head before it merges).
 *
 * The release comes out of this repository's own tags with `git archive` — no network, and the
 * archive is what an install lays down: no `.git`, the files exactly as the release shipped. CI
 * fetches the tags (`fetch-depth: 0` in ci.yml); a shallow checkout skips these scenes rather than
 * guessing at a release. Everything else — the loops directory, the environment, the waits — is the
 * hand-over's harness: a copy under `node_modules`, real processes, no model.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { tmp } from "../tmp.ts";
import { type World, world } from "./handover-world.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** The newest release tag this checkout knows, undefined when the clone is shallow. */
export function latestReleaseTag(): string | undefined {
	const tags = execFileSync("git", ["tag", "--list", "v*", "--sort=-v:refname"], { cwd: REPO, encoding: "utf8" })
		.split("\n")
		.filter((tag) => /^v\d+\.\d+\.\d+$/.test(tag));
	return tags[0];
}

/** Extract `tag` into `dest` as the release shipped it: the archive, with no `.git`. */
export function extractRelease(tag: string, dest: string): void {
	const archive = path.join(tmp("pi-loops-release-"), `${tag}.tar`);
	execFileSync("git", ["archive", "--format=tar", "-o", archive, tag], { cwd: REPO });
	fs.mkdirSync(dest, { recursive: true });
	execFileSync("tar", ["-xf", archive, "-C", dest]);
}

/**
 * The hand-over's world, with the copy replaced by the release `tag` shipped: what an install of
 * that release looks like. Undefined when the clone does not know the tag, so the scene skips.
 * `tree` is the extraction the copy came from: identical bytes outside `node_modules`, where this
 * process's type stripping reads them — the release's own modules import from there, never from
 * the copy, which Node strips no types for.
 */
export function releaseWorld(tag: string | undefined): { w: World; tree: string } | undefined {
	if (tag === undefined) return undefined;
	const w = world();
	for (const entry of fs.readdirSync(w.copy)) fs.rmSync(path.join(w.copy, entry), { recursive: true, force: true });
	const extraction = tmp("pi-loops-release-tree-");
	extractRelease(tag, extraction);
	for (const entry of ["package.json", "src"]) {
		assert.ok(fs.existsSync(path.join(extraction, entry)), `release ${tag} ships ${entry}`);
		fs.cpSync(path.join(extraction, entry), path.join(w.copy, entry), { recursive: true });
	}
	// The packaged recipes when the release ships them: a starter-tier recipe is what the
	// first-run cards offer, and a release old enough to lack them is copied without them.
	if (fs.existsSync(path.join(extraction, "recipes"))) fs.cpSync(path.join(extraction, "recipes"), path.join(w.copy, "recipes"), { recursive: true });
	return { w, tree: extraction };
}

/** `w.copy` becomes this checkout again: the upgrade, as the installer would lay it down. */
export function upgradeCopy(w: World): void {
	for (const entry of ["src", "recipes"]) fs.rmSync(path.join(w.copy, entry), { recursive: true, force: true });
	fs.copyFileSync(path.join(REPO, "package.json"), path.join(w.copy, "package.json"));
	fs.cpSync(path.join(REPO, "src"), path.join(w.copy, "src"), { recursive: true });
	// The upgrade replaces the package as the installer lays it down: this checkout's recipes too.
	fs.cpSync(path.join(REPO, "recipes"), path.join(w.copy, "recipes"), { recursive: true });
}
