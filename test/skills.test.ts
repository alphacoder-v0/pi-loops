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
