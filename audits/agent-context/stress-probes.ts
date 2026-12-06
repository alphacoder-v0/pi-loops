import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { collect, createInProcessRunner } from "../src/sdk-runner.ts";
import { openStores } from "../src/stores.ts";
import { buildPeriodicCheckTrigger } from "../src/triggers.ts";
import { runCheck } from "../src/check-run.ts";
import { runLoop } from "../src/loop-run.ts";
import { RunList } from "../src/run-list.ts";
import { stamp } from "../src/schedule.ts";
import type { LoopJob } from "../src/store.ts";
import type { RunnerResult, SubagentRequest, SubagentRunner } from "../src/runner.ts";
import { tmp } from "./tmp.ts";

const LIMIT = /output (token )?limit|token (output )?limit|truncated.{0,30}length/i;
const partial = "<inbox>partial finding</inbox>\n<loop-state>partial notes</loop-state>";
type Reply = { finish: "stop" | "length" | "tool_calls"; text?: string };

async function world(t: TestContext, maxTokens: number, script: Reply[]) {
	const cwd = fs.realpathSync(tmp("pi-loops-probe-"));
	const agentDir = path.join(cwd, "agent");
	fs.mkdirSync(agentDir);
	const requests: { messages: Array<{ role: string; content: unknown }> }[] = [];
	const server = http.createServer(async (req, res) => {
		const body = [];
		for await (const chunk of req) body.push(chunk);
		requests.push(JSON.parse(Buffer.concat(body).toString()));
		const item = script[requests.length - 1];
		if (!item) {
			res.writeHead(400).end();
			return;
		}
		res.writeHead(200, { "content-type": "text/event-stream" });
		const write = (delta: object, finish_reason: string | null) => {
			res.write(`data: ${JSON.stringify({id: "sample", object: "chat.completion.chunk", created: 0, model: "fake-model", choices: [{ index: 0, delta, finish_reason }], ...(finish_reason ? { usage: {prompt_tokens: 10, completion_tokens: 5, total_tokens: 15} } : {}) })}\n\n`);
		};
		if (item.finish === "tool_calls") {
			write({ role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: JSON.stringify({ path: "input.txt" }) } }] }, null);
		} else write({ role: "assistant", content: item.text }, null);
		write({}, item.finish);
		res.end("data: [DONE]\n\n");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => { server.close(); server.closeAllConnections(); });
	const port = (server.address() as {port: number}).port;
	const modelsPath = path.join(agentDir, "models.json");
	fs.writeFileSync(modelsPath, JSON.stringify({ providers: { fake: { baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "fake", models: [{ id: "fake-model", maxTokens }] } } }));
	fs.writeFileSync(path.join(cwd, "input.txt"), "A value to read.");
	const modelRuntime = await ModelRuntime.create({ authPath: path.join(agentDir, "auth.json"), modelsPath });
	const model = modelRuntime.getModel("fake", "fake-model");
	assert.ok(model);
	const stores = openStores(path.join(cwd, "storage"));
	const real = createInProcessRunner({
		agentDir, loopsDir: path.join(cwd, "storage"), ownDir: agentDir,
		parentFlags: {extensionPaths: [], skillPaths: [], promptTemplatePaths: [], appendSystemPrompt: [], noSkills: true, noExtensions: false, noContextFiles: true, noPromptTemplates: true},
		getParentModel: () => model, getParentModelRuntime: () => modelRuntime,
		getParentThinking: () => undefined, customTools: () => [], isTrusted: () => false,
	});
	const request = { cwd, kind: "loop", prompt: "Check the project.", timeoutMs: 10_000, hop: 1 } as const;
	return { cwd, stores, real, request, requests, model };
}

type World = Awaited<ReturnType<typeof world>>;

async function loop(w: World, runner: SubagentRunner, verify = false) {
	const job = await w.stores.jobs.add({ id: "cron-0123456789abcdef0123456789abcdef", createdAt: stamp(), cwd: w.cwd, name: "probe", prompt: w.request.prompt, stateful: true, verify, schedule: { kind: "every", ms: 60_000 }, enabled: true, catchUp: true, runCount: 0, skippedOverlap: 0 } as LoopJob) as LoopJob;
	w.stores.jobs.writeState(job.id, "prior notes");
	const id = "run-00000000000000000000000000000001";
	const now = Date.now();
	const self = () => ({ pid: process.pid, instance: "probe", version: "probe" });
	const holder = () => ({ pid: process.pid, procStart: "self" });
	const row = { v: 3, id, lane: `@${job.id}`, kind: "input", source: `cron:${job.id}`, mode: "unattended", wake: "turn", payload: { text: w.request.prompt, cwd: w.cwd }, created_at: stamp(now), created_by: self(), attempts: 0 } as const;
	const runs = new RunList();
	w.stores.requests.append(row);
	const claim = runs.claim(w.stores.requests, row, holder(), { jobId: job.id, label: "probe", promptPreview: "", ctrl: new AbortController() }, now);
	assert.ok(claim);
	await runLoop(claim, job, {
		stores: w.stores, runs, runner, session: () => ({ sessionId: "s1", cwd: w.cwd }), hop: 0, holder, now: () => now,
		engine: () => ({ jobs: { exists: () => true, enabled: () => true, goalActive: () => false }, inbox: w.stores.inbox, audit: w.stores.rules, ledger: w.stores.jobs, self }),
		sinks: { started() {}, finished() {}, filed() {}, log() {} },
	});
	return { record: w.stores.jobs.listRuns(job.id, 5)[0], notes: w.stores.jobs.readState(job.id), inbox: w.stores.inbox.list() };
}

function failed(result: RunnerResult) {
	assert.equal(result.ok, false);
	assert.equal(result.timedOut, false);
	assert.match(result.errorMessage ?? "", LIMIT);
}

test("kept", async (t) => {
	const w = await world(t, 5, [{finish: "length", text: partial}]);
	const outcome = await loop(w, w.real);
	assert.equal(outcome.record.ok, false);
	assert.equal(outcome.record.interrupted ?? false, false);
	assert.match(outcome.record.error ?? "", LIMIT);
	assert.equal(outcome.notes, "prior notes");
	assert.deepEqual(outcome.inbox, []);
	assert.equal(w.requests.length, 1);
});

test("discarded", async (t) => {
	const w = await world(t, 4096, [{finish: "length", text: partial}]);
	failed(await w.real(w.request));
	assert.equal(w.requests.length, 1);
});

test("discarded after tool", async (t) => {
	const w = await world(t, 4096, [{finish: "tool_calls"}, {finish: "length", text: partial}]);
	failed(await w.real(w.request));
	assert.equal(w.requests.length, 2);
	assert.ok(w.requests[1].messages.some((message) => message.role === "tool"));
});

function history(w: World, count: number) {
	const manager = SessionManager.create(w.cwd, w.cwd);
	manager.appendModelChange("fake", "fake-model");
	for (let i = 0; i < count; i++) {
		manager.appendMessage({role: "user", content: `Earlier question ${i}. ` + "Input. ".repeat(300), timestamp: Date.now()});
		manager.appendMessage({role: "assistant", content: [{type: "text", text: "Earlier answer. ".repeat(300)}], provider: "fake", model: "fake-model", api: "openai-completions", stopReason: "stop", timestamp: Date.now(), usage: {input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}}});
	}
	return { file: manager.getSessionFile()!, sessionId: manager.getSessionId() };
}

test("complete replacement", async (t) => {
	const w = await world(t, 4096, [{finish: "tool_calls"}, {finish: "length", text: partial}, {finish: "stop", text: "Compacted history."}, {finish: "stop", text: "Complete replacement."}]);
	fs.writeFileSync(path.join(w.cwd, "agent", "settings.json"), JSON.stringify({ compaction: { keepRecentTokens: 10 } }));
	fs.writeFileSync(path.join(w.cwd, "input.txt"), "Input for compaction. ".repeat(500));
	const result = await w.real(w.request);
	assert.equal(w.requests.length, 4, JSON.stringify(result));
	assert.equal(result.ok, true, JSON.stringify(result));
	assert.equal(result.text, "Complete replacement.");
	assert.doesNotMatch(result.warning ?? "", LIMIT);
});

test("held", async (t) => {
	for (const maxTokens of [5, 4096]) {
		const w = await world(t, maxTokens, [{finish: "length", text: partial}]);
		const {file, sessionId} = history(w, 1);
		const result = await w.real({...w.request, model: "fake/fake-model", kind: "held", sessionFile: file, sessionId});
		if (maxTokens !== 5) failed(result);
		else {
			assert.equal(result.ok, true, JSON.stringify(result));
			assert.equal(result.text, partial);
			assert.match(result.warning ?? "", LIMIT);
		}
		assert.equal(w.requests.length, 1);
	}
});

test("checker and trigger settlement", async (t) => {
	const checker = await world(t, 5, [{finish: "stop", text: "<inbox>maker finding</inbox><loop-state>complete</loop-state>"}, {finish: "length", text: '<verdict n="1">drop: partial reasoning</verdict>'}]);
	const reviewed = await loop(checker, checker.real, true);
	assert.equal(reviewed.record.ok, true);
	assert.equal(reviewed.record.checker?.ok, false);
	assert.match(reviewed.record.checker?.error ?? "", LIMIT);
	assert.equal(reviewed.inbox.length, 1);
	assert.equal(reviewed.inbox[0].verified, null);
	assert.equal(checker.requests.length, 2);

	const reply: Reply = { finish: "length" };
	const trigger = await world(t, 5, [reply]);
	const rules = trigger.stores.rules;
	const rule = await rules.add({ condition: "When it happens", action: "Report the match", cwd: trigger.cwd });
	reply.text = `matched ${rule.id}. It happened.`;
	const event = buildPeriodicCheckTrigger(trigger.cwd, 1);
	const signal = new AbortController().signal;
	const outcome = await runCheck({
		runner: trigger.real, rules, jobs: trigger.stores.jobs, inbox: trigger.stores.inbox, clock: trigger.stores.clock,
		promote: () => "chat", session: { sessionId: "s", cwd: trigger.cwd }, hop: 0, runTimeoutMs: 10000, log: () => {}, now: Date.now,
	}, { trigger: event, rules: [rule], signal, run: { id: event.traceId, cause: "check" } });
	assert.equal(outcome.ok, false);
	assert.match(outcome.error ?? "", LIMIT);
	assert.equal(rules.load().find((item) => item.id === rule.id)?.enabled, false);
	assert.deepEqual(trigger.stores.inbox.list(), []);
	assert.equal(trigger.requests.length, 1);
});

test("unchanged stops", () => {
	const req: Pick<SubagentRequest, "signal" | "timeoutMs" | "kind"> = { timeoutMs: 5000, kind: "loop" };
	const controller = new AbortController();
	controller.abort();
	const fake = (stopReason: string, errorMessage?: string) => ({
		messages: [{role: "assistant", content: [], stopReason, errorMessage}],
		sessionId: "probe", sessionFile: undefined,
		getSessionStats: () => ({ tokens: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}, cost: 0, assistantMessages: 1 }),
		agent: {state: {}},
	});
	const timeout = collect(fake("aborted"), req, true);
	assert.deepEqual([timeout.ok, timeout.timedOut, timeout.errorMessage], [false, true, "timed out after 5s"]);
	const aborted = collect(fake("aborted"), {...req, signal: controller.signal}, false);
	assert.deepEqual([aborted.ok, aborted.stopReason, aborted.errorMessage], [false, "aborted", "aborted"]);
	const budget = collect(fake("aborted"), req, false, undefined, undefined, "daily budget reached");
	assert.deepEqual([budget.ok, budget.stopReason, budget.errorMessage], [false, "aborted", "daily budget reached"]);
	const error = collect(fake("error", "rate limited"), req, false);
	assert.deepEqual([error.ok, error.stopReason, error.errorMessage], [false, "error", "rate limited"]);
});
