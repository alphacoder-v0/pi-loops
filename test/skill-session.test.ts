import { test } from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import * as fs from "node:fs";
import { resolveCap } from "../src/ask.ts";
import { GuardSeats } from "../src/guard.ts";
import { Inbox } from "../src/inbox.ts";
import { installFiles, listRecipes } from "../src/recipe.ts";
import { createInProcessRunner, releaseLoadedResources } from "../src/sdk-runner.ts";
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

test("a new session discovers the updated recipe and a new local skill with only Bash", async (t) => {
	const root = tmp("pi-loops-skill-turn-");
	const cwd = path.join(root, "project");
	const skills = path.join(cwd, ".agents", "skills");
	const bin = path.join(root, "bin");
	const loops = path.join(root, "loops");
	fs.mkdirSync(bin);
	fs.symlinkSync(path.resolve("src/cli-entry.mjs"), path.join(bin, "pi-loops"));
	const original = { PATH: process.env.PATH, PI_LOOPS_DIR: process.env.PI_LOOPS_DIR, HOME: process.env.HOME };
	Object.assign(process.env, { PATH: bin + path.delimiter + original.PATH, PI_LOOPS_DIR: loops, HOME: root });
	t.after(() => {
		for (const [k, v] of Object.entries(original)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	});
	for (let i = 0; i < 200; i++) writeSkill(skills, "sample-" + i, "PRIVATE-BODY-" + i);
	const health = "node .agents/skills/daily-digest/health.mjs";
	const extra = "node .agents/skills/pair/local-proof/proof.mjs";
	const forbidden = "pi-loops inbox dismiss inb-abc --json";
	const model = await standIn(root, [
		{ match: "inspect the digest", tool: "bash", args: { command: "cat .agents/skills/daily-digest/SKILL.md" } },
		...[health, extra, forbidden].map((command) => ({ match: command, tool: "bash", args: { command } })),
	]);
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
	assert.equal(selections, 7);
});
