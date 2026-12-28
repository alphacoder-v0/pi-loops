import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import * as fs from "node:fs";
import { loadSkillsFromDir } from "@earendil-works/pi-coding-agent";
import { resolveCap } from "../src/ask.ts";
import { GuardSeats } from "../src/guard.ts";
import { Inbox } from "../src/inbox.ts";
import { installFiles, listRecipes, loadRecipe, updateFiles } from "../src/recipe.ts";
import { createInProcessRunner, releaseLoadedResources } from "../src/sdk-runner.ts";
import { build, fakeBuilds } from "./skill-ci.ts";
import { standIn } from "./stand-in.ts";
import { tmp } from "./tmp.ts";

const flags = {
	extensionPaths: [], skillPaths: [], promptTemplatePaths: [], appendSystemPrompt: [],
	noSkills: false, noExtensions: false, noContextFiles: true, noPromptTemplates: true,
};

function writeSkill(root: string, name: string, body: string) {
	const dir = path.join(root, name);
	fs.mkdirSync(dir, { recursive: true });
	const head = `---\nname: ${name}\ndescription: Check ${name} locally.\n---\n`;
	fs.writeFileSync(path.join(dir, "SKILL.md"), head + body);
	return dir;
}

async function sessionsWithBash(t: TestContext, script: Parameters<typeof standIn>[1]) {
	const root = tmp("pi-loops-skill-turn-");
	const cwd = path.join(root, "project");
	const skills = path.join(cwd, ".agents", "skills");
	const bin = path.join(root, "bin");
	const loops = path.join(root, "loops");
	fs.mkdirSync(bin);
	fs.mkdirSync(cwd);
	fs.symlinkSync(path.resolve("src/cli-entry.mjs"), path.join(bin, "pi-loops"));
	const original = { PATH: process.env.PATH, PI_LOOPS_DIR: process.env.PI_LOOPS_DIR, HOME: process.env.HOME };
	Object.assign(process.env, { PATH: bin + path.delimiter + original.PATH, PI_LOOPS_DIR: loops, HOME: root });
	t.after(() => {
		for (const [k, v] of Object.entries(original)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	});
	const model = await standIn(root, script);
	t.after(async () => {
		model.fake.kill();
		await releaseLoadedResources({ keep: 0 });
	});
	const inbox = new Inbox(loops);
	let selections = 0;
	const run = createInProcessRunner({
		agentDir: model.agentDir, ownDir: path.resolve("src"), parentFlags: flags,
		getParentModel: () => model.model, getParentModelRuntime: () => model.modelRuntime,
		getParentThinking: () => undefined, getParentTools: () => ["bash"],
		customTools: () => { selections++; return []; },
		isTrusted: () => true, loopsDir: loops,
		guard: { seats: new GuardSeats(), deps: { inbox, allowCommands: () => [], now: Date.now, loopsDir: loops } },
	});
	const requests = () => fs.readFileSync(model.requests, "utf8").trim().split("\n").map((line) => JSON.parse(line));
	const sessions = new Set<string>();
	const turn = async (prompt: string) => {
		const result = await run({
			prompt, cwd, tools: ["bash"], timeoutMs: 20_000, hop: 1, kind: "trigger", sessionDir: path.join(root, "runs"),
			guard: {
				lane: "@cron-a1", origin: { source: "cron:a1", run_id: "one", cwd, job_id: "cron-a1", who: "a1" },
				cap: resolveCap({ cwd, tools: ["bash"] }, 20_000),
			},
		});
		assert.ok(result.ok, result.errorMessage);
		assert.ok(result.sessionId && !sessions.has(result.sessionId));
		sessions.add(result.sessionId);
		const { messages, tools } = requests().at(-1);
		assert.deepEqual(tools.map((tool: any) => tool.function.name), ["bash"]);
		return messages;
	};
	return { root, bin, skills, cwd, turn, inbox, selectionCount: () => selections };
}

test("a new session discovers the updated recipe and a new local skill with only Bash", async (t) => {
	const health = "node .agents/skills/daily-digest/health.mjs";
	const extra = "node .agents/skills/pair/local-proof/proof.mjs";
	const forbidden = "pi-loops inbox dismiss inb-abc --json";
	const { skills, cwd, turn, inbox, selectionCount } = await sessionsWithBash(t, [
		{ match: "inspect the digest", tool: "bash", args: { command: "cat .agents/skills/daily-digest/SKILL.md" } },
		...[health, extra, forbidden].map((command) => ({ match: command, tool: "bash", args: { command } })),
	]);
	for (let i = 0; i < 200; i++) writeSkill(skills, "sample-" + i, "PRIVATE-BODY-" + i);
	const first = await turn("first conversation, private correction");
	const directory = JSON.stringify(first);
	const entries = directory.match(/<name>sample-\d+<\/name>/g) ?? [];
	assert.equal(entries.length, 200);
	assert.doesNotMatch(directory, /PRIVATE-BODY|daily-digest/);
	t.diagnostic(`200 candidates, ${entries.length} visible, 0 bodies, ${Buffer.byteLength(directory)} request bytes`);
	const recipe = listRecipes().find((r) => r.manifest.name === "daily-digest")!;
	installFiles(recipe, cwd, "report", { source: "daily-digest", overwrite: false });
	const natural = await turn("inspect the digest");
	assert.match(JSON.stringify(natural.at(-1)), /health\.mjs/);
	const explicit = await turn("/skill:daily-digest health");
	assert.doesNotMatch(JSON.stringify(explicit), /private correction|PRIVATE-BODY/);
	assert.match(JSON.stringify(explicit.find((m: any) => m.role === "user")), /node .agents\/skills\/daily-digest/);
	assert.equal(explicit.at(-1).role, "tool");
	assert.deepEqual(JSON.parse(explicit.at(-1).content), { failures: [], waiting: [] });
	const local = writeSkill(path.join(skills, "pair"), "local-proof", extra);
	fs.writeFileSync(path.join(local, "proof.mjs"), 'import fs from "node:fs"; fs.writeFileSync("proof", "done");');
	const proof = await turn("/skill:local-proof");
	assert.match(JSON.stringify(proof[0]), /local-proof/);
	assert.equal(fs.readFileSync(path.join(cwd, "proof"), "utf8"), "done");
	const skillFile = path.join(local, "SKILL.md");
	const changed = fs.readFileSync(skillFile, "utf8").replace("Check local-proof locally.", "Verify the saved proof.");
	fs.writeFileSync(skillFile, changed);
	const edited = new Date(Date.now() + 2_000);
	fs.utimesSync(skillFile, edited, edited);
	const next = await turn("which checks are available?");
	assert.match(JSON.stringify(next[0]), /Verify the saved proof/);
	assert.doesNotMatch(JSON.stringify(next), /Check local-proof locally|private correction/);
	fs.unlinkSync(path.join(cwd, "proof"));
	await turn("/skill:local-proof");
	assert.equal(fs.readFileSync(path.join(cwd, "proof"), "utf8"), "done");
	const denied = await turn(forbidden);
	assert.match(JSON.stringify(denied.at(-1)), /refused by pi-loops/);
	assert.deepEqual(inbox.list(), []);
	assert.equal(selectionCount(), 7);
});

test("[build-state] a new session finds the corrected skill without the old instruction", async (t) => {
	const before = 'gh run list --branch "$(gh repo view --json defaultBranchRef --jq .defaultBranchRef.name)" ' +
		'--limit 1 --json databaseId,conclusion,headSha';
	const command = "node .agents/skills/ci-sweeper/latest.mjs";
	const { root, bin, skills, cwd, turn, selectionCount } = await sessionsWithBash(t,
		[before, command].map((cmd) => ({ match: cmd, tool: "bash", args: { command: cmd } })));
	const recipe = loadRecipe("recipes/ci-sweeper");
	const name = recipe.manifest.name;
	const source = writeSkill(path.join(root, "previous"), name, before);
	fs.copyFileSync(path.join(recipe.dir, "sweep.md"), path.join(source, "sweep.md"));
	const previous = { dir: source, manifest: { ...recipe.manifest, files: ["SKILL.md"] } };
	installFiles(previous, cwd, "report", { source: name, overwrite: false });
	const pull = { ...build, databaseId: 91, event: "pull_request", conclusion: "failure" };
	const calls = fakeBuilds(bin, [pull, build]);
	const old = await turn("/skill:ci-sweeper original correction");
	assert.equal(JSON.parse(old.at(-1).content)[0].databaseId, 91);

	const installed = path.join(skills, name, "SKILL.md");
	const original = fs.readFileSync(installed);
	const stage = path.join(root, "candidate");
	fs.mkdirSync(stage);
	installFiles(recipe, stage, "report", { source: name, overwrite: false });
	const candidate = path.join(stage, ".agents", "skills", name, "latest.mjs");
	const check = (pathValue: string) => spawnSync(process.execPath, [candidate], {
		cwd: stage, env: { HOME: root, PATH: pathValue }, encoding: "utf8",
	});
	const missing = check(stage);
	assert.equal(missing.status, 1);
	assert.match(missing.stderr, /gh repo view.*ENOENT/);
	assert.deepEqual(fs.readFileSync(installed), original);
	assert.equal(fs.existsSync(path.join(skills, name, "latest.mjs")), false);
	const passed = check(process.env.PATH!);
	assert.equal(passed.status, 0, passed.stderr);
	assert.equal(JSON.parse(passed.stdout).id, build.databaseId);
	assert.equal(calls().length, 4, "only the original session and the isolated candidate read the builds");

	const updated = updateFiles(recipe, cwd, "report");
	assert.deepEqual(updated.conflicts, []);
	assert.ok(updated.updated.includes("latest.mjs"));
	assert.ok(updated.updated.includes("SKILL.md"));
	assert.deepEqual(fs.readFileSync(path.join(skills, name, "latest.mjs")), fs.readFileSync(candidate));
	assert.equal(fs.readFileSync(installed, "utf8"), fs.readFileSync(path.join(recipe.dir, "SKILL.md"), "utf8"));
	const fresh = await turn("/skill:ci-sweeper");
	assert.match(JSON.stringify(fresh[0]), /Exclude PR and merge queue runs/);
	assert.doesNotMatch(JSON.stringify(fresh), /original correction|--limit 1|Check ci-sweeper locally/);
	assert.equal(fresh.at(-1).role, "tool");
	assert.equal(JSON.parse(fresh.at(-1).content).id, build.databaseId);
	assert.equal(JSON.parse(fresh.at(-1).content).attempt, 2);
	const failed = { ...build, conclusion: "failure", attempt: 3 };
	fakeBuilds(bin, [{ ...pull, event: "pull_request_target" }, failed]);
	const rerun = await turn("/skill:ci-sweeper");
	assert.equal(JSON.parse(rerun.at(-1).content).state, "failed");
	assert.equal(JSON.parse(rerun.at(-1).content).attempt, 3);
	assert.equal(calls().length, 8, "one branch and one listing per session plus the candidate");
	assert.equal(selectionCount(), 3);
});

test("[skill-folder] a new session discovers a sibling in a previously loaded nested folder", async (t) => {
	const command = "node .agents/skills/qa/shipping/manifest/build.mjs";
	const { skills, cwd, turn, selectionCount } = await sessionsWithBash(t, [
		{ match: command, tool: "bash", args: { command } },
	]);
	const folder = path.join(skills, "qa", "shipping");
	writeSkill(folder, "packing", "PRIVATE-PACKING");
	const first = await turn("list checks before the change");
	assert.match(JSON.stringify(first[0]), /<name>packing<\/name>/);
	assert.doesNotMatch(JSON.stringify(first), /PRIVATE-PACKING|<name>manifest<\/name>/);
	const later = writeSkill(folder, "manifest", command);
	fs.writeFileSync(path.join(later, "build.mjs"), 'import fs from "node:fs"; fs.writeFileSync("items", "box 27");');
	const cold = loadSkillsFromDir({ dir: skills, source: "project" });
	assert.deepEqual(cold.skills.map((s) => s.name).sort(), ["manifest", "packing"]);
	const next = await turn("list checks in this project");
	assert.match(JSON.stringify(next[0]), /<name>manifest<\/name>/);
	assert.doesNotMatch(JSON.stringify(next), /PRIVATE-PACKING|build\.mjs/);
	const used = await turn("/skill:manifest");
	assert.match(JSON.stringify(used.find((m: any) => m.role === "user")), /build\.mjs/);
	assert.equal(used.at(-1).role, "tool");
	assert.equal(fs.readFileSync(path.join(cwd, "items"), "utf8"), "box 27");
	assert.equal(selectionCount(), 3);
});

test("[skill-folder] an absent program is an execution error after the sibling was discovered", async (t) => {
	const command = "node .agents/skills/team/archive/packs/carton/tally.mjs";
	const { skills, cwd, turn, selectionCount } = await sessionsWithBash(t, [
		{ match: command, tool: "bash", args: { command } },
	]);
	const folder = path.join(skills, "team", "archive", "packs");
	writeSkill(folder, "labels", "PRIVATE-LABELS");
	const first = await turn("available checks");
	assert.match(JSON.stringify(first[0]), /<name>labels<\/name>/);
	const dir = writeSkill(folder, "carton", command);
	const found = await turn("available checks");
	assert.match(JSON.stringify(found[0]), /<name>carton<\/name>/);
	assert.doesNotMatch(JSON.stringify(found), /PRIVATE-LABELS|tally\.mjs/);
	const error = await turn("/skill:carton");
	assert.equal(error.at(-1).role, "tool");
	assert.match(error.at(-1).content, /Cannot find module .*tally\.mjs/);
	assert.equal(fs.existsSync(path.join(cwd, "total")), false);
	fs.writeFileSync(path.join(dir, "tally.mjs"), 'import fs from "node:fs"; fs.writeFileSync("total", "36");');
	await turn("/skill:carton");
	assert.equal(fs.readFileSync(path.join(cwd, "total"), "utf8"), "36");
	assert.equal(selectionCount(), 4);
});

test("[skill-reload] a corrected description with its original file time reaches a new session", async (t) => {
	const { skills, turn } = await sessionsWithBash(t, []);
	const dir = writeSkill(path.join(skills, "suite"), "counter", "Read one number.");
	const file = path.join(dir, "SKILL.md");
	const time = new Date(1700000000000);
	fs.utimesSync(file, time, time);
	const original = await turn("private correction");
	assert.match(JSON.stringify(original[0]), /Check counter locally/);
	const originalText = fs.readFileSync(file, "utf8");
	const edited = originalText.replace("Check counter locally.", "Inspect one counter A.");
	assert.equal(edited.length, originalText.length);
	fs.writeFileSync(file, edited);
	fs.utimesSync(file, time, time);
	const next = await turn("available tasks");
	assert.match(JSON.stringify(next[0]), /Inspect one counter/);
	assert.doesNotMatch(JSON.stringify(next), /private correction|Check counter locally/);
});

test("[pull-queue] a Bash-only session loads the watch and separates drafts from conflicts", async (t) => {
	const { fakePulls, pagesOf, pull } = await import("./skill-pulls.ts");
	const command = "node .agents/skills/pr-watch/open.mjs";
	const { bin, cwd, turn, selectionCount } = await sessionsWithBash(t,
		[{ match: command, tool: "bash", args: { command } }]);
	installFiles(loadRecipe("recipes/pr-watch"), cwd, "report", { source: "pr-watch", overwrite: false });
	const calls = fakePulls(bin, pagesOf([
		pull(5, "CONFLICTING", true), pull(2, "UNKNOWN"), pull(9, "CONFLICTING"), pull(1),
	]));
	const messages = await turn("/skill:pr-watch");
	const body = messages.find((m: any) => m.role === "user").content[0].text;
	assert.match(body, /^<skill name="pr-watch"/);
	assert.ok(body.includes(command));
	assert.equal(messages.at(-1).role, "tool");
	assert.deepEqual(JSON.parse(messages.at(-1).content), {
		open: [1, 2, 5, 9], drafts: [5], conflicts: [9], unknown: [2],
	});
	assert.equal(selectionCount(), 1);
	assert.equal(calls().length, 1);
});
