import { test } from "node:test";
import assert from "node:assert/strict";
import { tmp } from "./tmp.ts";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const MUTATE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "mutate.mjs");

// A checkout of its own: scripts/mutate.mjs works on the tree it is in, so a copy of it beside a
// small module, two test files and one list mutates nothing of this repository.
const LIB = "export const add = (a, b) => a + b;\nexport const neg = (a) => -a;\n";
const FAST = `import { test } from "node:test";
import assert from "node:assert/strict";
import { add, neg } from "./lib.mjs";
test("add", () => assert.equal(add(2, 3), 5));
test("neg", () => assert.equal(neg(2), -2));
`;
// The slow test writes a line for each run, so a test can count how often it ran.
const SLOW = `import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { add } from "./lib.mjs";
test("add, slowly", async () => {
	fs.appendFileSync("slow.log", "ran\\n");
	await new Promise((r) => setTimeout(r, 700));
	assert.equal(add(2, 3), 5);
});
`;
const LIST = `const cmd = (file) => ({ argv: [process.execPath, "--test", file], files: [file] });
export default [
	{ id: "kill", title: "add subtracts", file: "lib.mjs", find: "a + b", replace: "a - b", commands: [cmd("slow.test.mjs"), cmd("fast.test.mjs")] },
	{ id: "live", title: "neg the same way", file: "lib.mjs", find: "=> -a", replace: "=> 0 - a", commands: [cmd("fast.test.mjs")] },
	{ id: "hang", title: "add never returns", file: "lib.mjs", find: "a + b;", replace: "{ for (;;); };", commands: [cmd("fast.test.mjs")] },
	{ id: "gone", title: "code that moved", file: "lib.mjs", find: "a * b", replace: "a / b", commands: [cmd("fast.test.mjs")] },
];
`;

function checkout(): string {
	const dir = tmp("pi-loops-mutate-test-");
	fs.mkdirSync(path.join(dir, "scripts"));
	fs.mkdirSync(path.join(dir, "test", "mutants"), { recursive: true });
	fs.copyFileSync(MUTATE, path.join(dir, "scripts", "mutate.mjs"));
	fs.writeFileSync(path.join(dir, "lib.mjs"), LIB);
	fs.writeFileSync(path.join(dir, "fast.test.mjs"), FAST);
	fs.writeFileSync(path.join(dir, "slow.test.mjs"), SLOW);
	fs.writeFileSync(path.join(dir, "test", "mutants", "lib.mjs"), LIST);
	return dir;
}

function mutate(dir: string, ...args: string[]) {
	const r = spawnSync(process.execPath, [path.join(dir, "scripts", "mutate.mjs"), ...args], { cwd: dir, encoding: "utf8" });
	return { code: r.status, out: r.stdout + r.stderr };
}

const hash = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

test("[mutate-red] The cheapest command runs first and its fail kills the mutant; a mutant no test sees survives, the run exits 1, and the file is as it was.", () => {
	const dir = checkout();
	const lib = path.join(dir, "lib.mjs");
	const before = hash(lib);
	const r = mutate(dir, "kill", "live");
	assert.equal(r.code, 1, r.out);
	assert.match(r.out, /^RED {6}lib\/kill add subtracts$/m);
	assert.match(r.out, /^SURVIVED lib\/live neg the same way$/m);
	assert.match(r.out, /summary: 1 RED, 1 SURVIVED, 0 INVALID/);
	// The slow command ran once, for its green time: the fast one was red first, so it did not run again.
	assert.equal(fs.readFileSync(path.join(dir, "slow.log"), "utf8"), "ran\n");
	assert.doesNotMatch(r.out, /slow\.test\.mjs\n/);
	assert.equal(hash(lib), before);
	assert.equal(mutate(dir, "lib/kill").code, 0);
});

test("[mutate-invalid] A find text that is not there exactly once is INVALID and the exit is non-zero, with --check and without.", () => {
	const dir = checkout();
	const checked = mutate(dir, "--check");
	assert.equal(checked.code, 1, checked.out);
	assert.match(checked.out, /^INVALID {2}lib\/gone code that moved: the find text is in lib\.mjs 0 time\(s\)$/m);
	assert.match(checked.out, /^ok {7}lib\/kill /m);
	assert.match(checked.out, /3 of 4 find texts are there exactly once/);
	assert.equal(mutate(dir, "--check", "kill", "live", "hang").code, 0);
	const ran = mutate(dir, "gone");
	assert.equal(ran.code, 1, ran.out);
	assert.match(ran.out, /^INVALID {2}lib\/gone /m);
	assert.equal(mutate(dir, "nothing").code, 2, "an argument that names no mutant is an error");
});

test("[mutate-deadline] A mutant that hangs its test is stopped at three times the green time, and is RED.", () => {
	const dir = checkout();
	const started = Date.now();
	const r = mutate(dir, "hang");
	assert.equal(r.code, 0, r.out);
	assert.match(r.out, /^RED {6}lib\/hang /m);
	assert.match(r.out, /stopped at its deadline of \d+\.\ds: node --test fast\.test\.mjs/);
	assert.ok(Date.now() - started < 12_000, `${Date.now() - started} ms`);
	assert.equal(fs.readFileSync(path.join(dir, "lib.mjs"), "utf8"), LIB);
});

test("[mutate-changed] --changed runs only the mutants whose source file or killing test differs from the base.", () => {
	const dir = checkout();
	const git = (...args: string[]) => {
		const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: dir, encoding: "utf8" });
		assert.equal(r.status, 0, r.stderr);
	};
	git("init", "-q");
	git("add", ".");
	git("commit", "-q", "-m", "base");
	assert.match(mutate(dir, "--check", "--changed", "HEAD").out, /^no mutant to run$/m);
	fs.appendFileSync(path.join(dir, "slow.test.mjs"), "// edited\n");
	const r = mutate(dir, "--check", "--changed", "HEAD");
	assert.equal(r.code, 0, r.out);
	assert.deepEqual(r.out.split("\n").filter((l) => /^(ok|INVALID)/.test(l)).map((l) => l.split(/\s+/)[1]), ["lib/kill"]);
	fs.appendFileSync(path.join(dir, "lib.mjs"), "// edited\n");
	const all = mutate(dir, "--check", "--changed", "HEAD");
	assert.match(all.out, /4 find texts/);
	assert.equal(mutate(dir, "--changed", "no-such-ref").code, 2);
});

test("[mutate-interrupt] Ctrl-C while a mutant is in the tree stops its test and puts the file back.", async () => {
	const dir = checkout();
	const lib = path.join(dir, "lib.mjs");
	const tool = spawn(process.execPath, [path.join(dir, "scripts", "mutate.mjs"), "hang"], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
	let out = "";
	tool.stdout.on("data", (d) => (out += d));
	tool.stderr.on("data", (d) => (out += d));
	const exited = new Promise<number | null>((resolve) => tool.on("close", (code) => resolve(code)));
	const deadline = Date.now() + 10_000;
	while (fs.readFileSync(lib, "utf8") === LIB) {
		assert.ok(Date.now() < deadline, `the mutant never went in: ${out}`);
		await new Promise((r) => setTimeout(r, 20));
	}
	tool.kill("SIGINT");
	assert.equal(await exited, 130, out);
	assert.match(out, /stopped by SIGINT; lib\.mjs is put back/);
	assert.equal(fs.readFileSync(lib, "utf8"), LIB);
});
