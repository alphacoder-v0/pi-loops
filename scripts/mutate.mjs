// Put one mutant at a time into the tree, run the tests that must kill it, and put the file back.
// It is the acceptance of a feature's tests (AGENTS.md, "When each check runs"), not a check of
// each round.
//
//   node scripts/mutate.mjs [<id>...]             run the mutants named, or all of them
//   node scripts/mutate.mjs --changed <base> ...  only those whose source file, killing test or list changed since <base>
//   node scripts/mutate.mjs --check ...           mutate nothing: say whether each find text is there exactly once
//
// An <id> is a mutant's `<list>/<id>`, its bare id, or a list's name. The lists are
// test/mutants/<list>.mjs; each exports an array of
//
//   { id, title, file, find, replace, commands: [{ argv, files, env? }] }
//
// `file` and `files` are paths from the repository's root, and a `file` outside the root is refused.
// `files` are the test files a command runs: `--changed` reads them. Each command runs from the
// root with PI_LOOPS_HOST=off and a new PI_LOOPS_DIR, after `env`.
//
// `--changed` also runs every mutant of a list that changed, so a new mutant runs. It refuses a
// list that git does not track: `git add` the list, or run it by its name without `--changed`.
//
// Rules. Each command runs once on the tree as it is, before any mutant, and must pass: that is its
// green time. A mutant's commands then run cheapest first, and the first that fails kills the
// mutant; the others do not run. A command that takes more than ten times its green time (10 s at
// least, so a test that is slow on a loaded machine is not a kill) is stopped, and counts as a
// fail: a mutant that hangs a test is killed. MUTATE_DEADLINE_FLOOR_MS sets another least time; the
// tool's own test sets it, a mutation pass does not. A find text that is not in its file exactly
// once is INVALID and the run exits non-zero: a mutant whose code moved is fixed or taken out of
// its list, in a diff a reviewer reads, and never waived by the run. The mutated file is put back,
// and checked against the hash it had, after each mutant, on Ctrl-C, and when the process exits for
// any other reason except SIGKILL, which no process can handle. Each command's PI_LOOPS_DIR is removed after that, and one that cannot be
// removed is named and stops nothing.
//
// Exit status: 0 when every mutant run is RED (or, with --check, every find text is there); 1 when
// one SURVIVED or is INVALID; 2 when the run could not start (a list, an argument, a command that
// fails green, git) or a file could not be put back.
import { spawn, spawnSync } from "node:child_process";
import { guardMemory, memoryLimitMb } from "./memory-guard.mjs";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LISTS = path.join(ROOT, "test", "mutants");

const stop = (message) => {
	console.error(`scripts/mutate.mjs: ${message}`);
	process.exit(2);
};

const DEADLINE_FACTOR = 10;
const DEADLINE_FLOOR_MS = Number(process.env.MUTATE_DEADLINE_FLOOR_MS ?? 10_000);
if (!(DEADLINE_FLOOR_MS > 0)) stop(`MUTATE_DEADLINE_FLOOR_MS is "${process.env.MUTATE_DEADLINE_FLOOR_MS}"; it is a positive number of milliseconds`);


let check = false;
let base;
const names = [];
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
	if (args[i] === "--check") check = true;
	else if (args[i] === "--changed") {
		base = args[++i];
		if (!base) stop("--changed needs a base, for example --changed main");
	} else if (args[i] === "--help" || args[i] === "-h") {
		console.log("usage: node scripts/mutate.mjs [--check] [--changed <base>] [<list>/<id> | <id> | <list>]...");
		process.exit(0);
	} else if (args[i].startsWith("-")) stop(`unknown option ${args[i]}`);
	else names.push(args[i]);
}


/** One mutant entry's shape, or a stop naming what is wrong with it. */
function checkEntry(m, at, ids) {
	const str = (v) => typeof v === "string" && v.length > 0;
	if (!m || !str(m.id) || !str(m.title) || !str(m.file) || !str(m.find) || typeof m.replace !== "string") stop(`${at}: id, title, file and find are strings that are not empty, and replace is a string`);
	// A list is code that says which file to write: it writes none outside this tree.
	const fromRoot = path.relative(ROOT, path.resolve(ROOT, m.file));
	if (fromRoot.startsWith("..") || path.isAbsolute(fromRoot)) stop(`${at}: the file ${m.file} is not inside the repository`);
	if (ids.has(m.id)) stop(`${at}: the id ${m.id} is in the list twice`);
	ids.add(m.id);
	checkCommands(m, at, str);
}

/** The commands of one entry: each names its argv, the test files it runs, and optional env. */
function checkCommands(m, at, str) {
	if (!Array.isArray(m.commands) || m.commands.length === 0) stop(`${at}: commands is a list of one command or more`);
	for (const c of m.commands) {
		if (!c || !Array.isArray(c.argv) || c.argv.length === 0 || !c.argv.every((a) => typeof a === "string")) stop(`${at}: a command's argv is a list of strings`);
		if (!Array.isArray(c.files) || !c.files.every(str)) stop(`${at}: a command's files is a list of the test files it runs`);
		if (c.env !== undefined && (typeof c.env !== "object" || Object.values(c.env).some((v) => typeof v !== "string"))) stop(`${at}: a command's env maps names to strings`);
	}
}

/** Every mutant of test/mutants/, checked for its shape: a list is a file a person edits. */
async function readLists() {
	let files;
	try {
		files = fs.readdirSync(LISTS).filter((f) => f.endsWith(".mjs")).sort();
	} catch (err) {
		stop(`cannot read ${path.relative(ROOT, LISTS)}: ${err?.message ?? err}`);
	}
	const all = [];
	for (const f of files) {
		const list = f.slice(0, -".mjs".length);
		const where = `test/mutants/${f}`;
		let mutants;
		try {
			mutants = (await import(pathToFileURL(path.join(LISTS, f)).href)).default;
		} catch (err) {
			stop(`cannot load ${where}: ${err?.message ?? err}`);
		}
		if (!Array.isArray(mutants)) stop(`${where} does not export an array as its default`);
		const ids = new Set();
		for (const [i, m] of mutants.entries()) {
			const at = `${where}, entry ${i + 1}`;
			checkEntry(m, at, ids);
			all.push({ ...m, name: `${list}/${m.id}`, list });
		}
	}
	return all;
}

/** The lines of a git command's output, each a path from the root. */
function git(gitArgs) {
	const r = spawnSync("git", gitArgs, { cwd: ROOT, encoding: "utf8" });
	if (r.status !== 0) stop(`git ${gitArgs.join(" ")}: ${(r.stderr || r.error?.message || "failed").trim()}`);
	return r.stdout.split("\n").filter(Boolean);
}

/** The paths that differ from `base` in the tree, untracked files included. */
const changedSince = (ref) => new Set([...git(["diff", "--relative", "--name-only", ref, "--"]), ...git(["ls-files", "--others", "--exclude-standard"])]);

const listFile = (m) => `test/mutants/${m.list}.mjs`;

const mutants = await readLists();
let chosen = mutants;
if (names.length > 0) {
	for (const n of names) if (!mutants.some((m) => m.name === n || m.id === n || m.list === n)) stop(`no mutant or list is named ${n}`);
	chosen = mutants.filter((m) => names.some((n) => m.name === n || m.id === n || m.list === n));
}
if (base !== undefined) {
	// What decides a merge is in the repository (AGENT-LESSONS.md): a pass over what changed runs no list that only this machine has.
	const tracked = new Set(git(["ls-files", "--", "test/mutants"]));
	const untracked = [...new Set(chosen.map(listFile))].filter((f) => !tracked.has(f));
	if (untracked.length) stop(`git does not track ${untracked.join(", ")}: \`git add\` it, or run the list by its name without --changed`);
	const changed = changedSince(base);
	chosen = chosen.filter((m) => changed.has(listFile(m)) || changed.has(m.file) || m.commands.some((c) => c.files.some((f) => changed.has(f))));
}
if (chosen.length === 0) {
	console.log("no mutant to run");
	process.exit(0);
}


const count = (text, find) => text.split(find).length - 1;

/** Why a mutant cannot be put into its file, or undefined. */
function invalid(m) {
	let text;
	try {
		text = fs.readFileSync(path.join(ROOT, m.file), "utf8");
	} catch (err) {
		return `cannot read ${m.file}: ${err?.code ?? err}`;
	}
	const n = count(text, m.find);
	if (n !== 1) return `the find text is in ${m.file} ${n} time(s)`;
	if (m.find === m.replace) return "the replacement is the find text";
	for (const c of m.commands) for (const f of c.files) if (!fs.existsSync(path.join(ROOT, f))) return `${f} is not in the repository`;
	return undefined;
}

if (check) {
	let bad = 0;
	for (const m of chosen) {
		const why = invalid(m);
		if (why) bad++;
		console.log(why ? `INVALID  ${m.name} ${m.title}: ${why}` : `ok       ${m.name} ${m.title}`);
	}
	console.log(`\n${chosen.length - bad} of ${chosen.length} find texts are there exactly once`);
	process.exit(bad ? 1 : 0);
}


const sha = (buf) => createHash("sha256").update(buf).digest("hex");
/** The file a mutant is in now, with its bytes and hash before the mutant. */
let active;
/** The command running now: its process group is stopped on Ctrl-C. */
let child;
/** Each PI_LOOPS_DIR made for a command and not removed yet. */
const dirs = [];

/**
 * Put the active file back and check its hash; false when the file is not as it was. Synchronous,
 * and it throws nothing, so a signal handler and the exit handler can call it.
 */
function restore() {
	if (!active) return true;
	const { file, bytes, hash } = active;
	active = undefined;
	let why = "its hash differs";
	try {
		fs.writeFileSync(file, bytes);
		if (sha(fs.readFileSync(file)) === hash) return true;
	} catch (err) {
		why = String(err?.message ?? err);
	}
	console.error(`scripts/mutate.mjs: ${path.relative(ROOT, file)} was not put back: ${why}`);
	return false;
}

/**
 * Remove the directories of the commands that ran, once no mutant is in the tree. A test can leave
 * what cannot be removed (a read-only directory): that is said, and stops nothing.
 */
function sweep() {
	for (const dir of dirs.splice(0)) {
		try {
			fs.rmSync(dir, { recursive: true, force: true });
		} catch (err) {
			console.error(`scripts/mutate.mjs: could not remove ${dir}: ${err?.message ?? err}`);
		}
	}
}

/** The file first, then the directories: nothing that fails after the first leaves a mutant in the tree. */
function putBack() {
	const back = restore();
	sweep();
	return back;
}

// The last chance: an error thrown in a callback, or an exit while a mutant is in the tree, ends
// the process past every `finally`.
process.on("exit", () => {
	if (!putBack()) process.exit(2);
});

function killChild() {
	if (!child) return;
	try {
		process.kill(-child.pid, "SIGKILL");
	} catch {
		// The group has ended already.
	}
}

for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129], ["SIGQUIT", 131]]) {
	process.on(signal, () => {
		killChild();
		const file = active && path.relative(ROOT, active.file);
		const back = putBack();
		console.error(`\nscripts/mutate.mjs: stopped by ${signal}${file && back ? `; ${file} is put back` : ""}`);
		process.exit(back ? code : 2);
	});
}

let limitMb;
try {
	limitMb = memoryLimitMb();
} catch (err) {
	console.error(`scripts/mutate.mjs: ${err.message}`);
	process.exit(2);
}

const show = (c) => c.argv.map((a) => (a === process.execPath ? "node" : a)).join(" ").replace(" --import ./src/register-pi.mjs", "");
const keyOf = (c) => JSON.stringify([c.argv, c.env ?? {}]);

/** One run of a command, stopped at `deadlineMs`. */
function run(c, deadlineMs) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-loops-mutate-"));
	dirs.push(dir);
	const env = { ...process.env, PI_LOOPS_HOST: "off", PI_LOOPS_DIR: dir, ...(c.env ?? {}) };
	// Run from inside a test, `node --test` would otherwise report to that test's runner, not exit.
	delete env.NODE_TEST_CONTEXT;
	const started = Date.now();
	return new Promise((resolve) => {
		let out = "";
		let late = false;
		child = spawn(c.argv[0], c.argv.slice(1), { cwd: ROOT, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
		child.stdout.on("data", (d) => (out += d));
		child.stderr.on("data", (d) => (out += d));
		const stopGuard = guardMemory(child.pid, {
			limitMb,
			onKill: (k) => (out += `\nstopped process ${k.pid} at ${k.mb} MB, over the ${limitMb} MB limit (PI_LOOPS_TEST_MEMORY_MB)\n`),
		});
		const timer = deadlineMs === undefined ? undefined : setTimeout(() => {
			late = true;
			killChild();
		}, deadlineMs);
		const done = (code) => {
			clearTimeout(timer);
			stopGuard();
			child = undefined;
			resolve({ code, late, ms: Date.now() - started, out });
		};
		child.on("error", (err) => {
			out += String(err?.message ?? err);
			done(-1);
		});
		child.on("close", (code, sig) => done(code ?? (sig ? 128 : -1)));
	});
}

/** The first lines that say what failed. */
function failures(out) {
	const lines = out.split("\n");
	const marked = lines.filter((l) => /^\s*✖|error TS|FAIL:|^not ok/.test(l) && !/✖ failing tests:/.test(l)).map((l) => l.trim());
	const last = lines.filter((l) => l.trim()).slice(-1).map((l) => l.trim());
	return [...new Set(marked.length ? marked : last)].slice(0, 2).map((l) => l.slice(0, 230)).join(" | ");
}

const startedAt = Date.now();
const results = { RED: 0, SURVIVED: 0, INVALID: 0 };
const runnable = [];
for (const m of chosen) {
	const why = invalid(m);
	if (why) {
		results.INVALID++;
		console.log(`INVALID  ${m.name} ${m.title}: ${why}`);
	} else runnable.push(m);
}

// Green times, once for each command the chosen mutants name.
const green = new Map();
for (const m of runnable) for (const c of m.commands) {
	if (green.has(keyOf(c))) continue;
	const r = await run(c, undefined);
	sweep();
	if (r.code !== 0) stop(`a command fails with no mutant in the tree, so it cannot kill one (exit ${r.code} in ${(r.ms / 1000).toFixed(1)}s): ${show(c)}\n  ${failures(r.out)}`);
	green.set(keyOf(c), r.ms);
}

for (const m of runnable) {
	const file = path.join(ROOT, m.file);
	const bytes = fs.readFileSync(file);
	const text = bytes.toString("utf8");
	const at = text.indexOf(m.find);
	const commands = [...m.commands].sort((a, b) => green.get(keyOf(a)) - green.get(keyOf(b)));
	const outcome = [];
	active = { file, bytes, hash: sha(bytes) };
	try {
		fs.writeFileSync(file, text.slice(0, at) + m.replace + text.slice(at + m.find.length));
		for (const c of commands) {
			const deadline = Math.max(DEADLINE_FACTOR * green.get(keyOf(c)), DEADLINE_FLOOR_MS);
			const r = await run(c, deadline);
			outcome.push({ c, r, deadline });
			if (r.code !== 0) break;
		}
	} finally {
		if (!putBack()) process.exit(2);
	}
	const red = outcome.some(({ r }) => r.code !== 0);
	results[red ? "RED" : "SURVIVED"]++;
	console.log(`${red ? "RED     " : "SURVIVED"} ${m.name} ${m.title}`);
	for (const { c, r, deadline } of outcome) {
		const how = r.late ? `stopped at its deadline of ${(deadline / 1000).toFixed(1)}s` : `exit ${r.code} in ${(r.ms / 1000).toFixed(1)}s`;
		console.log(`         ${how}: ${show(c)}`);
		if (r.code !== 0 && !r.late) console.log(`           ${failures(r.out)}`);
	}
}

console.log(`\nsummary: ${results.RED} RED, ${results.SURVIVED} SURVIVED, ${results.INVALID} INVALID in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
process.exit(results.SURVIVED || results.INVALID ? 1 : 0);
