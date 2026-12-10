import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

export const id = "J15", title = "The page follows one project", expect = "head", active = true, milestone = "M7", page = "new", tui = false, needs = ["agent-browser"];

const ALPHA = "cron-15a15a15";
const BETA = "cron-15b15b15";
const hex = (n) => n.toString(16).padStart(32, "0");
const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();
// Daily and made a minute ago, with no catch-up: nothing runs while the journey looks.
const job = (id, name, cwd, over = {}) => ({ id, name, schedule: { kind: "every", ms: 86_400_000 }, stateful: true, prompt: "look around", cwd, enabled: true, catchUp: false, createdAt: ago(1), ...over });
const record = (n, jobId, cwd, over = {}) => JSON.stringify({ runId: `seeded-15-${n}`, jobId, stateful: true, cwd, pid: 1, startedAt: ago(40 - n), finishedAt: ago(39 - n), ok: true, findings: 0, droppedFindings: 0, stateUpdated: false, ...over });

/** Two projects: alpha-loop in the page's, beta-loop failing in `other`; runs of each loop today and one finding each. */
export function seed(dirs) {
	const other = path.join(path.dirname(dirs.project), "other");
	fs.mkdirSync(other, { recursive: true });
	spawnSync("git", ["init", "-q"], { cwd: other, stdio: "ignore", timeout: 10000 });
	fs.writeFileSync(path.join(dirs.loops, "jobs.json"), JSON.stringify({ version: 3, jobs: [
		job(ALPHA, "alpha-loop", dirs.project),
		job(BETA, "beta-loop", other),
	] }));
	// beta-loop's run that worked comes before its three failures: the streak at the end is what fails it.
	const runs = [record(1, ALPHA, dirs.project), record(2, BETA, other), ...[3, 4, 5].map((n) => record(n, BETA, other, { ok: false, error: "probe failed" }))];
	fs.writeFileSync(path.join(dirs.loops, "runs.jsonl"), runs.join("\n") + "\n");
	const finding = (n, jobId, name, cwd, run) => JSON.stringify({ id: `inb-${hex(0x150 + n)}`, created_at: ago(30), status: "new", kind: "news", source: `cron:${name}`, run_id: `seeded-15-${run}`, cwd, text: `${name} news`, verified: null, dismiss_reason: null, job_id: jobId });
	fs.writeFileSync(path.join(dirs.loops, "inbox.jsonl"), [finding(1, ALPHA, "alpha-loop", dirs.project, 1), finding(2, BETA, "beta-loop", other, 2)].join("\n") + "\n");
}

export async function run(ctx) {
	const loops = ctx.boot.loopsDir;
	/** A value the page computes, read back through agent-browser's eval (which prints it as JSON). */
	const page = (expr) => JSON.parse(JSON.parse(ctx.browser("eval", `JSON.stringify(${expr})`).trim()));
	const shot = (name) => {
		const file = path.join(ctx.dir, name);
		ctx.browser("screenshot", file);
		ctx.addEvidence(file);
	};
	const notes = [];
	const rail = () => page(`document.getElementById("auto").textContent`);
	const inbox = () => page(`[...document.querySelectorAll(":is(#needsSlot,#cardsSlot) [data-inb]")].map((c) => c.textContent).join(" | ")`);
	const picked = () => page(`document.getElementById("project").value`);
	// The option's value as the page lists it: on a Mac the project key may be a realpath.
	const otherValue = () => page(`([...document.getElementById("project").options].map((o) => o.value).find((v) => /[\\\\/]other$/.test(v)) || "")`);
	const pick = async (value) => {
		const said = ctx.browser("select", "#project", value);
		if (picked() !== value) {
			notes.push(`agent-browser select left the picker on ${picked()} (${String(said).trim()}); set through eval`);
			page(`(() => { const p = document.getElementById("project"); p.value = ${JSON.stringify(value)}; p.dispatchEvent(new Event("change")); return true; })()`);
		}
	};
	const jobs = () => JSON.parse(fs.readFileSync(path.join(loops, "jobs.json"), "utf8")).jobs;

	// 1. A desk at home: the conversation's project and its loop.
	ctx.browser("set", "viewport", "1280", "800");
	ctx.browser("open", `${ctx.boot.url}?token=${ctx.boot.token}#inbox`);
	await ctx.waitFor("alpha-loop in the rail", () => { const t = rail(); return { ok: t.includes("alpha-loop"), last: t }; }, 30000);
	await ctx.waitFor("alpha-loop's finding alone in the Inbox", () => { const t = inbox(); return { ok: t.includes("alpha-loop news") && !t.includes("beta-loop news"), last: t }; }, 20000);
	const home = picked();
	const other = await ctx.waitFor("the other project in the picker", () => { const v = otherValue(); return { ok: !!v, last: v, value: v }; }, 30000);

	// 2. Pick the other project: the Inbox, the rail, the failing note, home's Loops line and Today are its own.
	await pick(other);
	await ctx.waitFor("beta-loop's finding alone in the Inbox", () => { const t = inbox(); return { ok: t.includes("beta-loop news") && !t.includes("alpha-loop news"), last: t }; }, 20000);
	await ctx.waitFor("beta-loop alone in the rail", () => { const t = rail(); return { ok: t.includes("beta-loop") && !t.includes("alpha-loop") && /other · not this conversation's project/.test(t), last: t }; }, 20000);
	const failing = page(`document.getElementById("failingNote").textContent`);
	if (!failing.includes("beta-loop")) throw new Error(`the failing note is not the other project's: ${failing}`);
	const line = page(`(() => { const s = document.getElementById("loopsSummary"); return s.hidden ? "" : s.textContent; })()`);
	if (!/1 failing/.test(line)) throw new Error(`home's Loops line does not count the other project's failing loop: ${line}`);
	const today = await ctx.waitFor("Today for the other project", () => {
		page(`(() => { const h = document.querySelector("#activitySlot .strip-head"); const list = document.querySelector("#activitySlot ul"); if (h && !list) h.click(); return true; })()`);
		const t = page(`document.getElementById("activitySlot").textContent`);
		return { ok: t.includes("beta-loop"), last: t, value: t };
	}, 20000);
	if (today.includes("alpha-loop")) throw new Error(`Today lists the conversation's project too: ${today}`);
	shot("other-project.png");

	// 3. Pause beta-loop from its row: only it changes.
	page(`(() => { document.querySelector('#auto [data-state="${BETA}"][data-on="0"]').click(); return true; })()`);
	await ctx.waitFor("beta-loop paused in jobs.json", () => { const now = jobs(); const beta = now.find((j) => j.id === BETA); return { ok: beta?.enabled === false, last: now.map((j) => [j.id, j.enabled]) }; }, 15000);
	if (jobs().find((j) => j.id === ALPHA)?.enabled !== true) throw new Error("pausing beta-loop paused alpha-loop as well");
	// Resume it from the same row, so it is failing again for the phone's failing note in step 6.
	await ctx.waitFor("beta-loop's Resume", () => {
		const ok = page(`(() => { const b = document.querySelector('#auto [data-state="${BETA}"][data-on="1"]'); if (b) b.click(); return !!b; })()`);
		return { ok, last: ok };
	}, 15000);
	await ctx.waitFor("beta-loop resumed in jobs.json", () => { const beta = jobs().find((j) => j.id === BETA); return { ok: beta?.enabled === true, last: beta?.enabled }; }, 15000);

	// 4. Chat: the picker and the rail return to the conversation's project.
	ctx.browser("click", "#railChat");
	await ctx.waitFor("the conversation's project again", () => { const t = rail(); return { ok: picked() === home && t.includes("alpha-loop") && !t.includes("beta-loop"), last: { picked: picked(), rail: t } }; }, 20000);
	shot("chat-own-project.png");

	// 5. The other project again, then + New: the new conversation opens in it, with its loops.
	ctx.browser("click", "#railList");
	await pick(other);
	await ctx.waitFor("beta-loop in the rail again", () => { const t = rail(); return { ok: t.includes("beta-loop"), last: t }; }, 20000);
	ctx.browser("click", "#newConv");
	await ctx.waitFor("the new conversation in the other project", () => {
		const now = page(`({ at: location.pathname, picked: document.getElementById("project").value, rail: document.getElementById("auto").textContent })`);
		return { ok: now.picked === other && now.rail.includes("beta-loop") && !now.rail.includes("not this conversation's project"), last: now };
	}, 60000);
	shot("new-in-other.png");

	// 5b. From that conversation, pick the first project, then + Watch for…: as + New, it opens a conversation
	// there, with the Watch box open and naming that project (#490).
	const before = page(`location.pathname`);
	ctx.browser("click", "#railList");
	await pick(home);
	ctx.browser("click", "#watchFor");
	const homeName = path.basename(home);
	await ctx.waitFor("the Watch box in a new conversation of the first project", () => {
		const now = page(`({ at: location.pathname, hash: location.hash, open: document.getElementById("watch").open, how: document.getElementById("watchHow").textContent, picked: document.getElementById("project").value })`);
		const ok = now.at !== before && now.hash === "#chat" && now.open && now.picked === home && now.how.includes(`in this conversation, in ${homeName},`);
		return { ok, last: now };
	}, 60000);
	shot("watch-in-first.png");
	page(`(() => { document.getElementById("watch").close(); return true; })()`);

	// 6. A phone: pick the other project from the Inbox, then the Loops tab lists its loop, and Open the loop opens its card.
	ctx.browser("open", `${ctx.boot.url}?token=${ctx.boot.token}#inbox`);
	ctx.browser("set", "viewport", "390", "844");
	// The address opens the newest conversation, the one + Watch for… made in step 5b; start from home.
	await ctx.waitFor("the page on a phone", () => { const v = otherValue(); return { ok: !!v && /loop/.test(rail()), last: v }; }, 30000);
	await pick(home);
	await ctx.waitFor("alpha-loop on the phone", () => { const t = rail(); return { ok: t.includes("alpha-loop") && !t.includes("beta-loop"), last: t }; }, 20000);
	await pick(other);
	await ctx.waitFor("the failing note of the other project", () => { const t = page(`document.getElementById("failingNote").textContent`); return { ok: t.includes("beta-loop"), last: t }; }, 20000);
	ctx.browser("click", "#tabLoops");
	await ctx.waitFor("beta-loop in the Loops pane", () => { const now = page(`({ pane: document.body.dataset.pane, rail: document.getElementById("auto").textContent })`); return { ok: now.pane === "loops" && now.rail.includes("beta-loop"), last: now }; }, 20000);
	ctx.browser("click", "#tabInbox");
	page(`(() => { [...document.querySelectorAll("#failingNote button")].find((b) => /Open the loop/.test(b.textContent)).click(); return true; })()`);
	await ctx.waitFor("beta-loop's card open in Loops", () => { const now = page(`({ pane: document.body.dataset.pane, open: !!document.querySelector('#auto details[data-key="job:${BETA}"][open]') })`); return { ok: now.pane === "loops" && now.open, last: now }; }, 20000);
	shot("phone-open-loop.png");

	if (notes.length) {
		const file = path.join(ctx.dir, "notes.txt");
		fs.writeFileSync(file, notes.join("\n") + "\n");
		ctx.addEvidence(file);
	}
}
