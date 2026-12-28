import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { loadConfig } from "../src/config.ts";
import { EventLog } from "../src/events.ts";
import { createHostRuntime } from "../src/host-runtime.ts";
import { RunQueueStore } from "../src/run-queue.ts";
import { openStores } from "../src/stores.ts";
import { loadExtension } from "./extension-harness.ts";

test("[harness] the extension loads into a session of its own, registers its commands and tools, and answers /cron", { timeout: 30_000 }, async () => {
	const ext = await loadExtension();
	try {
		for (const name of ["cron", "triggers", "inbox", "goal", "pi-loops", "recipe"]) assert.ok(ext.commands.has(name), `/${name} is registered`);
		assert.ok(ext.tools.size > 3, `tools: ${[...ext.tools.keys()].join(", ")}`);
		await ext.command("cron", "list");
		assert.match(ext.text(), /Loops: none/, ext.text());
	} finally {
		await ext.stop();
	}
});

test("/cron add saves the stated time and refuses an invalid one", async () => {
	const ext = await loadExtension({ mode: "tui" });
	try {
		const jobs = openStores(ext.dir).jobs;
		await ext.command("cron", "add daily 18:30 提醒我喝水");
		const [job] = jobs.load();
		assert.deepEqual(job.schedule, { kind: "cron", expr: "30 18 * * *" });
		assert.equal(job.prompt, "提醒我喝水");
		await ext.command("cron", "add 工作日 25:00 汇报");
		assert.match(ext.text(), /no such time 25:00/);
		assert.deepEqual(jobs.load(), [job]);
	} finally {
		await ext.stop();
	}
});

test("[goal-none] /goal with no goal explains the concept: what a condition is, one in words, and what setting one starts", { timeout: 30_000 }, async () => {
	const ext = await loadExtension();
	try {
		await ext.command("goal");
		const text = ext.text();
		assert.match(text, /Goal: none/);
		assert.match(text, /hold this session to a stop condition/, "what a goal is, not only the syntax");
		assert.match(text, /after every turn an evaluator decides/, "what setting one starts");
		assert.match(text, /e\.g\. \/goal the test suite passes and the changes are committed/, "one condition in words");
		assert.match(text, /up to 8 continuations/, "the bound");
	} finally {
		await ext.stop();
	}
});

test("[harness-isolation] a loaded extension's HOME, agent and loops directories are the harness's own: a launcher kept on an interactive start is never a person's", { timeout: 30_000 }, async () => {
	const path = await import("node:path");
	const home = process.env.HOME;
	const ext = await loadExtension({ mode: "tui" });
	try {
		const root = path.dirname(ext.dir);
		assert.equal(process.env.HOME, root, "HOME is the harness's while the extension runs");
		assert.equal(process.env.PI_CODING_AGENT_DIR, ext.agentDir);
		assert.equal(process.env.PI_LOOPS_PAGE_CHILD, undefined, "and no page child's claim leaks in from the shell");
	} finally {
		await ext.stop();
	}
	assert.equal(process.env.HOME, home, "and HOME is put back");
});

test("[harness] a recipe's confirmation leads with what saying yes gets — outcome and schedule in words before the files — and its receipt leads with the job", { timeout: 30_000 }, async () => {
	const ext = await loadExtension({ confirms: [true] });
	try {
		await ext.command("recipe", "add changelog-draft --level report");
		const confirm = ext.confirmations.find((c) => c.title.includes("changelog-draft"));
		assert.ok(confirm, `an install confirmation was asked (got: ${ext.confirmations.map((c) => c.title).join(", ") || "none"})`);
		const body = confirm.body;
		assert.ok(body.indexOf("When the default branch is ahead") > -1, "the recipe's outcome line is in the body");
		assert.ok(body.indexOf("When the default branch is ahead") < body.indexOf("Files →"), "the outcome comes before the file mechanics");
		assert.match(body, /Runs:\n  changelog-draft — weekdays 18:00, first run \d{4}-\d{2}-\d{2} 18:00/, "each job's schedule in the Loops pane's words, with its first run");
		assert.ok(body.indexOf("Runs:") < body.indexOf("/cron add"), "the words come before the exact lines");
		const receipt = ext.text().split("installed recipe changelog-draft")[1] ?? "";
		assert.ok(receipt, `the receipt was shown (got: ${ext.text().slice(-400)})`);
		assert.match(receipt, /job changelog-draft: weekdays 18:00 \(next run /, "the job in the same words");
		const files = receipt.indexOf("3 files →");
		assert.ok(files > 0, "the receipt counts the playbook, the skill and its script");
		const dir = path.join(ext.cwd, ".agents", "skills", "changelog-draft");
		assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, ".recipe.json"), "utf8")).files,
			["release.md", "SKILL.md", "changes.mjs"]);
		assert.deepEqual(fs.readFileSync(path.join(dir, "changes.mjs")),
			fs.readFileSync("recipes/changelog-draft/changes.mjs"));
		assert.ok(receipt.indexOf("job changelog-draft") < files, "the job leads the receipt, before the files");
		assert.match(receipt, /when a loop finds something or needs you, it lands in your inbox/, "the one proactive-feed fact: where a finding goes");
		assert.ok(receipt.indexOf("lands in your inbox") < files, "said with the outcome, before the file mechanics");
	} finally {
		await ext.stop();
	}
});

test("[run-label] /cron run's word for an unnamed loop is the short label every surface uses, not the machine id", { timeout: 30_000 }, async () => {
	const ext = await loadExtension();
	try {
		ext.ctx.sessionManager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
		await ext.command("cron", 'add "every 30m" check the thing');
		const book = () => JSON.parse(fs.readFileSync(path.join(ext.dir, "jobs.json"), "utf8"));
		assert.ok(book().jobs[0], `the job was added (got: ${ext.text().slice(-300)})`);
		// `/cron set --name -` clears it: how an unnamed job happens in practice.
		await ext.command("cron", "set 1 --name -");
		const job = book().jobs[0];
		assert.ok(!job.name, `unnamed now (got: ${JSON.stringify(job).slice(0, 200)})`);
		const before = ext.said.length;
		await ext.command("cron", "run 1");
		const line = ext.said.slice(before).map((s) => s.text)
			.find((t) => t.endsWith("queued · position 1 · /cron queue")) ?? "";
		assert.ok(line, `the run's feedback was said (got: ${ext.text().slice(-400)})`);
		assert.ok(!line.includes(job.id), `the 69-character machine id is nobody's word for it: ${line}`);
		const label = job.id.slice(0, 13);
		assert.ok(line.includes(label), `the short label every other surface uses: ${line}`);
		const queue = new RunQueueStore(ext.dir);
		const deadline = Date.now() + 3000;
		while (!queue.summary(1).active && Date.now() < deadline) await new Promise((done) => setTimeout(done, 10));
		assert.equal(queue.summary(1).active, 1, ext.text());
		const started = ext.said.length;
		await ext.command("cron", "run 1");
		const active = ext.said.slice(started).map((s) => s.text);
		assert.ok(active.includes(`running ${label} in the background…`), JSON.stringify(active));
		assert.equal(ext.sent.filter((s) => (s.content as any)?.customType === "pi-loops:turn").length, 1);
	} finally {
		await ext.stop();
	}
});

for (const [stopReason, state] of [["error", "failed"], ["aborted", "cancelled"], ["stop", "completed"]]) {
	test(`a delivered window run that ends with ${stopReason} is ${state}`, async () => {
		const ext = await loadExtension();
		try {
			const queue = new RunQueueStore(ext.dir);
			const sm = ext.ctx.sessionManager;
			sm.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
			await ext.command("cron", 'add "every 30m" check the thing');
			await ext.command("cron", "run 1");
			const sent = () => ext.sent.find((s) => (s.content as any)?.customType === "pi-loops:turn");
			const deadline = Date.now() + 3000;
			while (!sent() && Date.now() < deadline) await new Promise((done) => setTimeout(done, 10));
			const turn = sent();
			assert.ok(turn, ext.text());
			const message = { role: "custom", ...turn.content as any };
			await ext.fire("agent_start");
			await ext.fire("message_start", { message });
			await ext.fire("message_end", { message });
			sm.appendCustomMessageEntry(message.customType, message.content, true, message.details);
			const last = { role: "assistant", stopReason, content: [], timestamp: Date.now() };
			sm.appendMessage(last);
			await ext.fire("agent_end", { messages: [message, last] });
			await ext.fire("agent_settled", { aborted: stopReason === "aborted" });
			assert.deepEqual(queue.list().map((item) => item.state), [state]);
			await ext.command("cron", "runs 1");
			assert.ok(ext.text().split("\n").some((line) => line.includes(state) && line.includes("waited")));
		} finally { await ext.stop(); }
	});
}

test("[skill-proposal] /new-trigger asks for a rule through Bash in the interactive window", async () => {
	const ext = await loadExtension();
	try {
		await ext.command("new-trigger", "When the build finishes, show the result");
		const turn = JSON.stringify(ext.sent);
		assert.match(turn, /pi-loops automation propose/);
		assert.match(turn, /When the build finishes, show the result/);
		assert.doesNotMatch(turn, /call new_trigger/);
		assert.deepEqual(openStores(ext.dir).rules.load(), []);
	} finally {
		await ext.stop();
	}
});

test("[file-change] a confirmed recipe reaches the host queue with the read cap and no model", async () => {
	const ext = await loadExtension({ confirms: [true] });
	const { dir, cwd } = ext;
	try {
		await ext.command("recipe", `add ${path.resolve("examples/version-watch")} --level report`);
		assert.ok(ext.confirmations.some(({ body }) => body.includes("@file-change VERSION #.#.#")));
	} finally {
		await ext.stop();
	}
	let calls = 0;
	const host = createHostRuntime({
		dir, config: () => loadConfig(dir), session: () => ({ cwd }),
		runner: async () => { calls++; throw new Error("model called"); },
		mcpTools: () => [], log: () => undefined,
	});
	const [job] = host.stores.jobs.load();
	assert.equal(job.recipe, "version-watch");
	assert.deepEqual(job.tools, ["read"]);
	assert.equal(job.prompt, "@file-change VERSION #.#.#");
	assert.equal(job.stateful, true);
	const values = ["1.0.0", "2.0.0", "2.0.0"];
	for (const value of values) {
		fs.writeFileSync(path.join(cwd, "VERSION"), value + "\n");
		assert.equal(await host.loops.runNow(job.id), true);
		await host.drain(5000);
		assert.equal(host.stores.jobs.readState(job.id), value);
	}
	assert.equal(calls, 0);
	const findings = host.stores.inbox.list().map((r) => r.text);
	assert.deepEqual(findings, ["VERSION: 1.0.0 → 2.0.0"]);
	const samples = new EventLog(dir, "background").newest().filter((e) => e.source.startsWith("file:"));
	assert.deepEqual(samples.reverse().map((e) => e.raw), values.map((v) => v + "\n"));
});

test("[direct-rule] structured input writes an audited proposal without a model or an active rule", async () => {
	const ext = await loadExtension({ mode: "tui" });
	try {
		const stores = openStores(ext.dir);
		const input = {
			condition: "when ./done exists", action: "show 'a' and $(false)", fire_once: false,
		};
		await ext.command("new-trigger", "--json " + JSON.stringify(input));
		assert.deepEqual(ext.sent, [], "no hand-off to the model");
		assert.equal(stores.requests.sessions().length, 0);
		const rules = stores.rules.load();
		assert.equal(rules.length, 1);
		const [rule] = rules;
		assert.equal(rule.enabled, false);
		assert.equal(rule.proposed?.session, ext.ctx.sessionManager.getSessionId());
		assert.equal(rule.cwd, ext.cwd);
		assert.equal(rule.condition, "./done exists");
		assert.equal(rule.gate?.kind, "path");
		assert.equal(rule.action, input.action);
		assert.equal(rule.fireOnce, false);
		assert.equal(rule.promoteToChat, true);
		assert.match(ext.text(), new RegExp("/triggers enable " + rule.id));
		const audit = stores.rules.listAudit(5).filter((a) => a.eventLabel === rule.id);
		assert.deepEqual(audit.map((a) => [a.sourceLabel, a.state]), [["slash", "add"]]);
		await ext.command("triggers", "enable " + rule.id);
		assert.equal(stores.rules.load()[0].enabled, true, "only the person's answer enables the rule");
		assert.equal(stores.rules.listAudit(5)[0].state, "enable");
	} finally {
		await ext.stop();
	}
});

test("[direct-rule] an in-memory session with an ID cannot own a proposal", async () => {
	const ext = await loadExtension({
		mode: "tui", beforeStart(session) { session.getSessionFile = () => undefined; },
	});
	try {
		assert.ok(ext.ctx.sessionManager.getSessionId());
		await ext.command("new-trigger", '--json {"condition":"a test fails","action":"show it"}');
		assert.deepEqual(openStores(ext.dir).rules.load(), []);
		assert.match(ext.text(), /saved interactive conversation/);
		assert.deepEqual(ext.sent, []);
	} finally {
		await ext.stop();
	}
});

test("[direct-rule] invalid input or no UI cannot fall back to the model or file a proposal", async () => {
	for (const mode of ["rpc", "print"] as const) {
		const ext = await loadExtension({ mode });
		try {
			const stores = openStores(ext.dir);
			const rule = { condition: "a test fails", action: "show it" };
			const bad = ["", "{bad", "{}", JSON.stringify({ ...rule, enabled: true }),
				JSON.stringify({ ...rule, gate: "sudo reboot" }), JSON.stringify({ ...rule, condition: "every hour" }),
				JSON.stringify({ ...rule, condition: "every 30m" }),
				JSON.stringify({ schedule: "daily", action: "show it" })];
			for (const raw of mode === "print" ? [JSON.stringify(rule)] : bad) {
				const before = ext.said.length;
				await ext.command("new-trigger", "--json " + raw);
				assert.ok(ext.said.length > before);
				assert.match(ext.said.at(-1)!.text, /new-trigger/);
				assert.doesNotMatch(ext.said.at(-1)!.text, /cron_create|new_trigger/);
				if (/every |daily/.test(raw)) assert.match(ext.said.at(-1)!.text, /\/cron add/);
				if (raw === "{}") {
					assert.match(ext.said.at(-1)!.text, /condition and action/);
					assert.doesNotMatch(ext.said.at(-1)!.text, /schedule/);
				}
			}
			await ext.command("new-trigger", "--json={bad");
			assert.deepEqual(ext.sent, []);
			assert.deepEqual(stores.rules.load(), []);
			assert.deepEqual(stores.jobs.load(), []);
			assert.deepEqual(stores.rules.listAudit(5), []);
		} finally {
			await ext.stop();
		}
	}
});
