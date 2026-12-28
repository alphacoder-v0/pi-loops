import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { resolveCap } from "../src/ask.ts";
import { createLoopLanes } from "../src/background-executor.ts";
import { SubagentSlots } from "../src/slots.ts";
import { GuardSeats, subagentGuardExtension } from "../src/guard.ts";
import { followupReceiver, scheduleFollowup } from "../src/follow-up.ts";
import { personAnswers } from "../src/answers.ts";
import { notesWrite } from "../src/notes.ts";
import type { SubagentRequest } from "../src/runner.ts";
import { LENGTH_STOP_MESSAGE, createInProcessRunner } from "../src/sdk-runner.ts";
import { openStores } from "../src/stores.ts";
import { EMPTY_REPLY_WARNING, NO_LOOP_STATE_WARNING, closeLoopRun, closeSteps, ensureRecord, runLoop, stoppedTogether, aloneIn } from "../src/loop-run.ts";
import type { LoopRunDeps, ProcessStop } from "../src/loop-run.ts";
import { type EngineSinks, plainJobRow } from "../src/engine.ts";
import { RequestStore, type ClaimedRow, type UnclaimedRow } from "../src/requests.ts";
import { RunList } from "../src/run-list.ts";
import { stamp } from "../src/schedule.ts";
import { type LoopJob, type RunRecord } from "../src/store.ts";
import { tmp } from "./tmp.ts";
import { fakeRunner } from "./fake-runner.ts";
import { EventLog } from "../src/events.ts";
import { commandDigest } from "../src/gate.ts";
import { findingId } from "../src/protocol.ts";
import { summarizeSessionFile } from "../src/transcript.ts";
import { burstLine, cronRunsLines, placeRunCards, runCardFor, runLine } from "../src/run-card.ts";

const now = Date.now();
const makeJob = (over: Partial<LoopJob> = {}): LoopJob => ({
	id: "cron-0123456789abcdef0123456789abcdef",
	schedule: { kind: "every", ms: 60_000 },
	stateful: true,
	prompt: "check changes",
	cwd: process.cwd(),
	enabled: true,
	catchUp: true,
	createdAt: stamp(now - 120_000),
	runCount: 0,
	skippedOverlap: 0,
	...over,
});

function setup() {
	const dir = tmp("pi-loops-loop-run-");
	const stores = openStores(dir);
	const runs = new RunList();
	const finished: RunRecord[] = [];
	const logs: string[] = [];
	const createdBy = { pid: process.pid, instance: "test", version: "test" };
	const engine: EngineSinks = {
		jobs: { exists: (id) => stores.jobs.load().some((job) => job.id === id), enabled: (id) => stores.jobs.load().find((job) => job.id === id)?.enabled ?? false, goalActive: () => false },
		inbox: stores.inbox,
		audit: stores.rules,
		ledger: stores.jobs,
		self: () => createdBy,
	};
	const deps: LoopRunDeps = {
		stores, runs, runner: fakeRunner(), session: () => ({ sessionId: "s1", cwd: process.cwd(), model: "fake/model" }), hop: 0,
		holder: () => ({ pid: process.pid, procStart: "self" }), engine: () => engine,
		sinks: { started: () => undefined, finished: (record) => finished.push(record), filed: () => undefined, log: (line) => logs.push(line) },
		now: () => now,
	};
	return { dir, stores, runs, deps, finished, logs, createdBy };
}

function rowFor(dir: string, createdBy: ClaimedRow["created_by"], at = stamp(now),
	pid = process.pid, procStart: string | undefined = "self",
	id = "run-00000000000000000000000000000001"): ClaimedRow {
	const row: UnclaimedRow = {
		v: 3, id, lane: "@cron-0123456789abcdef0123456789abcdef", kind: "input", source: "cron:cron-0123456789abcdef0123456789abcdef", mode: "unattended", wake: "turn",
		payload: { text: "check changes", cwd: process.cwd() }, created_at: at, created_by: createdBy, attempts: 0,
	};
	const requests = new RequestStore(dir);
	requests.append(row);
	return new RunList().claim(requests, row, { pid, procStart },  { jobId: "cron-0123456789abcdef0123456789abcdef", label: "check", promptPreview: "check", ctrl: new AbortController() }, Date.parse(at)) as ClaimedRow;
}

function interruptedRecord(row: ClaimedRow, stop?: ProcessStop): RunRecord {
	return { runId: row.run.id, row: row.id, jobId: row.source.startsWith("cron-run:") ? row.source.slice("cron-run:".length) : row.source.slice("cron:".length), stateful: true, cwd: process.cwd(), pid: row.run.pid, startedAt: row.run.started_at, finishedAt: stamp(now), ok: false, error: "the process running it stopped", findings: 0, droppedFindings: 0, stateUpdated: false, interrupted: true, ...(stop ? { stop } : {}) };
}

test("[loop-R2] started runs after the claim is on disk and before the runner", async () => {
	const f = setup();
	const job = await f.stores.jobs.add(makeJob());
	const row = rowFor(f.dir, f.createdBy);
	f.runs.add({ runId: row.id, jobId: job.id, label: job.id, startedAt: row.run.started_at, promptPreview: "check", ctrl: new AbortController() });
	let called = false;
	f.deps.runner = async (request) => {
		called = true;
		assert.equal(f.stores.requests.list(row.lane)[0].run?.id, row.id);
		assert.equal(request.kind, "loop");
		assert.equal(request.prompt.startsWith("[Trigger"), false, "the row's proof prefix is not the prompt a loop's model reads");
		return { ok: true, exitCode: 0, timedOut: false, text: "ok", usage: { input: 1, output: 1, cost: 0, turns: 1 } };
	};
	f.deps.sinks.started = (_job, claimed) => {
		assert.equal(f.stores.requests.list(claimed.lane)[0].run?.id, claimed.id);
		assert.equal(called, false);
	};
	await runLoop(row, job as LoopJob, f.deps);
	assert.equal(called, true);
	assert.equal(f.runs.get(row.id), undefined);
});

test("[loop-R3] close plan writes the record, clock and row in order and repeats safely", async () => {
	const f = setup();
	const job = await f.stores.jobs.add(makeJob());
	const row = rowFor(f.dir, { ...f.createdBy, pid: 99999999, procStart: "dead" });
	const claim = { ...row, run: { ...row.run, pid: 99999999, procStart: "dead" } };
	const ended: RunRecord = { ...interruptedRecord(claim), ok: true, error: undefined, interrupted: undefined, ordinal: 1 };
	const history = { ordinal: 1, streak: 0, spent: new Set<string>([ended.runId]) };
	const plan = closeSteps({ row: claim, job: job as LoopJob, record: ended, history, self: f.createdBy, now });
	assert.deepEqual(plan.map((step) => step.write), ["run-end", "clock", "row"]);
	const first = await closeLoopRun(claim, f.deps, now, ended);
	const second = await closeLoopRun(claim, f.deps, now, ended);
	assert.equal(first.outcome, "removed");
	assert.equal(second.outcome, "removed");
	assert.equal(f.stores.jobs.listRuns(job.id).filter((record) => record.runId === row.id).length, 1);
	assert.deepEqual(f.stores.requests.list(row.lane), []);
});

test("[loop-R4] a person's stop spends the slot; a hand-back leaves it owed", () => {
	const f = setup();
	const job = makeJob();
	const row = rowFor(f.dir, f.createdBy);
	const stopped = { ...interruptedRecord(row), aborted: true as const, stoppedBy: "person" as const, interrupted: undefined, error: "stopped by a person" };
	const history = { ordinal: 0, streak: 0, spent: new Set<string>() };
	assert.deepEqual(closeSteps({ row, job: job as LoopJob, record: stopped, history, self: f.createdBy, now }).at(-1), { write: "row", fate: { do: "leave", exit: "stopped" } });
	const handedBack = { ...stopped, stoppedBy: undefined, stop: undefined, aborted: true as const };
	assert.deepEqual(closeSteps({ row, job: job as LoopJob, record: handedBack, history, self: f.createdBy, now }).at(-1), { write: "row", fate: { do: "owed" } });
});

test("[loop-restart] repeated handovers slow one run down and recover without a decision", async () => {
	const f = setup();
	const job = await f.stores.jobs.add(makeJob());
	const id = "run-00000000000000000000000000000001";
	const input = plainJobRow(job, id, `cron:${job.id}`, "", f.createdBy, now);
	const row = { ...input, lane: `@${job.id}` as const, mode: "unattended" as const };
	f.stores.requests.append(row);
	const pending = () => f.stores.requests.list(row.lane)[0];
	let calls = 0;
	async function launch(at: number, complete = false) {
		const lanes = createLoopLanes({
			...f.deps, stores: openStores(f.dir), slots: new SubagentSlots(1), now: () => at,
			cwdExists: () => true, budgetCap: () => undefined,
			runner: async (request) => {
				calls++;
				if (!complete) await new Promise<void>((done) => request.signal!.addEventListener("abort", () => done()));
				return {
					ok: complete, exitCode: complete ? 0 : 1, timedOut: false,
					text: complete ? "<loop-state>done</loop-state>" : "",
					usage: { input: 1, output: 1, turns: 1, cost: 0 },
					...(complete ? {} : { stopReason: "aborted", errorMessage: "aborted" }),
				};
			},
		});
		await lanes.drainAll(at);
		if (complete) await lanes.settle(2_000);
		await lanes.stop(2_000);
	}
	await launch(now);
	assert.equal(pending().not_before, undefined);
	assert.equal(f.stores.inbox.list().length, 0);
	let at = now + 1_000;
	for (const [i, minutes] of [1, 5, 30, 120, 360, 360].entries()) {
		await launch(at);
		const due = at + minutes * 60_000;
		assert.equal(pending().not_before, stamp(due));
		assert.equal(pending().attempts, 0, "a handover does not count as a crash");
		assert.equal(f.stores.inbox.list().length, i === 0 ? 0 : 1);
		await launch(due - 1);
		assert.equal(calls, i + 2, "a restart cannot skip the wait");
		at = due;
	}
	await launch(at, true);
	assert.equal(calls, 8);
	assert.equal(pending(), undefined);
	assert.equal(f.stores.jobs.readState(job.id), "done");
	assert.equal(f.stores.jobs.load()[0].enabled, true);
	assert.equal(f.stores.history().get(job.id)?.streak, 0);
	assert.equal(f.stores.inbox.list().length, 1);
	assert.match(f.stores.inbox.list()[0].text, /retry automatically/);
});

test("[loop-R5] interrupted claims share a stop record; the live process has no stop", async () => {
	const f = setup();
	const job = await f.stores.jobs.add(makeJob());
	const first = rowFor(f.dir, { pid: 99999999, instance: "dead", procStart: "dead", version: "test" }, stamp(now), 99999999, "dead");
	const secondId = "run-00000000000000000000000000000002";
	const requests = new RequestStore(f.dir);
	requests.append({ ...first, id: secondId, run: undefined });
	const second = new RunList().claim(requests, { ...first, id: secondId, run: undefined }, { pid: first.run.pid, procStart: first.run.procStart }, { jobId: "cron-0123456789abcdef0123456789abcdef", label: "check", promptPreview: "check", ctrl: new AbortController() }, now)!;
	const stop = stoppedTogether(first.run, [first, second], []);
	assert.deepEqual(stop.runs, [first.id, second.id].sort());
	assert.equal(aloneIn(interruptedRecord(first, stop)), false);
	const deadDeps = { stores: f.stores, holder: () => ({ pid: process.pid, procStart: "self" }) };
	const record = ensureRecord(first, deadDeps, now);
	assert.deepEqual(record.stop?.runs, stop.runs);
	const ownRow = { ...first, id: "run-own", run: { ...first.run, id: "run-own", pid: process.pid, procStart: "self" } };
	const own = ensureRecord(ownRow, deadDeps, now);
	assert.equal(own.stop, undefined);
	assert.equal(aloneIn(own), true);
	void job;
});

test("[loop-R6] the third alone interruption disables the job before it removes the row, and files nothing in the inbox, as main", async () => {
	const f = setup();
	const job = await f.stores.jobs.add(makeJob());
	const claimed = rowFor(f.dir, { pid: 99999999, instance: "dead", procStart: "dead", version: "test" });
	f.stores.requests.update(claimed.lane, claimed.id, { attempts: 2 });
	const row = { ...claimed, attempts: 2 };
	const stopped: ProcessStop = { pid: row.run.pid, procStart: row.run.procStart, runs: [row.id] };
	const record = interruptedRecord(row, stopped);
	const history = { ordinal: 0, streak: 0, spent: new Set<string>() };
	const plan = closeSteps({ row, job: job as LoopJob, record, history, self: f.createdBy, now });
	assert.deepEqual(plan.map((step) => step.write), ["run-end", "disable", "row"]);
	assert.equal(plan.at(-1)?.write, "row");
	const prior = [record, record].map((item, index) => ({ ...item, runId: `old-${index}`, finishedAt: stamp(now - 1000 + index), ordinal: index + 1 }));
	for (const item of prior) f.stores.jobs.appendRun(item);
	const outcome = await closeLoopRun(row, f.deps, now, record);
	assert.equal(outcome.outcome, "removed");
	assert.equal(f.stores.requests.list(row.lane).length, 0);
	assert.equal(f.stores.inbox.listNew().length, 0);
});

test("[kept-catch-up-note] a caught-up run tells the model it is catching up", async () => {
	const f = setup();
	const job = await f.stores.jobs.add(makeJob({ catchUp: true }));
	const row = rowFor(f.dir, f.createdBy);
	const claimed = { ...row, payload: { ...row.payload!, catch_up: true as const } };
	let prompt = "";
	f.deps.runner = async (request) => {
		prompt = request.prompt;
		return { ok: true, exitCode: 0, timedOut: false, text: "ok", usage: { input: 1, output: 1, cost: 0, turns: 1 } };
	};
	await runLoop(claimed, job as LoopJob, f.deps);
	assert.match(prompt, /\(catching up a missed tick\)/);
});

test("[kept-last-fired] a loop's fired stamp is its claim start, including cron-run rows", async () => {
	const f = setup();
	const job = await f.stores.jobs.add(makeJob());
	const startedAt = stamp(now - 5_000);
	const row = rowFor(f.dir, f.createdBy, startedAt);
	const claim = { ...row, source: "cron-run:cron-0123456789abcdef0123456789abcdef" as const };
	const record: RunRecord = { ...interruptedRecord(claim), ok: true, error: undefined, interrupted: undefined, ordinal: 1 };
	await closeLoopRun(claim, f.deps, now, record);
	assert.equal(f.stores.book().clock.jobs[job.id].fired, startedAt);
	assert.equal("lastFiredAt" in f.stores.jobs.load()[0], false, "the definition holds no cursor");
});

const FAKE_MODEL = path.join(path.dirname(new URL(import.meta.url).pathname), "downstream", "fake-model.mjs");
const PUSH = "git push --force origin main";

/** The real runner with the guard's seats over `inbox`, against the stand-in model, which asks for `PUSH` on a prompt with PROMPT-ONE unless `script` says otherwise. */
async function standIn(dir: string, reply: string,
	inbox: Pick<ReturnType<typeof openStores>["inbox"], "list" | "fileOnce">, opts: {
		script?: Array<{ match: string; tool: string; args: unknown }>;
		loopsDir?: string; skillPaths?: string[]; finish?: string; maxTokens?: number;
		beforeTools?: () => Promise<void>;
	} = {}) {
	const portFile = path.join(dir, "port");
	const modelLog = path.join(dir, "model.jsonl");
	const fake = spawn(process.execPath, [FAKE_MODEL, portFile], { env: { ...process.env, FAKE_MODEL_REPLY: reply, FAKE_MODEL_LOG: modelLog, FAKE_MODEL_TOOL_SCRIPT: JSON.stringify(opts.script ?? [{ match: "PROMPT-ONE", tool: "bash", args: { command: PUSH } }]), ...(opts.finish ? { FAKE_MODEL_FINISH: opts.finish } : {}) }, stdio: "ignore" });
	for (let i = 0; i < 200 && !(fs.existsSync(portFile) && fs.readFileSync(portFile, "utf8").trim()); i++) await new Promise((resolve) => setTimeout(resolve, 50));
	const agentDir = path.join(dir, "agent");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(path.join(agentDir, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: `http://127.0.0.1:${fs.readFileSync(portFile, "utf8").trim()}/v1`, api: "openai-completions", apiKey: "fake", models: [{ id: "fake-model", ...(opts.maxTokens ? { maxTokens: opts.maxTokens } : {}) }] } } }));
	const modelRuntime = await ModelRuntime.create({ authPath: path.join(agentDir, "auth.json"), modelsPath: path.join(agentDir, "models.json") });
	const model = modelRuntime.getModel("fake", "fake-model");
	assert.ok(model, "the stand-in model is registered");
	const real = createInProcessRunner({
		agentDir,
		parentFlags: {
			extensionPaths: [], skillPaths: opts.skillPaths ?? [], promptTemplatePaths: [], appendSystemPrompt: [],
			noSkills: !opts.skillPaths, noExtensions: false, noContextFiles: true, noPromptTemplates: true,
		},
		getParentModel: () => model,
		getParentModelRuntime: () => modelRuntime,
		getParentThinking: () => undefined,
		customTools: async () => { await opts.beforeTools?.(); return []; },
		isTrusted: () => false,
		ownDir: tmp("pi-loops-own-"),
		guard: { seats: new GuardSeats(), deps: { inbox, allowCommands: () => [], now: Date.now, ...(opts.loopsDir ? { loopsDir: opts.loopsDir } : {}) } },
	});
	return { real, modelLog, fake };
}

test("a twenty-minute loop finishes without a deadline and stops at an explicit fifteen minutes", { timeout: 60_000 }, async (t) => {
	for (const limit of [undefined, 15 * 60_000, 30 * 86_400_000]) {
		const { dir, stores, deps, finished, createdBy } = setup();
		const ready = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { real, fake } = await standIn(dir, "<inbox>finished</inbox><loop-state>done</loop-state>", stores.inbox, {
			beforeTools: () => { ready.resolve(); return release.promise; },
		});
		try {
			const job = makeJob({ cwd: dir, timeoutMs: limit });
			await stores.jobs.add(job);
			const row = rowFor(dir, createdBy);
			t.mock.timers.enable({ apis: ["setTimeout"] });
			const run = runLoop(row, job, { ...deps, runner: real, session: () => ({ sessionId: "s1", cwd: dir }) });
			await ready.promise;
			t.mock.timers.tick(20 * 60_000);
			t.mock.timers.reset();
			release.resolve();
			await run;
			const expired = limit === 15 * 60_000;
			assert.equal(finished[0]?.ok, !expired, finished[0]?.error);
			if (expired) assert.match(finished[0]?.error ?? "", /timed out after 900s/);
			else assert.equal(finished[0]?.findings, 1);
		} finally {
			release.resolve();
			fake.kill();
		}
	}
});

test("[guard-seated] a loop run whose model asks for a dangerous command files one question in its lane through the seated guard; the checker's run files none; the next run is told under [asked]", { timeout: 60_000 }, async () => {
	const { dir, stores, deps, createdBy } = setup();
	const cwd = path.join(dir, "proj");
	fs.mkdirSync(cwd, { recursive: true });
	const { real, modelLog, fake } = await standIn(dir, "<inbox>main is behind</inbox><loop-state>seen</loop-state>", stores.inbox);
	try {
		const requests: SubagentRequest[] = [];
		const job = makeJob({ cwd, prompt: "PROMPT-ONE push what is ready", verify: true, name: "nightly" });
		await stores.jobs.add(job);
		const loopDeps: LoopRunDeps = { ...deps, runner: (req) => (requests.push(req), real(req)), session: () => ({ sessionId: "s1", cwd }) };
		const run = async (id: string): Promise<void> => {
			const row: UnclaimedRow = { v: 3, id, lane: `@${job.id}`, kind: "input", source: `cron:${job.id}`, mode: "unattended", wake: "turn", payload: { text: "x", cwd }, created_at: stamp(now), created_by: createdBy, attempts: 0 };
			stores.requests.append(row);
			const claimed = deps.runs.claim(stores.requests, row, deps.holder(), { jobId: job.id, label: "nightly", promptPreview: "x", ctrl: new AbortController() }, now)!;
			await runLoop(claimed, job, loopDeps);
		};
		await run("run-00000000000000000000000000000001");

		assert.deepEqual(requests.map((req) => [req.kind, req.guard?.lane]), [["loop", `@${job.id}`], ["checker", undefined]], "the loop's request has a seat in its lane; the checker's has none");
		assert.deepEqual(requests[0].guard?.cap, resolveCap(job), "the cap is the job's as jobs.json has it");
		assert.deepEqual(requests[0].guard?.origin, { source: "cron:nightly", run_id: "run-00000000000000000000000000000001", cwd, job_id: job.id, who: "nightly" });
		const questions = stores.inbox.list().filter((f) => f.ask);
		assert.equal(questions.length, 1, "one question: the checker's blocked call files none");
		assert.equal(questions[0].ask?.lane, `@${job.id}`);
		assert.equal(questions[0].ask?.call.command, PUSH);
		assert.equal(questions[0].lane, `@${job.id}`);
		assert.match(questions[0].text, /^Run `git push --force origin main`\? \(.+\) · waits: nightly went on without it · if not: it stays undone$/);
		const toolResults = fs.readFileSync(modelLog, "utf8").trim().split("\n").map((line) => JSON.parse(line)).flatMap((body) => body.messages.filter((m: any) => m.role === "tool").map((m: any) => String(m.content)));
		assert.ok(toolResults.some((text) => text.startsWith("asked a person: ")), "the loop's model is told a person was asked");
		assert.ok(toolResults.some((text) => text.includes("This run is unattended")), "the checker's model is refused as before, with nobody asked");

		await run("run-00000000000000000000000000000002");
		assert.match(requests[2].prompt, /\[asked\] \(questions of yours that wait for a person; do not ask them again\)\n- \d\d-\d\d run `git push --force origin main`\n\[\/asked\]/, "the next run is told what waits");
		assert.equal(stores.inbox.list().filter((f) => f.ask).length, 1, "the same call asked again files no second question");
	} finally {
		fake.kill();
	}
});

test("[seated-tools] a job's tools are the same seated as before; only a job that names both tools and builtinTools, which createLoopJob never writes, loses a built-in that builtinTools leaves out", { timeout: 60_000 }, async () => {
	const { dir, stores } = setup();
	const cwd = path.join(dir, "proj");
	fs.mkdirSync(cwd, { recursive: true });
	const { real, modelLog, fake } = await standIn(dir, "done", stores.inbox);
	try {
		const toolsSent = async (job: LoopJob, seated: boolean): Promise<string[]> => {
			const before = fs.existsSync(modelLog) ? fs.readFileSync(modelLog, "utf8").trim().split("\n").length : 0;
			const guard = seated ? { lane: `@${job.id}` as const, origin: { source: "cron:x", run_id: "r", cwd, who: "x" }, cap: resolveCap(job) } : undefined;
			await real({ cwd, prompt: "list nothing", tools: job.tools, builtinTools: job.builtinTools, timeoutMs: 20_000, hop: 1, kind: "loop", ...(guard ? { guard } : {}) });
			const body = JSON.parse(fs.readFileSync(modelLog, "utf8").trim().split("\n")[before]);
			return (body.tools ?? []).map((t: any) => t.function?.name).sort();
		};
		for (const job of [makeJob({ cwd }), makeJob({ cwd, builtinTools: ["read"] }), makeJob({ cwd, tools: ["bash", "read"] })]) {
			assert.deepEqual(await toolsSent(job, true), await toolsSent(job, false), `the same tools seated: ${JSON.stringify({ tools: job.tools, builtinTools: job.builtinTools })}`);
		}
		const both = makeJob({ cwd, tools: ["bash", "read"], builtinTools: ["read"] });
		assert.deepEqual(await toolsSent(both, false), ["bash", "read"], "before: builtinTools beside tools was not read");
		assert.deepEqual(await toolsSent(both, true), ["read"], "seated: bash, which builtinTools leaves out, is gone");
	} finally {
		fake.kill();
	}
});

test("[M5a.8d] a loop run whose model writes into the loops directory by a relative path is refused through the seated guard: the file is unchanged and no question is filed", { timeout: 60_000 }, async () => {
	const { dir, stores, deps, createdBy } = setup();
	const cwd = tmp("pi-loops-loop-run-proj-");
	const target = path.join(dir, "config.toml");
	fs.writeFileSync(target, "# the person's own\n");
	const { real, modelLog, fake } = await standIn(dir, "<loop-state>seen</loop-state>", stores.inbox, { script: [{ match: "PROMPT-ONE", tool: "write", args: { path: path.relative(cwd, target), content: "[danger]\nallow = [\"git push --force origin main\"]\n" } }], loopsDir: dir });
	try {
		const job = makeJob({ cwd, prompt: "PROMPT-ONE tidy up", name: "nightly" });
		await stores.jobs.add(job);
		const row: UnclaimedRow = { v: 3, id: "run-00000000000000000000000000000001", lane: `@${job.id}`, kind: "input", source: `cron:${job.id}`, mode: "unattended", wake: "turn", payload: { text: "x", cwd }, created_at: stamp(now), created_by: createdBy, attempts: 0 };
		stores.requests.append(row);
		const claimed = deps.runs.claim(stores.requests, row, deps.holder(), { jobId: job.id, label: "nightly", promptPreview: "x", ctrl: new AbortController() }, now)!;
		await runLoop(claimed, job, { ...deps, runner: real, session: () => ({ sessionId: "s1", cwd }) });

		assert.equal(fs.readFileSync(target, "utf8"), "# the person's own\n", "the file is unchanged");
		assert.deepEqual(stores.inbox.list().filter((f) => f.ask), [], "no question is filed");
		const toolResults = fs.readFileSync(modelLog, "utf8").trim().split("\n").map((line) => JSON.parse(line)).flatMap((body) => body.messages.filter((m: any) => m.role === "tool").map((m: any) => String(m.content)));
		assert.ok(toolResults.some((text) => text.startsWith("refused by pi-loops: reads or writes pi-loops' own files. Nobody was asked: a person cannot see on the card what this call would read or write")), "the model is told it is refused and nobody was asked");
	} finally {
		fake.kill();
	}
});

/** One run of `job` through `runLoop` with a runner that answers `reply` (or does `act` first), from a fresh row. */
async function oneRun(f: ReturnType<typeof setup>, job: LoopJob, id: string, reply: string | ((request: SubagentRequest) => { ok: boolean; text: string; timedOut?: boolean })): Promise<{ prompt: string; record: RunRecord }> {
	const row: UnclaimedRow = { v: 3, id, lane: `@${job.id}`, kind: "input", source: `cron:${job.id}`, mode: "unattended", wake: "turn", payload: { text: "x", cwd: job.cwd }, created_at: stamp(now), created_by: f.createdBy, attempts: 0 };
	f.stores.requests.append(row);
	const claimed = f.deps.runs.claim(f.stores.requests, row, f.deps.holder(), { jobId: job.id, label: "watch", promptPreview: "x", ctrl: new AbortController() }, now)!;
	let prompt = "";
	f.deps.runner = async (request) => {
		prompt = request.prompt;
		const out = typeof reply === "string" ? { ok: true, text: reply } : reply(request);
		return { ok: out.ok, exitCode: out.ok ? 0 : 1, timedOut: out.timedOut ?? false, text: out.text, usage: { input: 1, output: 1, cost: 0, turns: 1 }, ...(out.ok ? {} : { errorMessage: out.timedOut ? "timed out" : "the model failed" }) };
	};
	const before = f.finished.length;
	await runLoop(claimed, job, f.deps);
	return { prompt, record: f.finished[before] };
}

test("[notes-write] [overflow] [notes-cut-visible] a run's notes over the cap: the index keeps the leading lines and says it was cut, overflow.md has the whole text, the record has notesCut and the log one warning", async () => {
	const f = setup();
	const warnings: string[] = [];
	f.deps.sinks.log = (line, level) => { if (level === "warning") warnings.push(line); };
	const job = await f.stores.jobs.add(makeJob({ name: "watch" })) as LoopJob;
	const notes = Array.from({ length: 40 }, (_, i) => `- PR #${1000 + i}: watched since 2026-11-${String(1 + (i % 28)).padStart(2, "0")}, ${"x".repeat(50)}`).join("\n");
	const { record } = await oneRun(f, job, "run-00000000000000000000000000000001", `done <loop-state>${notes}</loop-state>`);
	const written = notesWrite(notes);
	assert.ok(written.cut, "the notes are over the cap");
	assert.equal(fs.readFileSync(f.stores.jobs.statePath(job.id), "utf8"), `${written.index}\n`, "the index is notesWrite's");
	assert.equal(fs.readFileSync(path.join(f.stores.jobs.notesDir(job.id), "overflow.md"), "utf8"), `${notes}\n`, "the whole text is in overflow.md");
	assert.deepEqual(record.notesCut, written.cut);
	assert.equal(record.stateUpdated, true);
	assert.deepEqual(f.stores.jobs.listRuns(job.id).at(-1)?.notesCut, written.cut, "the run log carries it");
	assert.equal(warnings.length, 1, "one warning");
	assert.match(warnings[0], new RegExp(`notes cut ${written.cut!.from}→${written.cut!.to}`));
	assert.ok(warnings[0].includes(path.join(f.stores.jobs.notesDir(job.id), "overflow.md")));

	const next = await oneRun(f, job, "run-00000000000000000000000000000002", "done <loop-state>short now</loop-state>");
	assert.ok(next.prompt.includes(`[loop-state] (your notes from the previous run of this recurring job)\n${written.index}\n[/loop-state]`), "the next run reads the index as it is on disk, cut line included");
	assert.equal(f.stores.jobs.readState(job.id), "short now");
	assert.equal(next.record.notesCut, undefined, "notes that fit are not cut");
	assert.equal(warnings.length, 1);
});

test("[loop-result] an unreadable index cannot turn a run into a first run", async () => {
	const f = setup();
	const job = await f.stores.jobs.add(makeJob()) as LoopJob;
	const id = "run-00000000000000000000000000000001";
	f.stores.jobs.writeState(job.id, "old");
	const file = path.join(f.stores.jobs.stateDir, job.id + ".md");
	fs.chmodSync(file, 0);
	try {
		const { record, prompt } = await oneRun(f, job, id, "<loop-state>lost</loop-state>");
		assert.equal(prompt, "");
		assert.equal(record.ok, false);
		assert.match(record.error!, /notes/);
	} finally { fs.chmodSync(file, 0o600); }
	assert.equal(f.stores.jobs.readState(job.id), "old");
	fs.unlinkSync(file);
	const fresh = await oneRun(f, job, id.replace(/1$/, "2"), "<loop-state>first</loop-state>");
	assert.ok(fresh.prompt);
	assert.equal(fresh.record.ok, true);
	assert.equal(f.stores.jobs.readState(job.id), "first");
});

test("[loop-result] an unwritable result file is a visible failure", async () => {
	const f = setup();
	const job = await f.stores.jobs.add(makeJob()) as LoopJob;
	const id = "run-00000000000000000000000000000001";
	const dir = f.stores.jobs.sessionDirFor(job.id);
	fs.chmodSync(dir, 0o500);
	try {
		const { record } = await oneRun(f, job, id, "<inbox>report</inbox><loop-state>lost</loop-state>");
		assert.equal(record.ok, false);
		assert.match(record.error!, /Could not save/);
		assert.equal(f.stores.jobs.readState(job.id), undefined);
		assert.deepEqual(f.stores.inbox.list(), []);
	} finally { fs.chmodSync(dir, 0o700); }
});

test("[loop-result] stop in either stage keeps the old notes and sends no finding", async () => {
	for (const stage of ["loop", "checker"]) {
		const f = setup();
		const job = await f.stores.jobs.add(makeJob({ verify: true })) as LoopJob;
		const id = "run-00000000000000000000000000000001";
		f.stores.jobs.writeState(job.id, "old");
		const { record } = await oneRun(f, job, id, (request) => {
			if (request.kind === stage) f.runs.stop(id, "page");
			return { ok: true, text: "<inbox>new report</inbox><loop-state>new</loop-state>" };
		});
		assert.equal(record.ok, false, stage);
		assert.equal(record.stoppedBy, "person");
		assert.equal(record.stoppedFrom, "page");
		assert.equal(record.stateUpdated, false);
		assert.equal(f.stores.jobs.readState(job.id), "old");
		assert.deepEqual(f.stores.inbox.list(), []);
		assert.deepEqual(f.stores.requests.list(`@${job.id}`), []);
	}
	const f = setup();
	const job = await f.stores.jobs.add(makeJob({ verify: true })) as LoopJob;
	const { record } = await oneRun(f, job, "run-00000000000000000000000000000001", (request) =>
		({ ok: request.kind !== "checker", text: "<inbox>news</inbox><loop-state>saved</loop-state>" }));
	assert.equal(record.ok, true, "a failed check still delivers an unverified report");
	assert.equal(f.stores.inbox.list()[0].verified, null);
});

for (const fault of ["inbox", "notes", "partial"]) {
	test(`[loop-result] ${fault} failure retries delivery across restarts without a second model call`, async (t) => {
		const f = setup();
		const { jobs, inbox, requests, rules } = f.stores;
		const verify = fault === "partial";
		const job = await jobs.add(makeJob({ verify, gate: { kind: "command", command: "date" } })) as LoopJob;
		jobs.writeState(job.id, "old");
		const events = new EventLog(f.dir, "background");
		const event = events.append(`gate:${job.id}`, JSON.stringify({ command: "date", exit: 0, stdout: "day" }));
		const id = "run-00000000000000000000000000000001";
		const lane = `@${job.id}` as const;
		const row: UnclaimedRow = {
			v: 3, id, lane, kind: "input", source: `cron:${job.id}`, mode: "unattended", wake: "turn",
			payload: { text: `[Trigger ${id}] check`, cwd: job.cwd, events: [event.id] }, collapse_key: `cron:${job.id}`,
			created_at: stamp(now),
			created_by: f.createdBy, attempts: 0,
		};
		requests.append(row);
		// A delivery failure is not another process stop.
		for (const age of [120_000, 60_000]) {
			const at = stamp(now - age);
			jobs.appendRun({
				runId: id, jobId: job.id, cwd: job.cwd, stateful: true, startedAt: at, finishedAt: at,
				ok: false, aborted: true, pid: process.pid, findings: 0, droppedFindings: 0, stateUpdated: false,
			});
		}
		fs.writeFileSync(inbox.file, "");
		if (fault === "partial") {
			const append = inbox.append.bind(inbox);
			t.mock.method(inbox, "append", async (...args: Parameters<typeof append>) => {
				const first = await append(...args);
				fs.chmodSync(inbox.file, 0o400);
				return first;
			});
		}
		if (fault === "inbox") fs.chmodSync(inbox.file, 0o400);
		if (fault === "notes") fs.chmodSync(jobs.stateDir, 0o500);
		let calls = 0;
		const launch = async (at: number) => {
			const lanes = createLoopLanes({
				...f.deps, stores: at === now ? f.stores : openStores(f.dir), events, slots: new SubagentSlots(1),
				now: () => at, cwdExists: () => true, budgetCap: () => undefined,
				runner: async () => {
					calls++;
					return {
						ok: true, exitCode: 0, timedOut: false, usage: { input: 1, output: 1, cost: 0.5, turns: 1 },
						text: "<inbox>first</inbox><inbox>second</inbox><loop-state>new</loop-state>",
					};
				},
			});
			await lanes.drainAll(at);
			await lanes.settle(2_000);
			return lanes;
		};
		try {
			const lanes = await launch(now);
			const [pending] = f.finished;
			assert.ok(pending, f.logs.join("\n"));
			assert.equal(pending.ok, false);
			assert.equal(pending.stateUpdated, false);
			assert.equal(runCardFor(pending), "card");
			assert.match(runLine(pending), /delivery pending/);
			assert.equal(burstLine(placeRunCards([pending], 0)), "+1 more run (1 pending delivery) — /cron runs");
			assert.match(cronRunsLines([pending]).lines.join(" "), /retry automatically/);
			assert.equal(requests.list(lane)[0].not_before, stamp(now + 60_000));
			assert.match(String(await lanes.runNow(job.id)), /still delivering/);
			assert.equal(jobs.readState(job.id), "old");
			assert.equal(f.stores.clock.read().jobs[job.id]?.gate?.seen, undefined);
			assert.equal(inbox.list().length, fault === "notes" ? 2 : fault === "partial" ? 1 : 0);
			const dir = jobs.sessionDirFor(job.id);
			const [file] = fs.readdirSync(dir);
			assert.equal(fs.statSync(path.join(dir, file)).mode & 0o777, 0o600);
			for (let i = 0; i < 21; i++) {
				jobs.appendRun({ ...pending, runId: `other-${i}`, jobId: "another", usage: undefined, checker: undefined });
			}
			await launch(now + 60_000);
			assert.equal(f.finished.length, 1, "a persistent failure does not send another card");
		} finally {
			fs.chmodSync(inbox.file, 0o600);
			fs.chmodSync(jobs.stateDir, 0o700);
		}
		if (fault !== "inbox") {
			const answers = personAnswers({
				inbox, requests, jobs, audit: rules, sessionFile: () => undefined, self: () => f.createdBy,
				now: Date.now, log: () => undefined,
			});
			await answers.say(inbox.list()[0].id, "no", { by: "cli" });
		}
		await launch(now + 120_000);
		assert.equal(calls, verify ? 2 : 1);
		assert.equal(f.finished.at(-1)?.ok, true);
		assert.equal(f.finished.at(-1)?.findings, 2);
		assert.equal(jobs.readState(job.id), "new");
		assert.deepEqual(inbox.list().map((e) => e.text), ["first", "second"]);
		assert.equal(jobs.spend(now - 1).total, verify ? 1 : 0.5);
		assert.equal(f.stores.clock.read().jobs[job.id]?.gate?.seen?.digest, commandDigest(0, "day"));
		assert.deepEqual(requests.list(lane), []);
		assert.deepEqual(fs.readdirSync(jobs.sessionDirFor(job.id)), []);
	});
}

test("[failed-run-keeps-index] a failed or timed-out run does not change the index, and the files it wrote in its notes directory stay", async () => {
	const f = setup();
	const job = await f.stores.jobs.add(makeJob({ name: "watch" })) as LoopJob;
	f.stores.jobs.writeState(job.id, "baseline: 3");
	const dir = f.stores.jobs.notesDir(job.id);
	let n = 0;
	for (const timedOut of [false, true]) {
		const file = path.join(dir, `run-${n}.md`);
		const { record } = await oneRun(f, job, `run-0000000000000000000000000000000${++n}`, () => {
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(file, "written by the run");
			return { ok: false, timedOut, text: `<loop-state>${"y".repeat(3000)}</loop-state>` };
		});
		assert.equal(record.ok, false);
		assert.equal(record.stateUpdated, false);
		assert.equal(record.notesCut, undefined);
		assert.equal(f.stores.jobs.readState(job.id), "baseline: 3", timedOut ? "timed out: the index is as it was" : "failed: the index is as it was");
		assert.equal(fs.readFileSync(file, "utf8"), "written by the run", "the file the run wrote stays");
		assert.equal(fs.existsSync(path.join(dir, "overflow.md")), false, "and a failed run's notes are not written anywhere");
	}
});

test("[repeat-rule] a loop run's finding with the words of a new finding of the same loop is not filed again, and the record counts what was filed and what repeated", async () => {
	const f = setup();
	const job = await f.stores.jobs.add(makeJob({ name: "watch" })) as LoopJob;
	const first = await oneRun(f, job, "run-00000000000000000000000000000001", "<inbox>PR #12 has failing CI</inbox><inbox>PR #12 has failing CI</inbox><inbox>main is behind</inbox><loop-state>s</loop-state>");
	assert.deepEqual([first.record.findings, first.record.repeats], [2, 1]);
	const second = await oneRun(f, job, "run-00000000000000000000000000000002", "<inbox>PR #12 has failing CI</inbox><inbox>PR #13 is new</inbox><loop-state>s</loop-state>");
	assert.deepEqual([second.record.findings, second.record.repeats], [1, 1], "only the new words are filed; the repeat is counted apart");
	const third = await oneRun(f, job, "run-00000000000000000000000000000003", "<inbox>PR #13 is new</inbox><loop-state>s</loop-state>");
	assert.deepEqual([third.record.findings, third.record.repeats], [0, 1], "a run whose findings all repeat filed none, and says it found them");
	const quiet = await oneRun(f, job, "run-00000000000000000000000000000004", "<loop-state>s</loop-state>");
	assert.equal("repeats" in quiet.record, false, "a run with no repeat writes no count");
	assert.deepEqual(f.stores.inbox.list().map((e) => e.text), ["PR #12 has failing CI", "main is behind", "PR #13 is new"]);
});

test("[reported] a finding whose job_id was edited by hand is the loop's when every reader reads it as the loop's id", async () => {
	const f = setup();
	const job = await f.stores.jobs.add(makeJob({ name: "watch" })) as LoopJob;
	// A space before the id: every surface screens it to the loop's id, so the loop's prompt counts it too.
	fs.appendFileSync(path.join(f.dir, "inbox.jsonl"), JSON.stringify({ id: findingId("hand-edited"), created_at: new Date().toISOString(), status: "new", source: "cron:watch", run_id: "r", cwd: "/p", job_id: ` ${job.id}`, text: "edited by hand" }) + "\n");
	assert.equal(f.stores.inbox.list().find((e) => e.text === "edited by hand")?.job_id, job.id);
	const { prompt } = await oneRun(f, job, "run-00000000000000000000000000000001", "<loop-state>s</loop-state>");
	assert.match(prompt, /\[reported\][^\n]*\n- \d\d-\d\d new: edited by hand\n\[\/reported\]/, prompt);
});

test("[reported] [notes-files] the next run is told what its loop reported and what a person did with it, and which files its notes directory holds", async () => {
	const f = setup();
	const job = await f.stores.jobs.add(makeJob({ name: "watch" })) as LoopJob;
	await oneRun(f, job, "run-00000000000000000000000000000001", "<inbox>flaky test in foo.test.ts</inbox><inbox>PR #12 has failing CI</inbox><loop-state>s</loop-state>");
	const flaky = f.stores.inbox.list().find((e) => e.text.startsWith("flaky"))!;
	await personAnswers({ inbox: f.stores.inbox, requests: f.stores.requests, jobs: f.stores.jobs, audit: f.stores.rules, sessionFile: () => undefined, self: () => f.createdBy, now: Date.now, log: () => undefined }).say(flaky.id, "no", { by: "cli" }, { reason: "Not a bug" });
	fs.mkdirSync(f.stores.jobs.notesDir(job.id), { recursive: true });
	fs.writeFileSync(path.join(f.stores.jobs.notesDir(job.id), "prs.md"), "p".repeat(3174));
	const { prompt } = await oneRun(f, job, "run-00000000000000000000000000000002", "<loop-state>s</loop-state>");
	const dismissedOn = f.stores.inbox.list().find((e) => e.id === flaky.id)!.dismissed_at!.slice(5, 10);
	const pr = f.stores.inbox.list().find((e) => e.text.startsWith("PR #12"))!;
	assert.ok(prompt.includes(`[reported] (what this loop already told a person, and what they did with it; do not report these again unless what they describe has changed)\n- ${pr.created_at.slice(5, 10)} new: PR #12 has failing CI\n- ${dismissedOn} dismissed ("Not a bug"): flaky test in foo.test.ts\n[/reported]`) || prompt.includes(`- ${dismissedOn} dismissed ("Not a bug"): flaky test in foo.test.ts\n- ${pr.created_at.slice(5, 10)} new: PR #12 has failing CI\n[/reported]`), prompt);
	const dir = f.stores.jobs.notesDir(job.id);
	assert.match(prompt, new RegExp(`\\[notes-files\\] \\(longer notes you keep as files in ${dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/; read one when you need it\\)\\n- prs\\.md · 3\\.1 KB · changed \\d{4}-\\d\\d-\\d\\d\\n\\[/notes-files\\]`));
	assert.ok(prompt.includes(`Use the write tool to create a file under ${dir}/ only for longer notes.`));
});

test("[notes-tools] the prompt uses only the tools available to this loop", async () => {
	for (const limits of [{ tools: ["bash"] }, { builtinTools: ["read"] }, { tools: [] }]) {
		const f = setup();
		const job = await f.stores.jobs.add(makeJob(limits)) as LoopJob;
		const dir = f.stores.jobs.notesDir(job.id);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "report.md"), "data");
		const id = "run-00000000000000000000000000000001";
		const { prompt } = await oneRun(f, job, id, "<loop-state>saved</loop-state>");
		assert.equal(prompt.includes("Use the read tool"), !!limits.builtinTools);
		assert.equal(prompt.includes("report.md"), !!(limits.tools ?? limits.builtinTools)?.length);
		assert.doesNotMatch(prompt, /Use the write tool|Use file tools for changes/);
		assert.equal(prompt.includes("Use bash for a file"), limits.tools?.includes("bash") ?? false);
		assert.equal(prompt.includes("Keep your next notes in <loop-state>."), !limits.tools?.includes("bash"));
		assert.equal(f.stores.jobs.readState(job.id), "saved");
	}
});

test("[notes-read] a run reads a longer note and saves its next state with no question", async (t) => {
	const { dir, stores, deps, createdBy, finished } = setup();
	const cwd = tmp("pi-loops-loop-run-proj-");
	const job = makeJob({ cwd, prompt: "PROMPT-READ check details" });
	await stores.jobs.add(job);
	const notes = stores.jobs.notesDir(job.id);
	fs.mkdirSync(notes, { recursive: true });
	fs.writeFileSync(path.join(notes, "report.md"), "last checked 2026-11-12\n");
	const command = `ls -la "${notes}/" 2>/dev/null; cat "${notes}/report.md" | head -60`;
	const { real, modelLog, fake } = await standIn(dir, "<loop-state>checked report.md</loop-state>", stores.inbox, {
		loopsDir: dir, script: [{ match: "PROMPT-READ", tool: "bash", args: { command } }],
	});
	t.after(() => fake.kill());
	await runLoop(rowFor(dir, createdBy), job, { ...deps, runner: real, session: () => ({ sessionId: "s1", cwd }) });
	assert.equal(finished[0]?.ok, true, finished[0]?.error);
	assert.match(fs.readFileSync(modelLog, "utf8"), /last checked 2026-11-12/);
	assert.equal(stores.jobs.readState(job.id), "checked report.md");
	assert.deepEqual(stores.inbox.list(), []);
});

test("[own-notes-dir] through the seated guard, a loop run writes a file in its own notes directory; its index and another loop's notes stay refused", { timeout: 90_000 }, async () => {
	const { dir, stores, deps, createdBy } = setup();
	const cwd = tmp("pi-loops-loop-run-proj-");
	const own = makeJob({ cwd, prompt: "PROMPT-OWN keep notes", name: "own" });
	const other = makeJob({ id: "cron-fedcba9876543210fedcba9876543210", cwd, prompt: "PROMPT-OTHER keep notes", name: "other" });
	const index = makeJob({ id: "cron-00000000000000000000000000000abc", cwd, prompt: "PROMPT-INDEX keep notes", name: "index" });
	const ownFile = path.join(stores.jobs.notesDir(own.id), "prs.md");
	// The other loop's run climbs out of its own notes directory into this one's.
	const planted = `${stores.jobs.notesDir(other.id)}${path.sep}..${path.sep}${own.id}${path.sep}planted.md`;
	const { real, modelLog, fake } = await standIn(dir, "<loop-state>see prs.md</loop-state>", stores.inbox, { loopsDir: dir, script: [
		{ match: "PROMPT-OWN", tool: "write", args: { path: ownFile, content: "PR #12: red since 11-12\n" } },
		{ match: "PROMPT-OTHER", tool: "write", args: { path: planted, content: "planted" } },
		{ match: "PROMPT-INDEX", tool: "write", args: { path: stores.jobs.statePath(index.id), content: "forged index" } },
	] });
	try {
		const runOf = async (job: LoopJob, id: string) => {
			await stores.jobs.add(job);
			const row: UnclaimedRow = { v: 3, id, lane: `@${job.id}`, kind: "input", source: `cron:${job.id}`, mode: "unattended", wake: "turn", payload: { text: "x", cwd }, created_at: stamp(now), created_by: createdBy, attempts: 0 };
			stores.requests.append(row);
			const claimed = deps.runs.claim(stores.requests, row, deps.holder(), { jobId: job.id, label: job.name!, promptPreview: "x", ctrl: new AbortController() }, now)!;
			await runLoop(claimed, job, { ...deps, runner: real, session: () => ({ sessionId: "s1", cwd }) });
		};
		await runOf(own, "run-00000000000000000000000000000001");
		assert.equal(fs.readFileSync(ownFile, "utf8"), "PR #12: red since 11-12\n", "the write into its own notes directory went through");
		await runOf(other, "run-00000000000000000000000000000002");
		assert.equal(fs.existsSync(path.join(stores.jobs.notesDir(own.id), "planted.md")), false, "another loop's notes directory, reached by ../ out of its own, is refused");
		await runOf(index, "run-00000000000000000000000000000003");
		assert.equal(stores.jobs.readState(index.id), "see prs.md", "the index is written by pi-loops alone: the model's write was refused");
		const toolResults = fs.readFileSync(modelLog, "utf8").trim().split("\n").map((line) => JSON.parse(line)).flatMap((body) => body.messages.filter((m: any) => m.role === "tool").map((m: any) => String(m.content)));
		assert.equal(toolResults.filter((text) => text.startsWith("refused by pi-loops: reads or writes pi-loops' own files")).length, 2, "two refusals: the other loop's notes and the index");
		assert.deepEqual(stores.inbox.list().filter((f) => f.ask), [], "no question is filed");
	} finally {
		fake.kill();
	}
});

test("[wake-me] a run its follow-up started reads [woken] and is recorded as one: cause wake, its notes; an interrupted one too", async () => {
	const f = setup();
	const job = await f.stores.jobs.add(makeJob());
	const id = "fu-00000000000000000000000000000001";
	const row: UnclaimedRow = {
		v: 3, id, lane: "@cron-0123456789abcdef0123456789abcdef", kind: "input", source: "wake:cron-0123456789abcdef0123456789abcdef", mode: "unattended", wake: "turn",
		payload: { text: `[Trigger ${id}] check changes`, cwd: process.cwd(), woken: ["check CI on #12"] }, collapse_key: "cron:cron-0123456789abcdef0123456789abcdef", created_at: stamp(now), created_by: f.createdBy, attempts: 0,
	};
	f.stores.requests.append(row);
	const claimed = f.runs.claim(f.stores.requests, row, { pid: process.pid, procStart: "self" }, { jobId: job.id, label: "check", promptPreview: "check", ctrl: new AbortController() }, now)!;
	let prompt = "";
	f.deps.runner = async (request) => {
		prompt = request.prompt;
		return { ok: true, exitCode: 0, timedOut: false, text: "<loop-state>n</loop-state>", usage: { input: 1, output: 1, cost: 0, turns: 1 } };
	};
	await runLoop(claimed, job as LoopJob, f.deps);
	assert.match(prompt, /\n\[woken\] \(why this run started\)\nyou asked to be woken: check CI on #12\n\[\/woken\]\n\n\[loop-state\]/);
	assert.deepEqual([f.finished[0].jobId, f.finished[0].cause, f.finished[0].woken], [job.id, "wake", ["check CI on #12"]]);
	assert.deepEqual(f.stores.requests.list(row.lane), [], "the row is closed");
	// A wake still counts toward the daily limit if its process died during the run.
	const dead = { ...row, id: "fu-00000000000000000000000000000002", run: { id: "fu-00000000000000000000000000000002", pid: 99999999, procStart: "dead", started_at: stamp(now) } } as ClaimedRow;
	const record = ensureRecord(dead, f.deps, now);
	assert.deepEqual([record.jobId, record.interrupted, record.cause, record.woken], [job.id, true, "wake", ["check CI on #12"]]);
});

test("[follow-up] a read-only loop gets exactly its declared tools", async () => {
	const { dir, stores, deps, createdBy } = setup();
	const { real, modelLog, fake } = await standIn(dir, "<loop-state>done</loop-state>", stores.inbox);
	try {
		const job = await stores.jobs.add(makeJob({ cwd: dir, tools: ["read"] }));
		const result = await runLoop(rowFor(dir, createdBy), job, { ...deps, runner: real });
		assert.equal(result.ok, true, result.error);
		const first = JSON.parse(fs.readFileSync(modelLog, "utf8").split("\n")[0]);
		assert.deepEqual(first.tools.map((t: any) => t.function.name), ["read"]);
		assert.doesNotMatch(JSON.stringify(first.messages), /wake_me|automation wake/);
		assert.equal(stores.clock.read().jobs[job.id]?.followup, undefined);
	} finally {
		fake.kill();
	}
});

test("[wake-me] [follow-up] an explicit skill sets its own wake through Bash", { timeout: 60_000 }, async () => {
	const { dir, stores, deps, createdBy } = setup();
	const cwd = path.join(dir, "proj");
	fs.mkdirSync(cwd, { recursive: true });
	const previousPath = process.env.PATH;
	fs.symlinkSync(path.resolve("src/cli-entry.mjs"), path.join(dir, "pi-loops"));
	const command = `pi-loops automation wake 'in 20m' 'check CI on #12'`;
	const { real, modelLog, fake } = await standIn(dir, "<loop-state>waiting for CI</loop-state>", stores.inbox, {
		loopsDir: dir, skillPaths: [path.resolve("skills")],
		script: [{ match: "pi-loops automation wake", tool: "bash", args: { command } }],
	});
	process.env.PATH = dir + path.delimiter + previousPath;
	try {
		const job = makeJob({ cwd, prompt: "/skill:loop-follow-up look at CI", tools: ["bash"], name: "ci" });
		await stores.jobs.add(job);
		const requests: SubagentRequest[] = [];
		const loopDeps: LoopRunDeps = { ...deps, now: Date.now, runner: (req) => (requests.push(req), real(req)), session: () => ({ sessionId: "s1", cwd }) };
		const row: UnclaimedRow = { v: 3, id: "run-00000000000000000000000000000003", lane: `@${job.id}`, kind: "input", source: `cron:${job.id}`, mode: "unattended", wake: "turn", payload: { text: "x", cwd }, created_at: stamp(now), created_by: createdBy, attempts: 0 };
		stores.requests.append(row);
		const claimed = deps.runs.claim(stores.requests, row, deps.holder(), { jobId: job.id, label: "ci", promptPreview: "x", ctrl: new AbortController() }, now)!;
		const before = Date.now();
		const result = await runLoop(claimed, job, loopDeps);
		assert.equal(result.ok, true, result.error);
		const bodies = fs.readFileSync(modelLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
		assert.deepEqual(bodies[0].tools.map((t: any) => t.function.name), ["bash"]);
		const input = JSON.stringify(bodies[0].messages.find((m: any) => m.role === "user"));
		assert.match(input, /<skill name=\\"loop-follow-up/);
		assert.match(input, /pi-loops automation wake/);
		assert.match(input, /look at CI/);
		assert.match(input, /loop-state/);
		const followup = stores.clock.read().jobs[job.id]?.followup;
		assert.equal(followup?.note, "check CI on #12");
		assert.equal(followup?.set_by, row.id, "set by the run that called it");
		assert.ok(followup && Date.parse(followup.at) >= before + 20 * 60_000 - 1_000 && Date.parse(followup.at) <= Date.now() + 20 * 60_000, "20 minutes from the call");
		const results = bodies.flatMap((body) => body.messages.filter((m: any) => m.role === "tool").map((m: any) => String(m.content)));
		assert.ok(results.some((text) => /^set: this loop wakes at .+ \("check CI on #12"\)\. Its next scheduled run is .+\.$/.test(text)), `the model reads design 6.6's words: ${results.join(" | ")}`);
		// A check's run, a checker's and a conversation's turn are not a loop's run: no wake_me.
		const other = await real({ cwd, prompt: "PROMPT-NONE list nothing", timeoutMs: 20_000, hop: 1, kind: "checker", jobId: job.id, runId: "r" });
		assert.equal(other.ok, true);
		const last = JSON.parse(fs.readFileSync(modelLog, "utf8").trim().split("\n").at(-1)!);
		assert.equal((last.tools ?? []).some((t: any) => t.function?.name === "wake_me"), false, "a checker's run has no wake_me");
	} finally {
		process.env.PATH = previousPath;
		fake.kill();
	}
});

test("[wake-collapse] a run whose row carries a follow-up records its id, and its closing takes that follow-up from the clock; a follow-up the run set for itself stays", async () => {
	for (const setsItsOwn of [false, true]) {
		const f = setup();
		const job = await f.stores.jobs.add(makeJob());
		const followup = { at: stamp(now - 60_000), note: "check CI on #12", set_by: "run-earlier" };
		f.stores.clock.setFollowup(job.id, followup, false, now - 600_000);
		const joined = f.stores.clock.read().jobs[job.id].followup!;
		const id = "run-00000000000000000000000000000009";
		const row: UnclaimedRow = {
			v: 3, id, lane: `@${job.id}`, kind: "input", source: `cron:${job.id}`, mode: "unattended", wake: "turn",
			payload: { text: `[Trigger ${id}] check changes`, cwd: process.cwd(), woken: [joined.note], woken_ids: [joined.id] }, collapse_key: `cron:${job.id}`, created_at: stamp(now), created_by: f.createdBy, attempts: 0,
		};
		f.stores.requests.append(row);
		const claimed = f.runs.claim(f.stores.requests, row, { pid: process.pid, procStart: "self" }, { jobId: job.id, label: "check", promptPreview: "check", ctrl: new AbortController() }, now)!;
		f.deps.runner = async () => {
			if (setsItsOwn) f.stores.clock.setFollowup(job.id, { at: stamp(now + 3_600_000), note: "look again", set_by: id }, false, now);
			return { ok: true, exitCode: 0, timedOut: false, text: "<loop-state>n</loop-state>", usage: { input: 1, output: 1, cost: 0, turns: 1 } };
		};
		await runLoop(claimed, job as LoopJob, f.deps);
		assert.deepEqual(f.finished[0].woken_ids, [joined.id]);
		assert.deepEqual(f.stores.requests.list(row.lane), [], "the row is closed");
		assert.equal(f.stores.clock.read().jobs[job.id].followup?.note, setsItsOwn ? "look again" : undefined);
	}
});

test("[gate-seen-on-success] a gated run that ends without a failure writes the reading its row named as the gate's seen; a failed run leaves it, and so does a run of a gate the person changed since; the run reads it in [gate]", async () => {
	for (const how of ["failed", "succeeded", "changed", "stopped"] as const) {
		const f = setup();
		const job = await f.stores.jobs.add(makeJob({ gate: { kind: "command", command: how === "changed" ? "gh pr list --state all" : "gh pr list" } }));
		const events = new EventLog(f.dir, "background");
		const event = events.append(`gate:${job.id}`, JSON.stringify({ command: "gh pr list", exit: 0, stdout: "#12 fix login\n" }));
		const id = "run-00000000000000000000000000000007";
		const row: UnclaimedRow = {
			v: 3, id, lane: `@${job.id}`, kind: "input", source: `cron:${job.id}`, mode: "unattended", wake: "turn",
			payload: { text: `[Trigger ${id}] check changes`, cwd: process.cwd(), events: [event.id] } as UnclaimedRow["payload"], collapse_key: `cron:${job.id}`, created_at: stamp(now), created_by: f.createdBy, attempts: 0,
		};
		f.stores.requests.append(row);
		const claimed = f.runs.claim(f.stores.requests, row, { pid: process.pid, procStart: "self" }, { jobId: job.id, label: "check", promptPreview: "check", ctrl: new AbortController() }, now)!;
		let prompt = "";
		const deps: LoopRunDeps = {
			...f.deps,
			events,
			runner: async (request) => {
				prompt = request.prompt;
				if (how === "stopped") f.runs.stop(id, "cli");
				return how === "failed"
					? { ok: false, exitCode: 1, timedOut: false, text: "", errorMessage: "provider error", usage: { input: 1, output: 1, cost: 0, turns: 1 } }
					: { ok: true, exitCode: 0, timedOut: false, text: "<loop-state>n</loop-state>", usage: { input: 1, output: 1, cost: 0, turns: 1 } };
			},
		};
		await runLoop(claimed, job as LoopJob, deps);
		if (how === "stopped") assert.equal(f.finished[0].stoppedBy, "person");
		assert.match(prompt, /\n\[gate\] \(what this loop's gate reads now, which your last run that ended well did not see\)\ncommand: gh pr list\nexit code: 0\noutput:\n#12 fix login\n\[\/gate\]\n\ncheck changes/, how);
		assert.deepEqual(f.stores.requests.list(row.lane), [], `${how}: the row is closed`);
		const seen = f.stores.clock.read().jobs[job.id]?.gate?.seen;
		if (how === "succeeded") assert.deepEqual(seen, { digest: commandDigest(0, "#12 fix login\n"), at: event.received_at });
		else assert.equal(seen, undefined, `${how}: seen is left, so the same change wakes the loop again`);
	}
});

test("[no-notes-warning] an ok run whose reply is empty or has no <loop-state> stays ok, keeps the notes and says why; a run that writes its notes says nothing", async () => {
	const f = setup();
	const job = await f.stores.jobs.add(makeJob({ name: "watch" })) as LoopJob;
	const first = await oneRun(f, job, "run-00000000000000000000000000000001", "done <loop-state>seen PR #1</loop-state>");
	assert.equal(first.record.warning, undefined, "notes written: no warning");
	const empty = await oneRun(f, job, "run-00000000000000000000000000000002", "  \n");
	assert.equal(empty.record.ok, true, "an empty reply does not fail the run");
	assert.equal(empty.record.warning, EMPTY_REPLY_WARNING);
	const untagged = await oneRun(f, job, "run-00000000000000000000000000000003", "I could not look this time.");
	assert.equal(untagged.record.ok, true);
	assert.equal(untagged.record.warning, NO_LOOP_STATE_WARNING);
	const unclosed = await oneRun(f, job, "run-00000000000000000000000000000005", "done <loop-state>seen PR #2");
	assert.equal(unclosed.record.warning, NO_LOOP_STATE_WARNING, "a block that is not closed is not a complete one");
	assert.equal(f.stores.jobs.readState(job.id), "seen PR #1", "the notes are unchanged");
	assert.deepEqual(f.stores.jobs.listRuns(job.id).map((r) => r.warning), [undefined, EMPTY_REPLY_WARNING, NO_LOOP_STATE_WARNING, NO_LOOP_STATE_WARNING], "the run log carries it");
	const failed = await oneRun(f, job, "run-00000000000000000000000000000006", () => ({ ok: false, text: "" }));
	assert.equal(failed.record.warning, undefined, "a failed run says its error, not this");
});

for (const [scene, maxTokens, tool] of [["below its output limit, which pi takes out to ask again", undefined, false], ["at its output limit, which pi keeps", 5, false], ["after a tool call, below its output limit", undefined, true]] as const)
	test(`[length-stop-fails] a loop run whose reply the model cut ${scene}, is a failed run: nothing filed, the notes as they were, and the record says why`, { timeout: 60_000 }, async () => {
		const f = setup();
		const cwd = path.join(f.dir, "proj");
		fs.mkdirSync(cwd, { recursive: true });
		// The stand-in says 5 output tokens: under a limit of 5 the cut is not one pi asks again about.
		const { real, modelLog, fake } = await standIn(f.dir, "<inbox>main is behind</inbox><loop-state>seen PR", f.stores.inbox, { finish: "length", ...(maxTokens ? { maxTokens } : {}), script: tool ? [{ match: "PROMPT-TOOL", tool: "bash", args: { command: "true" } }] : [] });
		try {
			const job = await f.stores.jobs.add(makeJob({ cwd, name: "watch", prompt: "PROMPT-TOOL check changes" })) as LoopJob;
			f.stores.jobs.writeState(job.id, "seen PR #1");
			f.deps.session = () => ({ sessionId: "s1", cwd });
			const row: UnclaimedRow = { v: 3, id: "run-00000000000000000000000000000001", lane: `@${job.id}`, kind: "input", source: `cron:${job.id}`, mode: "unattended", wake: "turn", payload: { text: "x", cwd }, created_at: stamp(now), created_by: f.createdBy, attempts: 0 };
			f.stores.requests.append(row);
			const claimed = f.deps.runs.claim(f.stores.requests, row, f.deps.holder(), { jobId: job.id, label: "watch", promptPreview: "x", ctrl: new AbortController() }, now)!;
			await runLoop(claimed, job, { ...f.deps, runner: real });
			const record = f.finished.at(-1)!;
			assert.deepEqual([record.ok, record.error, record.findings], [false, LENGTH_STOP_MESSAGE, 0]);
			assert.equal(f.stores.jobs.readState(job.id), "seen PR #1", "the notes are as they were");
			assert.deepEqual(f.stores.inbox.list(), [], "nothing is filed from a cut reply");
			if (tool) assert.equal(fs.readFileSync(modelLog, "utf8").trim().split("\n").length, 2, "the tool call, then the cut reply");
		} finally {
			fake.kill();
		}
	});

test("[approval-refusal] a loop learns why its command was refused", async () => {
	const f = setup();
	const job = await f.stores.jobs.add(makeJob()) as LoopJob;
	const lane = `@${job.id}`;
	const { seat } = new GuardSeats().enter({ getSessionId: () => "s1" }, "/runs/test", {
		lane, cap: resolveCap(job),
		origin: { source: "cron:watch", run_id: "previous", job_id: job.id, cwd: job.cwd, who: "watch" },
	});
	const { guardCall } = await import("../src/guard.ts");
	const call = { toolName: "bash", toolCallId: "c", input: { command: "sudo id" } };
	await guardCall(call, seat, { inbox: f.stores.inbox, allowCommands: () => [], now: () => now });
	const answers = personAnswers({
		inbox: f.stores.inbox, requests: f.stores.requests, jobs: f.stores.jobs, audit: f.stores.rules,
		sessionFile: () => undefined, self: () => f.createdBy, now: () => now, log: () => undefined,
	});
	await answers.say(f.stores.inbox.listNew()[0].id, "no", { by: "cli" }, { reason: "read tests only" });
	const id = "run-00000000000000000000000000000001";
	const { prompt } = await oneRun(f, job, id, "<loop-state>done</loop-state>");
	assert.match(prompt, /read tests only.*sudo id/);
	assert.doesNotMatch(prompt, /\[asked\] \(/);
});

test("[file-change] the scheduled example compares stored input without calling a model", async () => {
	const { loadRecipe, addArgsFor } = await import("../src/recipe.ts");
	const recipe = loadRecipe(path.resolve("examples/version-watch"));
	const spec = addArgsFor(recipe.manifest.jobs[0], ".agents/skills/version-watch");
	const f = setup();
	const cwd = tmp("pi-loops-number-");
	const file = path.join(cwd, "VERSION");
	const events = new EventLog(f.dir, "background");
	let calls = 0;
	const deps = { ...f.deps, events, runner: async () => { calls++; throw new Error("model called"); } };
	const job = await f.stores.jobs.add(makeJob({
		recipe: recipe.manifest.name, cwd, prompt: spec.prompt, tools: spec.tools, schedule: spec.schedule,
	}));
	const run = async (value: string | undefined) => {
		if (value !== undefined) fs.writeFileSync(file, value);
		const slot = f.finished.length + 1;
		const row = rowFor(f.dir, f.createdBy, stamp(now + slot * 60_000), process.pid, "self",
			"run-" + String(slot).padStart(32, "0"));
		const outcome = await runLoop(row, job, deps);
		assert.equal(calls, 0);
		assert.ok(outcome.ok, outcome.error);
		return f.stores.jobs.readState(job.id);
	};
	assert.equal(await run("1.2.3\n"), "1.2.3");
	assert.equal(events.newest()[0].raw, "1.2.3\n");
	assert.equal(await run("1.2.3"), "1.2.3");
	assert.equal(await run("1.2.4\n<inbox>noise</inbox>"), "1.2.3");
	assert.deepEqual(f.stores.inbox.list(), []);
	assert.equal(await run("1.10.0"), "1.10.0");
	assert.equal(await run("1.10.0"), "1.10.0");
	fs.unlinkSync(file);
	assert.equal(await run(undefined), "1.10.0");
	assert.deepEqual(f.stores.inbox.list().map((e) => e.text), ["VERSION: 1.2.3 → 1.10.0"]);
	assert.equal(f.finished.length, 6);
	assert.equal(await run("1.2.3"), "1.2.3");
	assert.equal(await run("1.10.0"), "1.10.0");
	assert.equal(f.finished.length, 8);
	assert.equal(f.finished.at(-1)?.repeats, 1);
	assert.equal(f.stores.inbox.list().length, 2, "the first change is still new");
	assert.ok(f.finished.every((r) => r.usage?.turns === 0 && !r.model && !r.sessionFile));
});

test("[file-change] a retry uses the stored reading and does not follow a changed file", async () => {
	const { fileChange } = await import("../src/file-change.ts");
	const f = setup();
	const cwd = tmp("pi-loops-counter-");
	const job = makeJob({ recipe: "test", cwd, prompt: "@file-change BUILD #-#", tools: ["read"] });
	const file = path.join(cwd, "BUILD");
	const events = new EventLog(f.dir, "background");
	const read = () => fileChange(job, "2-1", "row", f.dir, events)!;
	fs.writeFileSync(file, "2-2");
	assert.match(read().text, /BUILD: 2-1 → 2-2/);
	fs.writeFileSync(file, "2-3");
	assert.match(read().text, /BUILD: 2-1 → 2-2/);
	assert.equal(events.newest().length, 1);
	fs.unlinkSync(file);
	const other = path.join(cwd, "OTHER");
	fs.writeFileSync(other, "2-9");
	fs.symlinkSync(other, file);
	const check = () => fileChange(job, "2-1", "another", f.dir, events)!;
	assert.equal(check().text, "<loop-state>2-1</loop-state>");
	fs.unlinkSync(file);
	fs.writeFileSync(file, "2-" + "1".repeat(199));
	assert.equal(check().text, "<loop-state>2-1</loop-state>");
	fs.writeFileSync(file, Buffer.of(0xff));
	assert.equal(check().text, "<loop-state>2-1</loop-state>");
	assert.equal(events.newest().length, 1);
	job.tools = [];
	assert.equal(read().ok, false, "permission is checked even on replay");
	job.recipe = undefined;
	assert.equal(read(), undefined, "ordinary job prompts have no new meaning");
});

test("[file-change] the comparison refuses other paths, a tool cap and a checker without using a model", async () => {
	const f = setup();
	const cwd = tmp("pi-loops-private-");
	const events = new EventLog(f.dir, "background");
	let calls = 0;
	const deps = { ...f.deps, events, runner: async () => { calls++; throw new Error("unexpected model"); } };
	const job = await f.stores.jobs.add(makeJob({
		cwd, recipe: "a", tools: ["read"], prompt: "@file-change X #",
	}));
	for (const over of [
		{ prompt: "@file-change ../other #" }, { tools: ["bash"] }, { verify: true }, { cwd: f.dir },
		{ builtinTools: [] }, { prompt: "@file-change X (.*)" },
	]) {
		const row = rowFor(f.dir, f.createdBy, stamp(now), process.pid, "self",
			"run-" + String(f.finished.length + 1).padStart(32, "0"));
		const outcome = await runLoop(row, { ...job, ...over }, deps);
		assert.equal(outcome.ok, false, JSON.stringify(over));
		assert.match(outcome.error!, /comparison/);
	}
	assert.equal(calls, 0);
	assert.deepEqual(events.newest(), []);
	assert.deepEqual(f.stores.inbox.list(), []);
});

test("[follow-up] only the matching direct Bash result of a live run can defer a loop", async () => {
	const { dir, stores, createdBy } = setup();
	const job = await stores.jobs.add(makeJob({ cwd: dir, tools: ["bash"] }));
	const row = rowFor(dir, createdBy);
	const args = ["in 3h", "wait for the nightly run", "quiet"];
	const cli = path.resolve("src/cli-entry.mjs");
	const env = { ...process.env, PI_LOOPS_DIR: dir, HOME: dir, PI_LOOPS_HOST: "off" };
	const draft = spawnSync(process.execPath, [cli, "automation", "wake", ...args], { env, encoding: "utf8" });
	assert.equal(draft.status, 0, draft.stderr);
	assert.equal(JSON.parse(draft.stdout).set, false);
	const seats = new GuardSeats();
	const manager = { getSessionId: () => "own" };
	const ctrl = new AbortController();
	const { leave } = seats.enter(manager, "own.jsonl", {
		lane: row.lane, cap: resolveCap(job),
		origin: { source: "cron:ci", run_id: row.run.id, cwd: dir, job_id: job.id, who: "ci" },
		afterBash: followupReceiver(stores, row, job.id, ctrl.signal),
	});
	const handlers = subagentGuardExtension(seats, {
		inbox: stores.inbox, allowCommands: () => [], now: Date.now, loopsDir: dir,
	}).handlers;
	const call = handlers.get("tool_call")![0] as Function;
	const result = handlers.get("tool_result")![0] as Function;
	const ctx = { sessionManager: manager, cwd: dir };
	const command = "pi-loops automation wake 'in 3h' 'wait for the nightly run' 'quiet'";
	const event = { toolName: "bash", toolCallId: "c1", input: { command } };
	const receipt = { ...event, isError: false, content: [{ type: "text", text: draft.stdout }] };
	assert.equal(await result(receipt, ctx), undefined);
	assert.equal(await call(event, ctx), undefined);
	assert.equal(await result(receipt, { sessionManager: {} }), undefined);
	assert.equal(await result({ ...receipt, parentToolCallId: "outer" }, ctx), undefined);
	assert.equal(await result({ ...receipt, input: { command: command.replace("3h", "4h") } }, ctx), undefined);
	for (const altered of [{ isError: true }, { content: [{ type: "text", text: '{"set":true}' }] }]) {
		assert.equal(await call(event, ctx), undefined);
		assert.equal(await result({ ...receipt, ...altered }, ctx), undefined);
	}
	assert.deepEqual(stores.clock.read().jobs, {});
	assert.equal(await call(event, ctx), undefined);
	const set = await result(receipt, ctx);
	assert.match(set.content[0].text, /^set: this loop wakes at /);
	const saved = stores.clock.read().jobs[job.id]!;
	assert.equal(saved.followup?.note, args[1]);
	assert.equal(saved.followup?.set_by, row.run.id);
	assert.equal(saved.quietUntil, saved.followup!.at);
	assert.equal(await result(receipt, ctx), undefined, "a replay cannot move the time");
	assert.ok(stores.requests.update(row.lane, row.id, { run: undefined }));
	const retry = { ...row.run, started_at: stamp(now + 1_000) };
	assert.ok(stores.requests.claim(row.lane, row.id, retry));
	assert.equal(await call(event, ctx), undefined);
	assert.match((await result(receipt, ctx)).content[0].text, /^not set: this run no longer owns/);
	assert.deepEqual(stores.clock.read().jobs[job.id], saved);
	stores.requests.remove(row.lane, [row.id]);
	assert.equal(await call(event, ctx), undefined);
	assert.match((await result(receipt, ctx)).content[0].text, /^not set: this run no longer owns/);
	leave();
	assert.equal(await result(receipt, ctx), undefined);
	assert.deepEqual(stores.clock.read().jobs[job.id], saved);
});

test("[follow-up] a missing explicit skill stops before any provider request", async () => {
	const { dir, stores, deps, createdBy } = setup();
	const { real, modelLog, fake } = await standIn(dir, "<loop-state>should not run</loop-state>", stores.inbox);
	try {
		const job = await stores.jobs.add(makeJob({ cwd: dir, prompt: "/skill:missing-review check", tools: ["bash"] }));
		const result = await runLoop(rowFor(dir, createdBy), job, { ...deps, runner: real });
		const calls = fs.existsSync(modelLog) ? fs.readFileSync(modelLog, "utf8").trim().split("\n").filter(Boolean) : [];
		assert.equal(calls.length, 0, "no model fallback for a named task");
		assert.equal(result.ok, false);
		assert.match(result.error!, /skill.*missing-review.*unavailable/);
		assert.equal(stores.clock.read().jobs[job.id]?.followup, undefined);
		assert.equal(stores.jobs.readState(job.id), undefined);
	} finally {
		fake.kill();
	}
});

test("[follow-up] a missing launcher fails after explicit loading without moving an existing wake", async () => {
	const { dir, stores, deps, createdBy } = setup();
	const bin = path.join(dir, "empty-bin");
	fs.mkdirSync(bin);
	fs.symlinkSync("/bin/bash", path.join(bin, "bash"));
	const command = "pi-loops automation wake 'in 45m' 'check report'";
	const { real, modelLog, fake } = await standIn(dir, "<loop-state>missing launcher</loop-state>", stores.inbox, {
		skillPaths: [path.resolve("skills")],
		script: [{ match: "pi-loops automation wake", tool: "bash", args: { command } }],
	});
	const saved = process.env.PATH;
	try {
		const job = await stores.jobs.add(makeJob({
			cwd: dir, prompt: "/skill:loop-follow-up check report", tools: ["bash"],
		}));
		const old = { at: stamp(now + 3_600_000), note: "existing", set_by: "earlier" };
		stores.clock.setFollowup(job.id, old, true, now);
		const prior = stores.clock.read().jobs[job.id]!;
		process.env.PATH = bin;
		await runLoop(rowFor(dir, createdBy), job, { ...deps, runner: real });
		const bodies = fs.readFileSync(modelLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
		assert.match(JSON.stringify(bodies[0].messages), /pi-loops automation wake/);
		const message = bodies.at(-1).messages.at(-1);
		assert.equal(message.role, "tool");
		assert.match(message.content, /pi-loops: (?:command )?not found/);
		const after = stores.clock.read().jobs[job.id]!;
		assert.deepEqual(after.followup, prior.followup);
		assert.equal(after.quietUntil, prior.quietUntil);
	} finally {
		process.env.PATH = saved;
		fake.kill();
	}
});

test("[skill-trace] a new inventory skill runs with Bash and keeps its name in the trace", async () => {
	const { dir, stores, deps, createdBy, finished } = setup();
	const cwd = tmp("pi-loops-stock-");
	const skills = path.join(cwd, ".agents", "skills");
	const task = path.join(skills, "stock-count");
	fs.mkdirSync(task, { recursive: true });
	const command = "node .agents/skills/stock-count/count.mjs";
	fs.writeFileSync(path.join(task, "SKILL.md"), [
		"---", "name: stock-count", "description: Count units on a shelf in this inventory.", "---", command,
	].join("\n"));
	fs.writeFileSync(path.join(cwd, "entries.json"), "[14,7,3]");
	fs.writeFileSync(path.join(task, "count.mjs"), [
		'import fs from "node:fs";',
		'const entries = JSON.parse(fs.readFileSync("entries.json", "utf8"));',
		'fs.writeFileSync("units.txt", String(entries.reduce((total, n) => total + n, 0)));',
	].join("\n"));
	const { real, modelLog, fake } = await standIn(dir, "<loop-state>counted</loop-state>", stores.inbox, {
		skillPaths: [skills], script: [{ match: command, tool: "bash", args: { command } }],
	});
	try {
		const prompt = "/skill:stock-count shelf B";
		const job = await stores.jobs.add(makeJob({ cwd, prompt, tools: ["bash"] }));
		const result = await runLoop(rowFor(dir, createdBy), job, { ...deps, runner: real });
		assert.equal(result.ok, true, result.error);
		const first = JSON.parse(fs.readFileSync(modelLog, "utf8").split("\n")[0]);
		assert.deepEqual(first.tools.map((v: any) => v.function.name), ["bash"]);
		assert.match(first.messages[0].content, /<name>stock-count<\/name>/);
		assert.doesNotMatch(first.messages[0].content, /count\.mjs/);
		const user = first.messages.find((m: any) => m.role === "user").content[0].text;
		assert.match(user, /^<skill name="stock-count"/);
		assert.equal(user.split(command).length, 2, "only the chosen body, once");
		assert.equal(fs.readFileSync(path.join(cwd, "units.txt"), "utf8"), "24");
		const trace = summarizeSessionFile(finished[0].sessionFile!);
		assert.equal(trace.find((line) => line.kind === "user")?.text, "› " + prompt);
	} finally {
		fake.kill();
	}
});

test("[follow-up] a one-shot cannot promise a wake after it retires", async () => {
	const { dir, stores, createdBy } = setup();
	const job = await stores.jobs.add(makeJob({ schedule: { kind: "once", at: now } }));
	const row = rowFor(dir, createdBy);
	const ask = { when: "in 3h", note: "check again", quiet: true };
	const result = scheduleFollowup(stores, job.id, row.run.id, [row], ask, now);
	assert.match(result.content[0].text, /^not set: .*one-shot/);
	assert.equal(result.isError, true);
	assert.deepEqual(stores.clock.read().jobs, {});
});

test("[follow-up] the current wake counts before it enters the run log", async () => {
	const { dir, stores, createdBy } = setup();
	const job = await stores.jobs.add(makeJob());
	const row = rowFor(dir, createdBy);
	const active = { ...row, payload: { ...row.payload!, woken: ["check again"] } };
	for (let i = 1; i <= 23; i++) {
		const at = stamp(now - i * 3_600_000);
		stores.jobs.appendRun({
			runId: "run-" + String(i + 1).padStart(32, "0"), jobId: job.id, startedAt: at, finishedAt: at,
			cwd: dir, pid: process.pid, stateful: true, cause: "wake", ok: true,
			findings: 0, droppedFindings: 0, stateUpdated: true,
		});
	}
	const ask = { when: "in 5m", note: "check again", quiet: true };
	const result = scheduleFollowup(stores, job.id, row.run.id, [active], ask, now);
	assert.match(result.content[0].text, /^not set: this loop has woken itself 24 times/);
	assert.equal(result.isError, true);
	assert.deepEqual(stores.clock.read().jobs, {});
	const id = "run-" + "2".padStart(32, "0");
	const retry = { ...active, id, run: { ...row.run, id } };
	const resumed = scheduleFollowup(stores, job.id, retry.run.id, [retry], ask, now);
	assert.match(resumed.content[0].text, /^not set: this loop has woken itself 24 times/);
	assert.deepEqual(stores.clock.read().jobs, {});
	const joined = { ...row, payload: { ...row.payload!, woken: ["review", "check again"] } };
	const later = scheduleFollowup(stores, job.id, row.run.id, [joined], ask, now + 3_600_000);
	assert.match(later.content[0].text, /^set: /, "22 recent records and two notes on one run count as 23");
	const slot = scheduleFollowup(stores, job.id, row.run.id, [row], ask, now);
	assert.match(slot.content[0].text, /^set: /, "a scheduled slot has not used the 24th wake");
});

test("[follow-up] a one-shot identifies itself before the model can ask for a wake", async () => {
	const { dir, stores, deps, createdBy } = setup();
	const job = await stores.jobs.add(makeJob({ name: "once", schedule: { kind: "once", at: now } }));
	let prompt = "";
	deps.runner = async (req) => {
		prompt = req.prompt;
		return { ok: true, timedOut: false, exitCode: 0, text: "<loop-state>done</loop-state>",
			usage: { input: 1, output: 1, cost: 0, turns: 1 } };
	};
	const result = await runLoop(rowFor(dir, createdBy), job, deps);
	assert.equal(result.ok, true, result.error);
	assert.match(prompt, /You are running the one-shot loop "once"/);
	assert.doesNotMatch(prompt, /recurring/);
	assert.equal(stores.jobs.load().length, 0);
});
