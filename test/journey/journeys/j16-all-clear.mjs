import * as fs from "node:fs";
import * as path from "node:path";

export const id = "J16", title = "An empty inbox says what watches", expect = "head", active = true;
export const milestone = "M7", page = "new", tui = false, needs = ["agent-browser"];

const JOB = "cron-16a16a16";
const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();

/** One healthy daily loop in the page's project, a run of it with no findings, and an empty inbox (#484). */
export function seed(dirs) {
	// Daily and made a minute ago, with no catch-up: nothing runs while the journey looks.
	const job = {
		id: JOB, name: "daily-digest", schedule: { kind: "every", ms: 86_400_000 }, stateful: true, prompt: "look around",
		cwd: dirs.project, enabled: true, catchUp: false, createdAt: ago(1),
	};
	fs.writeFileSync(path.join(dirs.loops, "jobs.json"), JSON.stringify({ version: 3, jobs: [job] }));
	const run = {
		runId: "seeded-16-1", jobId: JOB, stateful: true, cwd: dirs.project, pid: 1, startedAt: ago(40), finishedAt: ago(39),
		ok: true, findings: 0, droppedFindings: 0, stateUpdated: false,
	};
	fs.writeFileSync(path.join(dirs.loops, "runs.jsonl"), `${JSON.stringify(run)}\n`);
	fs.writeFileSync(path.join(dirs.loops, "inbox.jsonl"), "");
}

export async function run(ctx) {
	/** A value the page computes, read back through agent-browser's eval (which prints it as JSON). */
	const page = (expr) => JSON.parse(JSON.parse(ctx.browser("eval", `JSON.stringify(${expr})`).trim()));
	const shot = (name) => {
		const file = path.join(ctx.dir, name);
		ctx.browser("screenshot", file);
		ctx.addEvidence(file);
	};
	const said = /^Nothing needs you\. daily-digest is watching · next (tomorrow )?\d\d:\d\d\.$/;
	const line = () => page(`(() => {
		const n = document.getElementById("allClear");
		const r = n.getBoundingClientRect();
		const cards = document.querySelectorAll(":is(#needsSlot,#cardsSlot) [data-inb]").length;
		const text = n.hidden ? "" : n.textContent;
		return { pane: document.body.dataset.pane, text, top: r.top, bottom: r.bottom, h: r.height, vh: innerHeight, cards };
	})()`);
	const check = (now, where) => {
		if (now.cards !== 0) throw new Error(`${where}: the inbox has cards: ${JSON.stringify(now)}`);
		const seen = now.h > 0 && now.top >= 0 && now.bottom <= now.vh;
		if (!seen) throw new Error(`${where}: the all-clear line is not in the first view: ${JSON.stringify(now)}`);
	};

	// 1. A desk: the empty inbox says that nothing needs the person, which loop watches, and its next run.
	ctx.browser("set", "viewport", "1400", "850");
	ctx.browser("open", `${ctx.boot.url}?token=${ctx.boot.token}#inbox`);
	const desk = await ctx.waitFor("the all-clear line on a desk", () => {
		const now = line();
		return { ok: said.test(now.text), last: now, value: now };
	}, 30000);
	check(desk, "desk");
	shot("desk-all-clear.png");

	// 2. A phone: the same line in the Inbox pane, with no switch to Loops.
	ctx.browser("set", "viewport", "390", "844");
	ctx.browser("open", `${ctx.boot.url}?token=${ctx.boot.token}#inbox`);
	const phone = await ctx.waitFor("the all-clear line on a phone", () => {
		const now = line();
		return { ok: now.pane === "inbox" && said.test(now.text), last: now, value: now };
	}, 30000);
	check(phone, "phone");
	shot("phone-all-clear.png");
}
