import { test } from "node:test";
import assert from "node:assert/strict";
import { tmp } from "./tmp.ts";
import { loadConfig } from "../src/config.ts";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { HookRunner, messageKind, messageSummary, parseHooksToml, resultSummary, runEndEvent, runStartEvent } from "../src/hooks.ts";
import type { LoopJob, RunRecord } from "../src/store.ts";

/**
 * Whether a process is still running. A killed process whose parent is gone waits for PID 1 to reap
 * it, and until then it answers `kill(pid, 0)`; where PID 1 is slow to reap (a container's init),
 * that is seconds after it died. A zombie is not running.
 */
function running(pid: number): boolean {
	try {
		process.kill(pid, 0);
	} catch {
		return false; // no such process
	}
	try {
		return fs.readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /s, "")[0] !== "Z";
	} catch {
		return true; // no /proc (macOS): kill(pid, 0) succeeding is the answer there
	}
}

test("parseHooksToml: defaults, per-rule diagnostics, allow_project_hooks, enabled=false skipped", () => {
	const r = parseHooksToml(`allow_project_hooks = true\n[[hook]]\nevent = "tool_end"\ntool = "bash"\ncommand = "true"\n\n[[hook]]\nevent = "nope"\ncommand = "x"\n\n[[hook]]\nevent = "turn_end"\n\n[[hook]]\nevent = "agent_end"\nenabled = false\ncommand = "x"\n\n[[hook]]\nevent = "turn_end"\nwebhook = "http://x"\ntimeout_ms = 100\ncwd = "home"\non_failure = "ignore"\n[hook.headers]\nX = "y"\n`, "user");
	assert.equal(r.allowProjectHooks, true);
	assert.equal(r.hooks.length, 2, "bad rules skipped, good ones kept");
	assert.equal(r.hooks[0].timeoutMs, 5000);
	assert.equal(r.hooks[0].cwd, "project");
	assert.deepEqual(r.hooks[1].headers, { X: "y" });
	assert.equal(r.hooks[1].onFailure, "ignore");
	assert.equal(r.diagnostics.length, 2);
	assert.match(r.diagnostics[0], /unknown event "nope"/);
	assert.match(r.diagnostics[1], /neither command nor webhook/);
});

test("summaries: placeholders, tool_result kind, truncation", () => {
	assert.equal(messageKind({ role: "toolResult" }), "tool_result");
	assert.equal(messageSummary({ role: "assistant", content: [{ type: "thinking", thinking: "x" }, { type: "text", text: "hi" }, { type: "toolCall", name: "bash" }] }), "<thinking>\nhi\n<tool_call bash>");
	assert.equal(messageSummary({ role: "user", content: "plain" }), "plain");
	assert.equal(resultSummary({ content: [{ type: "text", text: "out" }, { type: "image", mimeType: "image/png" }] }), "out\n<image image/png>");
	assert.equal(Array.from(messageSummary({ role: "user", content: "x".repeat(5000) })!).length, 2001);
});

test("command hook: PI_ env + payload file (tool_args, source), webhook JSON, sequential order, failures warn, project gating, tree kill on timeout", async (t) => {
	const dir = tmp("pi-loops-hooks-");
	const project = path.join(dir, "proj");
	fs.mkdirSync(path.join(project, ".pi"), { recursive: true });
	const out = path.join(dir, "out.txt");
	const order = path.join(dir, "order.txt");
	const received: any[] = [];
	const server = http.createServer((req, res) => {
		let body = "";
		req.on("data", (d) => (body += d));
		req.on("end", () => {
			received.push({ headers: req.headers, body: JSON.parse(body) });
			res.statusCode = req.url === "/fail" ? 500 : 200;
			res.end(req.url === "/fail" ? "nope, bad payload" : "");
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	// Closed however the test ends: a server left listening by a failed assertion kept the file's
	// process alive, and the suite hung instead of reporting the failure.
	t.after(() => server.close());
	const port = (server.address() as any).port;
	fs.writeFileSync(path.join(dir, "hooks.toml"), [
		`[[hook]]`, `event = "tool_end"`, `tool = "bash"`, `command = "sleep 0.2; printf '%s|%s|%s' \\"$PI_TOOL_NAME\\" \\"$PI_TOOL_IS_ERROR\\" \\"$(cat $PI_HOOK_PAYLOAD)\\" > ${out}; echo first >> ${order}"`,
		`[[hook]]`, `event = "tool_end"`, `command = "echo second >> ${order}; [ -z \\"\${PI_COMPACTION_TRIGGER+x}\\" ] || exit 9"`,
		`[[hook]]`, `event = "tool_end"`, `webhook = "http://127.0.0.1:${port}/ok"`, `[hook.headers]`, `Authorization = "Bearer t"`,
		`[[hook]]`, `event = "turn_end"`, `webhook = "http://127.0.0.1:${port}/fail"`, `timeout_ms = 2000`,
		`[[hook]]`, `event = "agent_start"`, `timeout_ms = 300`, `command = "(sleep 30 & echo $! > ${dir}/child.pid; wait)"`,
		"",
	].join("\n"));
	fs.writeFileSync(path.join(project, ".pi", "hooks.toml"), `[[hook]]\nevent = "agent_end"\ncommand = "true"\n`);
	const warnings: string[] = [];
	const session = { sessionId: "sess-1", cwd: project, model: "openai/gpt-5.5", thinking: "medium" };
	const runner = new HookRunner({ allowProjectHooks: false, loopsDir: dir, projectCwd: project, projectTrust: true, warn: (m) => warnings.push(m), getSession: () => session });
	runner.load();
	assert.equal(runner.hooks.length, 5, "project hooks ignored by default");
	assert.match(runner.diagnostics[0], /allow_project_hooks/);

	await runner.fire({ event: "tool_end", tool_name: "bash", tool_is_error: false, tool_call_id: "c1", tool_args: { command: "ls" } });
	const [name, isErr, payloadJson] = fs.readFileSync(out, "utf8").split("|");
	assert.equal(name, "bash");
	assert.equal(isErr, "false");
	const payload = JSON.parse(payloadJson);
	assert.equal(payload.source, "user");
	assert.equal(payload.model_provider, "openai");
	assert.equal(payload.model_id, "gpt-5.5");
	assert.equal(payload.thinking_level, "medium");
	assert.deepEqual(payload.tool_args, { command: "ls" });
	assert.deepEqual(fs.readFileSync(order, "utf8").trim().split("\n"), ["first", "second"], "rules run sequentially in file order");
	assert.equal(received.length, 1);
	assert.equal(received[0].headers.authorization, "Bearer t");
	assert.match(received[0].headers["user-agent"], /pi-loops/);
	assert.equal(received[0].body.tool_name, "bash");

	await runner.fire({ event: "tool_end", tool_name: "read" });
	assert.equal(received.length, 2, "tool filter: only untargeted hooks fired");
	await runner.fire({ event: "turn_end" });
	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /webhook status 500: nope, bad payload/);

	await runner.fire({ event: "agent_start" });
	assert.match(warnings[1], /timed out after 300ms/);
	const childPid = Number(fs.readFileSync(path.join(dir, "child.pid"), "utf8").trim());
	await new Promise((r) => setTimeout(r, 100));
	assert.equal(running(childPid), false, "timeout killed the whole process tree, not just sh");

	const allowed = new HookRunner({ loopsDir: dir, projectCwd: project, projectTrust: true, allowProjectHooks: true, warn: () => {}, getSession: () => session });
	allowed.load();
	assert.equal(allowed.hooks.length, 6);
	fs.writeFileSync(path.join(dir, "hooks.toml"), `allow_project_hooks = true\n`);
	const viaToml = new HookRunner({ allowProjectHooks: false, loopsDir: dir, projectCwd: project, projectTrust: true, warn: () => {}, getSession: () => session });
	viaToml.load();
	assert.equal(viaToml.hooks.length, 1, "allow_project_hooks in the user hooks.toml opts project hooks in");
});


test("a command hook runs in the shell pi's bash tool uses: bash, not sh", { skip: process.platform === "win32" }, async () => {
	const dir = tmp("pi-loops-hooks-shell-");
	const out = path.join(dir, "shell.txt");
	fs.writeFileSync(path.join(dir, "hooks.toml"), `[[hook]]\nevent = "agent_end"\ncommand = "[[ a == a ]] && echo bash > ${out}"\n`);
	const warnings: string[] = [];
	const runner = new HookRunner({ allowProjectHooks: false, loopsDir: dir, projectCwd: dir, projectTrust: true, warn: (m) => warnings.push(m), getSession: () => ({ cwd: dir }) });
	runner.load();
	await runner.fire({ event: "agent_end" });
	assert.deepEqual(warnings, []);
	assert.equal(fs.readFileSync(out, "utf8"), "bash\n");
});

test("drain waits for queued hooks (bounded)", async () => {
	const dir = tmp("pi-loops-hooks-");
	const out = path.join(dir, "done.txt");
	fs.writeFileSync(path.join(dir, "hooks.toml"), `[[hook]]\nevent = "agent_end"\ncommand = "sleep 0.3; echo done > ${out}"\n`);
	const runner = new HookRunner({ allowProjectHooks: false, loopsDir: dir, projectCwd: dir, projectTrust: true, warn: () => {}, getSession: () => ({ cwd: dir }) });
	runner.load();
	void runner.fire({ event: "agent_end" });
	assert.equal(await runner.drain(3000), true);
	assert.equal(fs.readFileSync(out, "utf8").trim(), "done");
	fs.writeFileSync(path.join(dir, "hooks.toml"), `[[hook]]\nevent = "agent_end"\ncommand = "sleep 5"\ntimeout_ms = 10000\n`);
	runner.load();
	void runner.fire({ event: "agent_end" });
	assert.equal(await runner.drain(200), false, "drain gives up after its timeout");
});

test("payload carries every field (null when absent); custom messages report their customType", async () => {
	const dir = tmp("pi-loops-hooks-");
	const file = path.join(dir, "payload.json");
	fs.writeFileSync(path.join(dir, "hooks.toml"), `[[hook]]\nevent = "agent_start"\ncommand = "cp \\"$PI_HOOK_PAYLOAD\\" ${file}"\n`);
	const runner = new HookRunner({ allowProjectHooks: false, loopsDir: dir, projectCwd: dir, projectTrust: true, warn: () => {}, getSession: () => ({ cwd: dir }) });
	runner.load();
	await runner.fire({ event: "agent_start" });
	await runner.drain(3000);
	const payload = JSON.parse(fs.readFileSync(file, "utf8"));
	for (const k of ["message_kind", "message_summary", "assistant_event", "tool_call_id", "tool_name", "tool_is_error", "tool_args", "tool_result_summary", "compaction_trigger", "compaction_tokens_before", "compaction_summary", "compaction_failed"]) assert.equal(payload[k], null, k);
	assert.equal(messageKind({ role: "custom", customType: "pi-loops:trigger" }), "pi-loops:trigger");
	assert.equal(messageKind({ role: "toolResult" }), "tool_result");
});

test("a compaction that did not happen reaches the same hook, flagged", async () => {
	const dir = tmp("pi-loops-hooks-");
	const file = path.join(dir, "payload.json");
	const env = path.join(dir, "env.txt");
	fs.writeFileSync(path.join(dir, "hooks.toml"), `[[hook]]\nevent = "compaction"\ncommand = "cp \\"$PI_HOOK_PAYLOAD\\" ${file}; printf '%s|%s' \\"$PI_COMPACTION_FAILED\\" \\"$PI_COMPACTION_TRIGGER\\" > ${env}"\n`);
	const runner = new HookRunner({ allowProjectHooks: false, loopsDir: dir, projectCwd: dir, projectTrust: true, warn: () => {}, getSession: () => ({ cwd: dir }) });
	runner.load();
	// A session that cannot compact is a session about to fail on context length: the watcher that
	// asked for `compaction` is exactly the one that wants to hear about it.
	await runner.fire({ event: "compaction", compaction_trigger: "manual", compaction_failed: true });
	await runner.drain(3000);
	const payload = JSON.parse(fs.readFileSync(file, "utf8"));
	assert.equal(payload.compaction_failed, true);
	assert.equal(payload.compaction_summary, null, "there is no summary: the compaction did not happen");
	assert.equal(fs.readFileSync(env, "utf8"), "true|manual");
});

test("hook stdout goes to the per-process log, bounded", async () => {
	const dir = tmp("pi-loops-hooks-");
	fs.writeFileSync(
		path.join(dir, "hooks.toml"),
		[`[[hook]]`, `event = "agent_start"`, `command = "echo 'wrote 3 lines to the log'"`, `[[hook]]`, `event = "turn_start"`, `command = "true"`, `[[hook]]`, `event = "turn_end"`, `command = "printf 'x%.0s' $(seq 1 20000)"`, ""].join("\n"),
	);
	const logged: string[] = [];
	const runner = new HookRunner({ allowProjectHooks: false, loopsDir: dir, projectCwd: dir, projectTrust: true, warn: () => {}, getSession: () => ({ cwd: dir }), log: (m) => logged.push(m) });
	runner.load();
	await runner.fire({ event: "agent_start" });
	await runner.fire({ event: "turn_start" });
	await runner.fire({ event: "turn_end" });
	await runner.drain(3000);
	assert.equal(logged.length, 2, "a hook that printed nothing writes nothing");
	assert.match(logged[0], /^hook user agent_start: wrote 3 lines to the log$/);
	assert.ok(logged[1].length < 5000, `a hook that prints 20 KB must not put 20 KB in the log (got ${logged[1].length})`);
	assert.match(logged[1], /truncated/);
});

test("a hook's output is bounded in characters, and a character split across chunks stays whole", async () => {
	/**
	 * docs/hooks.md promises 4000 characters. Counted in code units, 5000 astral characters were cut
	 * at 2000 of them and could end on half of one; decoded chunk by chunk, a character whose bytes
	 * arrived in two writes became a replacement glyph. The second hook writes the four bytes of one
	 * emoji as two writes with a pause between them, so they reach us as two chunks.
	 */
	const dir = tmp("pi-loops-hooks-");
	const many = path.join(dir, "many.txt");
	fs.writeFileSync(many, "🀄".repeat(5000));
	// The emoji's bytes as octal escapes in a script of their own: a TOML string would read \360 as an escape.
	const halves = path.join(dir, "halves.sh");
	fs.writeFileSync(halves, "printf 'split \\360\\237'; sleep 0.2; printf '\\232\\200 done'\n");
	fs.writeFileSync(path.join(dir, "hooks.toml"), [`[[hook]]`, `event = "turn_end"`, `command = "cat '${many}'"`, `[[hook]]`, `event = "agent_end"`, `command = "sh '${halves}'"`, ""].join("\n"));
	assert.equal(fs.readFileSync(path.join(dir, "hooks.toml"), "utf8").includes("\\"), false);
	const logged: string[] = [];
	const runner = new HookRunner({ allowProjectHooks: false, loopsDir: dir, projectCwd: dir, projectTrust: true, warn: () => {}, getSession: () => ({ cwd: dir }), log: (m) => logged.push(m) });
	runner.load();
	await runner.fire({ event: "turn_end" });
	await runner.fire({ event: "agent_end" });
	await runner.drain(3000);
	const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
	const [cut, split] = logged;
	const shown = cut.replace(/^hook user turn_end: /, "").replace(/… \(output truncated\)$/, "");
	assert.ok(cut.endsWith("… (output truncated)"), "the cut is marked");
	assert.equal(Array.from(shown).length, 4000, `4000 characters, not 4000 code units; got ${Array.from(shown).length}`);
	assert.equal(shown, "🀄".repeat(4000));
	assert.doesNotMatch(cut, lone, "no half character");
	assert.equal(split, "hook user agent_end: split 🚀 done", "one character in two chunks is still one character");
});

test("a run has its own two events, so a rule about your turns never sees automation", () => {
	const dir = tmp("pi-loops-hooks-run-");
	fs.writeFileSync(
		path.join(dir, "hooks.toml"),
		['[[hook]]', 'event = "run_end"', 'command = "true"', '', '[[hook]]', 'event = "agent_end"', 'command = "true"', ''].join("\n"),
	);
	const runner = new HookRunner({ loopsDir: dir, projectCwd: dir, projectTrust: true, allowProjectHooks: false, getSession: () => ({ sessionId: "s", cwd: dir, model: "p/m" }), warn: () => {} });
	runner.load();
	assert.deepEqual(runner.diagnostics, [], "run_end is a known event, not a typo");
	assert.equal(runner.hasHooksFor("run_end"), true);
	// The point of the separate pair: a rule written about the conversation does not start firing
	// for loop runs, and a rule written about runs does not fire on every turn you take.
	assert.equal(runner.hooks.filter((h) => h.event === "run_end").length, 1);
	assert.equal(runner.hooks.filter((h) => h.event === "agent_end").length, 1);

	const payload = (runner as any).payloadFor(runner.hooks[0], {
		event: "run_end", run_job: "nightly", run_id: "run-abc", run_ok: false, run_findings: 2, run_error: "boom", run_cost_usd: 0.04,
	});
	assert.equal(payload.run_job, "nightly");
	assert.equal(payload.run_ok, false);
	assert.equal(payload.run_findings, 2);
	assert.equal(payload.run_cost_usd, 0.04);
	// Every field is present on every event, null when it does not apply: that is the contract.
	const turn = (runner as any).payloadFor(runner.hooks[0], { event: "agent_end" });
	assert.equal(turn.run_job, null);
	assert.equal(turn.run_ok, null);
});

test("run_start and run_end are one object, built for whichever process holds the clock", () => {
	const job = { id: "cron-a", name: "nightly", prompt: "check the issues", cwd: "/work/api" } as LoopJob;
	const record = { runId: "run-abc", ok: false, findings: 2, error: "boom: sk-abcdefghijklmnopqrstuvwx" } as RunRecord;

	// CONTRACT.md §2.2: `run_job` and `run_id` on both events.
	const start = runStartEvent(job, "run-abc");
	assert.equal(start.event, "run_start");
	assert.equal(start.run_job, "nightly");
	assert.equal(start.run_id, "run-abc");

	// …and on `run_end` also run_ok, run_findings, run_error, run_cost_usd.
	const end = runEndEvent(job, record);
	assert.equal(end.event, "run_end");
	assert.equal(end.run_job, "nightly");
	assert.equal(end.run_id, "run-abc");
	assert.equal(end.run_ok, false);
	assert.equal(end.run_findings, 2);
	// A run's error is often a command line with a key in it, and a hook is somewhere it outlives the run.
	assert.equal(end.run_error, "boom: [REDACTED:openai_anthropic_key]");
	// No usage is no number to report, not zero.
	assert.equal(end.run_cost_usd, null);
	assert.equal(runEndEvent(job, { ...record, usage: { input: 1, output: 2, cost: 0.04, turns: 1 } } as RunRecord).run_cost_usd, 0.04);

	// The job a user never named is reported by its id, on both events.
	const unnamed = { ...job, name: undefined } as LoopJob;
	assert.equal(runStartEvent(unnamed, "run-abc").run_job, "cron-a");
	assert.equal(runEndEvent(unnamed, record).run_job, "cron-a");
});

test("cwd = loops names the pi-loops directory; an unknown cwd is refused with its diagnostic", () => {
	const dir = tmp("pi-loops-hooks-");
	const project = tmp("pi-loops-proj-");
	fs.writeFileSync(
		path.join(dir, "hooks.toml"),
		'[[hook]]\nevent = "turn_end"\ncwd = "loops"\ncommand = "true"\n\n[[hook]]\nevent = "turn_end"\ncwd = "elsewhere"\ncommand = "true"\n',
	);
	const runner = new HookRunner({ loopsDir: dir, projectCwd: project, projectTrust: true, allowProjectHooks: false, getSession: () => ({}) as any, warn: () => {} });
	runner.load();
	// A hook whose cwd nobody recognises is skipped and said out loud: running it in the project
	// directory instead would not fail, it would quietly do the wrong thing somewhere else.
	assert.equal(runner.diagnostics.length, 1);
	assert.match(runner.diagnostics[0], /invalid cwd "elsewhere" \(project \| loops \| home\)/);
	const where = (runner as any).hooks.map((h: any) => (runner as any).resolveCwd(h));
	assert.deepEqual(where, [dir], "the one hook that loaded runs in the loops directory");
});

test("a hook's payload is written in a directory of its own, never in one another user could have made first", async () => {
	// A shared temp directory: someone made `pi-hooks` there before us, open to everyone.
	const dir = tmp("pi-loops-hooks-");
	const shared = path.join(dir, "tmp");
	const missing = path.join(dir, "not-made-yet");
	const planted = path.join(shared, "pi-hooks");
	fs.mkdirSync(planted, { recursive: true });
	fs.chmodSync(planted, 0o777);
	const seen = path.join(dir, "seen.txt");
	fs.writeFileSync(path.join(dir, "hooks.toml"), `[[hook]]\nevent = "agent_start"\ncommand = "printf '%s\\n' \\"$PI_HOOK_PAYLOAD\\" > ${seen}; ls -ld \\"$(dirname \\"$PI_HOOK_PAYLOAD\\")\\" >> ${seen}"\n`);
	const was = process.env.TMPDIR;
	process.env.TMPDIR = shared;
	try {
		const runner = new HookRunner({ allowProjectHooks: false, loopsDir: dir, projectCwd: dir, projectTrust: true, warn: () => {}, getSession: () => ({ cwd: dir }) });
		runner.load();
		await runner.fire({ event: "agent_start" });
		await runner.drain(3000);
	} finally {
		if (was === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = was;
	}
	const [payload, listing] = fs.readFileSync(seen, "utf8").split("\n");
	assert.ok(payload.startsWith(shared + path.sep), `the payload is under the temp directory: ${payload}`);
	assert.notEqual(path.dirname(payload), planted, "not in the directory someone else made");
	assert.match(listing, /^drwx------/, "its directory is the person's alone");
	assert.ok(!fs.existsSync(path.dirname(payload)), "the directory is removed with the payload");

	// A TMPDIR that is not there yet is made, and the hook still runs.
	fs.rmSync(seen);
	process.env.TMPDIR = missing;
	try {
		const runner = new HookRunner({ allowProjectHooks: false, loopsDir: dir, projectCwd: dir, projectTrust: true, warn: () => {}, getSession: () => ({ cwd: dir }) });
		runner.load();
		await runner.fire({ event: "agent_start" });
		await runner.drain(3000);
	} finally {
		if (was === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = was;
	}
	assert.ok(fs.readFileSync(seen, "utf8").startsWith(missing + path.sep), "the hook ran with its payload under the new temp directory");
});

test("a project's own hooks.toml loads only for a trusted project, whichever switch opted project hooks in", () => {
	// A cloned repository's .pi/hooks.toml runs commands as the person; the switch is about the
	// projects they open, and trust is about this one. Each of the three switches is checked.
	const dir = tmp("pi-loops-hooks-");
	const project = path.join(dir, "project");
	fs.mkdirSync(path.join(project, ".pi"), { recursive: true });
	fs.writeFileSync(path.join(project, ".pi", "hooks.toml"), `[[hook]]\nevent = "agent_start"\ncommand = "true"\n`);
	const why = "pi does not trust this project: run /trust and restart pi, or start pi with --approve";
	const routes: Array<[string, () => () => void, boolean]> = [
		["config.toml", () => () => {}, true],
		["hooks.toml", () => (fs.writeFileSync(path.join(dir, "hooks.toml"), "allow_project_hooks = true\n"), () => fs.rmSync(path.join(dir, "hooks.toml"))), false],
		["PI_ALLOW_PROJECT_HOOKS", () => ((process.env.PI_ALLOW_PROJECT_HOOKS = "1"), () => delete process.env.PI_ALLOW_PROJECT_HOOKS), false],
	];
	for (const [route, arrange, viaConfig] of routes) {
		const undo = arrange();
		try {
			const load = (projectTrust: true | string) => {
				const runner = new HookRunner({ loopsDir: dir, projectCwd: project, allowProjectHooks: viaConfig || loadConfig(dir).allowProjectHooks, projectTrust, warn: () => {}, getSession: () => ({ cwd: project }) });
				runner.load();
				return runner;
			};
			assert.equal(load(true).hooks.filter((h) => h.source === "project").length, 1, `${route}: the control, a trusted project's hooks load`);
			const untrusted = load(why);
			assert.equal(untrusted.hooks.filter((h) => h.source === "project").length, 0, `${route}: an untrusted project's hooks do not load`);
			assert.ok(untrusted.diagnostics.includes(`project hooks ignored at ${path.join(project, ".pi", "hooks.toml")}: ${why}`), `${route}: and the person is told why and what to do: ${JSON.stringify(untrusted.diagnostics)}`);
		} finally {
			undo();
		}
	}
});
