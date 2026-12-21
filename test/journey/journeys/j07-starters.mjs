import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

export const id = "J7", title = "An empty project shows three starters", expect = "head", active = true, milestone = "M5", page = "new", tui = false, needs = ["agent-browser"];

/** The line under the cards spans their row: the slot is a grid of card columns, and a child
that is not a card would be placed in one of them — the find-the-rest line read as a ragged
narrow strip until it spanned. */
function spanningLine(page) {
	const span = page(`(() => { const slot = document.getElementById("startersSlot"); const note = [...slot.children].find((c) => c.classList.contains("im")); const card = slot.querySelector("[data-starter]"); if (!note || !card) return { missing: true }; return { note: note.getBoundingClientRect().width, card: card.getBoundingClientRect().width, slot: slot.getBoundingClientRect().width }; })()`);
	if (span.missing || span.note < span.slot - 20 || span.note < span.card * 1.5) throw new Error(`the line under the starters does not span their row: ${JSON.stringify(span)}`);
}

export async function run(ctx) {
	const jobsFile = path.join(ctx.boot.loopsDir, "jobs.json");
	const jobs = () => (fs.existsSync(jobsFile) ? JSON.parse(fs.readFileSync(jobsFile, "utf8")).jobs ?? [] : []);
	const bytes = () => (fs.existsSync(jobsFile) ? fs.readFileSync(jobsFile, "utf8") : "absent");
	/** A value the page computes, read back through agent-browser's eval (which prints it as JSON). */
	const page = (expr) => JSON.parse(JSON.parse(ctx.browser("eval", `JSON.stringify(${expr})`).trim()));
	const starters = () => page(`[...document.querySelectorAll("#startersSlot [data-starter]")].map((c) => ({ name: c.dataset.starter, text: c.textContent, add: (() => { const b = c.querySelector('[data-act="add"]'); return b ? { text: b.textContent, disabled: b.disabled } : null; })() }))`);
	const asking = () => page(`document.getElementById("ask").open ? document.getElementById("ask").textContent : ""`);
	const shot = (name) => {
		const file = path.join(ctx.dir, name);
		ctx.browser("screenshot", file);
		ctx.addEvidence(file);
	};

	// 1. A project with no loop and no rule: three starters, each its name, one line and Add.
	ctx.browser("open", `${ctx.boot.url}?token=${ctx.boot.token}`);
	const offered = await ctx.waitFor("three starters", () => {
		const now = starters();
		return { ok: now.length === 3, last: now, value: now };
	}, 30000);
	const order = offered.map((s) => s.name).join(",");
	if (order !== "daily-digest,pr-watch,changelog-draft") throw new Error(`the starters are not in the design's order: ${order}`);
	for (const s of offered) if (!s.text.startsWith(s.name) || s.text.includes("reads only") || !s.add || s.add.text !== "Add") throw new Error(`a starter that is not its name, one line and Add: ${JSON.stringify(s)}`);
	if (page(`document.querySelectorAll(".seenline").length`) !== 0) throw new Error("a New since you last looked line in a project where nothing ran");
	// The line under the cards spans their row (spanningLine below).
	spanningLine(page);
	shot("starters.png");

	// On a phone, the same empty project is one column at the window's width (#438): the conversation,
	// its starters and the composer are not squeezed into the desktop rail's 56 px column.
	ctx.browser("set", "viewport", "390", "844");
	const phone = await ctx.waitFor("the first run at the phone's width", () => {
		const now = page(`{ columns: getComputedStyle(document.body).gridTemplateColumns, main: document.querySelector("main").getBoundingClientRect().width, card: Math.min(...[...document.querySelectorAll("#startersSlot .starter")].map((c) => c.getBoundingClientRect().width)), input: document.getElementById("input").getBoundingClientRect().width, width: innerWidth, loops: document.body.dataset.loops, pane: document.body.dataset.pane }`);
		return { ok: now.width === 390 && now.loops === "none" && now.pane === "chat" && now.main === 390, last: now, value: now };
	}, 30000);
	if (phone.columns.split(" ").length !== 1 || phone.card < 300 || phone.input < 250) throw new Error(`the phone's first run is not one column at its width: ${JSON.stringify(phone)}`);
	shot("phone-first-run.png");
	// The phone's header names Steps and keeps it, ⋯ and the title on one row inside the window (#446).
	const head = page(`(() => { const h = document.querySelector("header"), e = document.getElementById("expand"), m = document.getElementById("more"), r = (x) => x.getBoundingClientRect(); return { steps: e.textContent, stepsRight: r(e).right, moreRight: r(m).right, mid: [e, m, h.querySelector("b")].map((x) => r(x).top + r(x).height / 2), overflow: h.scrollWidth - h.clientWidth }; })()`);
	const misaligned = Math.max(...head.mid) - Math.min(...head.mid) > 2;
	if (!/Steps$/.test(head.steps) || head.overflow > 0 || head.moreRight > 390 || misaligned) {
		throw new Error(`the phone's header is not one labelled row: ${JSON.stringify(head)}`);
	}
	ctx.browser("set", "viewport", "1280", "633");

	// 2. Add changelog-draft: the wizard's one question, the install confirmation, as this page's dialog.
	const before = bytes();
	const add = `#startersSlot [data-starter="changelog-draft"] [data-act="add"]`;
	ctx.browser("click", add);
	await ctx.waitFor("the install confirmation", () => {
		const text = asking();
		return { ok: text.includes("Install recipe changelog-draft") && text.includes('"report"'), last: text };
	}, 60000);
	shot("starter-confirm.png");
	// Closed by clicking outside it: nothing is installed. Add stays inert — the prompt's return was
	// the queueing, not the install, and a second press in the minutes the wizard runs would send the
	// whole handoff again (#782). The retry is the reload.
	ctx.browser("mouse", "move", "3", "3");
	ctx.browser("mouse", "down");
	ctx.browser("mouse", "up");
	await ctx.waitFor("Add inert after the box closed", () => {
		const now = starters().find((s) => s.name === "changelog-draft");
		return { ok: asking() === "" && !!now?.add && now.add.disabled, last: now };
	}, 30000);
	if (bytes() !== before) throw new Error(`jobs.json changed though the box was closed: ${bytes()}`);
	ctx.browser("open", `${ctx.boot.url}?token=${ctx.boot.token}`);
	await ctx.waitFor("the reload offers Add again", () => {
		const now = starters().find((s) => s.name === "changelog-draft");
		return { ok: !!now?.add && now.add.text === "Add" && !now.add.disabled, last: now };
	}, 30000);

	// 3. Add again and say yes: the loop exists, in this project, and the starters go.
	ctx.browser("click", add);
	await ctx.waitFor("the install confirmation again", () => ({ ok: asking().includes("Install recipe changelog-draft"), last: asking() }), 60000);
	ctx.browser("click", "#askOk");
	const job = await ctx.waitFor("the recipe's job in jobs.json", () => {
		const found = jobs().find((j) => j.recipe === "changelog-draft");
		return { ok: !!found, last: jobs().map((j) => j.name), value: found };
	}, 60000);
	if (fs.realpathSync(job.cwd) !== fs.realpathSync(ctx.boot.project)) throw new Error(`the job is not in the project: ${job.cwd}`);
	// A new page conversation pi has not saved (Add is a command, not a message): the loop is the project's.
	if (job.createdBy !== undefined) throw new Error(`the loop names a conversation that was never saved: ${JSON.stringify(job.createdBy)}`);
	await ctx.waitFor("the loops rail lists it and the starters are gone", () => {
		const now = page(`{ starters: document.querySelectorAll("#startersSlot [data-starter]").length, away: document.querySelectorAll(".seenline").length, rail: document.getElementById("loops").textContent.includes("changelog-draft") }`);
		return { ok: now.starters === 0 && now.away === 0 && now.rail, last: now };
	}, 45000);
	shot("starter-add.png");

	// 4. The upgrade's pause, with that loop on: a phone opened with no pane named says so at the top
	// of the inbox, with Resume, and lights the Inbox dot, not only in Chat's line (#437).
	const hold = path.join(ctx.boot.loopsDir, "upgrade-hold.json");
	fs.writeFileSync(hold, `${JSON.stringify({ at: new Date().toISOString() })}\n`);
	ctx.browser("set", "viewport", "390", "844");
	ctx.browser("open", `${ctx.boot.url}?token=${ctx.boot.token}`);
	// The page stays in Chat; the Inbox tab's dot says it, and the person goes to Inbox (#452).
	await ctx.waitFor("the Inbox tab's dot, in Chat", () => {
		const now = page(`{ pane: document.body.dataset.pane, dot: !document.getElementById("tabDot").hidden }`);
		return { ok: now.pane === "chat" && now.dot, last: now };
	}, 30000);
	ctx.browser("click", "#tabInbox");
	const said = await ctx.waitFor("the paused line at the top of the phone's inbox", () => {
		const now = page(`(() => { const n = document.getElementById("pausedNote"); const r = n.getBoundingClientRect(); return { pane: document.body.dataset.pane, text: n.hidden ? "" : n.textContent, h: r.height, w: r.width, dot: !document.getElementById("tabDot").hidden, first: n.parentElement.firstElementChild === n, resume: !!n.querySelector("button") }; })()`);
		return { ok: now.pane === "inbox" && now.text.startsWith("pi-loops is paused after the upgrade") && now.h > 0 && now.dot && now.resume, last: now, value: now };
	}, 30000);
	if (!said.first || said.w < 300) throw new Error(`the paused line is not the inbox's first, full-width line: ${JSON.stringify(said)}`);
	shot("phone-paused.png");
	fs.rmSync(hold, { force: true });

	// 5. pi-loops stops under an open phone inbox: the inbox says it is reconnecting and that its buttons
	// are off, where Chat's line cannot be seen (#455). Started again, it serves the page on the port it
	// had, so the open page finds it and the line goes without a reload.
	const cli = (verb) => spawnSync(path.join(ctx.boot.root, "bin", "pi-loops"), [verb], { cwd: ctx.boot.project, env: ctx.boot.env, encoding: "utf8", timeout: 30000 });
	cli("stop");
	const lost = await ctx.waitFor("the reconnecting line at the top of the phone's inbox", () => {
		const now = page(`(() => { const n = document.getElementById("pausedNote"); const r = n.getBoundingClientRect(); return { pane: document.body.dataset.pane, text: n.hidden ? "" : n.textContent, top: r.top, bottom: r.bottom, h: innerHeight }; })()`);
		return { ok: now.pane === "inbox" && now.text.startsWith("pi-loops stopped or cannot be reached. Reconnecting… Actions are off"), last: now, value: now };
	}, 60000);
	if (!(lost.top >= 0 && lost.bottom <= lost.h)) throw new Error(`the reconnecting line is not in the first view: ${JSON.stringify(lost)}`);
	shot("phone-reconnecting.png");
	const started = cli("start");
	if (started.status !== 0) throw new Error(`pi-loops start: ${started.stdout}${started.stderr}`);
	await ctx.waitFor("the open page reconnected, its line gone", () => {
		const now = page(`document.getElementById("pausedNote").hidden ? "" : document.getElementById("pausedNote").textContent`);
		return { ok: now === "", last: now };
	}, 90000);
}
