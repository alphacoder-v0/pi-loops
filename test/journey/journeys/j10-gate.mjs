import * as fs from "node:fs";
import * as path from "node:path";

export const id = "J10", title = "A gate holds a rule until its path exists and a loop while its command says the same", expect = "head", active = true, milestone = "M7", page = "new", tui = true, needs = ["agent-browser"];

/** The sentence's tool call, as J8 has the stand-in make it. */
export const modelTools = [{ match: "build.done", tool: "new_trigger", args: { condition: "~/build.done appears", action: "tell me it is there" } }];

const JOB = "cron-10a10a10";
const LOOP = "gated";
const TYPED = "gate-typed";
const GATE = "cat gate.txt";
const PROMPT = "report what gate.txt says";

/**
 * A gated loop that is due when pi-loops starts: its first look is then, and the look that holds it
 * a minute later, while the rule below waits for its path. The two gates are seen side by side.
 */
export function seed(dirs) {
	fs.writeFileSync(path.join(dirs.loops, "config.toml"), "[triggers]\npoll_interval_secs = 1\n");
	fs.writeFileSync(path.join(dirs.project, "gate.txt"), "build 1\n");
	fs.writeFileSync(path.join(dirs.loops, "jobs.json"), JSON.stringify({ version: 3, jobs: [{ id: JOB, name: LOOP, schedule: { kind: "every", ms: 60_000 }, stateful: true, prompt: PROMPT, gate: { kind: "command", command: GATE }, cwd: dirs.project, enabled: true, catchUp: true, createdAt: new Date(Date.now() - 20 * 60_000).toISOString() }] }));
	// The stand-in answers a rule check by looking for the condition's path under the sandbox HOME.
	return { modelEnv: { FAKE_MODEL_TOOL_SCRIPT: JSON.stringify(modelTools), FAKE_MODEL_RULE_PATHS: "1" } };
}

const jsonl = (file) => { try { return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; /* a line still being written */ } }); } catch { return []; /* not written yet */ } };
const textOf = (m) => (typeof m?.content === "string" ? m.content : (m?.content ?? []).map((c) => c?.text ?? "").join(""));
/** The lines `/cron` lists for one loop, from the newest listing on the screen. */
const listed = (screen, name) => {
	const lines = screen.split("\n");
	const head = lines.findLastIndex((l) => new RegExp(`^\\s*\\d+\\. cron-\\S+ "${name}"`).test(l));
	if (head === -1) return "";
	const end = lines.findIndex((l, i) => i > head && (!l.trim() || /^\s*\d+\. cron-/.test(l)));
	return lines.slice(head, end === -1 ? undefined : end).join("\n");
};

export async function run(ctx) {
	const loops = ctx.boot.loopsDir;
	const home = ctx.boot.env.HOME;
	const rulesFile = path.join(loops, "triggers.json");
	const rules = () => { try { return JSON.parse(fs.readFileSync(rulesFile, "utf8")).rules; } catch { return []; /* not written yet */ } };
	const audit = () => jsonl(path.join(loops, "triggers-audit.jsonl"));
	const runs = () => jsonl(path.join(loops, "runs.jsonl")).filter((r) => r.jobId === JOB);
	const page = (expr) => JSON.parse(JSON.parse(ctx.browser("eval", `JSON.stringify(${expr})`).trim()));
	const shot = (name) => {
		const file = path.join(ctx.dir, name);
		ctx.browser("screenshot", file);
		ctx.addEvidence(file);
	};
	const evidence = (name, text) => {
		const file = path.join(ctx.dir, name);
		fs.writeFileSync(file, text);
		ctx.addEvidence(file);
	};
	const modelLog = path.join(ctx.boot.root, "logs", "model.jsonl");
	const lastUser = (r) => textOf([...(r.messages ?? [])].reverse().find((x) => x.role === "user"));
	const loopAsks = () => jsonl(modelLog).filter((r) => lastUser(r).includes(PROMPT));
	/** `/cron`, typed again when the last one is five seconds old, until the lines of `name` pass `test`; the screen then. */
	const cron = (what, name, test, ms) => {
		let typed = 0;
		return ctx.waitFor(what, () => {
			if (Date.now() - typed > 5000) {
				typed = Date.now();
				ctx.term.clearHistory();
				ctx.term.type("/cron");
				ctx.term.press("Enter");
			}
			const screen = ctx.term.screen({ history: 200, joined: true });
			return { ok: test(listed(screen, name)), last: screen, value: screen };
		}, ms);
	};

	// 1. A loop with a command gate, added in the terminal: /cron lists it with the gate, which no run has seen.
	ctx.term.type(`/cron add --stateful --name ${TYPED} --gate '${GATE}' "every 1d" say what the gate read`);
	ctx.term.press("Enter");
	const unseen = `gate: \`${GATE}\`: no run has seen its output yet; the next look wakes the loop`;
	const added = listed(await cron("/cron lists the loop with its gate", TYPED, (lines) => lines.includes(unseen), 30000), TYPED);
	if (!/\[stateful\]/.test(added)) throw new Error(`the loop added with --gate is not listed as a loop:\n${added}`);

	// 2. The sentence, from the Watch box, set up from its card: the rule the person's page child creates.
	ctx.browser("set", "viewport", "1280", "800");
	ctx.browser("open", `${ctx.boot.url}?token=${ctx.boot.token}`);
	await ctx.waitFor("the Watch for… button", () => page(`!!document.getElementById("watchFor")`), 30000);
	ctx.browser("click", "#watchFor");
	ctx.browser("fill", "#watchText", "When ~/build.done appears, tell me it is there");
	ctx.browser("click", "#watchRead");
	await ctx.waitFor("the rule card", () => page(`[...document.querySelectorAll("#watchCards .proposal")].length === 1`), 30000);
	ctx.browser("click", "#watchCards .proposal button.primary");
	const rule = await ctx.waitFor("the rule, set up from its proposal", () => ({ ok: rules().length === 1 && rules()[0].enabled === true && !rules()[0].proposed, last: rules(), value: rules()[0] }), 30000);
	// A settled card closes the box and gives the composer back, so the next message sends.
	await ctx.waitFor("the box closed and the composer focused", () => { const s = page(`({ open: document.getElementById("watch").open, focus: document.activeElement && document.activeElement.id })`); return { ok: s.open === false && s.focus === "input", last: s }; }, 10000);

	// 3. The rule's first poll, with the file absent: one waiting row, no running row, no model check.
	// Before anything else is asserted, so a build without the path gate fails here, on the check it
	// makes. That later polls add neither row is counted in test/check-tick.test.ts.
	// Only this rule's checks: the gated loop of the same project writes its own rows in the same ticks.
	const checks = () => audit().filter((r) => r.type === "trigger_result" && r.state === "running" && r.details?.cwd === rule.cwd && r.sourceLabel === "local:dynamic");
	const waits = () => audit().filter((r) => r.type === "trigger" && r.state === "waiting" && r.eventLabel === rule.id);
	await ctx.waitFor("the rule's first poll", () => { const now = { waiting: waits().length, running: checks().length }; return { ok: now.waiting + now.running > 0, last: now }; }, 2 * 31000);
	evidence("precheck.txt", `running rows ${checks().length}\nwaiting rows ${waits().length}\n${audit().map((r) => JSON.stringify(r)).join("\n")}\n`);
	if (checks().length) throw new Error(`a model check ran before the file existed (${checks().length} running rows)`);
	if (waits().length !== 1) throw new Error(`expected one waiting row, got ${waits().length}`);
	// Recorded at creation, with ~ resolved to the creating process's home.
	const gate = rule.gate;
	if (gate?.kind !== "path" || gate?.resolved !== path.join(home, "build.done") || gate?.of !== rule.condition) throw new Error(`the rule carries no path gate for ${path.join(home, "build.done")}: ${JSON.stringify(rule)}`);
	const look = await ctx.waitFor("the rule's row says it waits", () => {
		const t = page(`[...document.querySelectorAll("#auto [data-rulelook]")].map((e) => e.textContent).join(" | ")`);
		return { ok: /waits for ~\/build\.done · next look [^·]+ · no model call until the file exists/.test(t), last: t, value: t };
	}, 20000);
	shot("precheck.png");

	// 4. The file appears: the next poll's look lets the rule through to the model, once.
	fs.writeFileSync(path.join(home, "build.done"), "");
	const appeared = await ctx.waitFor("the appeared row", () => { const r = audit().find((x) => x.type === "trigger" && x.state === "appeared" && x.eventLabel === rule.id); return { ok: !!r, last: audit().slice(-3), value: r }; }, 3 * 31000);
	const check = await ctx.waitFor("the check the look let through", () => {
		const r = audit().find((x) => x.type === "trigger_result" && x.state === "running" && (x.details?.prechecked ?? []).includes(rule.id));
		return { ok: !!r, last: audit().slice(-3), value: r };
	}, 31000);
	const done = await ctx.waitFor("the check's result", () => { const r = audit().find((x) => x.traceId === check.traceId && x.type === "trigger_result" && x.state === "completed"); return { ok: !!r, last: audit().slice(-3), value: r }; }, 60000);
	if (!(done.details?.matched_rule_ids ?? []).includes(rule.id)) throw new Error(`the check did not match the rule once the file existed: ${JSON.stringify(done)}`);
	await ctx.waitFor("the fire-once rule disarmed by its match", () => ({ ok: rules()[0]?.enabled === false, last: rules() }), 10000);
	if (checks().length !== 1 || waits().length !== 1) throw new Error(`the rule was checked ${checks().length} times and has ${waits().length} waiting rows, not one of each`);
	fs.appendFileSync(path.join(ctx.dir, "precheck.txt"), `row: ${look}\nappeared ${JSON.stringify(appeared)}\nrunning ${JSON.stringify(check)}\ncompleted ${JSON.stringify(done)}\n`);

	// 5. The loop's first look found output no run had seen: one run, which read it in its [gate] block.
	await ctx.waitFor("the gated loop's first run", () => ({ ok: runs().length >= 1, last: runs().length }), 90000);
	if (!runs()[0].ok) throw new Error(`the loop's first run failed: ${JSON.stringify(runs()[0])}`);
	const ask = loopAsks().find((r) => lastUser(r).includes("[gate]"));
	if (!ask || !lastUser(ask).includes("build 1")) throw new Error(`the first run's prompt has no [gate] block with what the gate read: ${ask ? lastUser(ask) : "no request"}`);
	const asksAfterFirst = loopAsks().length;

	// 6. The output stays the same: the next look, a minute later, holds the slot. /cron counts the look;
	// the loop has not run again and the model was not asked. That each later look holds too, and that a
	// changed output wakes the loop once, are counted in test/clock.test.ts ([gate-held-count]).
	const heldLine = new RegExp(`gate: \`${GATE}\`: the same for (\\d+) looks? since \\d\\d:\\d\\d; no model call until it changes`);
	const listing = await cron("/cron says a look held the loop", LOOP, (lines) => Number(heldLine.exec(lines)?.[1] ?? 0) >= 1, 3 * 61000);
	if (runs().length !== 1) throw new Error(`the gate held, yet the loop ran ${runs().length} times`);
	if (loopAsks().length !== asksAfterFirst) throw new Error(`the gate held, yet the model was asked ${loopAsks().length - asksAfterFirst} more time(s)`);
	evidence("cron.txt", listing);
	const row = await ctx.waitFor("the page's loop row says no model call while the gate says the same", () => {
		const t = page(`(document.querySelector(${JSON.stringify(`#auto [data-loopx="${JOB}"]`)}) || {}).textContent || ""`);
		return { ok: new RegExp(`No model call while \`${GATE}\` says the same · last changed \\d\\d:\\d\\d`).test(t), last: t, value: t };
	}, 30000);
	ctx.browser("scrollintoview", `#auto [data-key="job:${JOB}"]`);
	shot("gate-row.png");
	const block = lastUser(ask);
	evidence("gate.txt", [`/cron for the loop:\n${listed(listing, LOOP)}`, `page row: ${row}`, `runs ${JSON.stringify(runs().map((r) => ({ startedAt: r.startedAt, ok: r.ok })))}`, `the first run's [gate] block:\n${block.slice(block.indexOf("[gate]"), block.indexOf("[/gate]") + "[/gate]".length)}`].join("\n\n"));
}
