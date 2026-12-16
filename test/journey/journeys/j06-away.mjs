import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { openTerminal } from "../terminal.mjs";

const A = "cron-journey-away-a";
const B = "cron-journey-away-b";
const C = "cron-journey-away-c";
const hex = (n) => n.toString(16).padStart(32, "0");

export const id = "J6", title = "Leave and come back; the new line marks what came, per project", expect = "head", active = true, milestone = "M5", page = "attach", tui = true, needs = ["agent-browser"];

export async function run(ctx) {
	const loops = ctx.boot.loopsDir;
	const project = ctx.boot.project;
	const mine = ctx.boot.sessionId;
	if (!mine) throw new Error("the terminal's conversation has no id");
	/** A value the page computes, read back through agent-browser's eval (which prints it as JSON). */
	const page = (expr) => JSON.parse(JSON.parse(ctx.browser("eval", `JSON.stringify(${expr})`).trim()));
	const lines = () => page(`[...document.querySelectorAll(".seenline")].filter((l) => l.querySelector("h4")).map((l) => ({ slot: l.parentElement.id, next: l.nextElementSibling?.dataset.inb ?? l.nextElementSibling?.textContent, buttons: [...l.querySelectorAll("button")].map((b) => b.textContent), text: l.textContent }))`);
	const shot = (name) => {
		const file = path.join(ctx.dir, name);
		ctx.browser("screenshot", file);
		ctx.addEvidence(file);
	};
	/** The terminal's screen with wrapped lines joined and runs of space collapsed. */
	const screen = () => ctx.term.screen({ history: 200, joined: true }).replace(/\s+/g, " ");
	const starts = () => fs.readdirSync(path.join(loops, "logs")).reduce((n, f) => n + (fs.readFileSync(path.join(loops, "logs", f), "utf8").match(/session start:/g) ?? []).length, 0);
	/** Start the terminal's pi again on the same conversation: its session-start line is the one to read. */
	const restartTerminal = async () => {
		const was = starts();
		ctx.term.stop();
		ctx.term = openTerminal({
			dir: path.join(ctx.dir, `terminal-${was}`),
			command: [path.join(ctx.boot.root, "bin", "pi-loops"), "--tui", "--no-extensions", "-e", ctx.boot.product, "--model", "fake/fake-model", "--session", mine],
			cwd: project,
			env: ctx.boot.env,
		});
		await ctx.waitFor("the terminal's pi started again", () => ({ ok: starts() > was, last: starts() }), 30000);
	};

	ctx.browser("open", `${ctx.boot.pageUrl}?token=${ctx.boot.token}`);
	await ctx.waitFor("the page", () => page(`!!document.getElementById("cardsSlot")`), 30000);
	// The cursor is yesterday in the browser's own time zone.
	const cursor = page(`(() => { const n = new Date(); return new Date(n.getFullYear(), n.getMonth(), n.getDate() - 1, 23, 10).toISOString(); })()`);
	const after = (m) => new Date(Date.now() - m * 60_000).toISOString();

	// The project has two reporting loops and a third whose last three runs failed before the cursor.
	fs.writeFileSync(path.join(loops, "jobs.json"), JSON.stringify({ version: 3, jobs: [
		{ id: A, name: "away-a", schedule: { kind: "every", ms: 3_600_000 }, stateful: true, prompt: "look around", cwd: project, enabled: true, catchUp: true, createdAt: after(120), createdBy: { sessionId: mine, cwd: project } },
		{ id: B, name: "pr-watch", recipe: "pr-watch", schedule: { kind: "every", ms: 3_600_000 }, stateful: true, prompt: "watch", cwd: project, enabled: false, catchUp: false, createdAt: after(120), createdBy: { sessionId: "conversation-b", cwd: project } },
		{ id: C, name: "stalled-watch", schedule: { kind: "every", ms: 86_400_000 }, stateful: true, prompt: "watch", cwd: project, enabled: true, catchUp: false, createdAt: after(1), createdBy: { sessionId: mine, cwd: project } },
	] }));
	fs.writeFileSync(path.join(loops, "seen.json"), JSON.stringify({ v: 2, projects: { [fs.realpathSync(project)]: cursor }, sessions: {} }));
	const run = (n, over) => JSON.stringify({ runId: `seeded-${n}`, jobId: A, stateful: true, cwd: project, pid: 1, startedAt: after(31), finishedAt: after(30), ok: true, findings: 0, droppedFindings: 0, stateUpdated: false, forSession: mine, ...over });
	const pastFailures = [3, 2, 1].map((n) => {
		const at = new Date(Date.parse(cursor) - n * 60_000).toISOString();
		return run(10 + n, { jobId: C, ok: false, error: "probe failed", startedAt: at, finishedAt: at });
	});
	fs.writeFileSync(path.join(loops, "runs.jsonl"), [...pastFailures, run(0, { finishedAt: new Date(Date.parse(cursor) - 60_000).toISOString() }), run(1, { ok: false, error: "boom" }), run(2, {}), run(3, { jobId: B, forSession: "conversation-b", findings: 2 }), run(4, { jobId: B, forSession: "conversation-b" })].join("\n") + "\n");
	const finding = (n, over) => JSON.stringify({ id: `inb-${hex(0xb0 + n)}`, created_at: after(20), status: "new", kind: "news", source: "cron:away-a", run_id: "seeded-1", cwd: project, text: `finding ${n}`, verified: null, dismiss_reason: null, job_id: A, session_id: mine, ...over });
	fs.writeFileSync(path.join(loops, "inbox.jsonl"), [
		finding(1, {}),
		finding(2, { source: "cron:pr-watch", job_id: B, run_id: "seeded-3", session_id: "conversation-b", text: "PR #7 has a red check" }),
		finding(3, { kind: "checkpoint", text: "#14 is ready — recommend merging · waits: your review · if not: it stays open" }),
	].join("\n") + "\n");

	// One real run of this conversation's loop, by pi-loops in the background: a written record counts too.
	const start = spawnSync(path.join(ctx.boot.root, "bin", "pi-loops"), ["start"], { cwd: project, env: ctx.boot.env, encoding: "utf8", timeout: 10000 });
	if (start.error) throw start.error;
	if (start.status !== 0 && !/already running|a start is in progress/.test(start.stdout)) throw new Error(`pi-loops start exited ${start.status}: ${start.stdout}${start.stderr}`);
	const real = await ctx.waitFor("the loop's real run in runs.jsonl", () => {
		const recs = fs.readFileSync(path.join(loops, "runs.jsonl"), "utf8").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; /* a line still being written */ } });
		const found = recs.find((r) => r.jobId === A && !String(r.runId).startsWith("seeded-"));
		return { ok: !!found, last: recs.length, value: found };
	}, 120000);
	const failed = 1 + (!real.ok && !real.aborted ? 1 : 0);

	// The cards came after the page opened, so it stayed in the conversation and the rail's dot says
	// they are there: the rail's Inbox goes home to them.
	ctx.browser("click", "#railList");
	// The page marks new cards in each group, newest first; only its first line carries Mark project seen.
	const shown = await ctx.waitFor("the new lines", () => {
		const now = lines();
		return { ok: now.length === 2 && now.some((l) => l.slot === "needsSlot" && l.next === `inb-${hex(0xb3)}` && l.buttons.join("|") === "Mark project seen") && now.some((l) => l.slot === "cardsSlot" && l.next === `inb-${hex(0xb2)}` && l.buttons.length === 0), last: now, value: now };
	}, 45000);
	if (shown.some((l) => /\d/.test(l.text))) throw new Error(`a line shows a count: ${JSON.stringify(shown)}`);
	if (page(`document.getElementById("needsSlot").textContent.includes("stalled-watch")`)) throw new Error("A failure appeared among pending decisions.");
	shot("new-line.png");

	// Home puts the Loops rail away behind one line (#467): it counts the loops and the failing one,
	// and a click opens the rail beside the inbox; the rail button puts it away again.
	const rail = () => page(`(() => { const s = document.getElementById("loopsSummary"); return { line: s.hidden ? "" : s.textContent, shown: getComputedStyle(document.getElementById("loops")).display !== "none" }; })()`);
	const folded = rail();
	if (folded.shown || !/^\d+ loops? · 1 failing/.test(folded.line)) throw new Error(`home does not put the rail away behind its line: ${JSON.stringify(folded)}`);
	ctx.browser("click", "#loopsSummary");
	await ctx.waitFor("the rail beside the inbox", () => { const now = rail(); return { ok: now.shown && now.line === "", last: now }; }, 10000);
	shot("home-rail-open.png");
	ctx.browser("click", "#drawer");
	await ctx.waitFor("the rail put away again", () => { const now = rail(); return { ok: !now.shown && now.line !== "", last: now }; }, 10000);

	// The terminal's session-start line: the same counts.
	await restartTerminal();
	const line = await ctx.waitFor("the terminal's since-you-looked line", () => {
		const now = screen();
		const m = /\[inbox\] since you last looked \([^)]*\): \d+ loop runs?[^—]*— \/inbox/.exec(now);
		return { ok: !!m, last: now.slice(-600), value: m?.[0] };
	}, 30000);
	const counts = `5 loop runs (${failed} failed), 3 new findings (2 from this conversation)`;
	if (!line.includes(counts)) throw new Error(`the terminal counts differently: ${line} (wanted ${counts})`);
	fs.writeFileSync(path.join(ctx.dir, "terminal-line.txt"), `${line}\n`);
	ctx.addEvidence(path.join(ctx.dir, "terminal-line.txt"));

	// Mark project seen uses the latest answer, so wait until the page asked after the real run ended.
	await ctx.waitFor("the page's answer newer than the real run", () => {
		const asOf = page(`typeof inboxAnswer === "object" && inboxAnswer && inboxAnswer.away ? inboxAnswer.away.asOf : null`);
		return { ok: !!asOf && Date.parse(asOf) > Date.parse(real.finishedAt), last: asOf };
	}, 60000);
	ctx.browser("click", `.seenline [data-act="seen"]`);
	await ctx.waitFor("the lines gone", () => ({ ok: lines().length === 0, last: lines() }), 30000);
	ctx.browser("open", `${ctx.boot.pageUrl}?token=${ctx.boot.token}`);
	await ctx.waitFor("the page again", () => page(`!!document.getElementById("cardsSlot") && document.querySelectorAll(":is(#needsSlot,#cardsSlot) [data-inb]").length >= 3`), 30000);
	if (lines().length !== 0) throw new Error(`the lines returned after a reload: ${JSON.stringify(lines())}`);
	const stored = JSON.parse(fs.readFileSync(path.join(loops, "seen.json"), "utf8")).projects[fs.realpathSync(project)];
	if (!(Date.parse(stored) > Date.parse(cursor))) throw new Error(`seen.json was not moved: ${stored}`);

	// The terminal again: nothing new, so no line.
	await restartTerminal();
	await new Promise((r) => setTimeout(r, 4000));
	const quiet = screen();
	if (quiet.includes("[inbox] since you last looked")) throw new Error(`the terminal still says what the page marked seen: ${quiet.slice(-600)}`);
	fs.writeFileSync(path.join(ctx.dir, "seen-sync.txt"), `${screen()}\nseen.json ${fs.realpathSync(project)}: ${stored}\n`);
	ctx.addEvidence(path.join(ctx.dir, "seen-sync.txt"));

	// A finding after the mark: one finding, and no run counted again.
	fs.appendFileSync(path.join(loops, "inbox.jsonl"), `${finding(4, { created_at: new Date().toISOString(), session_id: "conversation-b", source: "cron:pr-watch", job_id: B, text: "PR #8 has a conflict" })}\n`);
	ctx.browser("open", `${ctx.boot.pageUrl}?token=${ctx.boot.token}`);
	// Opened with something new, the page stays where it opened and lights the rail's Inbox dot; the
	// person goes home (#452).
	await ctx.waitFor("the Inbox dot, in the conversation", () => {
		const now = page(`{ pane: document.body.dataset.pane, dot: !document.getElementById("railDot").hidden }`);
		return { ok: now.pane === "chat" && now.dot, last: now };
	}, 30000);
	ctx.browser("click", "#railList");
	const fresh = await ctx.waitFor("the one new line, at home", () => {
		const now = lines();
		return { ok: page(`document.body.dataset.pane`) === "inbox" && now.length === 1 && now[0].slot === "cardsSlot" && now[0].next === `inb-${hex(0xb4)}`, last: now, value: now };
	}, 45000);
	if (fresh[0].buttons.join("|") !== "Mark project seen") throw new Error(`the line's buttons: ${fresh[0].buttons.join("|")}`);
	const afterNew = page(`(() => { const l = [...document.querySelectorAll(".seenline")].find((x) => x.querySelector("h4")); return l?.nextElementSibling?.nextElementSibling?.dataset.inb; })()`);
	if (afterNew !== `inb-${hex(0xb2)}`) throw new Error(`the older card does not follow the new one: ${afterNew}`);
	shot("new-line-after.png");
	// A loop a person turned off offers Resume on its row (#443).
	const verbs = page(`Object.fromEntries([...document.querySelectorAll("#auto details.job")].map((d) => [
		d.querySelector("summary b").textContent,
		[...d.querySelector("summary").querySelectorAll("button")].map((b) => b.textContent)
			.filter((t) => t === "Run" || t === "Resume")
	]))`);
	if (JSON.stringify(verbs["pr-watch"]) !== '["Resume"]' || JSON.stringify(verbs["stalled-watch"]) !== '["Run"]') {
		throw new Error(`a loop row's verb does not follow its state: ${JSON.stringify(verbs)}`);
	}
	// A loop row's findings count leads home to that loop's findings (#442).
	const link = `[...document.querySelectorAll("#auto button.signal.count")].find((b) => b.closest("details").querySelector("summary b").textContent === "pr-watch")`;
	if (!page(`!!${link}`)) throw new Error(`no findings count on pr-watch's row: ${page(`document.getElementById("auto").textContent`)}`);
	ctx.browser("eval", `${link}.click()`);
	const filtered = await ctx.waitFor("pr-watch's findings, with Show all", () => {
		const now = page(`{ pane: document.body.dataset.pane, note: document.getElementById("loopFilter").hidden ? "" : document.getElementById("loopFilter").textContent, cards: [...document.querySelectorAll(":is(#needsSlot,#cardsSlot) [data-inb]")].map((c) => c.textContent) }`);
		return { ok: now.pane === "inbox" && now.note.startsWith("pr-watch's findings in this inbox") && now.cards.length > 0 && now.cards.every((t) => t.includes("pr-watch")), last: now, value: now };
	}, 30000);
	shot("loop-findings.png");
	ctx.browser("eval", `document.querySelector("#loopFilter button").click()`);
	await ctx.waitFor("every finding back after Show all", () => {
		const now = page(`{ note: document.getElementById("loopFilter").hidden, count: document.querySelectorAll(":is(#needsSlot,#cardsSlot) [data-inb]").length }`);
		return { ok: now.note && now.count > filtered.cards.length, last: now };
	}, 30000);
	// From home the rail's Conversation is one click back to this conversation, in the first view (#452).
	const back = page(`(() => { const r = document.getElementById("railChat").getBoundingClientRect(); return { label: document.getElementById("railChat").getAttribute("aria-label"), top: r.top, bottom: r.bottom, h: innerHeight }; })()`);
	if (back.label !== "Conversation" || !(back.top >= 0 && back.bottom <= back.h)) throw new Error(`no labelled way back in view: ${JSON.stringify(back)}`);
	ctx.browser("click", "#railChat");
	await ctx.waitFor("the conversation, from the rail", () => {
		const now = page(`{ pane: document.body.dataset.pane, main: getComputedStyle(document.querySelector("main")).display, lit: document.getElementById("railChat").classList.contains("on"), home: document.getElementById("railList").classList.contains("on"), focus: document.activeElement?.id }`);
		return { ok: now.pane === "chat" && now.main !== "none" && now.lit && !now.home && now.focus === "input", last: now };
	}, 30000);
	shot("rail-chat.png");
	ctx.browser("click", "#railList");
	await ctx.waitFor("home again", () => ({ ok: page(`document.body.dataset.pane`) === "inbox", last: page(`document.body.dataset.pane`) }), 30000);

	// The new line stays in view on a phone, with the first new card after it.
	ctx.browser("set", "viewport", "390", "844");
	ctx.browser("open", `${ctx.boot.pageUrl}?token=${ctx.boot.token}#inbox`);
	const phone = await ctx.waitFor("the new line on a phone", () => {
		const now = page(`(() => { const l = [...document.querySelectorAll(".seenline")].find((x) => x.querySelector("h4")); const next = l?.nextElementSibling; return { line: !!l && !!l.offsetParent, visible: !!l && l.getBoundingClientRect().top >= 0 && l.getBoundingClientRect().top < window.innerHeight, next: !!next && next.getBoundingClientRect().top < window.innerHeight, wide: document.documentElement.scrollWidth, width: window.innerWidth, pane: document.body.dataset.pane }; })()`);
		return { ok: now.line && now.visible && now.next && now.pane === "inbox", last: now, value: now };
	}, 30000);
	if (phone.wide > phone.width) throw new Error(`the page scrolls sideways at 390 px: ${phone.wide} > ${phone.width}`);
	shot("phone-new-line.png");

	// A loop that keeps failing is said at the inbox's top, in view at once, and leads to its card (#464).
	const failingLine = await ctx.waitFor("the failing loop's line at the inbox's top", () => {
		const now = page(`(() => { const n = document.getElementById("failingNote"); const r = n.getBoundingClientRect(); return { shown: !n.hidden && !!n.offsetParent, text: n.textContent, inView: r.top >= 0 && r.bottom <= innerHeight, dot: !document.getElementById("tabDot").hidden, title: document.title }; })()`);
		return { ok: now.shown && now.inView && /stalled-watch has failed 3 times in a row: probe failed/.test(now.text) && now.dot && now.title === "• pi-loops", last: now, value: now };
	}, 30000);
	if (/away-a|pr-watch/.test(failingLine.text)) throw new Error(`a loop that is not failing is named: ${failingLine.text}`);
	shot("phone-failing.png");
	ctx.browser("eval", `document.querySelector("#failingNote button").click()`);
	await ctx.waitFor("the failing loop's card in Loops", () => {
		const now = page(`({ pane: document.body.dataset.pane, open: !!document.querySelector('#auto details[data-key="job:${C}"]')?.open })`);
		return { ok: now.pane === "loops" && now.open, last: now };
	}, 30000);
	ctx.browser("click", "#tabInbox");
	await ctx.waitFor("the inbox again", () => ({ ok: page(`document.body.dataset.pane`) === "inbox", last: page(`document.body.dataset.pane`) }), 30000);

	// Between 761 and 1100 px the rail is a drawer: Open the loop opens it at that card and takes the
	// focus there, and the rail button says the drawer is open only while it is (#474).
	ctx.browser("set", "viewport", "1024", "800");
	ctx.browser("open", `${ctx.boot.pageUrl}?token=${ctx.boot.token}#inbox`);
	await ctx.waitFor("the failing line at 1024 px", () => ({ ok: page(`!document.getElementById("failingNote").hidden && document.getElementById("drawer").getAttribute("aria-expanded") === "false"`), last: page(`document.getElementById("drawer").getAttribute("aria-expanded")`) }), 30000);
	ctx.browser("click", "#failingNote button");
	const drawer = await ctx.waitFor("the drawer open at the failing loop", () => {
		const now = page(`(() => { const d = document.getElementById("loops"); const c = document.querySelector('#auto details[data-key="job:${C}"]'); const r = c?.getBoundingClientRect(); return { open: d.classList.contains("open"), visible: getComputedStyle(d).visibility === "visible", card: !!c?.open, inView: !!r && r.top >= 0 && r.bottom <= innerHeight + 1, focus: !!c && c.contains(document.activeElement), expanded: document.getElementById("drawer").getAttribute("aria-expanded") }; })()`);
		return { ok: now.open && now.visible && now.card && now.inView && now.focus && now.expanded === "true", last: now, value: now };
	}, 10000);
	shot("narrow-open-loop.png");
	ctx.browser("click", "#scrim");
	await ctx.waitFor("the drawer shut", () => ({ ok: page(`!document.getElementById("loops").classList.contains("open") && document.getElementById("drawer").getAttribute("aria-expanded") === "false"`), last: drawer }), 10000);
	// The Loops line opens the same drawer from the keyboard (#485): the line says it is open, the
	// focus goes into the drawer, and Escape shuts it and gives the focus back to the line.
	const lineState = () => page(`(() => {
		const s = document.getElementById("loopsSummary");
		const d = document.getElementById("loops");
		return {
			shown: !s.hidden, open: d.classList.contains("open"), visible: getComputedStyle(d).visibility === "visible",
			expanded: s.getAttribute("aria-expanded"), inside: d.contains(document.activeElement),
			onLine: document.activeElement === s, scrim: !document.getElementById("scrim").hidden,
		};
	})()`);
	await ctx.waitFor("the Loops line at 1024 px", () => {
		const now = lineState();
		return { ok: now.shown && !now.open && now.expanded === "false", last: now };
	}, 10000);
	page(`(document.getElementById("loopsSummary").focus(), true)`);
	ctx.browser("press", "Enter");
	const opened = await ctx.waitFor("the drawer open from the line", () => {
		const now = lineState();
		return { ok: now.open && now.visible && now.scrim && now.expanded === "true" && now.inside, last: now, value: now };
	}, 10000);
	shot("narrow-line-open.png");
	ctx.browser("press", "Escape");
	await ctx.waitFor("Escape shuts the drawer and the focus is back on the line", () => {
		const now = lineState();
		return { ok: !now.open && !now.scrim && now.expanded === "false" && now.onLine, last: { opened, now } };
	}, 10000);
	ctx.browser("set", "viewport", "390", "844");
	ctx.browser("open", `${ctx.boot.pageUrl}?token=${ctx.boot.token}#inbox`);
	await ctx.waitFor("the phone's inbox again", () => ({ ok: page(`document.body.dataset.pane`) === "inbox" && page(`!!document.querySelector("#cardsSlot [data-inb]")`), last: page(`document.body.dataset.pane`) }), 30000);

	const scrollFindings = Array.from({ length: 12 }, (_, i) => finding(i + 10, {
		created_at: new Date(Date.now() - (12 - i) * 1000).toISOString(),
		text: `scroll finding ${i + 10}`,
	}));
	fs.appendFileSync(path.join(loops, "inbox.jsonl"), `${scrollFindings.join("\n")}\n`);
	const anchorId = `inb-${hex(0xb0 + 19)}`;
	await ctx.waitFor("the middle Inbox card", () => {
		const ids = page(`[...document.querySelectorAll("#cardsSlot [data-inb]")].map((card) => card.dataset.inb)`);
		return { ok: ids.includes(anchorId), last: ids };
	}, 45000);
	const before = page(`(() => {
		const list = document.getElementById("lscroll");
		list.scrollTop = 0;
		const card = document.querySelector('#cardsSlot [data-inb="${anchorId}"]');
		const listRect = list.getBoundingClientRect();
		const cardRect = card.getBoundingClientRect();
		const max = list.scrollHeight - list.clientHeight;
		const target = cardRect.top - listRect.top - 12;
		list.scrollTop = Math.max(1, Math.min(target, max - 1));
		const moved = card.getBoundingClientRect();
		return { offset: moved.top - list.getBoundingClientRect().top, scrollTop: list.scrollTop, max, clientHeight: list.clientHeight };
	})()`);
	if (before.scrollTop <= 0 || before.scrollTop >= before.max || before.offset < 0 || before.offset >= before.clientHeight) {
		throw new Error(`the Inbox is not positioned at the middle card: ${JSON.stringify(before)}`);
	}
	const arrivedAt = Date.now();
	const newFindings = Array.from({ length: 9 }, (_, i) => finding(i + 22, {
		created_at: new Date(arrivedAt - (8 - i)).toISOString(),
		text: `arrival finding ${i + 22}`,
	}));
	fs.appendFileSync(path.join(loops, "inbox.jsonl"), `${newFindings.join("\n")}\n`);
	const newest = `inb-${hex(0xb0 + 30)}`;
	const arrived = await ctx.waitFor("the new batch at the head of News", () => {
		const now = page(`(() => {
			const list = document.getElementById("lscroll");
			const card = document.querySelector('#cardsSlot [data-inb="${anchorId}"]');
			const first = document.querySelector("#cardsSlot .icard.news");
			return { offset: card ? card.getBoundingClientRect().top - list.getBoundingClientRect().top : null, first: first?.dataset.inb };
		})()`);
		return { ok: now.first === newest, last: now, value: now };
	}, 45000);
	shot("inbox-refresh-anchor.png");
	if (arrived.offset === null || Math.abs(arrived.offset - before.offset) > 2) {
		throw new Error(`automatic Inbox refresh moved the visible card from ${before.offset} px to ${arrived.offset} px relative to the list`);
	}
	ctx.browser("click", "#projectActions > summary");
	await ctx.waitFor("Project actions opens", () => page(`document.getElementById("projectActions")?.open`), 15000);
	const menuText = page(`document.getElementById("projectActionsBody")?.textContent`);
	if (!menuText.includes("Tool approvals stay open.") || !menuText.includes("Dismiss open findings in this project")) throw new Error(`project action scope is unclear: ${menuText}`);
	ctx.browser("click", '#projectActionsBody [data-act="clear"]');
	const cleared = await ctx.waitFor("the selected project's bulk dismissal receipt", () => {
		const line = page(`document.querySelector('#projectActionsBody [role="status"]')?.textContent`);
		return { ok: line?.startsWith("Cleared "), last: line, value: line };
	}, 30000);
	if (!cleared) throw new Error("the project action did not report its receipt");
	ctx.term.stop();
}
