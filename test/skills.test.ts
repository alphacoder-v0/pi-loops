import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { loadSkillsFromDir } from "@earendil-works/pi-coding-agent";
import { openStores } from "../src/stores.ts";
import { tmp } from "./tmp.ts";

const cli = path.resolve("src/cli-entry.mjs");

function project() {
	const root = tmp("pi-loops-skills-");
	const cwd = path.join(root, "project with spaces");
	const bin = path.join(root, "bin");
	for (const dir of [cwd, bin]) fs.mkdirSync(dir);
	fs.symlinkSync(cli, path.join(bin, "pi-loops"));
	const env = {
		...process.env, HOME: root, PI_CODING_AGENT_DIR: path.join(root, "agent"), PI_LOOPS_HOST: "off",
		PI_LOOPS_DIR: path.join(root, "loops"), PATH: bin + path.delimiter + process.env.PATH,
	};
	const run = (...args: string[]) => spawnSync(process.execPath, args, { cwd, env, encoding: "utf8" });
	const skills = path.join(cwd, ".agents", "skills");
	const discover = () => loadSkillsFromDir({ dir: skills, source: "project" }).skills;
	return { root, other: path.join(root, "sibling"), cwd, skills, run, env, discover };
}

test("[follow-up] CLI drafts stay inert and reject ambiguous times, altered targets and bad notes", () => {
	const w = project();
	const wake = (...args: string[]) => w.run(cli, "automation", "wake", ...args);
	const future = new Date(Date.now() + 42 * 3_600_000).toISOString();
	const note = "review the release";
	const invalid = wake("at banana", note);
	assert.equal(invalid.status, 2);
	assert.match(invalid.stderr, /offset/);
	assert.doesNotMatch(invalid.stderr, /T\d\d:\d\d(?!Z|[+-])/, "never suggest an offset-free date");
	const precise = wake("at " + future, note);
	assert.equal(precise.status, 0, precise.stderr);
	assert.equal(JSON.parse(precise.stdout).set, false);
	assert.equal(wake("at " + future, note).stdout, precise.stdout);
	assert.notEqual(wake("at " + future, note, "quiet").stdout, precise.stdout);
	for (const args of [
		[], ["in 5m"], ["in 5m", note, "cron-other"], ["in 5m", note, "--job", "other"],
		["in 5m", note, "quiet", "extra"], ["in 10m", "two\nlines"], ["in 10m", "x".repeat(501)],
		["in 10m", "don't"], ["at " + future.slice(0, -1), note], ["hourly", note], ["in 7d1m", note],
	]) {
		const bad = wake(...args);
		assert.equal(bad.status, 2, JSON.stringify(args));
		assert.equal(bad.stdout, "");
		assert.match(bad.stderr, /automation/);
	}
	for (const file of ["clock.json", "jobs.json", "runs.jsonl"]) {
		assert.equal(fs.existsSync(path.join(w.env.PI_LOOPS_DIR, file)), false);
	}
});

test("a shell install leaves a discoverable daily digest without scheduling a job", () => {
	const w = project();
	const result = w.run(cli, "recipe", "add", "daily-digest");
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /no jobs created/);
	assert.deepEqual(w.discover().map((s) => s.name), ["daily-digest"]);
	assert.equal(fs.existsSync(path.join(w.env.PI_LOOPS_DIR, "jobs.json")), false);
});

test("automation list keeps other projects out, including their rules, and rejects extra input", async () => {
	const w = project();
	const stores = openStores(w.env.PI_LOOPS_DIR);
	for (const cwd of [w.cwd, w.other]) {
		const id = cwd === w.cwd ? "mine" : "elsewhere";
		await stores.rules.add({ condition: id, action: "look", cwd });
		await stores.jobs.add({
			id: "cron-" + id, schedule: { kind: "every", ms: 60_000 }, stateful: true, prompt: id, cwd,
			enabled: true, catchUp: true, createdAt: new Date().toISOString(),
		});
	}
	const ok = w.run(cli, "automation", "list", "--json");
	assert.equal(ok.status, 0, ok.stderr + ok.stdout);
	const { jobs, rules } = JSON.parse(ok.stdout);
	assert.equal(jobs.length, 1);
	assert.equal(jobs[0].id, "cron-mine");
	assert.equal(rules.length, 1);
	assert.equal(rules[0].condition, "mine");
	assert.doesNotMatch(ok.stdout, /elsewhere/);
	for (const args of [["list", "--all"], ["list", "--cwd", w.root], ["start"], ["list", "--json=no"]]) {
		const bad = w.run(cli, "automation", "--json", ...args);
		assert.equal(bad.status, 2, bad.stdout + bad.stderr);
		assert.match(bad.stderr, /automation/);
	}
});

test("digest health reports two consecutive failures and old findings without a model", async () => {
	const w = project();
	const added = w.run(cli, "recipe", "add", "daily-digest");
	assert.equal(added.status, 0, added.stderr);
	const script = path.join(w.skills, "daily-digest", "health.mjs");
	const stores = openStores(w.env.PI_LOOPS_DIR);
	const stamp = new Date(Date.now() - 4 * 86_400_000).toISOString();
	for (const n of [1, 2, 3]) {
		const id = "cron-job" + n;
		await stores.jobs.add({
			id, name: "job" + n, prompt: "look", cwd: w.cwd, stateful: true, enabled: true, catchUp: true,
			schedule: { kind: "every", ms: 60_000 }, createdAt: stamp,
		});
		for (let i = 0; i < n; i++) {
			stores.jobs.appendRun({
				jobId: id, runId: id + "-" + i, cwd: w.cwd, stateful: true, pid: 1, startedAt: stamp,
				finishedAt: stamp, ok: false, error: "Cannot read. More information.", findings: 0,
				droppedFindings: 0, stateUpdated: false,
			});
		}
	}
	const { loopRunRow } = await import("../src/engine.ts");
	const job = stores.jobs.load().find((j) => j.id === "cron-job2")!;
	const by = { pid: process.pid, instance: "test", version: "0" };
	const row = loopRunRow(job, "@cron-job2", "run-" + "2".repeat(32), by, Date.now());
	stores.requests.appendIfAbsent({ ...row, waiting: "waiting for the next slot" });
	const old = { source: "cron:day", text: "Old", run_id: "one", cwd: w.cwd, created_at: stamp };
	const entry = await stores.inbox.append(old);
	fs.writeFileSync(stores.inbox.file, JSON.stringify({ ...entry, created_at: stamp }) + "\n");
	await stores.inbox.append({ ...old, text: "Recent", created_at: new Date().toISOString() });
	await stores.inbox.append({ ...old, text: "Elsewhere", cwd: w.other });
	const result = w.run(script);
	assert.equal(result.status, 0, result.stderr);
	const summary = JSON.parse(result.stdout);
	assert.deepEqual(summary.failures.map((j: { count: number }) => j.count), [2, 3]);
	assert.equal(summary.failures[0].error, "Cannot read.");
	assert.deepEqual(summary.waiting, [{ id: entry!.id, created_at: stamp }]);
	assert.equal(w.run(script, "--act").status, 2);
	w.env.PATH = path.join(w.root, "empty");
	const missing = w.run(script);
	assert.equal(missing.status, 1);
	assert.match(missing.stderr, /pi-loops.*ENOENT/);
	assert.equal(missing.stdout, "");
});

test("each packaged job installs a distinct skill that points to its editable playbook", async () => {
	const { installFiles, listRecipes } = await import("../src/recipe.ts");
	const w = project();
	const tasks = [];
	for (const recipe of listRecipes()) {
		const { name, levels, jobs } = recipe.manifest;
		installFiles(recipe, w.cwd, levels[0], { source: name, overwrite: false });
		for (const job of jobs) tasks.push({ name: job.name, playbook: job.playbook });
	}
	const found = w.discover();
	assert.deepEqual(found.map((s) => s.name).sort(), tasks.map((j) => j.name).sort());
	for (const job of tasks) {
		const skill = found.find((s) => s.name === job.name)!;
		assert.ok(skill.description);
		const body = fs.readFileSync(skill.filePath, "utf8");
		assert.ok(body.includes(job.playbook), job.name);
	}
});

test("a starter's position comes from its manifest, including an unknown recipe", async () => {
	const { starters, listRecipes, parseManifest } = await import("../src/recipe.ts");
	const recipes = listRecipes();
	assert.deepEqual(starters(recipes).map((s) => s.name), ["daily-digest", "pr-watch", "changelog-draft"]);
	const manifest = fs.readFileSync("recipes/daily-digest/recipe.toml", "utf8").replaceAll("daily-digest", "z-new");
	const other = parseManifest(manifest.replace(/starter_order = \d+/, "starter_order = 1"));
	assert.equal(starters([...recipes, { dir: "", manifest: other }])[0].name, "z-new");
	assert.throws(() => parseManifest(manifest.replace(/starter_order = \d+/, "starter_order = -1")), /starter_order/);
});

test("nested skill installation refuses a link inside the backup tree before any write", async () => {
	const { installDirFor, installFiles, listRecipes } = await import("../src/recipe.ts");
	const w = project();
	const recipe = listRecipes().find((r) => r.manifest.name === "issue-loop")!;
	const target = installDirFor(w.cwd, recipe.manifest.name);
	const backup = path.join(target, ".orig");
	fs.mkdirSync(backup, { recursive: true });
	fs.mkdirSync(w.other);
	fs.symlinkSync(w.other, path.join(backup, "issue-implement"));
	assert.throws(() => installFiles(recipe, w.cwd, "propose", { source: "issue-loop", overwrite: false }), /symbolic/);
	assert.deepEqual(fs.readdirSync(target), [".orig"]);
	assert.deepEqual(fs.readdirSync(w.other), []);
});

test("[comparison] refuse a checker or command gate before installing a recipe", async () => {
	const { parseManifest } = await import("../src/recipe.ts");
	const spec = fs.readFileSync("examples/version-watch/recipe.toml", "utf8");
	for (const line of ['gate = "printf ready"', "verify = true"]) {
		assert.throws(() => parseManifest(spec + "\n" + line), /file comparison/i);
	}
});

test("[build-state] a fork's red PR cannot hide the default branch result", async () => {
	const { fakeBuilds, build, branch } = await import("./skill-ci.ts");
	const w = project();
	const installed = w.run(cli, "recipe", "add", "ci-sweeper");
	assert.equal(installed.status, 0, installed.stderr);
	const dir = path.join(w.skills, "ci-sweeper");
	const command = "node .agents/skills/ci-sweeper/latest.mjs";
	for (const name of ["SKILL.md", "sweep.md"]) {
		assert.ok(fs.readFileSync(path.join(dir, name), "utf8").includes(command), name);
	}
	const script = path.join(dir, "latest.mjs");
	const bin = path.join(w.root, "bin");
	const pull = { ...build, databaseId: 82, event: "pull_request", conclusion: "failure" };
	const calls = fakeBuilds(bin, [pull, build]);
	const result = w.run(script);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(JSON.parse(result.stdout), {
		branch, id: 71, attempt: 2, sha: build.headSha, createdAt: build.createdAt, state: "passed",
		conclusion: "success",
	});
	const [repo, list] = calls();
	assert.deepEqual(repo.slice(0, 2), ["repo", "view"]);
	assert.deepEqual(list.slice(0, 2), ["run", "list"]);
	assert.equal(list[list.indexOf("--branch") + 1], branch);
	assert.match(list[list.indexOf("--json") + 1], /\bevent\b/);
	assert.equal(fs.existsSync(path.join(w.cwd, "escaped")), false);
	assert.equal(w.run(script).stdout, result.stdout, "same event, same snapshot");
	const older = { ...build, createdAt: "2026-12-19T01:02:03Z", databaseId: 70 };
	fakeBuilds(bin, [older, { ...pull, event: "merge_group" }, build]);
	assert.equal(w.run(script).stdout, result.stdout, "select by time even when the list is out of order");
	assert.equal(fs.existsSync(path.join(w.env.PI_LOOPS_DIR, "jobs.json")), false);
});

test("[build-state] reruns, unfinished and cancelled builds stay distinct from success", async () => {
	const { fakeBuilds, build } = await import("./skill-ci.ts");
	const w = project();
	const bin = path.join(w.root, "bin");
	assert.equal(w.run(cli, "recipe", "add", "ci-sweeper").status, 0);
	const script = path.join(w.skills, "ci-sweeper", "latest.mjs");
	for (const [status, conclusion, expected] of [
		["completed", "failure", "failed"], ["completed", "cancelled", "other"],
		["in_progress", "", "pending"], ["queued", null, "pending"],
	]) {
		fakeBuilds(bin, [{ ...build, event: "pull_request_target" }, { ...build, status, conclusion, attempt: 3 }]);
		const run = w.run(script);
		assert.equal(run.status, 0, run.stderr);
		assert.equal(JSON.parse(run.stdout).state, expected);
		assert.equal(JSON.parse(run.stdout).attempt, 3);
	}
	for (const rows of [[], [{ ...build, event: "pull_request" }], [{ ...build, databaseId: "1; exit 0" }],
		[{ ...build, headBranch: "elsewhere" }], [{ ...build, status: "completed", conclusion: null }],
		[{ ...build, createdAt: "unknown" }, build]]) {
		fakeBuilds(bin, rows);
		const run = w.run(script);
		assert.equal(run.status, 1);
		assert.equal(run.stdout, "");
		assert.match(run.stderr, /^ci-sweeper: /);
	}
	assert.equal(w.run(script, "--fix").status, 2);
	w.env.PATH = path.join(w.root, "empty");
	const missing = w.run(script);
	assert.equal(missing.status, 1);
	assert.match(missing.stderr, /gh repo view.*ENOENT/);
});

test("[release-range] a local draft fixes the tag and head before grouping changes", () => {
	const w = project();
	function git(...args: string[]) {
		const result = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
			{ cwd: w.cwd, env: w.env, encoding: "utf8" });
		assert.equal(result.status, 0, result.stderr);
		return result.stdout.trim();
	}
	git("init", "-q");
	const dir = path.join(w.skills, "changelog-draft");
	const script = path.join(dir, "changes.mjs");
	assert.equal(w.run(cli, "recipe", "add", "changelog-draft").status, 0);
	for (const name of ["SKILL.md", "release.md"]) {
		assert.match(fs.readFileSync(path.join(dir, name), "utf8"), /node \.agents\/skills\/changelog-draft\/changes\.mjs/);
	}
	const commit = (text: string) => git("commit", "-q", "--allow-empty", "-m", text);
	commit("feat: original");
	const base = git("rev-parse", "HEAD");
	const noTag = w.run(script);
	assert.equal(noTag.status, 1);
	assert.equal(noTag.stdout, "");
	assert.match(noTag.stderr, /git describe/);
	git("tag", "-a", "v1.0", "-m", "initial");
	const quiet = (ref: string) => {
		const result = w.run(script, ref);
		assert.equal(result.status, 0, result.stderr);
		assert.deepEqual(JSON.parse(result.stdout).changes, []);
	};
	quiet("HEAD");
	for (const label of ["chore", "docs", "ci"]) commit(label + ": maintenance");
	const earlier = git("rev-parse", "HEAD");
	const subject = "fix: can't lose $(touch escaped) | read this as data";
	commit(subject);
	const fix = git("rev-parse", "HEAD");
	commit("perf: list faster");
	commit("feat: show build state");
	const head = git("rev-parse", "HEAD");
	const before = git("status", "--porcelain");
	const result = w.run(script);
	assert.equal(result.status, 0, result.stderr);
	const range = JSON.parse(result.stdout);
	assert.deepEqual([range.head, range.base, range.tag, range.total], [head, base, "v1.0", 6]);
	assert.deepEqual(range.changes.map((c: any) => c.subject), ["feat: show build state", "perf: list faster", subject]);
	assert.equal(range.changes[2].id, fix);
	quiet(earlier);
	assert.equal(w.run(script, head).stdout, result.stdout);
	assert.equal(w.run(script, "--help").status, 2);
	assert.equal(w.run(script, "main", "other").status, 2);
	const bad = w.run(script, "HEAD;touch escaped");
	assert.equal(bad.status, 1);
	assert.match(bad.stderr, /git rev-parse/);
	assert.equal(bad.stdout, "");
	assert.equal(fs.existsSync(path.join(w.cwd, "escaped")), false);
	assert.equal(git("status", "--porcelain"), before);
	assert.equal(git("rev-parse", "HEAD"), head);
	assert.equal(git("tag"), "v1.0");
	const remote = path.join(w.root, "origin.git");
	git("clone", "--bare", "-q", ".", remote);
	git("remote", "add", "origin", remote);
	git("update-ref", "refs/remotes/origin/old", earlier);
	git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/old");
	git("fetch", "origin", "HEAD", "--tags");
	quiet("refs/remotes/origin/HEAD");
	const playbook = fs.readFileSync(path.join(dir, "release.md"), "utf8");
	const command = "node .agents/skills/changelog-draft/changes.mjs FETCH_HEAD";
	assert.ok(playbook.includes("git fetch origin HEAD --tags &&\n   " + command));
	assert.equal(w.run(script, "FETCH_HEAD").stdout, result.stdout);
});

test("[pull-queue] an installed watch includes a conflict past the previous 100-row cutoff", async () => {
	const { fakePulls, pagesOf, pull } = await import("./skill-pulls.ts");
	const w = project();
	const rows = Array.from({ length: 100 }, (_, i) => pull(i + 1));
	rows.push(pull(101, "CONFLICTING"));
	const bin = path.join(w.root, "bin");
	const calls = fakePulls(bin, pagesOf(rows));
	const old = spawnSync(path.join(bin, "gh"), ["pr", "list", "--state", "open", "--limit", "100",
		"--json", "number,isDraft,mergeable"], { cwd: w.cwd, env: w.env, encoding: "utf8" });
	assert.equal(old.status, 0, old.stderr);
	const previous = JSON.parse(old.stdout);
	assert.equal(previous.length, 100);
	assert.ok(previous.every((p: any) => p.mergeable === "MERGEABLE"));
	const added = w.run(cli, "recipe", "add", "pr-watch");
	assert.equal(added.status, 0, added.stderr);
	const dir = path.join(w.skills, "pr-watch");
	const script = path.join(dir, "open.mjs");
	const actual = w.run(script);
	assert.equal(actual.status, 0, actual.stderr);
	assert.deepEqual(JSON.parse(actual.stdout), {
		open: rows.map((p) => p.number), drafts: [], conflicts: [101], unknown: [],
	});
	for (const name of ["SKILL.md", "watch.md"]) {
		assert.ok(fs.readFileSync(path.join(dir, name), "utf8").includes("node .agents/skills/pr-watch/open.mjs"));
	}
	assert.equal(calls().length, 2);
	const read = calls()[1];
	assert.ok(read.includes("owner={owner}") && read.includes("name={repo}"));
	const query = read.find((s) => s.startsWith("query="))!;
	assert.match(query, /states:\s*\[OPEN\]/);
	assert.match(query, /after:\s*\$endCursor/);
	assert.match(query, /pageInfo\s*\{\s*hasNextPage\s+endCursor/);
	assert.doesNotMatch(query, /mutation|comments|body|title/);
	assert.equal(fs.existsSync(path.join(w.env.PI_LOOPS_DIR, "jobs.json")), false);
});

test("[pull-queue] a later page, an empty queue and an incomplete read stay distinct", async () => {
	const { fakePulls, pagesOf, pull } = await import("./skill-pulls.ts");
	const w = project();
	assert.equal(w.run(cli, "recipe", "add", "pr-watch").status, 0);
	const bin = path.join(w.root, "bin");
	const script = path.join(w.skills, "pr-watch", "open.mjs");
	const rows = Array.from({ length: 237 }, (_, i) => pull(237 - i, i === 231 ? "CONFLICTING" : "MERGEABLE"));
	const pages = pagesOf(rows);
	fakePulls(bin, pages);
	const result = w.run(script);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(JSON.parse(result.stdout), {
		open: Array.from({ length: 237 }, (_, i) => i + 1), drafts: [], conflicts: [6], unknown: [],
	});
	fakePulls(bin, pagesOf([]));
	assert.deepEqual(JSON.parse(w.run(script).stdout), { open: [], drafts: [], conflicts: [], unknown: [] });
	const changed = structuredClone(pages);
	changed[1].data.repository.pullRequests.totalCount++;
	const shorter = pagesOf([pull(1)]);
	shorter[0].data.repository.pullRequests.totalCount = 2;
	for (const invalid of [
		pages.slice(0, 2), changed, shorter, pagesOf([pull(5), pull(5)]), pagesOf([pull(-1)]),
		[{ ...pagesOf([])[0], errors: [{ message: "private error" }] }], [],
	]) {
		fakePulls(bin, invalid);
		const bad = w.run(script);
		assert.equal(bad.status, 1);
		assert.equal(bad.stdout, "");
		assert.match(bad.stderr, /^pr-watch: /);
		assert.doesNotMatch(bad.stderr, /private error/);
	}
});

test("[pull-history] confirm each missing number once and distinguish a closure from a merge", async () => {
	const { fakePulls, pagesOf, pull } = await import("./skill-pulls.ts");
	const w = project();
	assert.equal(w.run(cli, "recipe", "add", "pr-watch").status, 0);
	const script = path.join(w.skills, "pr-watch", "open.mjs");
	const bin = path.join(w.root, "bin");
	const pages = pagesOf([pull(17)]);
	const view = (a: string, b: string) => ({
		31: { number: 31, state: a }, 48: { number: 48, state: b },
	});
	fakePulls(bin, pages, view("MERGED", "CLOSED"));
	const current = w.run(script);
	assert.equal(current.status, 0, current.stderr);
	const calls = fakePulls(bin, pages, view("CLOSED", "MERGED"));
	assert.equal(w.run(script).stdout, current.stdout, "open numbers alone cannot distinguish the two outcomes");
	for (const name of ["SKILL.md", "watch.md"]) {
		const text = fs.readFileSync(path.join(w.skills, "pr-watch", name), "utf8");
		assert.match(text, /--previous/);
		assert.match(text, /closed.*merged/);
	}
	const compare = () => w.run(script, "--previous", "31", "17", "48", "31");
	const result = compare();
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(JSON.parse(result.stdout), {
		open: [17], drafts: [], conflicts: [], unknown: [], closed: [31], merged: [48],
	});
	assert.deepEqual(calls().slice(3), [
		["pr", "view", "31", "--json", "number,state"],
		["pr", "view", "48", "--json", "number,state"],
	]);
	assert.equal(compare().stdout, result.stdout);
	assert.equal(calls().length, 8);
});

test("[pull-history] a denied read or an uncertain state cannot erase the previous notes", async () => {
	const { fakePulls, pagesOf } = await import("./skill-pulls.ts");
	const w = project();
	assert.equal(w.run(cli, "recipe", "add", "pr-watch").status, 0);
	const script = path.join(w.skills, "pr-watch", "open.mjs");
	const bin = path.join(w.root, "bin");
	const check = () => w.run(script, "--previous", "3", "4");
	for (const second of [null, { number: 4, state: "OPEN" }, { number: 5, state: "CLOSED" },
		{ number: 4, state: "UNKNOWN" }]) {
		fakePulls(bin, pagesOf([]), { 3: { number: 3, state: "MERGED" }, 4: second });
		const result = check();
		assert.equal(result.status, 1);
		assert.equal(result.stdout, "");
		assert.match(result.stderr, /^pr-watch: .*#4/);
		assert.doesNotMatch(result.stderr, /private diagnostic/);
	}
	for (const args of [["--act"], ["--previous"], ...["", "-3", "0", "2.2", "9;touch escaped",
		"9007199254740992"].map((s) => ["--previous", s])]) {
		const bad = w.run(script, ...args);
		assert.equal(bad.status, 2);
		assert.equal(bad.stdout, "");
		assert.equal(bad.stderr, "Usage: node .agents/skills/pr-watch/open.mjs [--previous number ...]\n");
	}
	assert.equal(fs.readFileSync(path.join(bin, "pull-reads.jsonl"), "utf8").trim().split("\n").length, 12);
	assert.equal(fs.existsSync(path.join(w.cwd, "escaped")), false);
	w.env.PATH = path.join(w.root, "empty");
	const missing = check();
	assert.equal(missing.status, 1);
	assert.match(missing.stderr, /gh api.*ENOENT/);
	assert.equal(missing.stdout, "");
});
