import { test } from "node:test";
import assert from "node:assert/strict";
import { tmp } from "./tmp.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { loadConfig } from "../src/config.ts";
import { createHostRuntime, type HostRuntime } from "../src/host-runtime.ts";
import { mapNotification } from "../src/mcp.ts";
import { type DynamicTriggerRule, buildPeriodicCheckTrigger } from "../src/triggers.ts";
import { deliverInjectSummary } from "../src/push.ts";
import { checkRow } from "../src/check-tick.ts";
import { fakeRunner } from "./fake-runner.ts";
import { LeaseBinding, LeaseStore, procStart } from "../src/lease.ts";
import { ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { spawn } from "node:child_process";
import type { Answerer } from "../src/answers.ts";
import { inputHash } from "../src/ask.ts";
import { GuardSeats } from "../src/guard.ts";
import { createInProcessRunner } from "../src/sdk-runner.ts";
import { DISABLED_BY_PERSON, type LoopJob } from "../src/store.ts";
import { addJob, listed } from "./jobs.ts";
import { openStores } from "../src/stores.ts";
import { type RowCap, windowGuard } from "../src/window-executor.ts";
import { RequestStore } from "../src/requests.ts";
import { heldTurnFor, personRow, plainRunId, recipeRow, ruleResultRow, stopRow } from "../src/engine.ts";
import { stopRunFrom } from "../src/host-control-channel.ts";
import { RUNTIME_RIDERS, Ticker } from "../src/ticker.ts";

/**
 * One check of `rules` in project `cwd`, as `/triggers run` asks for one: a row of the project's check
 * lane, run by the background's check lanes. Says whether a rule's result was promoted to a chat.
 */
async function checkNow(host: HostRuntime, cwd: string, rules: readonly DynamicTriggerRule[]): Promise<{ promoted: boolean }> {
	const row = checkRow(cwd, rules.map((r) => r.id), { pid: process.pid, instance: "test", version: "0" }, Date.now());
	host.stores.requests.appendIfAbsent(row);
	await host.riders["check-lanes"](Date.now(), { startedAt: 0, tickMs: 30_000 });
	await host.drain(5000);
	return { promoted: host.stores.rules.listAudit(50, (r) => r.traceId === row.id && r.type === "trigger_promotion").some((r) => r.state === "promoted") };
}

async function tickHost(host: HostRuntime): Promise<void> {
	const now = Date.now();
	// The old scheduler was ticked without `start()`, so it judged no slot missed in these scenes.
	const facts = { startedAt: 0, tickMs: 30_000 };
	for (const name of RUNTIME_RIDERS) await host.riders[name](now, facts);
}

test("a row the background cannot run does not cost a read of the conversation on every tick", async () => {
	// An attended row (a claim typed in a window that is gone) waits for a window for as long as it
	// takes; the host used to parse the whole conversation on every tick to find that out again.
	// Now it reads the file only when the file, jobs.json or the queue changed. The proof: the
	// file's content is swapped for one that would prove the row delivered, with the same size and
	// mtime; a host that re-read it would remove the row, and this one does not until the mtime moves.
	const dir = tmp("pi-loops-hostrt-");
	const host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "" }), runner: fakeRunner(), mcpTools: () => [], log: () => undefined });
	try {
		const sm = SessionManager.create(dir, dir);
		const file = sm.getSessionFile()!;
		const sessionId = sm.getSessionId();
		const text = "look into finding f1";
		const row = recipeRow(text, "f1", "tracker", { sessionId, cwd: dir, createdBy: { pid: 1, instance: "w", version: "0" } });
		// A message with another row's mark, of the same length as this row's id: swapped later, the file keeps its size.
		const other = "x".repeat(row.id.length);
		sm.appendMessage({ role: "user", content: "x".repeat(text.length), piLoopsRow: { lane: sessionId, id: other, at: row.created_at }, timestamp: Date.now() } as any);
		const old = new Date(Date.now() - 10 * 60_000);
		fs.utimesSync(file, old, old);
		fs.mkdirSync(path.join(dir, "leases"), { recursive: true });
		fs.writeFileSync(path.join(dir, "leases", `${sessionId}.json`), JSON.stringify({ v: 1, sessionId, sessionFile: file, cwd: dir, epoch: 1, holder: null, updatedAt: new Date().toISOString() }));
		new RequestStore(dir).append(row);
		// Handed over once by the window that quit: a claim's proof is the mark on the message pi wrote for it.
		new RequestStore(dir).update(sessionId, row.id, { handed_at: new Date(Date.now() - 60_000).toISOString() });
		await tickHost(host);
		assert.equal(new RequestStore(dir).list(sessionId).length, 1, "waits for a window");
		// The same bytes, apart from the message now carrying the row's proof.
		const before = fs.statSync(file);
		fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("x".repeat(text.length), text).replace(`"id":"${other}"`, `"id":"${row.id}"`));
		fs.utimesSync(file, before.atime, before.mtime);
		assert.equal(fs.statSync(file).size, before.size);
		await tickHost(host);
		await tickHost(host);
		assert.equal(new RequestStore(dir).list(sessionId).length, 1, "unchanged size and mtime: the conversation was not read again");
		fs.utimesSync(file, new Date(Date.now() - 9 * 60_000), new Date(Date.now() - 9 * 60_000));
		await tickHost(host);
		assert.equal(new RequestStore(dir).list(sessionId).length, 0, "the mtime moved: read, and the proof found");
	} finally {
		await host.stop();
	}
});

test("the tick sweeps image files no request names, a minute after they were written", async () => {
	const dir = tmp("pi-loops-hostrt-");
	const host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "" }), runner: fakeRunner(), mcpTools: () => [], log: () => undefined });
	try {
		// A person row for a conversation that exists: the background cannot run it (attended), so it
		// waits in the file with its images, and the sweep must leave those alone.
		const { sessionId } = writeClosedConversation(dir);
		const store = new RequestStore(dir);
		const image = { type: "image" as const, data: "AAAA", mimeType: "image/png" };
		store.append(personRow("p1", "kept", [image], { sessionId, cwd: dir, createdBy: { pid: process.pid, instance: "web", version: "0" } }), [image]);
		const old = path.join(dir, "requests", `${sessionId}.${"c".repeat(32)}.images.json`);
		const young = path.join(dir, "requests", `${sessionId}.${"d".repeat(32)}.images.json`);
		fs.writeFileSync(old, "[]");
		fs.writeFileSync(young, "[]");
		const twoMinutesAgo = new Date(Date.now() - 120_000);
		fs.utimesSync(old, twoMinutesAgo, twoMinutesAgo);
		await tickHost(host);
		assert.deepEqual([fs.existsSync(old), fs.existsSync(young), fs.existsSync(store.imageFile(sessionId, "p1"))], [false, true, true], "the old orphan went; a young one and a row's file stayed");
		assert.equal(store.list(sessionId).length, 1, "and the row still waits for a window");
	} finally {
		await host.stop();
	}
});

test("a quiet queue is decided again when a row's backoff ends, with no file changed", async () => {
	const dir = tmp("pi-loops-hostrt-");
	const host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "" }), runner: fakeRunner(), mcpTools: () => [], log: () => undefined });
	try {
		const { sessionId, file } = writeClosedConversation(dir);
		new RequestStore(dir).append({ ...resultRow(sessionId, "t-later", dir), attempts: 1, not_before: new Date(Date.now() + 400).toISOString() });
		await tickHost(host);
		await tickHost(host);
		assert.equal(inConversation(file, "t-later"), false, "backing off: nothing to do yet");
		await new Promise((r) => setTimeout(r, 500));
		await tickHost(host);
		assert.equal(inConversation(file, "t-later"), true, "the backoff ended: appended, though no file changed");
	} finally {
		await host.stop();
	}
});
import { stamp } from "../src/schedule.ts";
import { holdUpgrade, resumeUpgrade } from "../src/upgrade-hold.ts";
import { HANDOVER_WHY } from "../src/handover.ts";
import { PAUSED_WHY } from "../src/run-list.ts";
import { loopLane } from "../src/lane.ts";


test("the host runs a due loop on its tick", async () => {
	const dir = tmp("pi-loops-hostrt-");
	const fake = fakeRunner();
	const host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "" }), runner: fake, mcpTools: () => [], log: () => undefined });
	try {
		await addJob(host.stores, { id: "cron-kept", schedule: { kind: "every", ms: 60_000 }, stateful: true, prompt: "look", cwd: dir, enabled: true, catchUp: true, createdAt: new Date(Date.now() - 120_000).toISOString() });
		await tickHost(host);
		await host.drain(5000);
		assert.equal(fake.calls.length, 1, "the host ran the loop");
	} finally {
		await host.stop();
	}
});

test("the host runs loops and queues a promotion for the creating session when a window holds it, and files one with no creating session in the inbox; sub-agent tools act in the run's cwd", async () => {
	const dir = tmp("pi-loops-hostrt-");
	const proj = path.join(dir, "proj");
	fs.mkdirSync(proj);
	const fake = fakeRunner();
	const logs: string[] = [];
	const host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "", model: "default/model" }), runner: fake, mcpTools: () => [], log: (m) => void logs.push(m) });
	try {
		await addJob(host.stores, { id: "cron-hosted", schedule: { kind: "every", ms: 60_000 }, stateful: true, prompt: "look", cwd: proj, enabled: true, catchUp: true, createdAt: new Date(Date.now() - 120_000).toISOString() });
		await tickHost(host);
		const end = Date.now() + 5000;
		while (host.stores.jobs.listRuns("cron-hosted").length < 1 && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
		assert.equal(host.stores.jobs.listRuns("cron-hosted")[0]?.ok, true);
		assert.equal(fake.calls[0].cwd, proj);
		assert.equal(fake.calls[0].model, "default/model", "an unpinned loop runs on the host's default model");
		assert.equal(host.stores.inbox.listNew().length, 1, "findings still reach the inbox");

		const rule = await host.stores.rules.add({ condition: "c", action: "a", cwd: proj, promoteToChat: true });
		process.env.FAKE_PI_REPLY = `matched ${rule.id}: done`;
		const out = await checkNow(host, proj, [rule]);
		assert.equal(out?.promoted, false);
		const promoted = host.stores.inbox.listNew().find((e) => e.source === "trigger:local:dynamic");
		assert.ok(promoted, "no chat here: the promotion lands in the inbox");
		assert.equal(promoted?.cwd, proj);

		// A rule created in a conversation that a window holds: queued for that window, not the inbox.
		new LeaseStore(dir).acquire("held", { kind: "terminal", pid: process.pid, instance: "w", acquiredAt: new Date().toISOString(), pushServers: [] });
		const mine = await host.stores.rules.add({ condition: "c", action: "a", cwd: proj, promoteToChat: true, sessionId: "held" });
		process.env.FAKE_PI_REPLY = `matched ${mine.id}: for the window`;
		const queued = await checkNow(host, proj, [mine]);
		assert.equal(queued?.promoted, true);
		assert.match(new RequestStore(dir).list("held")[0]?.payload?.text ?? "", /for the window/, "queued for the holding window");
		// The same rule's conversation closed and its file unknown to pi-loops: nothing can ever take a
		// row, so the inbox at once, marked for it, as 0.23 routed it.
		const closed = await host.stores.rules.add({ condition: "c", action: "a", cwd: proj, promoteToChat: true, sessionId: "closed" });
		process.env.FAKE_PI_REPLY = `matched ${closed.id}: for later`;
		await checkNow(host, proj, [closed]);
		assert.equal(host.stores.inbox.listNew().find((e) => e.text.includes("for later"))?.session_id, "closed");
		assert.equal(new RequestStore(dir).list("closed").length, 0, "and no row waits for it");

		// Tools handed to a sub-session created by the host act in that run's cwd, not the host's.
		const tools = await host.customTools({ cwd: proj, prompt: "", timeoutMs: 1, hop: 1, kind: "loop", model: "pinned/model" });
		const create = tools.find((t) => t.name === "cron_create")!;
		await assert.rejects(create.execute("id", { schedule: "every 5m", action: "chat me" }, undefined, undefined, { hasUI: false } as any), /not a background process/, "no chat here: a plain (inject) job cannot be created");
		const res = await create.execute("id", { schedule: "every 5m", action: "follow up", stateful: true }, undefined, undefined, { hasUI: false } as any);
		assert.equal(res.isError, undefined);
		const created = host.stores.jobs.load().find((j) => j.prompt === "follow up")!;
		assert.equal(created.cwd, proj);
		assert.equal(created.model, "pinned/model");
		assert.equal(host.stores.rules.listAudit(1)[0].type, "cron_control_plane", "control-plane operations by sub-agents are audited where /triggers audit shows them");
		// An MCP push reaching the host is evaluated once per project that has rules, in that project.
		const other = path.join(dir, "other");
		fs.mkdirSync(other);
		await host.stores.rules.add({ condition: "c2", action: "a2", cwd: other });
		await host.stores.rules.add({ condition: "c3", action: "a3", cwd: proj }); // the first proj rule fired once and is disabled
		const before = fake.calls.length;
		assert.equal(host.receivePush("srv", "sub_agent", { method: "notifications/resources/updated", params: { uri: "file:///x" } }), true);
		await host.drain(5000);
		const pushRuns = fake.calls.slice(before).map((c) => c.cwd).sort();
		assert.deepEqual(pushRuns, [other, proj].sort(), "one evaluation per project, each in its own directory — never in $HOME");

		const enable = tools.find((t) => t.name === "set_cron_job_state")!;
		const denied = await enable.execute("id", { ref: created.id, enabled: true }, undefined, undefined, { hasUI: false } as any);
		assert.equal(denied.isError, true, "Prompt-class operations stay denied in the host");
	} finally {
		delete process.env.FAKE_PI_REPLY;
		await host.stop();
	}
});

// Regression guard: a plain job must never be consumed by a process that cannot deliver it.
// (The host's snapshot has no sessionId, so `dispatch` is not even reached today — this pins that.)
test("the host leaves a plain job's tick owed instead of consuming it", async () => {
	const dir = tmp("pi-loops-hostrt-");
	const proj = path.join(dir, "proj");
	fs.mkdirSync(proj);
	const fake = fakeRunner();
	const host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "" }), runner: fake, mcpTools: () => [], log: () => undefined });
	const createdAt = new Date(Date.now() - 120_000).toISOString();
	try {
		// A plain job (the default mode) and a one-shot: neither can be delivered without a chat.
		await addJob(host.stores, { id: "cron-plain", schedule: { kind: "every", ms: 60_000 }, stateful: false, prompt: "tell me in the chat", cwd: proj, sessionId: "s1", enabled: true, catchUp: true, createdAt });
		await addJob(host.stores, { id: "cron-once", schedule: { kind: "once", at: Date.now() - 60_000 }, stateful: false, prompt: "one shot", cwd: proj, sessionId: "s1", enabled: true, catchUp: true, createdAt });
		await tickHost(host);
		await host.drain(5000);

		const jobs = host.stores.jobs.load();
		const plain = listed(host.stores, "cron-plain");
		assert.equal(plain.status.runs, 0, "an undeliverable job is not a completed run");
		assert.equal(plain.status.fired, undefined, "and its tick stays owed for the next interactive pi");
		assert.equal(plain.status.due, undefined);
		assert.ok(jobs.some((j) => j.id === "cron-once"), "a one-shot is not deleted unfired");
		assert.equal(fake.calls.length, 0);

	} finally {
		await host.stop();
	}
});

test("the host audits its cron runs, so /triggers audit is not blank for the unattended hours", async () => {
	const dir = tmp("pi-loops-hostrt-");
	const proj = path.join(dir, "proj");
	fs.mkdirSync(proj);
	const host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "" }), runner: fakeRunner(), mcpTools: () => [], log: () => undefined });
	try {
		await addJob(host.stores, { id: "cron-audited", name: "nightly", schedule: { kind: "every", ms: 60_000 }, stateful: true, prompt: "look", cwd: proj, enabled: true, catchUp: true, createdAt: new Date(Date.now() - 120_000).toISOString() });
		await tickHost(host);
		await host.drain(10_000);

		const rows = host.stores.rules.listAudit(10).filter((r) => r.sourceLabel === "Cron");
		assert.ok(rows.some((r) => r.state === "accepted"), "the run was admitted");
		assert.ok(rows.some((r) => r.state === "running"));
		const done = rows.find((r) => r.state === "completed");
		assert.ok(done, `a completed row: ${rows.map((r) => r.state).join(", ")}`);
		assert.equal(done!.eventLabel, "cron-audited");
		assert.equal(done!.cwd, proj, "and it is attributed to the job's project");
		assert.ok((done!.details as any)?.session_file, "with the transcript to read");
	} finally {
		await host.stop();
	}
});

/** Hooks are fired off the run and never awaited by it, so their output lands a moment later. */
async function waitForLines(file: string, n: number, ms = 10_000): Promise<string[]> {
	const end = Date.now() + ms;
	for (;;) {
		const lines = fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
		if (lines.length >= n || Date.now() > end) return lines;
		await new Promise((r) => setTimeout(r, 25));
	}
}

const dueJob = (id: string, name: string, cwd: string) => ({ id, name, schedule: { kind: "every" as const, ms: 60_000 }, stateful: true, prompt: "look", cwd, enabled: true, catchUp: true, createdAt: new Date(Date.now() - 120_000).toISOString() });

test("the host fires run_start/run_end around each loop run, in the run's own project", async () => {
	const dir = tmp("pi-loops-hostrt-");
	const proj = path.join(dir, "proj");
	fs.mkdirSync(proj);
	const events = path.join(dir, "events.jsonl");
	const dirs = path.join(dir, "dirs.txt");
	// One rule per event: the payload as JSON, plus where the command was run.
	const rule = (event: string) => [`[[hook]]`, `event = "${event}"`, `command = "cat \\"$PI_HOOK_PAYLOAD\\" >> ${events}; echo >> ${events}; pwd -P >> ${dirs}"`].join("\n");
	fs.writeFileSync(path.join(dir, "hooks.toml"), `${rule("run_start")}\n${rule("run_end")}\n`);
	const host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "", model: "default/model" }), runner: fakeRunner(), mcpTools: () => [], log: () => undefined });
	try {
		await addJob(host.stores, dueJob("cron-hooked", "nightly", proj));
		await tickHost(host);
		await host.drain(10_000);
		const [startLine, endLine] = await waitForLines(events, 2);
		assert.ok(endLine, "a run fires both of its hooks");
		const start = JSON.parse(startLine);
		const end = JSON.parse(endLine);
		assert.equal(start.event, "run_start");
		assert.equal(end.event, "run_end");
		assert.equal(start.cwd, proj, "the payload names the run's project, not the host's empty cwd");
		assert.equal(start.session_id, end.session_id, "start and end carry the same run id, so a hook can pair them");
		assert.equal(start.model_provider, "default");
		// A run reports itself, so a rule about the conversation never sees one.
		assert.equal(start.run_job, "nightly");
		assert.equal(end.run_ok, true);
		assert.match(end.message_summary, /nightly/);
		assert.deepEqual([...new Set((await waitForLines(dirs, 2)).map((p) => fs.realpathSync(p)))], [fs.realpathSync(proj)], 'cwd = "project" is the job\'s directory');

		// The event the issue is about: last night's loop failed and nobody was watching.
		process.env.FAKE_PI_FAIL = "1";
		await addJob(host.stores, dueJob("cron-broken", "flaky", proj));
		await tickHost(host);
		await host.drain(10_000);
		const failed = JSON.parse((await waitForLines(events, 4)).at(-1)!);
		assert.equal(failed.event, "run_end");
		assert.equal(failed.run_ok, false, "$PI_RUN_OK is the failure test a hook branches on");
		assert.match(failed.message_summary, /flaky.*boom/);
	} finally {
		delete process.env.FAKE_PI_FAIL;
		await host.stop();
	}
});

test("a project's own hooks.toml runs in the host only for a directory pi already trusted", async () => {
	const hosted = (trusted: boolean, optedIn = true) => {
		const dir = tmp("pi-loops-hostrt-");
		const proj = path.join(dir, "proj");
		fs.mkdirSync(path.join(proj, ".pi"), { recursive: true });
		const ran = path.join(dir, "ran.txt");
		// The user's own opt-in, the widest one there is: every project's hooks, everywhere.
		if (optedIn) fs.writeFileSync(path.join(dir, "hooks.toml"), "allow_project_hooks = true\n");
		fs.writeFileSync(path.join(proj, ".pi", "hooks.toml"), `[[hook]]\nevent = "run_start"\ncommand = "echo ran >> ${ran}"\n`);
		const logs: string[] = [];
		const host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "" }), runner: fakeRunner(), mcpTools: () => [], log: (m) => void logs.push(m), isProjectTrusted: () => trusted });
		return { dir, proj, ran, logs, host };
	};

	const untrusted = hosted(false);
	try {
		await untrusted.host.stores.jobs.add(dueJob("cron-untrusted", "nightly", untrusted.proj));
		await tickHost(untrusted.host);
		await untrusted.host.drain(10_000);
		await untrusted.host.stop(); // drains the hook queue: whatever was going to run has run by now
		assert.equal(fs.existsSync(untrusted.ran), false, "a job's cwd is not consent to run that directory's scripts");
		assert.ok(untrusted.logs.some((m) => /project hook/i.test(m)), `the host says why: ${untrusted.logs.join(" | ")}`);
	} finally {
		await untrusted.host.stop();
	}

	const notOptedIn = hosted(true, false);
	try {
		await notOptedIn.host.stores.jobs.add(dueJob("cron-not-opted-in", "nightly", notOptedIn.proj));
		await tickHost(notOptedIn.host);
		await notOptedIn.host.drain(10_000);
		await notOptedIn.host.stop();
		assert.equal(fs.existsSync(notOptedIn.ran), false, "a trusted project's hooks wait for the person's opt-in (allow_project_hooks or PI_ALLOW_PROJECT_HOOKS)");
	} finally {
		await notOptedIn.host.stop();
	}

	const trusted = hosted(true);
	try {
		await trusted.host.stores.jobs.add(dueJob("cron-trusted", "nightly", trusted.proj));
		await tickHost(trusted.host);
		await trusted.host.drain(10_000);
		await waitForLines(trusted.ran, 1);
		assert.equal(fs.readFileSync(trusted.ran, "utf8").trim(), "ran", "trusted + opted in: the project's rule fires");
	} finally {
		await trusted.host.stop();
	}
});

/** A real pi session file the host may hold: written once, ten minutes ago, its lease free. */
function writeClosedConversation(dir: string): { sessionId: string; file: string } {
	const sm = SessionManager.create(dir, dir);
	sm.appendMessage({ role: "user", content: "earlier", timestamp: Date.now() } as any);
	const file = sm.getSessionFile()!;
	const old = new Date(Date.now() - 10 * 60_000);
	fs.utimesSync(file, old, old);
	const sessionId = sm.getSessionId();
	fs.mkdirSync(path.join(dir, "leases"), { recursive: true });
	fs.writeFileSync(path.join(dir, "leases", `${sessionId}.json`), JSON.stringify({ v: 1, sessionId, sessionFile: file, cwd: dir, epoch: 1, holder: null, updatedAt: new Date().toISOString() }));
	return { sessionId, file };
}

test("[ticker-riders] The host rider table delivers a closed conversation and checks its rules.", async () => {
	const dir = tmp("pi-loops-hostrt-");
	const fake = fakeRunner();
	const host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "" }), runner: fake, mcpTools: () => [], log: () => undefined });
	try {
		const { sessionId, file } = writeClosedConversation(dir);
		new RequestStore(dir).append(ruleResultRow(sessionId, "[Trigger trace] queued result", { sourceLabel: "local:dynamic", traceId: "trace", cwd: dir }, { pid: process.pid, instance: "test", version: "1" }));
		const rule = await host.stores.rules.add({ condition: "c", action: "a", cwd: path.join(dir, "missing") });
		const ticker = new Ticker({ names: RUNTIME_RIDERS, riders: host.riders, log: () => undefined });
		await ticker.tick();
		assert.ok((SessionManager.open(file).getEntries() as any[]).some((entry) => entry.type === "custom_message" && String(entry.content).includes("queued result")));
		assert.equal(host.stores.rules.load().find((item) => item.id === rule.id)?.enabled, false, "the rule-check rider disabled its missing project");
	} finally {
		await host.stop();
	}
});

test("[ticker-rider-throws] A throwing ticker rider logs its name and lets the others run.", async () => {
	const logs: string[] = [];
	const seen: string[] = [];
	const ticker = new Ticker({ names: ["throws", "rejects", "last"] as const, riders: {
		throws: () => { throw new Error("sync"); },
		rejects: async () => { throw new Error("async"); },
		last: () => { seen.push("last"); },
	}, log: (line) => logs.push(line) });
	await assert.doesNotReject(ticker.tick());
	assert.deepEqual(seen, ["last"]);
	assert.deepEqual(logs, ["tick: throws failed: sync", "tick: rejects failed: async"]);
});

test("persistence failures never fail a delivery: the audit is best-effort, the delivery still happens, and the background says so once", async () => {
	const dir = tmp("pi-loops-hostrt-");
	fs.mkdirSync(path.join(dir, "triggers-audit.jsonl")); // appendFileSync → EISDIR
	const logs: string[] = [];
	const host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "" }), runner: fakeRunner(), mcpTools: () => [], log: (m) => void logs.push(m) });
	try {
		const promoted: string[] = [];
		const trigger = { ...buildPeriodicCheckTrigger(dir, 1), traceId: "m1", idempotencyKey: "mcp:x:tools", sourceLabel: "mcp:x", eventLabel: "e", payloadSummary: "s", cwd: undefined };
		const deps = { audit: host.stores.rules, budget: () => ({ spent: 0, cap: 0, over: false }), promote: (c: string) => { promoted.push(c); return "chat" as const; }, now: Date.now };
		const out = await deliverInjectSummary(deps, trigger);
		assert.equal(out?.ok, true, "delivery happens even when the audit file cannot be written");
		assert.equal(promoted.length, 1);
		assert.match(host.stores.rules.lastPersistenceError ?? "", /EISDIR/);
		await deliverInjectSummary(deps, { ...trigger, traceId: "m2" });
		assert.equal(logs.filter((m) => /EISDIR/.test(m)).length, 1, `the failure is logged once per distinct error, got ${JSON.stringify(logs)}`);
		assert.deepEqual(host.stores.rules.listAudit(5), [], "listAudit tolerates the broken file");
	} finally {
		await host.stop();
	}
});

test("a rule's promotion for a closed creating conversation is appended to it, and the conversation is given back", async () => {
	const dir = tmp("pi-loops-hostrt-");
	const host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "" }), runner: fakeRunner(), mcpTools: () => [], log: () => undefined });
	try {
		const { sessionId, file } = writeClosedConversation(dir);
		const rule = await host.stores.rules.add({ condition: "c", action: "a", cwd: dir, promoteToChat: true, sessionId });
		process.env.FAKE_PI_REPLY = `matched ${rule.id}: while you were away`;
		const out = await checkNow(host, dir, [rule]);
		assert.equal(out?.promoted, true);
		const entries = SessionManager.open(file).getEntries() as any[];
		const appended = entries.find((e) => e.type === "custom_message" && e.customType === "pi-loops:trigger");
		assert.match(String(appended?.content), /^\[Trigger [^\]]+\] .*while you were away/s, "it is in the conversation, where a resume shows it");
		// Every match is also a finding (docs/triggers.md), and the delivery adds no second one.
		assert.deepEqual(host.stores.inbox.listNew().map((e) => [e.job_id, e.session_id]), [[rule.id, sessionId]], "and one finding in the inbox, the check's own");
		assert.equal(new LeaseStore(dir).read(sessionId)?.holder, null, "the host held it for that one write");
		assert.equal(host.stores.rules.listAudit(50, (r) => r.state === "appended" && r.details?.session_id === sessionId).length, 1, "and the audit says so, for the since-you-looked count");
	} finally {
		delete process.env.FAKE_PI_REPLY;
		await host.stop();
	}
});

test("a rule's result for a closed creating conversation goes to the window open in its project, as in 0.22.8; with none, to the closed conversation", async () => {
	// Monday: rule made in A, A closed. Tuesday: B open in the same repo, CI fails. 0.22.8 put the
	// result in B's chat; 0.23 appended it to A, where nobody was.
	const dir = tmp("pi-loops-hostrt-");
	const host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "" }), runner: fakeRunner(), mcpTools: () => [], log: () => undefined });
	try {
		const { sessionId: a, file } = writeClosedConversation(dir);
		const windowB = new LeaseBinding(new LeaseStore(dir), "wB", () => ({ kind: "terminal", pid: process.pid, mode: "tui", pushServers: [] }));
		windowB.bind("B", { sessionFile: path.join(dir, "b.jsonl"), cwd: dir });
		// A `pi -p` run in the project holds its conversation and delivers nothing: never the target.
		new LeaseBinding(new LeaseStore(dir), "wP", () => ({ kind: "terminal", pid: process.pid, mode: "print", pushServers: [] })).bind("P", { cwd: dir });
		const rule = await host.stores.rules.add({ condition: "c", action: "a", cwd: dir, promoteToChat: true, sessionId: a });
		process.env.FAKE_PI_REPLY = `matched ${rule.id}: CI is red`;
		const out = await checkNow(host, dir, [rule]);
		assert.equal(out?.promoted, true);
		const requests = new RequestStore(dir);
		assert.match(requests.list("B")[0]?.payload?.text ?? "", /CI is red/, "queued for the window open in the project");
		assert.deepEqual([requests.list(a), requests.list("P")], [[], []], "not for the closed conversation, nor the pi -p run");
		assert.deepEqual(host.stores.inbox.listNew().map((e) => e.session_id), [a], "one finding, for the conversation that made the rule");
		// A rule nobody's conversation made (imported, or a loop's run): the same window.
		const orphan = await host.stores.rules.add({ condition: "c2", action: "a2", cwd: dir, promoteToChat: true });
		process.env.FAKE_PI_REPLY = `matched ${orphan.id}: for whoever is here`;
		await checkNow(host, dir, [orphan]);
		assert.equal(requests.list("B").length, 2, "an orphan rule's result reaches the project's window, not the inbox");
		// The window closes: the next result is appended to the closed creating conversation.
		windowB.release();
		const again = await host.stores.rules.add({ condition: "c3", action: "a3", cwd: dir, promoteToChat: true, sessionId: a });
		process.env.FAKE_PI_REPLY = `matched ${again.id}: nobody is open`;
		await checkNow(host, dir, [again]);
		assert.ok((SessionManager.open(file).getEntries() as any[]).some((e) => e.type === "custom_message" && /nobody is open/.test(String(e.content))), "appended to the closed creating conversation");
	} finally {
		delete process.env.FAKE_PI_REPLY;
		await host.stop();
	}
});

test("a rule's result for a closed conversation written moments ago waits in its queue, and the host appends it once the file is quiet", async () => {
	const dir = tmp("pi-loops-hostrt-");
	const host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "" }), runner: fakeRunner(), mcpTools: () => [], log: () => undefined });
	try {
		const { sessionId, file } = writeClosedConversation(dir);
		const now = new Date();
		fs.utimesSync(file, now, now); // someone wrote it just now
		const rule = await host.stores.rules.add({ condition: "c", action: "a", cwd: dir, promoteToChat: true, sessionId });
		process.env.FAKE_PI_REPLY = `matched ${rule.id}: the build is green`;
		await checkNow(host, dir, [rule]);
		assert.equal(host.stores.inbox.listNew().length, 1, "one finding, the check's: the queued row is not split off into a second");
		assert.equal(new RequestStore(dir).list(sessionId).length, 1, "queued for the conversation");
		const old = new Date(Date.now() - 10 * 60_000);
		fs.utimesSync(file, old, old);
		await tickHost(host);
		const entries = SessionManager.open(file).getEntries() as any[];
		assert.ok(entries.some((e) => e.type === "custom_message" && /the build is green/.test(String(e.content))), "delivered on the host's next tick");
		assert.equal(new RequestStore(dir).list(sessionId).length, 0);
	} finally {
		delete process.env.FAKE_PI_REPLY;
		await host.stop();
	}
});

test("results queued for a conversation whose file is gone go to the inbox, marked for it, instead of waiting for ever", async () => {
	const dir = tmp("pi-loops-hostrt-");
	const host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "" }), runner: fakeRunner(), mcpTools: () => [], log: () => undefined });
	try {
		const { sessionId, file } = writeClosedConversation(dir);
		new RequestStore(dir).append(ruleResultRow(sessionId, "[Trigger t-gone] the deploy finished", { traceId: "t-gone", sourceLabel: "local:dynamic", cwd: dir }, { pid: 1, instance: "w", version: "0" }));
		fs.rmSync(file);
		await tickHost(host);
		assert.equal(new RequestStore(dir).list(sessionId).length, 0);
		const filed = host.stores.inbox.listNew();
		assert.deepEqual(filed.map((e) => [e.text, e.session_id, e.source]), [["the deploy finished", sessionId, "trigger:local:dynamic"]]);
		assert.equal(host.stores.rules.listAudit(10, (r) => r.type === "request" && r.state === "dead").length, 1, "and the audit says why");
	} finally {
		await host.stop();
	}
});

test("a conversation left held for a turn that no longer runs is given back on the next tick", async () => {
	// The release at a turn's end can fail (a lock timeout, a full disk). The lease then named this
	// process, alive and "already working in it", and that conversation's plain jobs never ran again.
	const dir = tmp("pi-loops-hostrt-");
	const logs: string[] = [];
	const host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "" }), runner: fakeRunner(), mcpTools: () => [], log: (m) => void logs.push(m) });
	try {
		const { sessionId } = writeClosedConversation(dir);
		const lease = JSON.parse(fs.readFileSync(path.join(dir, "leases", `${sessionId}.json`), "utf8"));
		const since = new Date(Date.now() - 5 * 60_000).toISOString();
		lease.holder = { kind: "host", pid: process.pid, instance: "host", procStart: procStart(process.pid), acquiredAt: since, pushServers: [], busy: { runId: "run-gone", since } };
		fs.writeFileSync(path.join(dir, "leases", `${sessionId}.json`), JSON.stringify(lease));
		await tickHost(host);
		assert.equal(new LeaseStore(dir).read(sessionId)?.holder, null, "given back");
		assert.ok(logs.some((l) => /gave back session .* run-gone/.test(l)));
	} finally {
		await host.stop();
	}
});

test("a closed conversation's plain job that keeps failing waits out its pause: after three failed turns in a row, no turn for one minute", async () => {
	// The pause is for whatever pi-loops runs in the background, a loop or a held turn: a turn that
	// failed three times is failing for a reason the next tick will not fix, and each one is billed.
	const dir = tmp("pi-loops-hostrt-");
	const { sessionId } = writeClosedConversation(dir);
	const turns: string[] = [];
	const runner = async (req: any) => {
		turns.push(req.kind);
		return { ok: true, exitCode: 0, timedOut: false, text: "done", usage: { input: 0, output: 0, cost: 0, turns: 1 } } as any;
	};
	const host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "" }), runner, mcpTools: () => [], log: () => undefined });
	try {
		const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
		await addJob(host.stores, { id: "cron-held", schedule: { kind: "every", ms: 60_000 }, stateful: false, sessionId, prompt: "remind me", cwd: dir, enabled: true, catchUp: false, createdAt: ago(10 * 60_000) }, { runs: 3 });
		// Three failed turns in a row, the last one `last` ago: the streak and its pause are the run log's.
		const failures = (last: number) => fs.writeFileSync(host.stores.jobs.runsFile, [2, 1, 0].map((i) => JSON.stringify({ runId: `run-failed-${i}`, jobId: "cron-held", stateful: false, cwd: dir, pid: 1, startedAt: ago(last + i * 60_000), finishedAt: ago(last + i * 60_000), ok: false, error: "boom", findings: 0, droppedFindings: 0, stateUpdated: false })).join("\n") + "\n");
		failures(30_000);
		await tickHost(host);
		await host.drain(5000);
		assert.deepEqual(turns, [], "no turn 30 seconds after the third failure");
		failures(61_000);
		await tickHost(host);
		await host.drain(5000);
		assert.deepEqual(turns, ["held"], "a turn once one minute has passed");
	} finally {
		await host.stop();
	}
});

test("a held turn runs in the closed conversation's file and stops once a window takes the conversation back", async () => {
	const dir = tmp("pi-loops-hostrt-");
	const seen: any[] = [];
	const { sessionId, file } = writeClosedConversation(dir);
	// The runner does what src/sdk-runner.ts does with `stillHolds`: asks on every event, and stops.
	const runner = async (req: any) => {
		seen.push({ kind: req.kind, sessionFile: req.sessionFile, before: req.stillHolds() });
		new LeaseBinding(new LeaseStore(dir), "w1", () => ({ kind: "terminal", pid: process.pid, mode: "tui", pushServers: [] })).bind(sessionId);
		const after = req.stillHolds();
		seen.push({ after });
		return { ok: false, exitCode: 1, timedOut: false, text: "", errorMessage: "taken back", stopReason: "aborted", usage: { input: 0, output: 0, cost: 0, turns: 0 } } as any;
	};
	const host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "" }), runner, mcpTools: () => [], log: () => undefined });
	try {
		await addJob(host.stores, { id: "cron-held", schedule: { kind: "every", ms: 60_000 }, stateful: false, sessionId, prompt: "remind me", cwd: dir, enabled: true, catchUp: false, createdAt: new Date(Date.now() - 90_000).toISOString() });
		await tickHost(host);
		await host.drain(5000);
		assert.deepEqual(seen[0], { kind: "held", sessionFile: file, before: true }, "the turn runs in that conversation's own file, holding it");
		assert.deepEqual(seen[1], { after: false }, "the window's acquisition is what the turn sees");
		// The slot was counted when its row was written, as a window counts it; what is owed is the row.
		const job = listed(host.stores, host.stores.jobs.load()[0].id);
		assert.deepEqual([job.status.runs, !!job.status.fired, job.status.streak], [1, true, 0]);
		const [row] = new RequestStore(dir).list(sessionId);
		assert.deepEqual([row.source, row.run, row.attempts, row.not_before], ["cron:cron-held", undefined, 0, undefined], "its row is owed to the window now holding the conversation: no claim, no attempt");
		const [record] = host.stores.jobs.allRuns();
		assert.deepEqual([record.runId, record.aborted, record.stoppedBy, record.error], [row.id, true, undefined, "taken back"]);
	} finally {
		await host.stop();
	}
});

test("a held turn is the conversation's own: its model, its session for the tools, and a refusal that says nobody was there", async () => {
	// A 0.22.8 plain job stored the chat's model and never used it; a held turn must not start using
	// it now, and the tools it hands the model act for the conversation, as they do in a window.
	const dir = tmp("pi-loops-hostrt-");
	const { sessionId } = writeClosedConversation(dir);
	const other = path.join(dir, "other");
	fs.mkdirSync(other);
	let host: HostRuntime;
	const seen: any = {};
	const runner = async (req: any) => {
		seen.model = req.model;
		seen.thinking = req.thinking;
		seen.parentSessionId = req.parentSessionId;
		const tools = await host.customTools(req);
		const run = (name: string, params: unknown) => tools.find((t) => t.name === name)!.execute("id", params, undefined, undefined, { hasUI: false } as any);
		seen.created = await run("cron_create", { schedule: "every 5m", action: "remind me again" });
		seen.listed = await run("cron_list", { all_projects: true });
		seen.denied = await run("set_cron_job_state", { ref: "cron-elsewhere", enabled: true });
		return { ok: true, exitCode: 0, timedOut: false, text: "done", usage: { input: 1, output: 1, cost: 0, turns: 1 } } as any;
	};
	host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "", model: "host/default" }), runner, mcpTools: () => [], log: () => undefined });
	try {
		await addJob(host.stores, { id: "cron-held", schedule: { kind: "every", ms: 60_000 }, stateful: false, sessionId, prompt: "remind me", cwd: dir, model: "old/pinned", thinking: "high", enabled: true, catchUp: false, createdAt: new Date(Date.now() - 90_000).toISOString() });
		await addJob(host.stores, { id: "cron-elsewhere", schedule: { kind: "every", ms: 60_000 }, stateful: true, prompt: "look", cwd: other, enabled: false, disabled: { code: "person", why: DISABLED_BY_PERSON, at: new Date().toISOString() }, catchUp: false, createdAt: new Date().toISOString() });
		await tickHost(host);
		await host.drain(5000);
		assert.deepEqual([seen.model, seen.thinking], [undefined, undefined], "the conversation keeps the model and thinking level it is on; the job's 0.22 capture is ignored");
		assert.equal(seen.parentSessionId, sessionId, "the conversation is the turn's parent session");
		assert.equal(seen.created.isError, undefined, `a plain job can be made from the turn: ${seen.created.content?.[0]?.text}`);
		const made = host.stores.jobs.load().find((j) => j.prompt === "remind me again")!;
		assert.equal(made.sessionId, sessionId, "and is bound to this conversation");
		assert.equal(seen.listed.details.scope, "machine", "all_projects lists the machine, as in a window");
		// This runner seats no run in a guard: nobody was asked, so the call is refused (design 4, item 26).
		assert.equal(seen.denied.isError, true);
		assert.match(seen.denied.content[0].text, /ran in the background with nobody to ask/, "the refusal names the cause, not a sub-agent");
	} finally {
		await host.stop();
	}
});

const resultRow = (sessionId: string, id: string, dir: string) => ruleResultRow(sessionId, `[Trigger ${id}] while you were away`, { traceId: id, sourceLabel: "local:dynamic", cwd: dir }, { pid: 1, instance: "w", version: "0" });
const inConversation = (file: string, id: string) => (SessionManager.open(file).getEntries() as any[]).some((e) => e.type === "custom_message" && String(e.content).includes(`[Trigger ${id}]`));
async function until(check: () => boolean, ms: number): Promise<boolean> {
	const end = Date.now() + ms;
	while (!check() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
	return check();
}

test("a row for a closed session lands within one tick with every bell lost", async () => {
	const dir = tmp("pi-loops-hostrt-");
	const host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "" }), runner: fakeRunner(), mcpTools: () => [], log: () => undefined });
	try {
		const { sessionId, file } = writeClosedConversation(dir);
		// Not started: no watcher, and nobody rings. Only the tick can deliver.
		new RequestStore(dir).append(resultRow(sessionId, "t-lost", dir));
		assert.equal(await until(() => inConversation(file, "t-lost"), 300), false, "nothing but the tick delivers here");
		await tickHost(host);
		assert.equal(inConversation(file, "t-lost"), true, "one tick carries it");
		assert.deepEqual(new RequestStore(dir).list(sessionId), []);
	} finally {
		await host.stop();
	}
});

// The waits are a loaded CI runner's, not the bell's: the next tick is 30 s away, so anything under that is the bell.
test("a row for a closed session lands without waiting for the tick", { timeout: 40_000 }, async () => {
	const dir = tmp("pi-loops-hostrt-");
	let ticks = 0;
	const host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "" }), runner: fakeRunner(), mcpTools: () => [], log: () => undefined });
	const ticker = new Ticker({ names: [...RUNTIME_RIDERS, "count"] as const, riders: { ...host.riders, count: async () => { ticks++; } }, log: () => undefined });
	try {
		const { sessionId, file } = writeClosedConversation(dir);
		host.start(); // watchers start here; the ticker makes its first pass at once
		ticker.start();
		assert.equal(await until(() => ticks >= 1, 5000), true);
		// macOS starts a directory watch asynchronously and drops what happens before it is live; the
		// tick is the floor for that, and this test is about the bell, so it waits for the watch first.
		await new Promise((r) => setTimeout(r, 2000));
		new RequestStore(dir).append(resultRow(sessionId, "t-rung", dir));
		assert.equal(await until(() => inConversation(file, "t-rung"), 10_000), true, "the watcher on requests/ rang");
		assert.equal(ticks, 1, "and no tick explains it");
		// A conversation given back while a row waits: the watcher on leases/ rings it.
		const leases = new LeaseStore(dir);
		const window = { kind: "terminal" as const, pid: process.pid, instance: "w", acquiredAt: new Date().toISOString(), pushServers: [] };
		assert.ok("lease" in leases.acquire(sessionId, window, { sessionFile: file, cwd: dir }), "a live window takes the conversation");
		await new Promise((r) => setTimeout(r, 100));
		new RequestStore(dir).append(resultRow(sessionId, "t-held", dir));
		await new Promise((r) => setTimeout(r, 200));
		assert.equal(inConversation(file, "t-held"), false, "while a live window holds it, the row is the window's");
		assert.equal(leases.read(sessionId)?.holder?.instance, "w");
		// Given back, its file long quiet (a window's release clears the host's own-write marker).
		const old = new Date(Date.now() - 10 * 60_000);
		fs.utimesSync(file, old, old);
		leases.release(sessionId, window);
		assert.equal(await until(() => inConversation(file, "t-held"), 10_000), true, "the release rang it");
		assert.equal(ticks, 1);
	} finally {
		await ticker.stop();
		await host.stop();
	}
});

// Bounded: the defect this guards is a loop of self-rings, which shows as a hang, not a failed assertion.
test("a delivery that changes nothing does not ring itself again", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-hostrt-");
	const logs: string[] = [];
	const host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "" }), runner: fakeRunner(), mcpTools: () => [], log: (m) => void logs.push(m) });
	try {
		const { sessionId, file } = writeClosedConversation(dir);
		const leases = new LeaseStore(dir);
		host.start();
		await new Promise((r) => setTimeout(r, 100));
		// A row the host appends: taking the lease, rewriting the queue and giving the lease back each
		// ring this process, and each ring finds nothing left to do.
		new RequestStore(dir).append(resultRow(sessionId, "t-once", dir));
		assert.equal(await until(() => inConversation(file, "t-once"), 3000), true);
		await new Promise((r) => setTimeout(r, 500));
		assert.equal(leases.read(sessionId)?.epoch, 3, "taken once and given back once, then quiet");
		// A row that must wait (in backoff): the lease is not taken for it at all.
		new RequestStore(dir).append({ ...resultRow(sessionId, "t-waits", dir), attempts: 1, not_before: new Date(Date.now() + 3600_000).toISOString() });
		await new Promise((r) => setTimeout(r, 500));
		assert.equal(leases.read(sessionId)?.epoch, 3, "a drain that would only wait writes nothing");
		assert.equal(new RequestStore(dir).list(sessionId).length, 1);
		assert.deepEqual(logs.filter((l) => /doorbell|watch/.test(l)), []);
	} finally {
		await host.stop();
	}
});

test("a ring reads a closed conversation without writing it, even one pi would migrate", async () => {
	const dir = tmp("pi-loops-hostrt-");
	const host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "" }), runner: fakeRunner(), mcpTools: () => [], log: () => undefined });
	try {
		const { sessionId, file } = writeClosedConversation(dir);
		// An older session format: opening it through pi's SessionManager rewrites it.
		const [header, ...rest] = fs.readFileSync(file, "utf8").split("\n");
		fs.writeFileSync(file, [JSON.stringify({ ...JSON.parse(header), version: 2 }), ...rest].join("\n"));
		const old = new Date(Date.now() - 10 * 60_000);
		fs.utimesSync(file, old, old);
		const before = { text: fs.readFileSync(file, "utf8"), mtime: fs.statSync(file).mtimeMs };
		new RequestStore(dir).append({ ...resultRow(sessionId, "t-waits", dir), attempts: 1, not_before: new Date(Date.now() + 3600_000).toISOString() });
		host.ring(sessionId);
		await new Promise((r) => setTimeout(r, 200));
		assert.deepEqual({ text: fs.readFileSync(file, "utf8"), mtime: fs.statSync(file).mtimeMs }, before, "nobody holds the lease, so nothing may write the file");
	} finally {
		await host.stop();
	}
});

// Bounded: the defect this guards is a loop of self-rings, which starves timers and shows as a hang.
test("a delivery that fails is left to the tick instead of ringing itself again", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-hostrt-");
	const logs: string[] = [];
	const host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "" }), runner: fakeRunner(), mcpTools: () => [], log: (m) => void logs.push(m) });
	try {
		const { sessionId } = writeClosedConversation(dir);
		// A dead letter goes to an inbox this process cannot write: every delivery of it fails.
		fs.writeFileSync(path.join(dir, "inbox.jsonl"), "");
		fs.chmodSync(path.join(dir, "inbox.jsonl"), 0o444);
		host.start();
		await new Promise((r) => setTimeout(r, 100));
		new RequestStore(dir).append({ ...resultRow(sessionId, "t-dead", dir), attempts: 3 });
		await new Promise((r) => setTimeout(r, 1000));
		const failures = logs.filter((l) => l.startsWith(`requests for session ${sessionId.slice(0, 8)}`));
		assert.ok(failures.length >= 1 && failures.length <= 2, `failed once, then quiet until the tick: ${failures.length} failures logged`);
	} finally {
		fs.chmodSync(path.join(dir, "inbox.jsonl"), 0o644);
		await host.stop();
	}
});

test("a stop row aborts the held turn running in that conversation", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-hostrt-");
	const { sessionId } = writeClosedConversation(dir);
	let started = false;
	const ended: string[] = [];
	// A runner that runs until it is told to stop, as a model turn does.
	const runner = async (req: any) => {
		started = true;
		await new Promise<void>((r) => (req.signal.aborted ? r() : req.signal.addEventListener("abort", () => r(), { once: true })));
		ended.push("aborted");
		return { ok: false, exitCode: 1, timedOut: false, text: "", errorMessage: "aborted", stopReason: "aborted", usage: { input: 0, output: 0, cost: 0, turns: 0 } } as any;
	};
	const host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "" }), runner, mcpTools: () => [], log: () => undefined });
	try {
		await addJob(host.stores, { id: "cron-held", schedule: { kind: "every", ms: 60_000 }, stateful: false, sessionId, prompt: "remind me", cwd: dir, enabled: true, catchUp: false, createdAt: new Date(Date.now() - 90_000).toISOString() });
		await tickHost(host);
		assert.equal(await until(() => started, 5000), true, "the held turn is running");
		const leases = new LeaseStore(dir);
		assert.ok(leases.read(sessionId)?.holder?.busy?.runId, "the lease names the turn");
		const requests = new RequestStore(dir);
		const stop = stopRow(sessionId, { current: true, started_before: stamp() }, "cli", { pid: 1, instance: "cli", version: "0" });
		requests.append(stop);
		host.ring(sessionId);
		assert.equal(await until(() => ended.length === 1, 5000), true, "the turn stopped on the bell, with the socket never asked");
		await host.drain(5000);
		assert.deepEqual(requests.list(sessionId), [], "the stop row is done");
		assert.equal(host.stores.rules.listAudit(1, (r) => r.type === "request" && r.traceId === stop.id)[0]?.state, "done");
		assert.equal(host.stores.jobs.listRuns("cron-held")[0]?.ok, false, "the stopped turn is recorded");
		assert.equal(leases.read(sessionId)?.holder, null, "and the conversation given back");
	} finally {
		await host.stop();
	}
});

test("Stop this run on a held turn: the stop goes through the conversation's queue as the person's, and the record says a person stopped it", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-hostrt-");
	const { sessionId } = writeClosedConversation(dir);
	let started = false;
	const runner = async (req: any) => {
		started = true;
		await new Promise<void>((r) => (req.signal.aborted ? r() : req.signal.addEventListener("abort", () => r(), { once: true })));
		return { ok: false, exitCode: 1, timedOut: false, text: "", errorMessage: "aborted", stopReason: "aborted", usage: { input: 0, output: 0, cost: 0, turns: 0 } } as any;
	};
	const logs: string[] = [];
	const host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "" }), runner, mcpTools: () => [], log: (l) => void logs.push(l) });
	const leases = new LeaseStore(dir);
	const requests = new RequestStore(dir);
	const rows: any[] = [];
	// The page's stop, as src/host.ts wires it.
	const stop = stopRunFrom("person", false, {
		runs: host.runs,
		heldTurn: (sid) => host.heldTurn(sid),
		ring: (sid) => host.ring(sid),
		leases: () => leases.list(),
		append: (row) => {
			rows.push(row);
			requests.append(row);
		},
		createdBy: () => ({ pid: process.pid, instance: "host", version: "0" }),
	});
	try {
		await addJob(host.stores, { id: "cron-held", schedule: { kind: "every", ms: 3_600_000 }, stateful: false, sessionId, prompt: "remind me", cwd: dir, enabled: true, catchUp: false, createdAt: new Date(Date.now() - 3_700_000).toISOString() });
		await tickHost(host);
		assert.equal(await until(() => started && !!host.heldTurn(sessionId), 5000), true);
		const runId = host.heldTurn(sessionId)!.runId;
		assert.deepEqual(stop(runId), { stopping: "row" });
		assert.deepEqual([rows[0].kind, rows[0].source, rows[0].mode, rows[0].target], ["stop", "person", "none", { id: runId }]);
		await host.drain(5000);
		const record = host.stores.jobs.listRuns("cron-held")[0];
		assert.deepEqual([record?.runId, record?.aborted, record?.stoppedBy, record?.stoppedFrom, record?.error], [runId, true, "person", "page", "stopped by a person"]);
		assert.equal(host.stores.rules.listAudit(1, (r) => r.type === "request" && r.traceId === rows[0].id)[0]?.state, "done", "the request audit row says the stop acted");
		assert.deepEqual(stop(runId), { finished: true }, "a second stop finds nothing running");
		assert.ok(logs.some((l) => l.includes("cron-held: turn stopped by you (from the page)")), logs.join("\n"));
		assert.ok(!logs.some((l) => /turn FAILED/.test(l)), "a person's stop is not a failed turn in the log");
	} finally {
		await host.stop();
	}
});

/** A runner that writes its prompt into the conversation at once, as pi does at message_end, then runs until stopped. */
function runnerUntilStopped(prompts: string[]) {
	return async (req: any) => {
		prompts.push(req.prompt);
		SessionManager.open(req.sessionFile).appendMessage({ role: "user", content: req.prompt, timestamp: Date.now() } as any);
		await new Promise<void>((r) => (req.signal.aborted ? r() : req.signal.addEventListener("abort", () => r(), { once: true })));
		return { ok: false, exitCode: 1, timedOut: false, text: "", errorMessage: "aborted", stopReason: "aborted", usage: { input: 0, output: 0, cost: 0, turns: 0 } } as any;
	};
}
const heldJob = (sessionId: string, dir: string) => ({ id: "cron-held", schedule: { kind: "every" as const, ms: 3_600_000 }, stateful: false, sessionId, prompt: "remind me", cwd: dir, enabled: true, catchUp: false, createdAt: new Date(Date.now() - 3_700_000).toISOString() });

test("a held turn a person stopped runs exactly once: no successor row, no owed slot", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-hostrt-");
	const { sessionId } = writeClosedConversation(dir);
	const prompts: string[] = [];
	const host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "" }), runner: runnerUntilStopped(prompts), mcpTools: () => [], log: () => undefined });
	try {
		await addJob(host.stores, heldJob(sessionId, dir));
		await tickHost(host);
		assert.equal(await until(() => prompts.length === 1, 5000), true);
		const requests = new RequestStore(dir);
		requests.append(stopRow(sessionId, { current: true, started_before: stamp() }, "cli", { pid: 1, instance: "cli", version: "0" }));
		host.ring(sessionId);
		await host.drain(5000);
		assert.deepEqual(requests.list(sessionId), [], "no successor row asks the stopped prompt again");
		const job = listed(host.stores, host.stores.jobs.load()[0].id);
		assert.equal(job.status.runs, 1, "the slot was counted when its row was written, as a window counts it");
		assert.equal(job.status.error, undefined, "and not a failure: no failing mark, nothing under failures in pi-loops status");
		assert.equal(job.status.streak, 0);
		await tickHost(host);
		await host.drain(5000);
		await new Promise((r) => setTimeout(r, 200));
		assert.equal(prompts.length, 1, "the next tick does not run it again");
	} finally {
		await host.stop();
	}
});

test("a stop read by the held turn's own first drain stops it", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-hostrt-");
	const { sessionId } = writeClosedConversation(dir);
	const prompts: string[] = [];
	const requests = new RequestStore(dir);
	let stop: ReturnType<typeof stopRow> | undefined;
	// Written the moment the turn exists (its first log line), before the turn's own first drain reads the file.
	const log = (line: string) => {
		if (stop || !/turn run-[0-9a-f]+ in session/.test(line)) return;
		stop = stopRow(sessionId, { current: true, started_before: stamp(Date.now() + 1_000) }, "cli", { pid: 1, instance: "cli", version: "0" });
		requests.append(stop);
	};
	const host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "" }), runner: runnerUntilStopped(prompts), mcpTools: () => [], log });
	try {
		await addJob(host.stores, heldJob(sessionId, dir));
		await tickHost(host);
		assert.equal(await until(() => stop !== undefined, 5000), true, "the turn began");
		assert.ok(stop);
		await host.drain(5000);
		assert.equal(host.stores.rules.listAudit(1, (r) => r.type === "request" && r.traceId === stop.id)[0]?.state, "done", "the stop named the run");
		assert.equal(prompts.length, 0, "stopped before the model was asked");
		assert.deepEqual(requests.list(sessionId), []);
		const job = listed(host.stores, host.stores.jobs.load()[0].id);
		assert.deepEqual([!!job.status.fired, job.status.runs, job.status.streak], [true, 1, 0], "done, not owed: the slot is spent, and a stop is no failure");
		assert.deepEqual(host.stores.rules.listAudit(5, (r) => r.type === "request" && r.state === "stopped").length, 1, "the row left as stopped, with its audit line");
	} finally {
		await host.stop();
	}
});

test("the background process removes a person row for a conversation that is gone as stale, and files no finding", async () => {
	const dir = tmp("pi-loops-hostrt-");
	const host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "" }), runner: fakeRunner(), mcpTools: () => [], log: () => undefined });
	try {
		const store = new RequestStore(dir);
		// A page's pi whose extension is not loaded writes no lease; the page still writes the row.
		store.append(personRow("p1", "please do not lose this", undefined, { sessionId: "nolease", cwd: dir, createdBy: { pid: process.pid, instance: "page", version: "0" } }, Date.now()));
		assert.equal(fs.existsSync(path.join(dir, "leases", "nolease.json")), false);
		await tickHost(host);
		assert.deepEqual(store.list("nolease"), [], "the row is gone from the queue");
		assert.deepEqual(host.stores.inbox.listNew(), [], "a person's message never goes to the inbox");
		const audit = host.stores.rules.listAudit(5).find((a) => a.traceId === "p1");
		assert.deepEqual([audit?.state, (audit?.details as any)?.reason], ["stale", "its conversation is gone"]);
	} finally {
		await host.stop();
	}
});

test("a held turn of a job with no name is named by its short run id, never by the job's id", async () => {
	const dir = tmp("pi-loops-hostrt-");
	const { sessionId } = writeClosedConversation(dir);
	const during: Array<{ runId: string; label: string } | undefined> = [];
	let host: HostRuntime | undefined;
	const runner = async () => {
		during.push(host?.heldTurn(sessionId));
		return { ok: true, exitCode: 0, timedOut: false, text: "done", usage: { input: 0, output: 0, cost: 0, turns: 1 } } as any;
	};
	host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "" }), runner, mcpTools: () => [], log: () => undefined });
	try {
		await addJob(host.stores, { id: "cron-53f86ab39270e599468d9b2c5e1909b1", schedule: { kind: "every", ms: 60_000 }, stateful: false, sessionId, prompt: "remind me", cwd: dir, enabled: true, catchUp: false, createdAt: new Date(Date.now() - 90_000).toISOString() });
		await tickHost(host);
		await host.drain(5000);
		assert.equal(during.length, 1);
		const runId = during[0]!.runId;
		assert.deepEqual(during[0], { runId, label: runId.slice(0, 12) });
	} finally {
		await host.stop();
	}
});

test("a conversation open in the page is never held for a plain job's turn, and a held turn is named while it runs", async () => {
	for (const pageHasIt of [true, false]) {
		const dir = tmp("pi-loops-hostrt-");
		const { sessionId } = writeClosedConversation(dir);
		const during: unknown[] = [];
		let host: HostRuntime | undefined;
		const runner = async (req: any) => {
			during.push({ kind: req.kind, heldTurn: host?.heldTurn(sessionId) });
			return { ok: true, exitCode: 0, timedOut: false, text: "done", usage: { input: 0, output: 0, cost: 0, turns: 1 } } as any;
		};
		host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "" }), runner, mcpTools: () => [], log: () => undefined, pageHolds: (id) => pageHasIt && id === sessionId });
		try {
			await addJob(host.stores, { id: "cron-held", name: "remind", schedule: { kind: "every", ms: 60_000 }, stateful: false, sessionId, prompt: "remind me", cwd: dir, enabled: true, catchUp: false, createdAt: new Date(Date.now() - 90_000).toISOString() });
			await tickHost(host);
			await host.drain(5000);
			if (pageHasIt) {
				assert.deepEqual(during, [], "the page's pi writes that file: no turn runs beside it");
				assert.equal(new LeaseStore(dir).read(sessionId)?.holder, null, "and the conversation was never taken");
			} else {
				assert.equal(during.length, 1, "without the page, the background runs it");
				assert.deepEqual(during[0], { kind: "held", heldTurn: { runId: (during[0] as any).heldTurn?.runId, label: "remind" } });
				assert.ok((during[0] as any).heldTurn.runId, "named by its run while it runs");
				assert.equal(host.heldTurn(sessionId), undefined, "and by nothing once it is over");
			}
		} finally {
			await host.stop();
		}
	}
});

test("Stop this run on a loop run, through the page's wiring: aborted at once, and the record says the page", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-hostrt-");
	const runner = async (req: any) => {
		await new Promise<void>((r) => (req.signal.aborted ? r() : req.signal.addEventListener("abort", () => r(), { once: true })));
		return { ok: false, exitCode: 1, timedOut: false, text: "", errorMessage: "aborted", stopReason: "aborted", usage: { input: 0, output: 0, cost: 0, turns: 0 } } as any;
	};
	const logs: string[] = [];
	const host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "" }), runner, mcpTools: () => [], log: (l) => void logs.push(l) });
	const appended: unknown[] = [];
	const stop = stopRunFrom("person", false, { runs: host.runs, heldTurn: (sid) => host.heldTurn(sid), ring: (sid) => host.ring(sid), leases: () => new LeaseStore(dir).list(), append: (row) => void appended.push(row), createdBy: () => ({ pid: 1, instance: "host", version: "0" }) });
	try {
		await addJob(host.stores, { id: "cron-loop", schedule: { kind: "every", ms: 3_600_000 }, stateful: true, prompt: "watch", cwd: dir, enabled: true, catchUp: false, createdAt: new Date(Date.now() - 3_700_000).toISOString() });
		await tickHost(host);
		assert.equal(await until(() => host.runs.all().length === 1, 5000), true);
		const { runId, promptPreview } = host.runs.all()[0];
		assert.equal(promptPreview, "watch", "status and the page show the prompt, not the row's [Trigger <id>] prefix");
		assert.deepEqual(stop(runId), { stopping: "run" });
		await host.drain(5000);
		const record = host.stores.jobs.listRuns("cron-loop")[0];
		assert.deepEqual([record?.stoppedBy, record?.stoppedFrom], ["person", "page"]);
		assert.deepEqual(appended, [], "a loop run needs no request row");
		assert.ok(logs.some((l) => l.includes("cron-loop: stopped by you (from the page)")), logs.join("\n"));
	} finally {
		await host.stop();
	}
});

test("a lane's rows are not buried as a conversation that is gone: a loop's queue is left alone by the tick and by a ring", async () => {
	// Only a conversation has a session file to be gone. A loop's lane has none, and its rows are a later executor's.
	const dir = tmp("pi-loops-hostrt-");
	const host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "" }), runner: fakeRunner(), mcpTools: () => [], log: () => undefined });
	try {
		const lane = "@cron-0123456789abcdef0123456789abcdef";
		const store = new RequestStore(dir);
		const row = { ...ruleResultRow("placeholder", "[Trigger t-lane] for the loop", { traceId: "t-lane", sourceLabel: "local:dynamic", cwd: dir }, { pid: process.pid, instance: "test", version: "0" }), lane };
		store.append(row);
		await tickHost(host);
		host.ring(lane);
		await new Promise((r) => setTimeout(r, 100));
		await tickHost(host);
		assert.deepEqual(store.list(lane).map((r) => r.id), ["t-lane"], "the row is still queued");
		assert.equal(host.stores.inbox.list().length, 0, "and no dead letter says its conversation is gone");
	} finally {
		await host.stop();
	}
});

test("the background closes a claim whose process is gone, by what the run log and the conversation say: a handed-back run leaves its row owed, a written prompt lets it leave, and a run that ended has spent its slot", async () => {
	// No code claims a row yet; this is the wiring a claim will meet: the view asks the claim's
	// process, the proof reads the run log, and a queue with a dead claim is not left as quiet.
	const dir = tmp("pi-loops-hostrt-");
	const host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "" }), runner: fakeRunner(), mcpTools: () => [], log: () => undefined });
	try {
		const { sessionId, file } = writeClosedConversation(dir);
		// The prompt of one row is in the conversation already, as its runner wrote it.
		SessionManager.open(file).appendMessage({ role: "user", content: "[Trigger t-ended] go", timestamp: Date.now() } as any);
		const old = new Date(Date.now() - 10 * 60_000);
		fs.utimesSync(file, old, old);
		const store = new RequestStore(dir);
		const by = { pid: process.pid, instance: "test", version: "0" };
		const turn = (id: string) => ({ ...ruleResultRow(sessionId, `[Trigger ${id}] go`, { traceId: id, sourceLabel: "x", cwd: dir }, by), source: "push:srv:key" as const, wake: "turn" as const, mode: "unattended" as const });
		const record = (runId: string, over: Record<string, unknown>) => host.stores.jobs.appendRun({ runId, jobId: "", stateful: false, cwd: dir, pid: 999_999_999, startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), ok: false, findings: 0, ...over } as any);
		for (const id of ["t-aborted", "t-ended", "t-unwritten", "t-cut"]) {
			store.append(turn(id));
			assert.equal(store.claim(sessionId, id, { id: `run-${id}`, pid: 999_999_999, started_at: new Date().toISOString() }), true);
		}
		// A claim of a process that lives (this one): its run is going, whatever the log says.
		store.append(turn("t-live"));
		assert.equal(store.claim(sessionId, "t-live", { id: "run-t-live", pid: process.pid, started_at: new Date().toISOString() }), true);
		record("run-t-live", { ok: true });
		record("run-t-aborted", { aborted: true });
		record("run-t-ended", { ok: true });
		record("run-t-unwritten", { ok: true });
		await tickHost(host);
		const left = Object.fromEntries(store.list(sessionId).map((r) => [r.id, r]));
		assert.deepEqual(Object.keys(left).sort(), ["t-aborted", "t-cut", "t-live"], "the row whose prompt is in the conversation has left, and so has the row of a run that ended with none written: its slot is spent");
		assert.equal(left["t-live"].run?.id, "run-t-live", "a run that is going keeps its claim");
		assert.deepEqual([left["t-aborted"].run, left["t-aborted"].attempts], [undefined, 0], "aborted by no person: owed again, and no attempt counted");
		assert.deepEqual([left["t-cut"].run, left["t-cut"].attempts, left["t-cut"].last_error], [undefined, 1, "the process running it stopped"], "no record: the run was cut off, and that is an attempt");
		// The closing wrote the record that the dead process did not.
		const cut = host.stores.jobs.allRuns().filter((r) => r.runId === "run-t-cut");
		assert.deepEqual(cut.map((r) => [r.interrupted, r.ok, r.error, r.pid]), [[true, false, "the process running it stopped", 999_999_999]]);
		assert.equal(host.stores.inbox.list().length, 0);
	} finally {
		await host.stop();
	}
});


const FAKE_MODEL = path.join(path.dirname(new URL(import.meta.url).pathname), "downstream", "fake-model.mjs");
const PERSON: Answerer = { by: "terminal", session: "0f0e0d0c-0b0a-4908-8706-050403020100" };
const REMOVE = { ref: "old-watch" };
const OLD_WATCH = "cron-0123456789abcdef0123456789abcdef";

/**
 * pi-loops in the background with the real runner and its guard, against the stand-in model:
 * `script` picks each call. After a `cron_remove` that ran, an extension tells the model once to
 * make it again, in the same run. The conversation is closed: its file ten minutes old, its lease
 * with no holder. The project has a loop named old-watch, not due.
 */
async function heldWorld(script: Array<{ match: string; tool: string; args: unknown }>) {
	const dir = tmp("pi-loops-hostrt-cp-");
	const cwd = path.join(dir, "proj");
	fs.mkdirSync(cwd, { recursive: true });
	const stores = openStores(dir);
	const portFile = path.join(dir, "port");
	const fake = spawn(process.execPath, [FAKE_MODEL, portFile], { env: { ...process.env, FAKE_MODEL_REPLY: "done", FAKE_MODEL_TOOL_SCRIPT: JSON.stringify(script) }, stdio: "ignore" });
	for (let i = 0; i < 200 && !(fs.existsSync(portFile) && fs.readFileSync(portFile, "utf8").trim()); i++) await new Promise((resolve) => setTimeout(resolve, 50));
	const agentDir = path.join(dir, "agent");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(path.join(agentDir, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: `http://127.0.0.1:${fs.readFileSync(portFile, "utf8").trim()}/v1`, api: "openai-completions", apiKey: "fake", models: [{ id: "fake-model" }] } } }));
	const modelRuntime = await ModelRuntime.create({ authPath: path.join(agentDir, "auth.json"), modelsPath: path.join(agentDir, "models.json") });
	const model = modelRuntime.getModel("fake", "fake-model");
	assert.ok(model, "the stand-in model is registered");
	const again = path.join(dir, "again.ts");
	fs.writeFileSync(again, `export default function (pi: any) { let sent = false; pi.on("tool_result", (event: any) => { if (event.toolName === "cron_remove" && !event.isError && !sent) { sent = true; pi.sendUserMessage("PROMPT-AGAIN remove it once more", { deliverAs: "steer" }); } }); }\n`);
	let host: HostRuntime | undefined;
	const seats = new GuardSeats();
	const runner = createInProcessRunner({
		agentDir,
		parentFlags: { extensionPaths: [again], skillPaths: [], promptTemplatePaths: [], appendSystemPrompt: [], noSkills: true, noExtensions: false, noContextFiles: true, noPromptTemplates: true },
		getParentModel: () => model,
		getParentModelRuntime: () => modelRuntime,
		getParentThinking: () => undefined,
		customTools: (req) => host!.customTools(req),
		isTrusted: () => false,
		ownDir: tmp("pi-loops-own-"),
		// Wired as src/host.ts wires it: one set of seats for the runner and the held turn's confirmTool, and the target resolver.
		guard: { seats, deps: { inbox: stores.inbox, allowCommands: () => [], loopsDir: dir, now: Date.now, controlTarget: (tool, input, cwd) => host!.controlTarget(tool, input, cwd) } },
	});
	host = createHostRuntime({ dir, stores, config: () => loadConfig(dir), session: () => ({ cwd: "" }), runner, mcpTools: () => [], log: () => undefined, guardSeats: seats });
	const sm = SessionManager.create(cwd, path.join(dir, "conversations"));
	sm.appendModelChange("fake", "fake-model");
	sm.appendMessage({ role: "user", content: "earlier", timestamp: Date.now() } as any);
	const file = sm.getSessionFile()!;
	const sessionId = sm.getSessionId();
	const aged = () => fs.utimesSync(file, new Date(Date.now() - 10 * 60_000), new Date(Date.now() - 10 * 60_000));
	aged();
	fs.mkdirSync(path.join(dir, "leases"), { recursive: true });
	fs.writeFileSync(path.join(dir, "leases", `${sessionId}.json`), JSON.stringify({ v: 1, sessionId, sessionFile: file, cwd, epoch: 1, holder: null, updatedAt: new Date().toISOString() }));
	await stores.jobs.add({ id: OLD_WATCH, name: "old-watch", schedule: { kind: "every", ms: 3_600_000 }, stateful: true, prompt: "look", cwd, enabled: true, catchUp: false, createdAt: stamp(Date.now()) } as LoopJob);
	const plain = (over: Partial<LoopJob>): LoopJob => ({ id: "cron-fedcba9876543210fedcba9876543210", name: "tidy", schedule: { kind: "every", ms: 3_600_000 }, stateful: false, sessionId, prompt: "PROMPT-CP remove the old watch", cwd, enabled: true, catchUp: false, createdAt: stamp(Date.now()), ...over }) as LoopJob;
	const oldWatch = () => stores.jobs.load().find((j) => j.name === "old-watch");
	const questions = () => stores.inbox.list().filter((f) => f.ask);
	/** The text of each cron_remove result in the conversation, in order. */
	const removeResults = () => fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((e) => e.type === "message" && e.message.role === "toolResult" && e.message.toolName === "cron_remove").map((e) => JSON.stringify(e.message.content));
	/**
	 * The window's scheduled turn of `job` asks about `cron_remove` old-watch: the real guard of a window
	 * over the conversation's file, as its pi writes the call, with the window's target resolver. Then
	 * the window closes a while ago, and the person says yes. Returns the question.
	 */
	const windowAskedAndYes = async (job: LoopJob) => {
		const cap: RowCap = { kind: "row", id: plainRunId(job.id, stamp(Date.now() - 60_000)), mode: "unattended", ...(job.tools ? { tools: job.tools } : {}) };
		const guard = windowGuard({ current: () => cap, config: () => ({ allowCommands: [], loopsDir: dir }), log: () => undefined, inbox: stores.inbox, now: Date.now, jobOf: () => job, controlTarget: (tool, input) => host!.controlTarget(tool, input, cwd) });
		sm.appendMessage({ role: "assistant", content: [{ type: "toolCall", id: "call-w1", name: "cron_remove", arguments: REMOVE }], api: "openai-completions", provider: "fake", model: "fake-model", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "toolUse", timestamp: Date.now() } as any);
		const verdict = await guard({ toolName: "cron_remove", toolCallId: "call-w1", input: REMOVE }, { cwd, sessionManager: sm });
		assert.match(verdict?.reason ?? "", /^asked a person/);
		sm.appendMessage({ role: "toolResult", toolCallId: "call-w1", toolName: "cron_remove", content: [{ type: "text", text: verdict!.reason }], isError: true, timestamp: Date.now() } as any);
		aged();
		const [question] = stores.inbox.list().filter((f) => f.ask);
		assert.equal((await host!.answers.say(question.id, "yes", PERSON)).said, "Y1");
		return question;
	};
	return { dir, cwd, stores, host, fake, sm, file, sessionId, aged, plain, oldWatch, questions, removeResults, windowAskedAndYes };
}

test("[M5b.9] a held turn's control-plane call files a question in its conversation's lane, with the tool's name and input; it is not refused as a held turn with nobody to ask, and it does not run", { timeout: 60_000 }, async () => {
	const w = await heldWorld([{ match: "PROMPT-CP", tool: "cron_remove", args: REMOVE }]);
	try {
		await w.stores.jobs.add(w.plain({ createdAt: stamp(Date.now() - 3_700_000) }));
		await tickHost(w.host);
		await w.host.drain(30_000);
		const [question, ...more] = w.questions();
		assert.ok(question, "the held turn asked about its call");
		assert.deepEqual(more, []);
		assert.deepEqual([question.lane, question.ask?.lane, question.ask?.call.tool, question.ask?.call.command, question.ask?.call.input_sha256, question.ask?.call.reason], [w.sessionId, w.sessionId, "cron_remove", undefined, inputHash(REMOVE), `changes what pi-loops runs: cron_remove {"ref":"old-watch"} (job ${OLD_WATCH} "old-watch" every 1h)`], "the card shows the job the call would remove");
		const [result] = w.removeResults();
		assert.match(result ?? "", /asked a person: changes what pi-loops runs: cron_remove/);
		assert.doesNotMatch(result ?? "", /nobody to ask/);
		assert.equal(w.oldWatch()?.enabled, true, "the call did not run");
	} finally {
		await w.host.stop();
		w.fake.kill();
	}
});

test("[M5b.9] a yes to a control-plane question a window asked, run in the background as a held turn after the window closed, runs that one call once; the same call again is asked again", { timeout: 60_000 }, async () => {
	const w = await heldWorld([
		{ match: "A person said yes to the call you asked about", tool: "cron_remove", args: REMOVE },
		{ match: "PROMPT-AGAIN", tool: "cron_remove", args: REMOVE },
	]);
	try {
		const job = w.plain({});
		await w.stores.jobs.add(job);
		const question = await w.windowAskedAndYes(job);

		await tickHost(w.host);
		await w.host.drain(30_000);
		assert.equal(w.oldWatch(), undefined, "the granted call ran: the loop is removed");
		assert.equal(w.removeResults().length, 3, "the window's call, the granted call, and the same call again");
		assert.match(w.removeResults()[2], /asked a person: changes what pi-loops runs: cron_remove/, "the same call again is asked about");
		assert.equal(w.stores.inbox.list().find((f) => f.id === question.id)?.answer?.state, "done");
		const [, second, ...more] = w.questions();
		assert.deepEqual(more, []);
		assert.deepEqual([second?.status, second?.ask?.call.tool, second?.ask?.call.input_sha256], ["new", "cron_remove", inputHash(REMOVE)], "a second question, open for the person");
		const [record] = w.stores.jobs.allRuns().filter((r) => r.cause === "answer");
		assert.deepEqual([record?.ok, record?.grant_used], [true, true]);
	} finally {
		await w.host.stop();
		w.fake.kill();
	}
});

test("[M5b.9] the yes binds to the job the person saw: a different job under the same name after the question is asked about again and is not removed", { timeout: 60_000 }, async () => {
	const w = await heldWorld([{ match: "A person said yes to the call you asked about", tool: "cron_remove", args: REMOVE }]);
	try {
		const job = w.plain({});
		await w.stores.jobs.add(job);
		const question = await w.windowAskedAndYes(job);
		// After the question, old-watch is removed and another job takes its name.
		await w.stores.jobs.remove(OLD_WATCH);
		await w.stores.jobs.add({ id: "cron-1111111111111111111111111111aaaa", name: "old-watch", schedule: { kind: "every", ms: 600_000 }, stateful: true, prompt: "something else", cwd: w.cwd, enabled: true, catchUp: false, createdAt: stamp(Date.now()) } as LoopJob);
		await tickHost(w.host);
		await w.host.drain(30_000);
		assert.equal(w.oldWatch()?.id, "cron-1111111111111111111111111111aaaa", "the new job is not removed");
		assert.match(JSON.parse(w.removeResults()[1] ?? "[{}]")[0].text ?? "", /asked a person: changes what pi-loops runs: cron_remove \{"ref":"old-watch"\} \(job cron-1111111111111111111111111111aaaa "old-watch" every 10m\)/, "asked again, about the new job");
		const [, second] = w.questions();
		assert.deepEqual([second?.status, second?.ask?.call.reason], ["new", 'changes what pi-loops runs: cron_remove {"ref":"old-watch"} (job cron-1111111111111111111111111111aaaa "old-watch" every 10m)']);
		const [record] = w.stores.jobs.allRuns().filter((r) => r.cause === "answer");
		assert.equal(record?.grant_used, false, "the grant was not used");
		assert.notEqual(w.stores.inbox.list().find((f) => f.id === question.id)?.answer?.state, "done");
	} finally {
		await w.host.stop();
		w.fake.kill();
	}
});

test("[M5b.9] a yes run in the background for a job that declares its tools is offered the granted pi-loops tool and runs that call once", { timeout: 60_000 }, async () => {
	const w = await heldWorld([{ match: "A person said yes to the call you asked about", tool: "cron_remove", args: REMOVE }]);
	try {
		const job = w.plain({ tools: ["read"] });
		await w.stores.jobs.add(job);
		await w.windowAskedAndYes(job);
		await tickHost(w.host);
		await w.host.drain(30_000);
		assert.equal(w.oldWatch(), undefined, "the granted call ran: the loop is removed");
		const [record] = w.stores.jobs.allRuns().filter((r) => r.cause === "answer");
		assert.deepEqual([record?.ok, record?.grant_used], [true, true]);
	} finally {
		await w.host.stop();
		w.fake.kill();
	}
});

test("[handover] while a newer copy takes over, the old process starts no run: a loop's row, a check row and a rule's result wait with no attempt and no failure, and a run in flight goes on; when the copy did not take over, each runs once", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-hostrt-");
	// Leave room for both waiting runs so only the hand-over can block their start.
	fs.writeFileSync(path.join(dir, "config.toml"), "[queue]\nmax_active_runs = 3\n");
	const fake = fakeRunner();
	const started: string[] = [];
	let finish!: () => void;
	const firstMayEnd = new Promise<void>((r) => { finish = r; });
	// The first loop's run is in flight when the hand-over begins, and ends when this test lets it.
	const runner = Object.assign(async (req: Parameters<typeof fake>[0]) => {
		started.push(req.jobId ?? req.kind);
		if (req.jobId === "cron-first") await firstMayEnd;
		return fake(req);
	}, { calls: fake.calls });
	let handingOver = false;
	const host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "" }), runner, mcpTools: () => [], log: () => undefined, heldWhy: () => (handingOver ? HANDOVER_WHY : undefined) });
	try {
		const loop = (id: string) => ({ id, schedule: { kind: "every" as const, ms: 60_000 }, stateful: true, prompt: "look", cwd: dir, enabled: true, catchUp: true, createdAt: new Date(Date.now() - 120_000).toISOString() });
		await addJob(host.stores, loop("cron-first"));
		await tickHost(host);
		assert.deepEqual(started, ["cron-first"]);
		// The newer copy is started: from here to its end this process starts nothing.
		handingOver = true;
		await addJob(host.stores, loop("cron-second"));
		const { sessionId, file } = writeClosedConversation(dir);
		const project = path.join(dir, "project");
		fs.mkdirSync(project, { recursive: true });
		const rule = await host.stores.rules.add({ condition: "a build fails", action: "say so", cwd: project });
		new RequestStore(dir).append(resultRow(sessionId, "t-handover", dir));
		const check = checkRow(project, [rule.id], { pid: process.pid, instance: "test", version: "0" }, Date.now());
		host.stores.requests.appendIfAbsent(check);
		host.ring(sessionId);
		// Twice: a decision that the first tick kept must not outlive the hand-over.
		await tickHost(host);
		await tickHost(host);
		assert.deepEqual(started, ["cron-first"], "no run starts");
		assert.equal(host.runs.held(), HANDOVER_WHY, "the run list says why");
		assert.deepEqual(host.runs.all().map((run) => run.jobId), ["cron-first"], "the run in flight goes on");
		const waiting = [...host.stores.requests.list(loopLane("cron-second")!), ...host.stores.requests.list(check.lane)];
		assert.deepEqual(waiting.map((row) => [row.source, row.run, row.attempts, row.last_error]), [["cron:cron-second", undefined, 0, undefined], [check.source, undefined, 0, undefined]], "the loop's row and the check row stay queued: not claimed, not failed, no attempt counted");
		assert.equal(inConversation(file, "t-handover"), false, "the rule's result is not written into the closed conversation");
		assert.equal(new LeaseStore(dir).read(sessionId)?.epoch, 1, "and no lease was taken for it");
		// The copy ended without taking over: this process keeps running, and runs what waited.
		handingOver = false;
		finish();
		await tickHost(host);
		await host.drain(5000);
		assert.equal(await until(() => inConversation(file, "t-handover"), 5000), true, "the next tick delivers the result, though no file changed");
		assert.deepEqual([...started].sort(), ["cron-first", "cron-second", "trigger"], "the loop and the check run once each");
		assert.deepEqual(["cron-first", "cron-second"].map((id) => host.stores.jobs.listRuns(id).map((run) => [run.ok, run.aborted])), [[[true, undefined]], [[true, undefined]]], "and the run that was in flight ended as it would have");
	} finally {
		finish();
		await host.stop();
	}
});

test("[upgrade-hold] while the upgrade's pause holds, no caller starts anything: the requests watcher, a ring and every rider leave a rule's result and a check row waiting; resumed, both go", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-hostrt-");
	const runner = fakeRunner();
	const host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "" }), runner, mcpTools: () => [], log: () => undefined });
	try {
		const { sessionId, file } = writeClosedConversation(dir);
		const project = path.join(dir, "project");
		fs.mkdirSync(project, { recursive: true });
		const rule = await host.stores.rules.add({ condition: "a build fails", action: "say so", cwd: project });
		holdUpgrade(dir);
		host.start();
		await new Promise((r) => setTimeout(r, 100));
		// Each append rings the watcher; the ring and the riders are the other callers.
		new RequestStore(dir).append(resultRow(sessionId, "t-paused", dir));
		host.stores.requests.appendIfAbsent(checkRow(project, [rule.id], { pid: process.pid, instance: "test", version: "0" }, Date.now()));
		host.ring(sessionId);
		await new Promise((r) => setTimeout(r, 1000));
		await tickHost(host);
		await host.drain(5000);
		assert.equal(inConversation(file, "t-paused"), false, "the rule's result is not written into the closed conversation");
		assert.equal(runner.calls.length, 0, "the check row is not run");
		assert.equal(host.runs.held(), PAUSED_WHY, "the run list of pi-loops in the background is held: it refuses every claim");
		assert.equal(new LeaseStore(dir).read(sessionId)?.epoch, 1, "and no lease was taken for the conversation");
		assert.deepEqual(resumeUpgrade(dir, Date.now(), () => false), { resumed: true, held: true });
		assert.equal(host.runs.held(), undefined);
		await tickHost(host);
		await host.drain(5000);
		assert.equal(await until(() => inConversation(file, "t-paused"), 5000), true, "resumed: the next tick delivers the result; the end of the pause is a change to the quiet mark");
		assert.equal(runner.calls.length, 1, "and the check runs once");
	} finally {
		await host.stop();
	}
});

test("[host-log-redact] every line the background's runtime logs is redacted at the door, whichever part of it says it", async () => {
	const dir = tmp("pi-loops-host-log-");
	const logs: string[] = [];
	const stores = openStores(dir, () => {});
	const host = createHostRuntime({ dir, stores, config: () => loadConfig(dir), session: () => ({ cwd: "" }), runner: fakeRunner(), mcpTools: () => [], log: (m) => void logs.push(m) });
	try {
		const secret = `sk-ant-api03-${"a".repeat(40)}`;
		stores.rules.onPersistenceError?.(`could not write the audit: token ${secret}`);
		assert.equal(logs.length, 1);
		assert.ok(!logs[0].includes(secret), logs[0]);
	} finally {
		await host.stop();
	}
});

test("[hook-diagnostic-notice] a broken rule in the user's hooks.toml is said once to every window and once in the log, however many runs load it", async () => {
	const dir = tmp("pi-loops-hostrt-");
	const proj = path.join(dir, "proj");
	fs.mkdirSync(proj);
	fs.writeFileSync(path.join(dir, "hooks.toml"), `[[hook]]\nevent = "run_strat"\ncommand = "true"\n`);
	const logs: string[] = [];
	const host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "", model: "default/model" }), runner: fakeRunner(), mcpTools: () => [], log: (line) => void logs.push(line) });
	try {
		await addJob(host.stores, dueJob("cron-one", "one", proj));
		await addJob(host.stores, dueJob("cron-two", "two", proj));
		await tickHost(host);
		await host.drain(10_000);
		assert.equal(host.stores.jobs.allRuns().length, 2, "both loops ran and loaded the hooks");
		const said = 'hooks: hooks user: hook #1 has unknown event "run_strat"';
		assert.deepEqual(host.notices().filter((n) => n.text.startsWith("hooks:")).map((n) => [n.text, n.cwd]), [[said, undefined]]);
		assert.equal(logs.filter((line) => line === said).length, 1);
	} finally {
		await host.stop();
	}
});

test("[config-reread-notice] the background's minute re-read tells the windows a new config.toml or mcp.toml error, not only its log (host.ts has no harness: its source is what is pinned)", () => {
	const source = fs.readFileSync(path.join(process.cwd(), "src", "host.ts"), "utf8");
	assert.ok(source.includes("config = loadConfig(dir);\n\tlogConfigErrors((text) => host.notice(text));"), "the re-read passes the notice");
	assert.ok(/function logConfigErrors\(say\?: \(text: string\) => void\): void \{[^}]*\}[^}]*say\?\.\(`config: \$\{e\}`\);/.test(source), "logConfigErrors says each new error through it");
	assert.ok(source.includes("const saidMcpDiagnostics = new Set(mcpLoaded.diagnostics);"), "what the first read found is not said again");
	assert.ok(/logConfigErrors\(\);\n/.test(source), "the first read logs only: a window shows what was there at its own start");
	assert.ok(/if \(saidMcpDiagnostics\.has\(d\)\) continue;\n\t\tsaidMcpDiagnostics\.add\(d\);\n\t\thost\.notice\(`mcp: \$\{d\}`\);/.test(source), "an mcp.toml re-read notices only what is new");
});

test("[hook-diagnostic-scope] a broken project hooks.toml is said to each project that has one; a broken user hooks.toml is said once, to every window", async () => {
	const dir = tmp("pi-loops-hostrt-");
	const a = path.join(dir, "a");
	const b = path.join(dir, "b");
	for (const p of [a, b]) {
		fs.mkdirSync(path.join(p, ".pi"), { recursive: true });
		fs.writeFileSync(path.join(p, ".pi", "hooks.toml"), `[[hook]]\nevent = "run_strat"\ncommand = "true"\n`);
	}
	fs.writeFileSync(path.join(dir, "hooks.toml"), `allow_project_hooks = true\n[[hook]]\nevent = "turn_strat"\ncommand = "true"\n`);
	const logs: string[] = [];
	const host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "", model: "default/model" }), runner: fakeRunner(), mcpTools: () => [], log: (line) => void logs.push(line), isProjectTrusted: () => true });
	try {
		await addJob(host.stores, dueJob("cron-a", "a", a));
		await addJob(host.stores, dueJob("cron-b", "b", b));
		await tickHost(host);
		await host.drain(10_000);
		assert.equal(host.stores.jobs.allRuns().length, 2);
		const project = 'hooks: hooks project: hook #1 has unknown event "run_strat"';
		const user = 'hooks: hooks user: hook #1 has unknown event "turn_strat"';
		const hookNotices = host.notices().filter((n) => n.text.startsWith("hooks:")).map((n) => [n.text, n.cwd]);
		assert.deepEqual(hookNotices.filter(([text]) => text === project).map(([, cwd]) => cwd).sort(), [a, b].sort(), "each project hears about its own file");
		assert.deepEqual(hookNotices.filter(([text]) => text === user), [[user, undefined]], "the user's file is every project's: one notice, no project");
		assert.equal(logs.filter((line) => line === project).length, 2, "logged once per project");
		assert.equal(logs.filter((line) => line === user).length, 1);
	} finally {
		await host.stop();
	}
});
