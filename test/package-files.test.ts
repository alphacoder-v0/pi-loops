import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { TRACKER_FILE } from "../src/recipe.ts";
import { tmp } from "./tmp.ts";

// npm builds the package from the `files` list in package.json. Inside those directories it reads
// neither .git/info/exclude nor the root .gitignore, so a file that git keeps out of every commit
// still ships when someone publishes from a clone that has it. Two of them are written there by
// this repository's own tools: the tracker wizard of `/recipe add` writes TRACKER_FILE and lists
// it in .git/info/exclude, and the autoresearch example's evaluator leaves `__pycache__/`.
// npm reads `files` in order, so each `!` line comes after the directory it takes from.
// This packs a copy of package.json beside a file of each kind and a file that must ship.
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const PI_ROOTS = new Set(["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent", "@earendil-works/pi-tui", "typebox"]);

function packageDependencyProblems(pkg: Record<string, unknown>): string[] {
	const problems: string[] = [];
	for (const key of ["dependencies", "optionalDependencies"]) {
		const value = pkg[key];
		if (value !== undefined && (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length)) {
			problems.push(`${key} must be absent or an empty dependency object`);
		}
	}
	for (const key of ["bundledDependencies", "bundleDependencies"]) {
		const value = pkg[key];
		if (value !== undefined && value !== false && (!Array.isArray(value) || value.length)) problems.push(`${key} must be absent, false, or an empty dependency array`);
	}
	const peers = pkg.peerDependencies;
	if (peers !== undefined && peers && typeof peers === "object" && !Array.isArray(peers)) {
		for (const name of Object.keys(peers)) if (!PI_ROOTS.has(name)) problems.push(`peer dependency is not an allowed public package root: ${name}`);
	} else if (peers !== undefined) {
		problems.push("peerDependencies must be a dependency object");
	}
	return problems;
}

test("the package declares no shipped runtime dependencies and only public pi peer roots", () => {
	const pkg: unknown = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
	assert.ok(pkg && typeof pkg === "object" && !Array.isArray(pkg), "package.json contains an object");
	assert.deepEqual(packageDependencyProblems(pkg as Record<string, unknown>), []);
	assert.deepEqual(packageDependencyProblems({ dependencies: {}, optionalDependencies: {}, bundledDependencies: [], bundleDependencies: false, peerDependencies: { typebox: "*", "@earendil-works/pi-tui": "*" } }), []);
	for (const value of ["", null, [], { runtime: "*" }]) assert.notDeepEqual(packageDependencyProblems({ dependencies: value }), []);
	for (const value of ["", null, {}, ["runtime"]]) assert.notDeepEqual(packageDependencyProblems({ bundledDependencies: value }), []);
	assert.deepEqual(packageDependencyProblems({ peerDependencies: { "@earendil-works/pi-coding-agent/private": "*" } }), ["peer dependency is not an allowed public package root: @earendil-works/pi-coding-agent/private"]);
});

test("the package ships docs/ and recipes/ without the files that git keeps out of every commit", () => {
	const local = [TRACKER_FILE, path.join("recipes", "autoresearch", "example", "__pycache__", "solution.cpython-312.pyc")];
	const shipping = [path.join("docs", "cli.md"), path.join("recipes", "autoresearch", "example", "solution.py")];
	const dir = tmp();
	fs.copyFileSync(path.join(ROOT, "package.json"), path.join(dir, "package.json"));
	for (const file of [...local, ...shipping]) {
		fs.mkdirSync(path.join(dir, path.dirname(file)), { recursive: true });
		fs.writeFileSync(path.join(dir, file), "x\n");
	}
	// No update check, and npm's debug log in `dir`: the test writes nothing outside it.
	const npm = ["pack", "--dry-run", "--json", "--ignore-scripts", "--no-update-notifier", `--logs-dir=${path.join(dir, "npm-logs")}`];
	const out = execFileSync("npm", npm, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	const shipped = (JSON.parse(out) as Array<{ files: Array<{ path: string }> }>)[0].files.map((f) => f.path);
	const posix = (file: string) => file.split(path.sep).join("/");
	for (const file of shipping) assert.ok(shipped.includes(posix(file)), `${posix(file)} ships: ${shipped.join(", ")}`);
	assert.deepEqual(shipped.filter((p) => local.map(posix).includes(p)), [], "a file git keeps out stays out of the package");
});
