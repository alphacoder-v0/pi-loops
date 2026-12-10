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

// A test that leaves a mess when its mutant is in the tree: a directory in PI_LOOPS_DIR that nobody
// can empty, or the mutated file made read-only. MESS=hang then never ends.
const MESSY = `import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { add } from "./lib.mjs";
test("add, by a test that leaves a mess", () => {
	if (add(2, 3) !== 5 && process.env.MESS === "lock") fs.chmodSync("lib.mjs", 0o444);
	else if (add(2, 3) !== 5) {
		const kept = path.join(process.env.PI_LOOPS_DIR, "kept");
		fs.mkdirSync(kept);
		fs.writeFileSync(path.join(kept, "file"), "");
		fs.chmodSync(kept, 0o555);
		fs.writeFileSync("mess.log", "left\\n");
		if (process.env.MESS === "hang") for (;;);
	}
	assert.equal(add(2, 3), 5);
});
`;
const MESSY_LIST = `const cmd = (mess) => ({ argv: [process.execPath, "--test", "messy.test.mjs"], files: ["messy.test.mjs"], env: { MESS: mess } });
const mutant = (id, mess) => ({ id, title: "add subtracts", file: "lib.mjs", find: "a + b", replace: "a - b", commands: [cmd(mess)] });
export default [mutant("keep", "keep"), mutant("hang", "hang"), mutant("lock", "lock")];
`;
// A mutant that no test sees, and that only makes its test slower.
const WAIT_LIST = `export default [
	{ id: "slow", title: "the wait is longer", file: "wait.mjs", find: "WAIT = 0", replace: "WAIT = 2500", commands: [{ argv: [process.execPath, "wait.check.mjs"], files: ["wait.check.mjs"] }] },
];
`;

function checkout(): string {
	const dir = tmp("pi-loops-mutate-test-");
	fs.mkdirSync(path.join(dir, "scripts"));
	fs.mkdirSync(path.join(dir, "test", "mutants"), { recursive: true });
	fs.copyFileSync(MUTATE, path.join(dir, "scripts", "mutate.mjs"));
	fs.copyFileSync(path.join(path.dirname(MUTATE), "memory-guard.mjs"), path.join(dir, "scripts", "memory-guard.mjs"));
	fs.writeFileSync(path.join(dir, "lib.mjs"), LIB);
	fs.writeFileSync(path.join(dir, "fast.test.mjs"), FAST);
	fs.writeFileSync(path.join(dir, "slow.test.mjs"), SLOW);
	fs.writeFileSync(path.join(dir, "test", "mutants", "lib.mjs"), LIST);
	return dir;
}

function mutate(dir: string, ...args: string[]) {
	return mutateWith({}, dir, ...args);
}

function mutateWith(env: Record<string, string>, dir: string, ...args: string[]) {
	const r = spawnSync(process.execPath, [path.join(dir, "scripts", "mutate.mjs"), ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, ...env } });
	return { code: r.status, out: r.stdout + r.stderr };
}

/**
 * `body` in a checkout with the messy test and its list, and a temporary directory of its own, so
 * what a command leaves is under the checkout. The checkout is made writable again at the end, for
 * test/tmp.ts to remove it.
 */
async function inMessyCheckout(body: (dir: string, env: Record<string, string>) => void | Promise<void>): Promise<void> {
	const dir = checkout();
	fs.writeFileSync(path.join(dir, "messy.test.mjs"), MESSY);
	fs.writeFileSync(path.join(dir, "test", "mutants", "messy.mjs"), MESSY_LIST);
	fs.mkdirSync(path.join(dir, "tmp"));
	try {
		await body(dir, { TMPDIR: path.join(dir, "tmp") });
	} finally {
		spawnSync("chmod", ["-R", "u+w", dir]);
	}
}

/** Root removes a read-only directory and writes a read-only file: there is no mess to leave. */
const asRoot = process.getuid?.() === 0 && "root can remove and write what is read-only";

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

test("[mutate-deadline] A mutant that hangs its test is stopped at ten times the green time, and is RED.", () => {
	const dir = checkout();
	const started = Date.now();
	// The least deadline is 10 s; this test does not wait that long for a loop that never ends.
	const r = mutateWith({ MUTATE_DEADLINE_FLOOR_MS: "500" }, dir, "lib/hang");
	assert.equal(r.code, 0, r.out);
	assert.match(r.out, /^RED {6}lib\/hang /m);
	assert.match(r.out, /stopped at its deadline of \d+\.\ds: node --test fast\.test\.mjs/);
	// Ten times a green time that a loaded machine makes longer; a loop that is not stopped never ends.
	assert.ok(Date.now() - started < 30_000, `${Date.now() - started} ms`);
	assert.equal(fs.readFileSync(path.join(dir, "lib.mjs"), "utf8"), LIB);
	assert.equal(mutateWith({ MUTATE_DEADLINE_FLOOR_MS: "soon" }, dir, "lib/hang").code, 2);
});

test("[mutate-slow] A mutant that only makes its test slower is not stopped before 10 s: it survives.", () => {
	const dir = checkout();
	fs.writeFileSync(path.join(dir, "wait.mjs"), "export const WAIT = 0;\n");
	fs.writeFileSync(path.join(dir, "wait.check.mjs"), 'import { WAIT } from "./wait.mjs";\nawait new Promise((r) => setTimeout(r, WAIT));\n');
	fs.writeFileSync(path.join(dir, "test", "mutants", "wait.mjs"), WAIT_LIST);
	const r = mutate(dir, "wait/slow");
	assert.equal(r.code, 1, r.out);
	assert.match(r.out, /^SURVIVED wait\/slow /m);
	assert.match(r.out, /exit 0 in \d+\.\ds: node wait\.check\.mjs/);
});

test("[mutate-changed] --changed runs only the mutants whose source file, killing test or list differs from the base, and refuses a list that git does not track.", () => {
	const dir = checkout();
	const git = (...args: string[]) => {
		const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: dir, encoding: "utf8" });
		assert.equal(r.status, 0, r.stderr);
	};
	git("init", "-q");
	git("add", ".");
	git("commit", "-q", "-m", "base");
	assert.match(mutate(dir, "--check", "--changed", "HEAD").out, /^no mutant to run$/m);
	// A list that changed: each of its mutants can be new, so each is run.
	const list = path.join(dir, "test", "mutants", "lib.mjs");
	fs.appendFileSync(list, "// edited\n");
	assert.match(mutate(dir, "--check", "--changed", "HEAD").out, /4 find texts/);
	fs.writeFileSync(list, LIST);
	fs.appendFileSync(path.join(dir, "slow.test.mjs"), "// edited\n");
	const r = mutate(dir, "--check", "--changed", "HEAD");
	assert.equal(r.code, 0, r.out);
	assert.deepEqual(r.out.split("\n").filter((l) => /^(ok|INVALID)/.test(l)).map((l) => l.split(/\s+/)[1]), ["lib/kill"]);
	fs.appendFileSync(path.join(dir, "lib.mjs"), "// edited\n");
	const all = mutate(dir, "--check", "--changed", "HEAD");
	assert.match(all.out, /4 find texts/);
	assert.equal(mutate(dir, "--changed", "no-such-ref").code, 2);
	// A list that git does not track: by its name it runs, in a pass over what changed it is refused.
	fs.writeFileSync(path.join(dir, "test", "mutants", "more.mjs"), LIST);
	assert.equal(mutate(dir, "--check", "more/kill").code, 0);
	const untracked = mutate(dir, "--check", "--changed", "HEAD");
	assert.equal(untracked.code, 2, untracked.out);
	assert.match(untracked.out, /git does not track test\/mutants\/more\.mjs/);
	assert.match(mutate(dir, "--check", "--changed", "HEAD", "lib").out, /3 of 4 find texts/, "a list that is not chosen is not asked about");
	git("add", "test/mutants/more.mjs");
	assert.match(mutate(dir, "--check", "--changed", "HEAD", "more").out, /4 find texts/, "a new list runs once git tracks it");
});

test("[mutate-outside] A list that names a file outside the repository is refused.", () => {
	const dir = checkout();
	for (const file of ["../lib.mjs", path.join(path.dirname(dir), "lib.mjs")]) {
		fs.writeFileSync(path.join(dir, "test", "mutants", "out.mjs"), LIST.replaceAll('file: "lib.mjs"', `file: ${JSON.stringify(file)}`));
		const r = mutate(dir, "--check");
		assert.equal(r.code, 2, r.out);
		assert.match(r.out, /is not inside the repository/);
	}
});

test("[mutate-mess] A test that leaves a read-only directory in PI_LOOPS_DIR does not keep the mutant in the tree.", { skip: asRoot }, () => inMessyCheckout((dir, env) => {
	const r = mutateWith(env, dir, "messy/keep");
	assert.equal(fs.readFileSync(path.join(dir, "lib.mjs"), "utf8"), LIB, r.out);
	assert.equal(fs.readFileSync(path.join(dir, "mess.log"), "utf8"), "left\n", "the test left its directory");
	assert.equal(r.code, 0, r.out);
	assert.match(r.out, /^RED {6}messy\/keep /m);
	assert.match(r.out, /could not remove .*pi-loops-mutate-/);
}));

test("[mutate-mess-interrupt] Ctrl-C puts the file back when the directory of the test cannot be removed.", { skip: asRoot }, () => inMessyCheckout(async (dir, env) => {
	const tool = spawn(process.execPath, [path.join(dir, "scripts", "mutate.mjs"), "messy/hang"], { cwd: dir, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
	let out = "";
	tool.stdout.on("data", (d) => (out += d));
	tool.stderr.on("data", (d) => (out += d));
	const exited = new Promise<number | null>((resolve) => tool.on("close", (code) => resolve(code)));
	const deadline = Date.now() + 10_000;
	while (!fs.existsSync(path.join(dir, "mess.log"))) {
		assert.ok(Date.now() < deadline, `the test never left its directory: ${out}`);
		await new Promise((r) => setTimeout(r, 20));
	}
	tool.kill("SIGINT");
	const code = await exited;
	assert.equal(fs.readFileSync(path.join(dir, "lib.mjs"), "utf8"), LIB, out);
	assert.equal(code, 130, out);
	assert.match(out, /stopped by SIGINT; lib\.mjs is put back/);
}));

test("[mutate-locked] A file that cannot be put back is said, and the exit is 2.", { skip: asRoot }, () => inMessyCheckout((dir, env) => {
	const r = mutateWith(env, dir, "messy/lock");
	assert.equal(r.code, 2, r.out);
	assert.match(r.out, /lib\.mjs was not put back: /);
}));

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
