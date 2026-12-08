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

test("files excluded by the repository's gitignore rules stay local", () => {
	const tracked = execFileSync("git", ["ls-files", "--cached", "--ignored", "--exclude-per-directory=.gitignore"], { cwd: ROOT, encoding: "utf8" });
	assert.equal(tracked, "", `Keep these paths out of the Git index or update the matching .gitignore rule:\n${tracked}`);
});

test("the package relies on pi and Node for its runtime dependencies", () => {
	const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
	for (const field of ["dependencies", "optionalDependencies"]) {
		assert.deepEqual(Object.keys(manifest[field] ?? {}), [], `Remove ${field} from the runtime package. Use a Node built-in or a public pi export.`);
	}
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
