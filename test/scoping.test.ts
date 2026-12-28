import { test } from "node:test";
import assert from "node:assert/strict";
import { tmp } from "./tmp.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { openStores } from "../src/stores.ts";
import { TriggerStore, parseTriggerRule } from "../src/triggers.ts";
import { ruleLines } from "../src/rule-lines.ts";
import { plainJobRow } from "../src/engine.ts";
import { parseSchedule } from "../src/schedule.ts";
import { type ToolHost, automationTools, checkJobInput, createLoopJob, toolsDropped } from "../src/tools.ts";
import { capWords } from "../src/guard.ts";
import { fakeRunner } from "./fake-runner.ts";

const ctx = { hasUI: false } as any;

function fixture() {
	const dir = tmp("pi-loops-scope-");
	const mine = path.join(dir, "mine");
	const other = path.join(dir, "other");
	fs.mkdirSync(mine);
	fs.mkdirSync(other);
	const stores = openStores(dir);
	const host: ToolHost = {
		stores,
		owner: () => ({ sessionId: "s", holdsOwn: true }),
		rules: stores.rules,
		pollSecs: () => 600,
		session: () => ({ sessionId: "s", cwd: mine }),
		createJob: (input, scope) => createLoopJob(host, input, scope),
		cronControlAudit: () => "audit-1",
		confirmTool: async () => undefined, // hop 0 with a user present: approvals granted
		refreshBadge: () => undefined,
	};
	return { dir, mine, other, stores, host };
}

test("a cron expression that parses but never matches is refused at creation, the way /cron set refuses it", async () => {
	// "0 0 30 2 *" is February 30th. Stored, the job simply goes quiet — and every scan for its next
	// run walks five years of minutes on the leader's tick (test/schedule.test.ts).
	const f = fixture();
	try {
		await assert.rejects(
			() => createLoopJob(f.host, { schedule: { kind: "cron", expr: "0 0 30 2 *" }, prompt: "p", stateful: true }),
			/0 0 30 2 \* has no next run/,
		);
		assert.deepEqual(f.stores.jobs.load(), [], "and nothing was written");
	} finally {
	}
});

test("a recipe installed in a conversation pi has not saved makes a project-owned loop; in a saved one the loop keeps its conversation", async () => {
	const { installScope } = await import("../src/recipe.ts");
	const f = fixture();
	try {
		const saved = path.join(f.dir, "saved.jsonl");
		fs.writeFileSync(saved, "{}\n");
		const input = { schedule: { kind: "every" as const, ms: 3_600_000 }, prompt: "p", stateful: true, recipe: "changelog-draft" };
		assert.deepEqual(installScope(path.join(f.dir, "unsaved.jsonl")), { projectOwned: true }, "pi writes the file only with a user or assistant message");
		assert.deepEqual(installScope(undefined), { projectOwned: true }, "an in-memory session");
		assert.deepEqual(installScope(saved), {});
		const project = await createLoopJob(f.host, { ...input, name: "unsaved" }, installScope(path.join(f.dir, "unsaved.jsonl")));
		assert.equal(project.createdBy, undefined, "no conversation that does not exist owns it");
		assert.equal(project.owner, "project", "and it says so, so an archive can tell it from a loop older than createdBy");
		assert.equal(project.cwd, f.mine, "the project does");
		const kept = await createLoopJob(f.host, { ...input, name: "saved" }, installScope(saved));
		assert.deepEqual(kept.createdBy, { sessionId: "s", cwd: f.mine });
		assert.equal(kept.owner, undefined);
		assert.equal(f.stores.jobs.load().find((j) => j.name === "unsaved")?.createdBy, undefined, "and so it is stored");
	} finally {
	}
});

test("checkJobInput refuses what createLoopJob refuses, and creates nothing", async () => {
	// A plan has to be refused for the same reasons a create is, or a card is drawn for a job that
	// the click then cannot make. The checks live in one function, run by both.
	const f = fixture();
	try {
		const session = { sessionId: "s", cwd: f.mine };
		const existing = f.stores.jobs.load();
		assert.throws(() => checkJobInput({ schedule: { kind: "every", ms: 60_000 }, prompt: "  ", stateful: true }, existing, session), /cron action cannot be empty/);
		assert.throws(() => checkJobInput({ schedule: { kind: "cron", expr: "0 0 30 2 *" }, prompt: "p", stateful: true }, existing, session), /has no next run/);
		assert.throws(() => checkJobInput({ schedule: { kind: "every", ms: 60_000 }, prompt: "p", stateful: true, name: "bad name" }, existing, session), /name must be/);
		assert.throws(() => checkJobInput({ schedule: { kind: "every", ms: 60_000 }, prompt: "p", stateful: false }, existing, { sessionId: undefined, cwd: f.mine }), /persistent chat session/);
		assert.throws(() => checkJobInput({ schedule: { kind: "every", ms: 60_000 }, prompt: "p", stateful: true, cwd: "sub" }, existing, { sessionId: "s", cwd: "" }), /absolute directory/);
		assert.equal(checkJobInput({ schedule: { kind: "every", ms: 60_000 }, prompt: "p", stateful: true, cwd: "sub" }, existing, session), path.join(f.mine, "sub"), "and says where the job would run");
		assert.deepEqual(f.stores.jobs.load(), [], "nothing was written");
		await f.stores.jobs.add({ id: "cron-taken", name: "taken", schedule: { kind: "every", ms: 60_000 }, stateful: true, prompt: "p", cwd: f.mine, enabled: true, catchUp: true, createdAt: new Date().toISOString(), runCount: 0, skippedOverlap: 0 });
		assert.throws(() => checkJobInput({ schedule: { kind: "every", ms: 60_000 }, prompt: "p", stateful: true, name: "taken" }, f.stores.jobs.load(), session), /already exists/);
		await assert.rejects(() => createLoopJob(f.host, { schedule: { kind: "every", ms: 60_000 }, prompt: "p", stateful: true, name: "taken" }), /already exists/, "the create refuses the same");
	} finally {
	}
});

test("a loop made without a name gets one from its prompt, and says it", async () => {
	const f = fixture();
	try {
		const create = automationTools({ hop: 0, actor: "tool" }, f.host).find((t) => t.name === "cron_create")!;
		const first = await create.execute("i", { schedule: "every 5m", action: "Check the open pull requests", stateful: true }, undefined, undefined, ctx);
		const second = await create.execute("i", { schedule: "every 5m", action: "check open pull requests", stateful: true }, undefined, undefined, ctx);
		assert.deepEqual(f.stores.jobs.load().map((j) => j.name), ["check-open-pull", "check-open-pull-2"]);
		assert.match(first.content[0].text, /"check-open-pull"/, "the reply names it");
		assert.equal(second.details.name, "check-open-pull-2");
		const named = await createLoopJob(f.host, { schedule: { kind: "every", ms: 60_000 }, prompt: "anything", stateful: true, name: "mine" });
		assert.equal(named.name, "mine", "a name given is kept");
	} finally {
	}
});

test("with no session project a job's cwd must be absolute: a relative one has nothing to resolve against", async () => {
	// The headless host and `--no-session` have no cwd of their own, and the host's process cwd is
	// $HOME — so resolving `cwd: "code/piz"` there silently pinned the job to a real, unrelated
	// project. Only an absolute directory says what was meant.
	const f = fixture();
	const nowhere: ToolHost = { ...f.host, session: () => ({ sessionId: "s", cwd: "" }) };
	try {
		await assert.rejects(
			() => createLoopJob(nowhere, { schedule: { kind: "every", ms: 60_000 }, prompt: "p", stateful: true, cwd: "sub" }),
			/absolute directory/,
		);
		await assert.rejects(
			() => createLoopJob(nowhere, { schedule: { kind: "every", ms: 60_000 }, prompt: "p", stateful: true }),
			/no project directory for this job: pass cwd/,
		);
		assert.deepEqual(f.stores.jobs.load(), [], "and neither job was written");
		const absolute = await createLoopJob(nowhere, { schedule: { kind: "every", ms: 60_000 }, prompt: "p", stateful: true, cwd: f.other });
		assert.equal(absolute.cwd, f.other);
	} finally {
	}
});

test("a job's relative cwd resolves against the session's project when there is one", async () => {
	const f = fixture();
	try {
		const job = await createLoopJob(f.host, { schedule: { kind: "every", ms: 60_000 }, prompt: "p", stateful: true, cwd: "sub" });
		assert.equal(job.cwd, path.join(f.mine, "sub"));
	} finally {
	}
});

test("the model-facing tools show this project's automation, not the whole machine's", async () => {
	const f = fixture();
	try {
		await f.stores.jobs.add({ id: "cron-mine", schedule: { kind: "every", ms: 60_000 }, stateful: true, prompt: "mine", cwd: f.mine, enabled: true, catchUp: true, createdAt: new Date().toISOString(), runCount: 0, skippedOverlap: 0 });
		await f.stores.jobs.add({ id: "cron-secret", schedule: { kind: "every", ms: 60_000 }, stateful: true, prompt: "client name in here", cwd: f.other, enabled: true, catchUp: true, createdAt: new Date().toISOString(), runCount: 0, skippedOverlap: 0 });
		await f.stores.rules.add({ condition: "c1", action: "a1", cwd: f.mine });
		await f.stores.rules.add({ condition: "c2", action: "other project", cwd: f.other });
		const tools = automationTools({ hop: 0, actor: "tool" }, f.host);
		const cronList = tools.find((t) => t.name === "cron_list")!;
		const listed = await cronList.execute("i", {}, undefined, undefined, ctx);
		assert.match(String(listed.content[0].text), /cron jobs: 1/);
		assert.doesNotMatch(String(listed.content[0].text), /client name/, "another project's prompt never reaches the model");
		const listedAll = await cronList.execute("i", { all_projects: true }, undefined, undefined, ctx);
		assert.match(String(listedAll.content[0].text), /cron jobs: 2/, "explicitly asking for every project still works");

		const trigList = tools.find((t) => t.name === "list_triggers")!;
		const rules = await trigList.execute("i", {}, undefined, undefined, ctx);
		assert.match(String(rules.content[0].text), /rules: 1/);
		assert.doesNotMatch(String(rules.content[0].text), /other project/);
	} finally {
	}
});

test("removing all trigger rules only clears this project", async () => {
	const f = fixture();
	try {
		await f.stores.rules.add({ condition: "c1", action: "a1", cwd: f.mine });
		await f.stores.rules.add({ condition: "c2", action: "a2", cwd: f.other });
		const remove = automationTools({ hop: 0, actor: "tool" }, f.host).find((t) => t.name === "remove_trigger")!;
		const res = await remove.execute("i", { all: true }, undefined, undefined, ctx);
		assert.equal(res.details.removed_count, 1);
		const left = f.stores.rules.load();
		assert.equal(left.length, 1);
		assert.equal(left[0].cwd, f.other, "another project's rule survives");
	} finally {
	}
});

test("a sub-agent cannot remove a cron job, and another project's job needs its exact id", async () => {
	const f = fixture();
	try {
		await f.stores.jobs.add({ id: "cron-other", name: "nightly", schedule: { kind: "every", ms: 60_000 }, stateful: true, prompt: "p", cwd: f.other, enabled: true, catchUp: true, createdAt: new Date().toISOString(), runCount: 0, skippedOverlap: 0 });
		// hop 0 (a user is present): a name that belongs to another project still resolves, but only
		// because the tool falls back to an exact-id match — a bare name of another project does not.
		const atHop0 = automationTools({ hop: 0, actor: "tool" }, f.host).find((t) => t.name === "cron_remove")!;
		const byName = await atHop0.execute("i", { ref: "nightly" }, undefined, undefined, ctx);
		assert.equal(byName.isError, true, "another project's job is not reachable by name");
		assert.equal(f.stores.jobs.load().length, 1);

		// A sub-agent is not offered the tool: nobody can approve a removal in an unattended run.
		assert.equal(automationTools({ hop: 1, actor: "sub-agent" }, f.host).find((t) => t.name === "cron_remove"), undefined);
	} finally {
	}
});

test("cron_remove's description promises only the deletion the store performs", async () => {
	const f = fixture();
	try {
		const job = await createLoopJob(f.host, { schedule: { kind: "every", ms: 60_000 }, prompt: "p", stateful: true, cwd: f.mine });
		f.stores.jobs.writeState(job.id, "- 2026-09-12: saw nothing new");
		const transcript = path.join(f.stores.jobs.sessionDirFor(job.id), "run-1.jsonl");
		fs.writeFileSync(transcript, "{}\n");

		// One call, one question: the dialog is the confirmation, not a preview call before it.
		const asked: string[] = [];
		const remove = automationTools({ hop: 0, actor: "tool" }, { ...f.host, confirmTool: async (c, req, hop) => (asked.push(req.label), f.host.confirmTool(c, req, hop)) }).find((t) => t.name === "cron_remove")!;
		await remove.execute("i", { ref: job.id }, undefined, undefined, ctx);
		assert.equal(f.stores.jobs.load().length, 0, "the job is gone");
		assert.deepEqual(asked, [`remove cron job "${job.name}"`], "after one question, naming the loop as a person knows it");
		assert.equal("confirm" in (remove.parameters as any).properties, false, "and there is no preview step to call first");
		// The tool passes no `purge`, so both of these outlive it — `/cron gc --purge` is what clears them.
		assert.ok(fs.existsSync(f.stores.jobs.statePath(job.id)), "the loop's notes are still on disk");
		assert.ok(fs.existsSync(transcript), "and so is its transcript");

		// This description is what the model repeats to the user in the sentence before it asks them to
		// confirm. It used to end "Removal also deletes the job's saved notes and transcripts", which
		// both frightens someone who wants the notes and misleads someone who wants them gone.
		assert.doesNotMatch(remove.description, /also deletes the job's saved notes/);
		assert.match(remove.description, /notes and run transcripts are kept/, "it says what removal keeps");
		assert.match(remove.description, /\/cron gc --purge/, "and names the command that does clear them");

		// And the answer the user actually reads says the same, with the path in `details` where a tool
		// puts a path — the slash command has always said this, and the tool used to leave it out.
		const answer = await remove.execute("i", { ref: job.id }, undefined, undefined, ctx);
		assert.equal((answer.details as any)?.removed_count, 0, "the job is already gone by now");
		const second = await createLoopJob(f.host, { schedule: { kind: "every", ms: 60_000 }, prompt: "p", stateful: true, cwd: f.mine });
		const out = await remove.execute("i", { ref: second.id }, undefined, undefined, ctx);
		assert.match(out.content[0].text, /its loop state and run transcripts are kept; \/cron gc --purge clears them/);
		assert.equal((out.details as any).state_path, f.stores.jobs.statePath(second.id));

		// A plain job has neither, so it is not told about notes it never had.
		const plain = await createLoopJob(f.host, { schedule: { kind: "every", ms: 60_000 }, prompt: "p", stateful: false, cwd: f.mine });
		const plainOut = await remove.execute("i", { ref: plain.id }, undefined, undefined, ctx);
		assert.doesNotMatch(plainOut.content[0].text, /loop state/);
		assert.equal((plainOut.details as any).state_path, undefined);
	} finally {
	}
});

test("a sub-agent cannot ask for the machine-wide view, and cannot disable another project's automation", async () => {
	const f = fixture();
	try {
		await f.stores.jobs.add({ id: "cron-elsewhere", schedule: { kind: "every", ms: 60_000 }, stateful: true, prompt: "secret", cwd: f.other, enabled: true, catchUp: true, createdAt: new Date().toISOString(), runCount: 0, skippedOverlap: 0 });
		const rule = await f.stores.rules.add({ condition: "other project condition", action: "a", cwd: f.other });

		const subHost: ToolHost = { ...f.host, confirmTool: async () => "denied: nobody can approve this" };
		const sub = automationTools({ hop: 1, actor: "sub-agent" }, subHost);
		const cronList = sub.find((t) => t.name === "cron_list")!;
		const listed = await cronList.execute("i", { all_projects: true }, undefined, undefined, ctx);
		assert.match(String(listed.content[0].text), /cron jobs: none/, "all_projects is not a sub-agent's to set");
		assert.doesNotMatch(String(listed.content[0].text), /secret/);
		const trigList = sub.find((t) => t.name === "list_triggers")!;
		assert.doesNotMatch(String((await trigList.execute("i", { all_projects: true }, undefined, undefined, ctx)).content[0].text), /other project condition/);

		// Disabling another project's automation is a control-plane action, so it is refused too.
		const setCron = sub.find((t) => t.name === "set_cron_job_state")!;
		assert.equal((await setCron.execute("i", { ref: "cron-elsewhere", enabled: false }, undefined, undefined, ctx)).isError, true);
		assert.equal(f.stores.jobs.load().find((j) => j.id === "cron-elsewhere")!.enabled, true);
		const setTrig = sub.find((t) => t.name === "set_trigger_state")!;
		assert.equal((await setTrig.execute("i", { id: rule.id, enabled: false }, undefined, undefined, ctx)).isError, true);
		assert.equal(f.stores.rules.load().find((r) => r.id === rule.id)!.enabled, true);

		// Ordinals never resolve in the model-facing tools: the model's list is not the user's. This
		// project has one job and one rule, so "1" is a position that would resolve if it were taken.
		await f.stores.jobs.add({ id: "cron-mine", schedule: { kind: "every", ms: 60_000 }, stateful: false, prompt: "p", cwd: f.mine, enabled: true, catchUp: true, createdAt: new Date().toISOString(), runCount: 0, skippedOverlap: 0 });
		const mineRule = await f.stores.rules.add({ condition: "this project condition", action: "a", cwd: f.mine });
		const atHop0 = automationTools({ hop: 0, actor: "tool" }, f.host);
		assert.equal((await atHop0.find((t) => t.name === "cron_remove")!.execute("i", { ref: "1" }, undefined, undefined, ctx)).isError, true);
		assert.equal((await atHop0.find((t) => t.name === "remove_trigger")!.execute("i", { id: "1" }, undefined, undefined, ctx)).isError, true);
		assert.ok(f.stores.jobs.load().some((j) => j.id === "cron-mine"), "the job at position 1 is still there");
		assert.ok(f.stores.rules.load().some((r) => r.id === mineRule.id), "and so is the rule at position 1");
	} finally {
	}
});

test("an id the tools cannot find, or a step they refuse, ends with what to do next", async () => {
	const f = fixture();
	try {
		const tools = automationTools({ hop: 0, actor: "tool" }, f.host);
		const text = async (name: string, args: object) => {
			const out = await tools.find((t) => t.name === name)!.execute("i", args, undefined, undefined, ctx);
			assert.equal(out.isError, true, name);
			return String(out.content[0].text);
		};
		assert.equal(await text("cron_remove", { ref: "nightly" }), "no cron job matching 'nightly' in this project; cron_list shows the ids and names");
		assert.equal(await text("set_cron_job_state", { ref: "nightly", enabled: false }), "no cron job matching 'nightly' in this project; cron_list shows the ids and names");
		assert.equal(await text("remove_trigger", { id: "dyn-x" }), "no dynamic trigger rule with id 'dyn-x'; list_triggers shows the ids");
		assert.equal(await text("set_trigger_state", { id: "dyn-x", enabled: false }), "no dynamic trigger rule with id 'dyn-x'; list_triggers shows the ids");

		// A refusal is the gate's own sentence: no slash command after it, and none for a disable.
		const job = await createLoopJob(f.host, { schedule: { kind: "every", ms: 60_000 }, prompt: "p", stateful: true, cwd: f.other });
		const sub = automationTools({ hop: 1, actor: "sub-agent" }, { ...f.host, confirmTool: async () => "denied: nobody can approve this" });
		for (const enabled of [true, false]) {
			const out = await sub.find((t) => t.name === "set_cron_job_state")!.execute("i", { ref: job.id, enabled }, undefined, undefined, ctx);
			assert.equal(String(out.content[0].text), "denied: nobody can approve this", `enabled: ${enabled}`);
		}
	} finally {
	}
});

test("cron_list counts this project's new findings, and the machine's only with all_projects", async () => {
	const f = fixture();
	try {
		await f.stores.inbox.append({ source: "cron:a", text: "mine", run_id: "r1", job_id: "a", cwd: f.mine });
		await f.stores.inbox.append({ source: "cron:b", text: "other", run_id: "r2", job_id: "b", cwd: f.other });
		await f.stores.inbox.append({ source: "cron:c", text: "other again", run_id: "r3", job_id: "c", cwd: f.other });
		const cronList = automationTools({ hop: 0, actor: "tool" }, f.host).find((t) => t.name === "cron_list")!;
		const last = async (args: object) => String((await cronList.execute("i", args, undefined, undefined, ctx)).content[0].text).split("\n").at(-1);
		assert.equal(await last({}), "inbox: 1 new finding");
		assert.equal(await last({ all_projects: true }), "inbox: 3 new findings");
	} finally {
	}
});

test("cron_list says a plain job is running when a run has claimed its row, in the text and in the details", async () => {
	const f = fixture();
	try {
		const job = await f.stores.jobs.add({ id: "cron-held", name: "held", schedule: { kind: "cron", expr: "0 9 * * *" } as const, stateful: false, sessionId: "s", prompt: "p", cwd: f.mine, enabled: true, catchUp: false, createdAt: new Date().toISOString(), runCount: 1, skippedOverlap: 0 });
		const cronList = automationTools({ hop: 0, actor: "tool" }, f.host).find((t) => t.name === "cron_list")!;
		const list = async () => await cronList.execute("i", {}, undefined, undefined, ctx);
		f.stores.requests.append(plainJobRow(job, "run-claimed", `cron:${job.id}`, "", { pid: 1, instance: "host", version: "0" }));
		assert.doesNotMatch(String((await list()).content[0].text), /running_run_id/, "a queued row is not a run");
		assert.equal(f.stores.requests.claim("s", "run-claimed", { id: "run-claimed", pid: 4242, started_at: new Date().toISOString() } as any), true);
		const out = await list();
		assert.match(String(out.content[0].text), /^  running_run_id: run-claimed$/m);
		assert.doesNotMatch(String(out.content[0].text), /^  queued: /m, "a claimed row is running, not waiting");
		assert.equal((out.details as any).jobs.find((j: any) => j.id === "cron-held").running_run_id, "run-claimed");
	} finally {
	}
});

test("cron_list says how many runs in a row a loop has failed, so a playbook need not read the store", async () => {
	const f = fixture();
	try {
		const base = { schedule: { kind: "cron", expr: "0 9 * * *" } as const, stateful: true, prompt: "p", cwd: f.mine, enabled: true, catchUp: false, createdAt: new Date().toISOString(), runCount: 3, skippedOverlap: 0 };
		await f.stores.jobs.add({ ...base, id: "cron-failing", name: "failing" });
		await f.stores.jobs.add({ ...base, id: "cron-fine", name: "fine" });
		// A loop's streak is the failed runs at the end of its run log.
		for (const n of [1, 2]) f.stores.jobs.appendRun({ runId: `run-fail-${n}`, jobId: "cron-failing", stateful: true, cwd: f.mine, pid: 1, startedAt: new Date(Date.now() - (3 - n) * 60_000).toISOString(), finishedAt: new Date(Date.now() - (3 - n) * 60_000).toISOString(), ok: false, error: "boom", findings: 0, droppedFindings: 0, stateUpdated: false });
		const cronList = automationTools({ hop: 0, actor: "tool" }, f.host).find((t) => t.name === "cron_list")!;
		const listed = await cronList.execute("i", {}, undefined, undefined, ctx);
		const byId = new Map(listed.details.jobs.map((j: any) => [j.id, j]));
		assert.equal(byId.get("cron-failing").consecutive_failures, 2);
		assert.equal(byId.get("cron-fine").consecutive_failures, undefined, "a loop that is not failing carries no count");
		const text = String(listed.content[0].text);
		assert.match(text.split("cron-failing")[1].split("\n- ")[0], /consecutive_failures: 2/, "the model sees the streak next to the error");
	} finally {
	}
});

test("cron_list promises no next run for a plain job of a session that is not open here, and says what would wake it", async () => {
	const f = fixture();
	try {
		const base = { schedule: { kind: "cron", expr: "0 9 * * *" } as const, stateful: false, prompt: "p", cwd: f.mine, enabled: true, catchUp: false, createdAt: new Date().toISOString(), runCount: 0, skippedOverlap: 0 };
		await f.stores.jobs.add({ ...base, id: "cron-asleep", name: "theirs", sessionId: "01a09f6d-0e1e-7000-8000-000000000001" });
		await f.stores.jobs.add({ ...base, id: "cron-mine", name: "mine", sessionId: "s" });
		await f.stores.jobs.add({ ...base, id: "cron-loop", name: "loop", stateful: true });
		const cronList = automationTools({ hop: 0, actor: "tool" }, f.host).find((t) => t.name === "cron_list")!;
		const listed = await cronList.execute("i", {}, undefined, undefined, ctx);
		const byId = new Map(listed.details.jobs.map((j: any) => [j.id, j]));
		assert.equal(byId.get("cron-asleep").next_run, undefined, "dispatch would skip it, so the list does not promise it");
		assert.equal(byId.get("cron-asleep").asleep, true);
		assert.equal(byId.get("cron-asleep").owner_session, "01a09f6d-0e1e");
		assert.ok(byId.get("cron-mine").next_run, "this session's plain job has one");
		assert.equal(byId.get("cron-mine").asleep, undefined);
		assert.ok(byId.get("cron-loop").next_run, "a loop runs wherever the clock is");
		const text = String(listed.content[0].text);
		assert.match(text, /session 01a09f6d-0e1e — resume it to run \(no next run here\)/, "and the model is told what would wake it");
		assert.doesNotMatch(text.split("cron-asleep")[1].split("\n- ")[0], /next_run/, "no next_run line under the asleep job");
	} finally {
	}
});

/**
 * A removal is the one thing no command can undo, so the two faces of it must agree on what a bare
 * name reaches. `cron_remove` resolves a name in this project and asks for an exact id to reach any
 * other (`resolveJobRefScoped`, pinned above); `/cron remove` shares a `pick` helper with `/cron
 * run` and the rest, and that helper resolves a name machine-wide. A name this project does not
 * have used to delete another checkout's job and report it in the same words as any other removal.
 * The slash command's own arm has no test harness, so its source is the thing pinned.
 */
test("/cron remove resolves a reference the way cron_remove does, not the way /cron run does", async () => {
	const { resolveCronRef, removedLine } = await import("../src/tools.ts");
	const here = "/work/here";
	const there = "/work/there";
	const mk = (id: string, name: string, cwd: string) => ({ id, name, cwd, stateful: true, enabled: true, schedule: { kind: "every", ms: 3_600_000 }, prompt: "p", catchUp: true, createdAt: "2026-01-01T00:00:00.000Z" }) as never;
	const jobs = [mk("cron-aaaaaaaa", "ci", there), mk("cron-bbbbbbbb", "mine", here)];
	assert.equal(resolveCronRef(jobs, "ci", here, "any")?.id, "cron-aaaaaaaa", "/cron run resolves a name machine-wide");
	assert.equal(resolveCronRef(jobs, "ci", here, "remove"), undefined, "a removal does not reach another project's job by name");
	assert.equal(resolveCronRef(jobs, "cron-aaaaaaaa", here, "remove")?.id, "cron-aaaaaaaa", "its exact id does");
	assert.equal(resolveCronRef(jobs, "mine", here, "remove")?.id, "cron-bbbbbbbb");
	assert.equal(resolveCronRef(jobs, "1", here, "remove")?.id, "cron-bbbbbbbb", "a number is a place in this project's list");
	assert.equal(removedLine(jobs[0] as never, { purge: false, aborted: 0, statePath: "~/s", elsewhere: "~/work/there" }), 'removed cron job "ci" in ~/work/there; its loop state is kept (~/s) — /cron gc --purge clears orphaned state', "a job reached outside this project says where it was");
	assert.equal(removedLine(jobs[1] as never, { purge: true, aborted: 1, statePath: "~/s" }), 'removed cron job "mine" and its loop state; aborted its running run');
});

test("a job keeps the chat's built-in tools as its declared tools, borrows no trust, and a plain job is not pinned to a model", async () => {
	// Loops run in the background, which has no `--tools` of its own: a loop made in
	// `pi --tools read,ls` got bash, edit and write there. And the background never takes a
	// window's trust: a loop loads a project's resources only on pi's saved trust for that directory.
	const f = fixture();
	try {
		const session = { sessionId: "s", cwd: f.mine, model: "p/m", thinking: "high", trusted: true, builtinTools: ["read", "ls"] };
		const host: ToolHost = { ...f.host, session: () => session };
		const loop = await createLoopJob(host, { schedule: { kind: "every", ms: 60_000 }, prompt: "p", stateful: true });
		assert.deepEqual(loop.builtinTools, ["read", "ls"]);
		assert.equal("trusted" in loop, false, "the window's trust is not recorded on the job");
		assert.equal(loop.model, "p/m", "a loop keeps the chat's model");
		const plain = await createLoopJob(host, { schedule: { kind: "every", ms: 60_000 }, prompt: "p", stateful: false });
		assert.equal(plain.model, undefined, "a plain job uses its conversation's model when it fires");
		const named = await createLoopJob(host, { schedule: { kind: "every", ms: 60_000 }, prompt: "p", stateful: true, tools: ["read"] });
		assert.deepEqual([named.tools, named.builtinTools], [["read"], undefined], "an explicit list wins");
		// It may narrow, never widen: a built-in tool the chat (or the run making it) lacks is dropped.
		const narrowed = await createLoopJob(host, { schedule: { kind: "every", ms: 60_000 }, prompt: "p", stateful: true, tools: ["bash", "read", "mcp_hub_search"] });
		assert.deepEqual(narrowed.tools, ["read", "mcp_hub_search"]);
	} finally {
	}
});

test("cron_create says so while nothing runs in the background, as cron_list does, where it creates at once", async () => {
	// The model was told "next run … Findings will appear in /inbox" for a loop that a crash-pause
	// would not run, and told the person it was set up.
	const dir = tmp("pi-loops-scope-");
	const mine = path.join(dir, "mine");
	fs.mkdirSync(mine);
	const reason = "pi-loops is stopped — /pi-loops start";
	const stores = openStores(dir);
	// A scheduled turn: there `cron_create` creates at once (design 2.5); in a person's own turn it proposes, and a proposal runs nowhere until its yes.
	const host: ToolHost = { stores, owner: () => ({ sessionId: "s", holdsOwn: true, holderOf: () => process.pid, hostPaused: reason }), rules: stores.rules, pollSecs: () => 600, session: () => ({ sessionId: "s", cwd: mine }), createJob: (input, scope) => createLoopJob(host, input, scope), cronControlAudit: () => "audit-1", confirmTool: async () => undefined, refreshBadge: () => undefined, scheduledTurn: () => true };
	try {
		const tools = automationTools({ hop: 0, actor: "tool" }, host);
		const loop = await tools.find((t) => t.name === "cron_create")!.execute("i", { schedule: "every 5m", action: "watch", stateful: true }, undefined, undefined, ctx);
		assert.match(String(loop.content[0].text), /PAUSED: pi-loops is stopped — \/pi-loops start\. Nothing runs in the background until pi-loops starts again/);
		const plain = await tools.find((t) => t.name === "cron_create")!.execute("i", { schedule: "every 5m", action: "ping" }, undefined, undefined, ctx);
		assert.doesNotMatch(String(plain.content[0].text), /PAUSED/, "this chat's own plain job runs in this window, paused or not");
	} finally {
	}
});

test("cron_create tells the model a plain job's turns are capped, in the guard's own words: a command or built-in tool outside the cap is refused, an MCP server's tool runs (design 6.9)", async () => {
	// The agent said "it will run at 9" without knowing that the run will stop and ask, or refuse,
	// before a dangerous command or a tool outside the chat's built-ins.
	const f = fixture();
	try {
		const session = { sessionId: "s", cwd: f.mine, builtinTools: ["read", "bash"] };
		// A scheduled turn creates at once; a person's own turn proposes (test/proposal.test.ts).
		const host: ToolHost = { ...f.host, session: () => session, createJob: (input, scope) => createLoopJob(host, input, scope), scheduledTurn: () => true };
		const plain = await automationTools({ hop: 0, actor: "tool" }, host).find((t) => t.name === "cron_create")!.execute("i", { schedule: "every 5m", action: "ping" }, undefined, undefined, ctx);
		const words = capWords({ builtinTools: ["read", "bash"] }).model;
		assert.ok(String(plain.content[0].text).includes(`Its turns run with this chat's built-in tools (read, bash) under the dangerous-command guard. ${words} In the background they also run without this window's -e extensions or flags.`), "the guard's own words, for a cap of built-in tools");
		assert.ok(words.includes("A command outside the list or another built-in tool outside it is refused. pi-loops' other tools, and a tool of another extension or an MCP server, run."), "a tool of an MCP server is not limited by built-in tools");
		// The skill is what the model reads before it ever calls the tool: the same sentence, with no list.
		const skill = fs.readFileSync(path.join(process.cwd(), "skills", "pi-loops", "SKILL.md"), "utf8");
		assert.ok(skill.includes(`Its turns run with the chat's built-in tools under the dangerous-command guard. ${words} In the background they also run without this window's -e extensions or flags`), "SKILL.md says the same");
	} finally {
	}
});

test("cron_list reports a queued prompt", async () => {
	const f = fixture();
	try {
		const base = { schedule: { kind: "cron", expr: "0 9 * * *" } as const, stateful: false, prompt: "p", cwd: f.mine, enabled: true, catchUp: false, createdAt: new Date().toISOString(), runCount: 0, skippedOverlap: 0, sessionId: "s" };
		await f.stores.jobs.add({ ...base, id: "cron-waiting", name: "waiting" });
		await f.stores.jobs.add({ ...base, id: "cron-idle", name: "idle" });
		// The clock fired two minutes ago and pi has been busy since: the prompt waits in the conversation's queue.
		const row = plainJobRow({ id: "cron-waiting", sessionId: "s", prompt: "p", cwd: f.mine, model: undefined, thinking: undefined }, "run-1", "cron:cron-waiting", "", { pid: 1, instance: "w", version: "0" }, Date.now() - 2 * 60_000);
		f.stores.requests.append(row);
		const cronList = automationTools({ hop: 0, actor: "tool" }, f.host).find((t) => t.name === "cron_list")!;
		assert.match(cronList.description, /`queued`/, "the model is told the field exists");
		const listed = await cronList.execute("i", {}, undefined, undefined, ctx);
		const byId = new Map(listed.details.jobs.map((j: any) => [j.id, j]));
		assert.deepEqual(byId.get("cron-waiting").queued, { since: row.created_at });
		assert.equal(byId.get("cron-idle").queued, undefined, "nothing queued, no field");
		const text = String(listed.content[0].text);
		assert.match(text.split("cron-waiting")[1].split("\n- ")[0], new RegExp(`\n  queued: 2m \\(since ${row.created_at.replace(/[+.]/g, "\\$&")}\\)(?:\n|$)`));
		assert.doesNotMatch(text.split("cron-idle")[1].split("\n- ")[0], /queued/);
	} finally {
	}
});

test("--tools naming a built-in the chat does not have is trimmed, as before, and the trim is named", async () => {
	const f = fixture();
	const chat = { ...f.host, session: () => ({ sessionId: "s", cwd: f.mine, builtinTools: ["read", "ls"] }) };
	const job = await createLoopJob(chat, { schedule: { kind: "every", ms: 60_000 }, prompt: "p", stateful: true, tools: ["bash", "read", "mcp__gh__list"] });
	assert.deepEqual(job.tools, ["read", "mcp__gh__list"], "created, as 0.22 did: a recipe's install does not fail on it");
	assert.deepEqual(toolsDropped(["bash", "read", "mcp__gh__list"], job.tools), ["bash"], "and what was dropped can be said");
});

/**
 * The create tools with a person present (hop 0, `hasUI`): pi's select is a stand-in that answers
 * with `answer` and writes down what it was asked, and every confirm the host is asked for is written
 * down too, so "one question, never two" is something a test can see.
 */
function askFixture(answer: (options: string[]) => string | undefined = (o) => o[0], opts: { scheduled?: boolean } = {}) {
	const f = fixture();
	const asked: string[] = [];
	const selects: { title: string; options: string[]; opts: { signal?: AbortSignal; timeout?: number } }[] = [];
	const ui = { select: async (title: string, options: string[], o: { signal?: AbortSignal; timeout?: number }) => { selects.push({ title, options, opts: o }); return answer(options); } };
	const host: ToolHost = { ...f.host, createJob: (input, scope) => createLoopJob(host, input, scope), confirmTool: async (_ctx, req) => void asked.push(req.label), scheduledTurn: () => opts.scheduled === true };
	const bytes = () => [path.join(f.dir, "jobs.json"), path.join(f.dir, "triggers.json")].map((file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "absent"));
	return { ...f, host, asked, selects, bytes, person: { hasUI: true, ui } as any, tools: automationTools({ hop: 0, actor: "tool" }, host) };
}

test("with a person in their own turn, new_trigger proposes the rule: nothing is asked in the call and nothing runs until the person's yes", async () => {
	const f = askFixture();
	try {
		const out = await f.tools.find((t) => t.name === "new_trigger")!.execute("i", { condition: "~/build.done appears", action: "run cargo test and show me the result", promote_to_chat: false }, new AbortController().signal, undefined, f.person);
		assert.equal(f.selects.length, 0, "the question is drawn from the record later, not asked in the call");
		assert.deepEqual(f.asked, [], "and no confirm either");
		assert.match(String(out.content[0].text), /^proposed dynamic trigger dyn-\w+: the person sees a card/);
		const rules = f.stores.rules.load();
		assert.equal(rules.length, 1);
		assert.equal(out.details.id, rules[0].id);
		assert.equal(rules[0].enabled, false);
		assert.equal(rules[0].proposed?.session, "s");
		assert.equal(rules[0].promoteToChat, true, "Result starts at this conversation whatever promote_to_chat said");
		assert.equal(rules[0].fireOnce, true);
		assert.equal(rules[0].condition, "~/build.done appears");
	} finally {
	}
});

test("new_trigger stores a condition the model wrote as \"when …\" the way /new-trigger does, so /triggers says when once", async () => {
	for (const [label, f, ctxOf] of [
		["the Watch card", askFixture(), (p: any) => p],
		["the confirm", askFixture(), () => ctx],
	] as const) {
		try {
			await f.tools.find((t) => t.name === "new_trigger")!.execute("i", { condition: "when the build finishes", action: "tell me the build is ready" }, undefined, undefined, ctxOf(f.person));
			const rules = f.stores.rules.load();
			assert.equal(rules[0].condition, parseTriggerRule("when the build finishes, run tell me the build is ready").condition, label);
			assert.equal(rules[0].condition, "the build finishes", label);
			const [row] = ruleLines(rules, { numbered: true, cwd: f.mine, home: "/nowhere", sameProject: () => true });
			assert.match(row, /^ 1\. dyn-\w+(?: \[[^\]]*\])? when the build finishes -> tell me the build is ready/, `${label}: ${row}`);
		} finally {
		}
	}
});

test("a condition that names a routine (the daily build, a cron file) stays a trigger, and an action is never a schedule", async () => {
	const f = askFixture();
	try {
		const out = await f.tools.find((t) => t.name === "new_trigger")!.execute("i", { condition: "when the daily build fails", action: "post the daily error report", promote_to_chat: false }, undefined, undefined, f.person);
		assert.match(String(out.content[0].text), /^proposed dynamic trigger dyn-/, "a routine word in the condition and in the action no longer routes to cron_create");
	} finally {
	}
});

test("a proposal's first option is the model's: a schedule is a loop unless stateful is false, verify is kept, and the model is captured for the background", async () => {
	const f = askFixture();
	try {
		const cron = f.tools.find((t) => t.name === "cron_create")!;
		const loop = await cron.execute("i", { schedule: "0 9 * * *", action: "read TODO.md" }, undefined, undefined, f.person);
		assert.match(String(loop.content[0].text), /^proposed cron job cron-/);
		await cron.execute("i", { schedule: "every 30m", action: "look at CI", stateful: false }, undefined, undefined, f.person);
		await cron.execute("i", { schedule: "every 1h", action: "look", verify: true }, undefined, undefined, f.person);
		const jobs = f.stores.jobs.load();
		assert.deepEqual(jobs.map((j) => [j.stateful, j.verify, j.sessionId, j.enabled, j.proposed?.session]), [[true, undefined, undefined, false, "s"], [false, undefined, "s", false, "s"], [true, true, undefined, false, "s"]]);
		assert.equal(f.selects.length, 0, "nobody is asked in the call");
	} finally {
	}
});

test("a schedule that cannot be parsed, or a job that would be refused, gives an error and no question", async () => {
	const f = askFixture();
	try {
		const cron = f.tools.find((t) => t.name === "cron_create")!;
		const bad = await cron.execute("i", { schedule: "whenever", action: "a" }, undefined, undefined, f.person);
		assert.equal(bad.isError, true);
		const never = await cron.execute("i", { schedule: "0 0 30 2 *", action: "a" }, undefined, undefined, f.person);
		assert.equal(never.isError, true);
		assert.match(String(never.content[0].text), /has no next run/);
		assert.equal(f.selects.length, 0, "nobody was asked");
		assert.deepEqual(f.stores.jobs.load(), []);
	} finally {
	}
});

test("a sub-agent has no new_trigger; in a scheduled turn new_trigger proposes and cron_create creates; with no dialog the person's own turn keeps 0.24.2's gate: new_trigger asks the host's confirm once and cron_create creates", async () => {
	const sub = askFixture();
	try {
		// Hop 1: a call nobody can approve is not offered at all, so the agent does not try it first.
		const names = automationTools({ hop: 1, actor: "sub-agent" }, sub.host).map((t) => t.name).sort();
		assert.deepEqual(names, ["cron_create", "cron_list", "list_triggers", "set_cron_job_state", "set_trigger_state"]);
		assert.deepEqual(automationTools({ hop: 0, actor: "tool" }, sub.host).map((t) => t.name).sort(), ["cron_create", "cron_list", "cron_remove", "list_triggers", "new_trigger", "remove_trigger", "set_cron_job_state", "set_trigger_state"]);
		assert.equal(sub.selects.length, 0);
	} finally {
	}
	for (const [label, f, ctxOf, proposes] of [
		["a scheduled turn", askFixture(undefined, { scheduled: true }), (p: any) => p, true],
		["no dialog", askFixture(), () => ctx, false],
	] as const) {
		try {
			const rule = await f.tools.find((t) => t.name === "new_trigger")!.execute("i", { condition: "c", action: "a" }, undefined, undefined, ctxOf(f.person));
			assert.deepEqual(f.asked, proposes ? [] : ["create dynamic trigger"], `${label}: a proposal asks no confirm; with no dialog the host's confirm is asked once`);
			assert.match(String(rule.content[0].text), proposes ? /^proposed dynamic trigger dyn-/ : /^created dynamic trigger dyn-/, label);
			const job = await f.tools.find((t) => t.name === "cron_create")!.execute("i", { schedule: "every 5m", action: "a", stateful: true }, undefined, undefined, ctxOf(f.person));
			assert.match(String(job.content[0].text), /^created cron job cron-/, label);
			assert.equal(f.selects.length, 0, `${label}: nobody waited on`);
		} finally {
		}
	}
});

test("the create tools tell the model what a `Watch for:` message is, and what never to do with it, at hop 0 on every surface", async () => {
	const f = askFixture();
	try {
		const d = f.tools.find((t) => t.name === "cron_create")!.description;
		assert.match(d, /A message that starts with `Watch for:` comes from the page's Watch box/);
		assert.match(d, /scheduling skill.*Bash.*pi-loops automation propose/);
		assert.match(d, /person's own interactive turn/);
		assert.match(d, /Never retry a refusal/);
		assert.match(d, /Only if .*unavailable.*answer it with one of these two tools/);
		assert.match(d, /answer it with one of these two tools \(new_trigger or cron_create\)/);
		assert.match(d, /call neither, do nothing, and say it reads like something to do now/);
		assert.match(d, /Never do the action of a `Watch for:` message yourself/);
		assert.doesNotMatch(f.tools.find((t) => t.name === "new_trigger")!.description, /Watch for:/, "the model is told once, in the tool list both tools share");
		const sub = automationTools({ hop: 1, actor: "sub-agent" }, f.host);
		assert.doesNotMatch(sub.find((t) => t.name === "cron_create")!.description, /Watch for:/, "a sub-agent never sees such a message");
	} finally {
	}
});

test("a watch the person is asked about runs in this project: a cwd outside it is refused before the question", async () => {
	// The question does not show a directory, so it cannot be the consent for a loop that reads another project.
	const f = askFixture();
	try {
		const cron = f.tools.find((t) => t.name === "cron_create")!;
		const out = await cron.execute("i", { schedule: "every 5m", action: "a", cwd: f.other }, undefined, undefined, f.person);
		assert.equal(out.isError, true);
		assert.match(String(out.content[0].text), /runs in this project/);
		assert.equal(f.selects.length, 0);
		fs.mkdirSync(path.join(f.mine, "sub"));
		const inside = await cron.execute("i", { schedule: "every 5m", action: "a", cwd: "sub" }, undefined, undefined, f.person);
		assert.match(String(inside.content[0].text), /^proposed cron job cron-/, "a subdirectory is this project");
		assert.equal(f.stores.jobs.load()[0].cwd, path.join(f.mine, "sub"));
	} finally {
	}
});

test("the skill offers a session goal before it opens and explains how to start work", async () => {
	const { formatSkillsForPrompt, loadSkillsFromDir } = await import("@earendil-works/pi-coding-agent");
	const { skills } = loadSkillsFromDir({ dir: path.join(process.cwd(), "skills"), source: "local" });
	const skill = skills.find((s) => s.name === "pi-loops");
	assert.ok(skill);
	const listing = formatSkillsForPrompt([skill]);
	assert.match(listing, /keep working until/i);
	assert.match(listing, /直到测试通过/);
	const body = fs.readFileSync(skill.filePath, "utf8");
	const row = body.split("\n").find((line) => /^\| keep working until/i.test(line));
	assert.match(row ?? "", /\/goal <condition>.*send a prompt to begin/i);
});

test("cron_create names the schedule words with the times they mean, and SKILL.md names the inbox CLI", async () => {
	const f = askFixture();
	try {
		const tool = f.tools.find((t) => t.name === "cron_create")! as any;
		const d: string = tool.parameters.properties.schedule.description;
		// The description is the model's routing table: it tells the model to pass the person's own
		// words through, and each word it names is what the parser does with it — a description that
		// names a word the parser cannot read teaches the model a failing call.
		assert.match(d, /pass the person's own words/i);
		for (const [word, expr] of [["hourly", "0 * * * *"], ["daily", "0 9 * * *"], ["weekly", "0 9 * * 1"], ["@daily", "0 0 * * *"], ["daily 18:30", "30 18 * * *"], ["every day at 9am", "0 9 * * *"], ["weekdays at 9:30am", "30 9 * * 1-5"], ["every Monday at 5pm", "0 17 * * 1"], ["every morning at 9", "0 9 * * *"], ["每天下午3点", "0 15 * * *"], ["工作日18点", "0 18 * * 1-5"], ["every 15 minutes", "*/15 * * * *"], ["每30分钟", "*/30 * * * *"]] as const) {
			assert.ok(d.includes(`"${word}"`), `the description names ${word}: ${d}`);
			assert.deepEqual(parseSchedule(word), { kind: "cron", expr }, word);
		}
		for (const word of ["every 2 hours", "every half hour"]) {
			assert.ok(d.includes(`"${word}"`), `the description names ${word}: ${d}`);
			assert.deepEqual(parseSchedule(word, 0).kind, "every", word);
		}
		for (const word of ["in 10m", "in an hour"]) {
			assert.ok(d.includes(`"${word}"`), `the description names ${word}: ${d}`);
			assert.equal(parseSchedule(word, 0).kind, "once", word);
		}
		const skill = fs.readFileSync(path.join(process.cwd(), "skills", "pi-loops", "SKILL.md"), "utf8");
		assert.match(skill, /pi-loops inbox list --json/);
		assert.match(skill, /pi-loops inbox dismiss <id> --reason <text> --json/);
		// The recipe row sends the model itself to discover what is packaged before naming one:
		// the CLIs it names are the ones the danger policy already allows read-only.
		assert.match(skill, /pi-loops recipe list/);
		assert.match(skill, /pi-loops recipe show <name>/);
		// The authoring row: a recipe the person writes starts from a packaged template — the model
		// that cannot point at one sends them to write the manifest from nothing.
		assert.match(skill, /write a custom recipe/);
		assert.match(skill, /\/recipe add \.\/<dir>/);
		// SKILL.md is the model's first routing table, ahead of the description: every schedule word
		// it names is what the parser does with it, as the description's words are.
		assert.match(skill, /pass the person's own words/i);
		for (const [word, expr] of [["daily 18:30", "30 18 * * *"], ["weekdays 09:00", "0 9 * * 1-5"], ["weekly Mon 09:00", "0 9 * * 1"], ["every day at 9am", "0 9 * * *"], ["every Monday at 5pm", "0 17 * * 1"], ["every morning at 9", "0 9 * * *"], ["每天下午3点", "0 15 * * *"], ["工作日18点", "0 18 * * 1-5"], ["周末晚上8点半", "30 20 * * 0,6"], ["每周三下午2点", "0 14 * * 3"], ["every 15 minutes", "*/15 * * * *"], ["每30分钟", "*/30 * * * *"], ["每2小时", "0 */2 * * *"]] as const) {
			assert.ok(skill.includes(`\`${word}\``), `SKILL.md names ${word}`);
			assert.deepEqual(parseSchedule(word), { kind: "cron", expr }, word);
		}
		for (const word of ["每2天", "每2周", "every 2 hours", "every half hour"]) {
			assert.ok(skill.includes(`\`${word}\``), `SKILL.md names ${word}`);
			assert.equal(parseSchedule(word, 0).kind, "every", word);
		}
	} finally {
	}
});

test("[queued-label] /cron run while pi is busy says the loop's label, not its whole id", { timeout: 30_000 }, async () => {
	const { loadExtension } = await import("./extension-harness.ts");
	const ext = await loadExtension({ mode: "tui" });
	try {
		const id = "cron-0123456789abcdef0123456789abcdef";
		const job = { id, schedule: { kind: "every", ms: 3_600_000 }, stateful: false, prompt: "p", cwd: ext.cwd, enabled: true, catchUp: true, createdAt: "2026-01-01T00:00:00.000Z", sessionId: ext.ctx.sessionManager.getSessionId() };
		fs.writeFileSync(path.join(ext.dir, "jobs.json"), JSON.stringify({ version: 3, jobs: [job] }));
		ext.ctx.isIdle = () => false; // a turn is running: the row waits, and the window says so
		await ext.command("cron", `run ${id}`);
		const queued = ext.said.map((s) => s.text).filter((t) => t.startsWith("queued: cron "));
		assert.deepEqual(queued, ["queued: cron cron-01234567 runs after the current turn"], ext.text());
		assert.doesNotMatch(ext.text(), /running .* in the background/);
		assert.match(ext.text(), /queued · position 1/);
		const before = ext.said.length;
		await ext.command("cron", `run ${id}`);
		assert.ok(ext.said.slice(before).some((notice) => notice.text.includes("queued · position 1")));
		await ext.command("cron", "queue clear");
		await ext.command("cron", "queue");
		assert.match(ext.text(), /Queued for this conversation \(0\)/);
		assert.match(ext.text(), /#1 waiting cron-01234567 · manual/);
		const { RequestStore } = await import("../src/requests.ts");
		const requests = new RequestStore(ext.dir);
		assert.deepEqual(requests.list(job.sessionId).map((r) => r.source), [`cron-run:${id}`]);
	} finally {
		await ext.stop();
	}
});

test("[closed-run-down] /cron run of a plain job whose conversation is closed says so when pi-loops is not running, and writes no row", { timeout: 30_000 }, async () => {
	const { loadExtension } = await import("./extension-harness.ts");
	const { sessionFileName } = await import("../src/lease.ts");
	const ext = await loadExtension({ mode: "tui" });
	try {
		const id = "cron-0123456789abcdef0123456789abcdef";
		// The job's conversation is closed, and its lease is the background's, as it leaves one; but no pi-loops runs (PI_LOOPS_HOST=off).
		const other = "0190aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee";
		const since = new Date(Date.now() - 60_000).toISOString();
		fs.mkdirSync(path.join(ext.dir, "leases"), { recursive: true });
		fs.writeFileSync(path.join(ext.dir, "leases", `${sessionFileName(other)}.json`), JSON.stringify({ v: 1, sessionId: other, epoch: 2, holder: { kind: "host", pid: process.pid, instance: "bg", acquiredAt: since, pushServers: [] }, sessionFile: path.join(ext.dir, "nowhere.jsonl"), updatedAt: since }));
		const job = { id, name: "nightly", schedule: { kind: "every", ms: 3_600_000 }, stateful: false, prompt: "p", cwd: ext.cwd, enabled: true, catchUp: true, createdAt: "2026-01-01T00:00:00.000Z", sessionId: other };
		fs.writeFileSync(path.join(ext.dir, "jobs.json"), JSON.stringify({ version: 3, jobs: [job] }));
		await ext.command("cron", `run ${id}`);
		assert.match(ext.text(), /nightly did not start: pi-loops is not running.*its conversation is closed, so it runs in the background/, ext.text());
		const lane = path.join(ext.dir, "requests", `${other}.jsonl`);
		assert.equal(fs.existsSync(lane) ? fs.readFileSync(lane, "utf8").trim() : "", "", "no row left to wait for a background that is not there");
	} finally {
		await ext.stop();
	}
});

test("/cron set and /triggers set move another project's record by id, and reject a missing directory", { timeout: 30_000 }, async () => {
	const { loadExtension } = await import("./extension-harness.ts");
	const ext = await loadExtension();
	try {
		const target = path.join(path.dirname(ext.cwd), "moved-project");
		fs.mkdirSync(target);
		// The new directory has settings of its own, which pi has not been told to trust yet.
		fs.mkdirSync(path.join(target, ".pi"));
		fs.writeFileSync(path.join(target, ".pi", "settings.json"), "{}");
		const id = "cron-aaaaaaaa";
		// As the background leaves a loop whose checkout went away: disabled, with the reason a move does not undo.
		const job = { id, schedule: { kind: "every", ms: 3_600_000 }, stateful: true, prompt: "p", cwd: path.join(path.dirname(ext.cwd), "old-project"), enabled: false, disabled: { code: "cwd-missing", at: "2026-01-01T00:00:00.000Z", why: "gone" }, catchUp: true, createdAt: "2026-01-01T00:00:00.000Z" };
		fs.writeFileSync(path.join(ext.dir, "jobs.json"), JSON.stringify({ version: 3, jobs: [job] }));
		await ext.command("cron", `set ${id} --cwd ${target}`);
		let stored = JSON.parse(fs.readFileSync(path.join(ext.dir, "jobs.json"), "utf8")).jobs[0];
		assert.equal(stored.id, id);
		assert.equal(stored.cwd, target);
		assert.ok(ext.text().includes(`directory: ${target}`), ext.text());
		assert.ok(ext.text().includes(`still disabled: /cron enable ${id} turns it on`), "a person turns it on again on purpose");
		assert.ok(ext.text().includes(`directory: ${target}; this project's own settings and servers only once /trust saves trust for it`), "it says the new directory is not trusted yet, as /cron add does");
		const before = fs.readFileSync(path.join(ext.dir, "jobs.json"), "utf8");
		await ext.command("cron", `set ${id} --cwd ${path.join(target, "missing")}`);
		assert.equal(fs.readFileSync(path.join(ext.dir, "jobs.json"), "utf8"), before, "invalid destination writes nothing");
		const ruleId = `dyn-${"a".repeat(32)}`;
		fs.writeFileSync(path.join(ext.dir, "triggers.json"), JSON.stringify({ version: 1, rules: [{ id: ruleId, condition: "x", action: "y", cwd: job.cwd, enabled: true, fireOnce: false, promoteToChat: false, createdAt: "2026-01-01T00:00:00.000Z" }] }));
		await ext.command("triggers", `set ${ruleId} --cwd ${target}`);
		stored = JSON.parse(fs.readFileSync(path.join(ext.dir, "triggers.json"), "utf8")).rules[0];
		assert.equal(stored.id, ruleId);
		assert.equal(stored.cwd, target);
		assert.ok(ext.text().includes(`directory: ${target}`), ext.text());
	} finally {
		await ext.stop();
	}
});

test("[moved-rule-gate] /triggers set --cwd reads a rule's path gate again in the new directory, and refuses a missing one", { timeout: 30_000 }, async () => {
	const { loadExtension } = await import("./extension-harness.ts");
	const { TriggerStore } = await import("../src/triggers.ts");
	const ext = await loadExtension();
	try {
		const old = path.join(path.dirname(ext.cwd), "old-project");
		const target = path.join(path.dirname(ext.cwd), "moved-project");
		fs.mkdirSync(target);
		// A relative path in the condition was resolved when the rule was made: against the old project.
		const rule = await new TriggerStore(ext.dir).add({ condition: "the file build/done exists", action: "tell me", cwd: old });
		assert.equal((rule.gate as any)?.resolved, path.join(old, "build", "done"));
		await ext.command("triggers", `set ${rule.id} --cwd ${path.join(target, "missing")}`);
		assert.equal(new TriggerStore(ext.dir).load()[0].cwd, old, "a missing directory moves nothing");
		await ext.command("triggers", `set ${rule.id} --cwd ${target}`);
		const moved = new TriggerStore(ext.dir).load()[0];
		assert.deepEqual([moved.cwd, (moved.gate as any)?.resolved, moved.precheck?.resolved], [target, path.join(target, "build", "done"), path.join(target, "build", "done")], "the gate looks where the project is now");
	} finally {
		await ext.stop();
	}
});

test("/cron remove, run: a name reaches this project's job only, another project's job of that name stays, and one reached by its id says where it was", { timeout: 30_000 }, async () => {
	const { loadExtension } = await import("./extension-harness.ts");
	const job = (id: string, cwd: string) => ({ id, name: "ci", schedule: { kind: "every", ms: 3_600_000 }, stateful: false, prompt: "p", cwd, enabled: true, catchUp: true, createdAt: "2026-01-01T00:00:00.000Z" });
	const ext = await loadExtension();
	try {
		const elsewhere = path.join(path.dirname(ext.cwd), "elsewhere");
		fs.writeFileSync(path.join(ext.dir, "jobs.json"), JSON.stringify({ version: 3, jobs: [job("cron-aaaaaaaa", elsewhere)] }));
		await ext.command("cron", "remove ci");
		assert.match(ext.text(), /no cron job with id 'ci' in .*another project's job needs its exact id/, ext.text());
		assert.equal(JSON.parse(fs.readFileSync(path.join(ext.dir, "jobs.json"), "utf8")).jobs.length, 1, "the other project's job stays");
		await ext.command("cron", "remove cron-aaaaaaaa");
		assert.match(ext.text(), /removed cron job "ci" in .*elsewhere/, "reached by its id, it says where it was");
	} finally {
		await ext.stop();
	}
});
