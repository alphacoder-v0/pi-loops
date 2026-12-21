import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

export const id = "J9", title = "Stop a running background run from the page", expect = "head", active = true, milestone = "M7", page = "new", tui = false, needs = ["agent-browser"];

const LOOP = "cron-9a9a9a9a";
const SPARE = "cron-9b9b9b9b";
const WAITING = "cron-9c9c9c9c";
const job = (id, name, cwd) => ({ id, name, schedule: { kind: "every", ms: 10 * 60_000 }, stateful: true, prompt: "wait for the build, then report", cwd, enabled: true, catchUp: true, createdAt: new Date(Date.now() - 20 * 60_000).toISOString() });

/** Two loops due at once; the stand-in answers each run with one `sleep 120`, which holds it open until stopped. */
export function seed(dirs) {
	fs.writeFileSync(path.join(dirs.loops, "config.toml"), "[queue]\nmax_active_runs = 2\n");
	const jobs = [job(LOOP, "pr-watch", dirs.project), job(SPARE, "nightly", dirs.project),
		job(WAITING, "dependency-audit", dirs.project)];
	fs.writeFileSync(path.join(dirs.loops, "jobs.json"), JSON.stringify({ version: 3, jobs }));
	return { modelEnv: { FAKE_MODEL_TOOL_COMMAND: "sleep 120" } };
}

const jsonl = (file) => { try { return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; /* a line still being written */ } }); } catch { return []; /* not written yet */ } };

export async function run(ctx) {
	const loops = ctx.boot.loopsDir;
	// What runs is what `pi-loops status` says runs: `running <loop> (<the start of the run's id>) since …`, by loop.
	const running = () => {
		const said = spawnSync(path.join(ctx.boot.root, "bin", "pi-loops"), ["status"], { cwd: ctx.boot.project, env: ctx.boot.env, encoding: "utf8", timeout: 20000 }).stdout ?? "";
		return Object.fromEntries([...said.matchAll(/^  running (\S+) \((run-[0-9a-f]+)\) since /gm)].map((m) => [m[1], m[2]]));
	};
	const runs = (id) => jsonl(path.join(loops, "runs.jsonl")).filter((r) => r.jobId === id);
	const page = (expr) => JSON.parse(JSON.parse(ctx.browser("eval", `JSON.stringify(${expr})`).trim()));
	const row = (id) => `#auto [data-loopx="${id}"]`;
	const rowText = (id) => page(`(document.querySelector(${JSON.stringify(row(id))}) || {}).textContent || ""`);
	const shot = (name) => {
		const file = path.join(ctx.dir, name);
		ctx.browser("screenshot", file);
		ctx.addEvidence(file);
	};

	// 1. Both loops are running in the background, each held by its sleep.
	const run = await ctx.waitFor("both loops running", () => { const now = running(); return { ok: !!now["pr-watch"] && !!now.nightly, last: now, value: now["pr-watch"] }; }, 90000);
	ctx.browser("set", "viewport", "1280", "800");
	ctx.browser("open", `${ctx.boot.url}?token=${ctx.boot.token}`);
	await ctx.waitFor("Stop this run on the loop's row", () => page(`!!document.querySelector(${JSON.stringify(`${row(LOOP)} button[data-act=stop]`)})`), 30000);
	shot("stop-row.png");

	// Waiting work survives reload. The queue is usable by keyboard and fits a narrow phone.
	const summary = "#automationQueue summary";
	const cancel = "#automationQueue button[data-act=aq-cancel]";
	const summaryText = () => page('document.querySelector("#automationQueue")?.textContent || ""');
	await ctx.waitFor("one waiting automation", () => summaryText().includes("Running 2 · Waiting 1"), 15000);
	ctx.browser("reload");
	await ctx.waitFor("queue after reload", () => summaryText().includes("dependency-audit"), 15000);
	ctx.browser("focus", summary);
	ctx.browser("press", "Enter");
	await ctx.waitFor("expanded queue", () => page('!!document.querySelector("#automationQueue details[open]")'), 5000);
	if (!rowText(WAITING).includes("queued · position 1")) throw new Error("missing position on the waiting loop");
	await joinWaitingRun(ctx, loops, rowText);
	shot("automation-queue.png");
	ctx.browser("set", "viewport", "390", "844");
	ctx.browser("click", "#tabLoops");
	ctx.browser("focus", cancel);
	const fits = page(`(() => {
		const b = document.activeElement;
		const box = document.getElementById("automationQueue");
		return b.getAttribute("aria-label")?.includes("dependency-audit") &&
			box.scrollWidth <= box.clientWidth && b.getBoundingClientRect().height >= 32;
	})()`);
	if (!fits) throw new Error("the waiting row overflowed or its action was inaccessible");
	shot("phone-queue.png");
	ctx.browser("click", cancel);
	await ctx.waitFor("cancelled queue row", () => summaryText().includes("Running 2 · Waiting 0"), 10000);
	if (runs(WAITING).length) throw new Error("the cancelled run started");
	ctx.browser("click", summary);
	ctx.browser("set", "viewport", "1280", "800");

	// 2. Stop this run, then Keep running: the confirm closes, nothing is sent, the run goes on.
	ctx.browser("click", `${row(LOOP)} button[data-act=stop]`);
	const asked = await ctx.waitFor("the confirm", () => { const t = rowText(LOOP); return { ok: t.includes("Stop this run of pr-watch?"), last: t, value: t }; }, 10000);
	if (!asked.includes("The next run happens on schedule.")) throw new Error(`the confirm does not say when it runs next: ${asked}`);
	ctx.browser("click", `${row(LOOP)} button[data-act=stop-cancel]`);
	await new Promise((resolve) => setTimeout(resolve, 3000));
	const kept = running()["pr-watch"];
	if (kept !== run) throw new Error(`Keep running stopped the run: status says ${kept ?? "no run of pr-watch"}, not ${run}`);
	if (runs(LOOP).length) throw new Error(`a record after Keep running: ${JSON.stringify(runs(LOOP))}`);
	shot("stop-cancel.png");

	// 3. Stop this run, then Stop it: the record says a person stopped it, within 5 s.
	ctx.browser("click", `${row(LOOP)} button[data-act=stop]`);
	await ctx.waitFor("the confirm again", () => page(`!!document.querySelector(${JSON.stringify(`${row(LOOP)} button[data-act=stop-confirm]`)})`), 10000);
	const clicked = Date.now();
	ctx.browser("click", `${row(LOOP)} button[data-act=stop-confirm]`);
	const record = await ctx.waitFor("the stopped run's record", () => { const r = runs(LOOP).find((x) => x.runId.startsWith(run)); return { ok: !!r, last: runs(LOOP), value: r }; }, 10000);
	const tookMs = Date.now() - clicked;
	if (tookMs > 5000) throw new Error(`the run took ${tookMs}ms to end`);
	if (record.stoppedBy !== "person" || record.aborted !== true || record.error !== "stopped by a person") throw new Error(`the record does not say a person stopped it: ${JSON.stringify(record)}`);
	await ctx.waitFor("status lists no run of the loop", () => { const now = running(); return { ok: !now["pr-watch"], last: now }; }, 10000);
	await ctx.waitFor("the row says so", () => { const t = rowText(LOOP); return { ok: t.includes("Stopped by you."), last: t }; }, 15000);
	shot("stop.png");

	// That the slot is spent, and that no tick after the stop runs it again, is a scene with the clock
	// as a parameter: [stop-spends-slot] in test/clock-scenes.test.ts.
	const evidence = path.join(ctx.dir, "stop.txt");
	fs.writeFileSync(evidence, `clicked -> record ${tookMs}ms\nrecord ${JSON.stringify(record)}\n`);
	ctx.addEvidence(evidence);

	// 4. A phone: the other loop's confirm fits, nothing scrolls sideways, buttons are at least 32 px tall.
	ctx.browser("set", "viewport", "390", "844");
	ctx.browser("click", "#tabLoops");
	await ctx.waitFor("the Loops pane", () => page(`document.body.dataset.pane === "loops"`), 10000);
	if (!running().nightly) throw new Error("the second loop is no longer running");
	ctx.browser("click", `${row(SPARE)} button[data-act=stop]`);
	await ctx.waitFor("the confirm on a phone", () => page(`!!document.querySelector(${JSON.stringify(`${row(SPARE)} button[data-act=stop-confirm]`)})`), 10000);
	const sizes = page(`({ page: document.documentElement.scrollWidth, buttons: [...document.querySelectorAll(${JSON.stringify(`${row(SPARE)} button`)})].map((b) => { const r = b.getBoundingClientRect(); return { h: r.height, right: r.right }; }) })`);
	if (sizes.page > 390) throw new Error(`the page scrolls sideways at 390px: ${JSON.stringify(sizes)}`);
	if (sizes.buttons.length < 2 || sizes.buttons.some((b) => b.h < 32 || b.right > 390)) throw new Error(`a button is under 32px or off the screen: ${JSON.stringify(sizes)}`);
	shot("phone-stop.png");
	ctx.browser("click", `${row(SPARE)} button[data-act=stop-cancel]`);
}

async function joinWaitingRun(ctx, loops, rowText) {
	const waitingRows = () => jsonl(path.join(loops, "requests", `@${WAITING}.jsonl`));
	const original = waitingRows()[0];
	for (let i = 0; i < 2; i++) {
		ctx.browser("click", `#auto [data-run="${WAITING}"]`);
		await ctx.waitFor("joined waiting run", () => rowText(WAITING).includes("position 1. One result in Chat."), 10000);
	}
	const after = waitingRows();
	if (after.length !== 1 || after[0].id !== original.id || after[0].source !== original.source ||
		after[0].created_at !== original.created_at || !after[0].payload.requested_by) {
		throw new Error("the clicks must keep the original waiting run and its card recipient");
	}
}
