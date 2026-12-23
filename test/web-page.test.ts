import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { DEVICE_STORAGE_KEY } from "../src/page-devices.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { THINKING_LEVELS } from "../src/thinking.ts";
import { PAGE, renderDoor } from "../src/web.mjs";
import { type Proposal, type WatchPlan, askTitle, planCard, proposalCard, watchOptions } from "../src/watch-plan.ts";
import type { LoopJob } from "../src/store.ts";
import type { DynamicTriggerRule } from "../src/triggers.ts";

/**
 * The page's own script, run against a DOM stub.
 *
 * Everything else about the browser front end was checked by asking its HTTP routes with curl,
 * which never executes a line of the page — and so `num is not defined` shipped in four releases,
 * where it threw inside the first `refresh()`, killed the startup, and left the front end with no
 * EventSource at all: you could send a message and never see a reply. A parser (`node --check`)
 * cannot catch that. The linter now finds a name that is never declared, but only this file runs
 * the page.
 */
/**
 * The page has two scripts: a short one in the head that applies the stored theme before the first
 * paint, and the rest at the bottom, which is src/web/page.js and what these tests run.
 */
function headScript(): string {
	return PAGE.slice(PAGE.indexOf("<script>") + 8, PAGE.indexOf("</script>"));
}

/** A version for the page under test: what matters is only whether it matches what /state says. */
const PAGE_UNDER_TEST = "0.0.0-test";
/** The conversation the page under test was served for: its routes are under /c/<this>/. */
const SESSION_UNDER_TEST = "test-session";

function pageScript(served: { token?: string; secret?: string } = {}): string {
	// The server substitutes these on the way out; the tests have to as well or the page is
	// running with placeholders where its own identity should be.
	return fs
		.readFileSync(path.join(process.cwd(), "src", "web", "page.js"), "utf8")
		.replace("__TOKEN__", served.token ?? "test-token")
		.replace("__DEVICE_SECRET__", served.secret ?? "")
		.replace("__DEVICE_KEY__", DEVICE_STORAGE_KEY)
		.replace("__SESSION__", SESSION_UNDER_TEST)
		.replace("__VERSION__", PAGE_UNDER_TEST);
}

/** Taken before any test can mock the timers, so `settled` works while one does. */
/** What the fetch mock's json() answers: the canned answer for the url, or the stand-in state of the page's own server. */
function mockJsonBody(url: string, answered: string | undefined, answers: Record<string, unknown>, withStatus: boolean, given: any, state: any, history: unknown): unknown {
	if (answered !== undefined) return withStatus ? given.__body : answers[answered];
	if (url.includes("/automation")) return { cwd: state?.cwd ?? null, own: true, automation: state?.automation };
	if (url.includes("/state")) return state;
	if (url.includes("/history")) return history;
	if (url.includes("/pair")) return { success: true, code: "123456", addresses: [] };
	if (url.includes("/key")) return { key: "test-key" };
	return { success: true };
}

/** What the element mock answers to a selector: the children its HTML scan minted for that selector's kind. */
function selectAllIn(e: any, sel: string): any[] {
	const exact: Record<string, any[]> = {
		"[data-state]": e._stateButtons ?? [],
		"[data-rulestate]": e._rulestateButtons ?? [],
		"[data-run]": e._runButtons ?? [],
		"[data-answer]": e._answerButtons ?? [],
		"img[data-file]": e._files ?? [],
		'pre.code[data-lang="html"]': e._pres ?? [],
	};
	if (Object.hasOwn(exact, sel)) return exact[sel];
	if (sel === ".mgrp > *") return (e.children ?? []).filter((c: any) => c.className === "mgrp").flatMap((c: any) => c.children);
	if (sel.includes("details[data-key]") || sel === "[data-key]") return e._details;
	if (sel === "[data-loopx]" || sel === "[data-rulelook]") return (e._slots ?? []).filter((x: any) => sel.slice(6, -1) in x.dataset);
	return [];
}

const realSetTimeout = globalThis.setTimeout;

/**
 * One turn of the event loop. The stub's fetch answers at once, so all the work the page does with
 * an answer is promise callbacks, and they all run before the next timer turn.
 */
function settled(): Promise<void> {
	return new Promise((r) => realSetTimeout(r, 1));
}

/** Waits, a timer turn at a time, until `cond` holds; fails with `what` after `ms`. */
async function until(cond: () => unknown, what: string, ms = 2000): Promise<void> {
	const end = Date.now() + ms;
	for (;;) {
		await settled();
		if (cond()) return;
		if (Date.now() > end) throw new Error(`timed out waiting: ${what}`);
	}
}

interface StubElement {
	_text: string;
	children: StubElement[];
	[k: string]: unknown;
}

/** Just enough DOM for the page to run: what it touches, nothing more. */
function stubDom(state: unknown, history: unknown, session = new Map<string, string>(), answers: Record<string, unknown> = {}) {
	const made: StubElement[] = [];
	const resizeCallbacks: Array<() => void> = [];
	/** Every fetch the page made: the path, the headers, and the body it posted. */
	const calls: Array<{ url: string; body?: unknown; headers?: Record<string, string> }> = [];
	const detach = (c: any) => {
		const kids = c?._parent?.children;
		const at = kids?.indexOf(c) ?? -1;
		if (at >= 0) kids.splice(at, 1);
	};
	// A failed assertion prints both sides with their getters called, then diffs the two. Through an
	// enumerable _parent and parentElement, which makes a parent when there is none, one node printed
	// as 160,000 lines and the diff of two took more than 20 GB of memory. Hidden, a node prints as itself.
	const setParent = (c: any, p: any) => Object.defineProperty(c, "_parent", { value: p, writable: true, configurable: true, enumerable: false });
	const hideAccessors = (e: any) => {
		for (const [k, d] of Object.entries(Object.getOwnPropertyDescriptors(e))) {
			if (d.get || d.set) Object.defineProperty(e, k, { ...d, enumerable: false });
		}
	};
	const el = (tag = "div"): any => {
		const e: any = {
			tag, tagName: tag.toUpperCase(), children: [], _text: "", className: "", style: {}, dataset: {}, hidden: false, options: [], value: "", _details: [],
			// Adding a node that already has a parent moves it, in a browser and here: without that,
			// the actions sheet test would pass with the buttons in two places at once.
			append: (...cs: any[]) => {
				for (const c of cs) { detach(c); if (c && typeof c === "object") setParent(c, e); e.children.push(c); }
			},
			// Faithful enough to matter: the page removes nodes (the empty state, an image
			// thumbnail) and moves them (the actions sheet), and a no-op remove() would let a test
			// pass on a page that leaves both copies on the screen.
			insertBefore: (child: any, ref: any) => {
				detach(child);
				if (child && typeof child === "object") setParent(child, e);
				const at = e.children.indexOf(ref);
				e.children.splice(at === -1 ? e.children.length : at, 0, child);
			},
			set textContent(v: unknown) { e._text = String(v); },
			get textContent() { return e._text; },
			// Assigning innerHTML replaces what was there, text included — the stub has to do the same
			// or a test can pass on text the browser would have thrown away.
			set innerHTML(v: unknown) {
				e._html = String(v); e.children = []; e._text = "";
				// The sidebar builds itself as one HTML string, so its <details> cards exist nowhere
				// but in that string. The open-state test needs the real thing: each data-keyed details
				// becomes a stub element the page can read `open` off and write it back on.
				e._details = [];
				const re = /<details\b[^>]*\bdata-key="([^"]*)"[^>]*>/g;
				let m;
				while ((m = re.exec(e._html))) {
					const d = el("details");
					d.dataset.key = m[1];
					e._details.push(d);
				}
				// A loop row's slot and a waiting rule's line: the page fills them with textContent once the
				// panel is assigned, so they have to exist as elements to be filled.
				e._slots = [];
				const slots = /<span\b[^>]*\bdata-(loopx|rulelook)="([^"]*)"[^>]*>/g;
				while ((m = slots.exec(e._html))) {
					const span = el("span");
					span.dataset[m[1]] = m[2];
					e._slots.push(span);
				}
				// State buttons are parsed so the page's click wiring can be exercised.
				e._stateButtons = [];
				const states = /<button\b[^>]*data-state="([^"]*)"[^>]*data-on="([^"]*)"[^>]*>([^<]*)<\/button>/g;
				while ((m = states.exec(e._html))) {
					const button = el("button");
					button.dataset.state = m[1]; button.dataset.on = m[2]; button._text = m[3];
					e._stateButtons.push(button);
				}
				e._rulestateButtons = [];
				const rulestates = /<button\b[^>]*data-rulestate="([^"]*)"[^>]*data-on="([^"]*)"[^>]*>([^<]*)<\/button>/g;
				while ((m = rulestates.exec(e._html))) {
					const button = el("button");
					button.dataset.rulestate = m[1]; button.dataset.on = m[2]; button._text = m[3];
					e._rulestateButtons.push(button);
				}
				e._runButtons = [];
				const runs = /<button\b[^>]*data-run="([^"]*)"[^>]*>([^<]*)<\/button>/g;
				while ((m = runs.exec(e._html))) {
					const button = el("button");
					button.dataset.run = m[1]; button._text = m[2];
					e._runButtons.push(button);
				}
				e._answerButtons = [];
				const answers = /<button\b[^>]*data-answer="([^"]*)"[^>]*>([^<]*)<\/button>/g;
				while ((m = answers.exec(e._html))) {
					const button = el("button");
					button.dataset.answer = m[1]; button._text = m[2];
					e._answerButtons.push(button);
				}
				// A picture the session made: the page gives it an address once a key is minted for it.
				e._files = [];
				const files = /<img\b[^>]*\bdata-file="([^"]*)"[^>]*>/g;
				while ((m = files.exec(e._html))) {
					const img = el("img");
					img.dataset.file = m[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
					e._files.push(img);
				}
				// An HTML block the model wrote gets a preview button, appended to its <pre>.
				e._pres = [];
				const pres = /<pre class="code" data-lang="html"><code>([\s\S]*?)<\/code><\/pre>/g;
				while ((m = pres.exec(e._html))) {
					const pre = el("pre");
					pre.textContent = m[1];
					e._pres.push(pre);
				}
			},
			get innerHTML() { return e._html ?? ""; },
			querySelector: () => el(),
			querySelectorAll: (sel: string) => selectAllIn(e, sel),
			addEventListener(type: string, fn: any) { (e._on ??= {})[type] = fn; },
			removeAttribute(k: string) { if (e._attrs) delete e._attrs[k]; },
			// What a browser does with Enter in a form, and the page's only way to send a line
			// without a click: it asks the form to submit itself.
			requestSubmit() {
				return e.onsubmit?.({ preventDefault() {} });
			},
			removeEventListener() {}, click() {},
			// Kept, so a test reads the state a screen reader is told (aria-expanded, aria-label).
			setAttribute(k: string, v: unknown) { (e._attrs ??= {})[k] = String(v); },
			// Where focus is, as a browser keeps it: the inbox puts it back after a redraw.
			// The options too: a focus that must not scroll says so with preventScroll.
			focus(o?: unknown) { (globalThis as any).document.activeElement = e; e._focusedWith = o; },
			// A browser sets `open` on both; the page reads it back to decide whether a click landed
			// on a dialog that is actually on the screen.
			showModal() { e.open = true; },
			showPopover() {
				e._on?.beforetoggle?.({ newState: "open" });
				e.open = true;
				e._on?.toggle?.({ newState: "open" });
			},
			hidePopover() {
				if (!e.open) return;
				e.open = false;
				e._on?.toggle?.({ newState: "closed" });
			},
			// The page scrolls a card to the top of the box once it is drawn; the stub keeps the ask.
			scrollIntoView(o: unknown) { e._scrolledTo = o; },
			// A browser fires "close" when an open dialog is closed by script, as it does for a click.
			close() {
				const was = e.open;
				e.open = false;
				if (was) e._on?.close?.();
			},
			getBoundingClientRect: () => ({ left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 }),
			// The stub has no stylesheet: a test says which elements its rules hide by setting `_display`.
			getClientRects: () => (e._display === "none" ? [] : [{}]),
			remove() {
				const kids = e._parent?.children;
				const at = kids?.indexOf(e) ?? -1;
				if (at >= 0) kids.splice(at, 1);
			},
			classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
			get parentElement() {
				if (!e._parent) setParent(e, el());
				return e._parent;
			},
		};
		hideAccessors(e);
		made.push(e);
		return e;
	};
	const byId = new Map<string, any>();
	// The page looks these up by tag as a group; create them first so the group is not empty.
	for (const id of ["ask", "detail", "pairdlg", "sessdlg", "watch"]) {
		const d = el("dialog");
		d.id = id;
		byId.set(id, d);
	}
	const g = globalThis as any;
	const oldResizeObserver = g.ResizeObserver;
	g.ResizeObserver = class {
		constructor(callback: () => void) { resizeCallbacks.push(callback); }
		observe() {}
	};
	g.document = {
		getElementById: (id: string) => {
			if (!byId.has(id)) byId.set(id, el());
			return byId.get(id);
		},
		createElement: (t: string) => el(t),
		visibilityState: "visible",
		_on: {} as Record<string, (e?: unknown) => void>,
		addEventListener(type: string, fn: (e?: unknown) => void) { (this as any)._on[type] = fn; },
		// The theme is written on the root element, and the panel state is read back from storage.
		documentElement: el("html"),
		body: el("body"),
		// The page reaches for groups of elements too — every dialog, the composer's buttons — and
		// gets back something it iterates. An empty list is a fine answer; not being a function is not.
		querySelectorAll: (sel: string) => (sel === "dialog" ? [byId.get("ask"), byId.get("detail"), byId.get("pairdlg"), byId.get("sessdlg"), byId.get("watch")].filter(Boolean) : []),
		// The side panel is reached by tag, not by id; it is a drawer on a narrow screen.
		querySelector: (sel: string) => {
			if (!byId.has(sel)) byId.set(sel, el(sel));
			return byId.get(sel);
		},
	};
	g.window = globalThis;
	g.innerWidth ??= 1440;
	// A browser that blocks site data throws on the accessor itself; the page has to survive that,
	// so the stub gives it storage that works and a matchMedia that says "wide screen".
	const store = new Map<string, string>();
	g.localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
	// A separate store, because what the composer holds belongs to one tab: a test that reloads the
	// page hands the same map back in, and a test that opens a second tab does not.
	g.sessionStorage = {
		getItem: (k: string) => session.get(k) ?? null,
		setItem: (k: string, v: string) => void session.set(k, v),
		removeItem: (k: string) => void session.delete(k),
	};
	g.matchMedia = () => ({ matches: false, addEventListener() {} });
	g.Option = function (t: string, v: string) {
		const o = el("option");
		o.textContent = t;
		o.value = v;
		return o;
	};
	g.fetch = async (url: unknown, opts?: { body?: string; headers?: Record<string, string> }) => {
		calls.push({ url: String(url), body: opts?.body === undefined ? undefined : JSON.parse(opts.body), headers: opts?.headers });
		const answered = Object.keys(answers).find((p) => String(url).includes(p));
		// An answer may carry its own status: `{ __status: 409, __body: {...} }`.
		const raw = answered !== undefined ? (answers[answered] as any) : undefined;
		const given = raw && typeof raw.then === "function" ? await raw : raw;
		const withStatus = given && typeof given === "object" && "__status" in given;
		return {
			status: withStatus ? given.__status : 200,
			json: async () => mockJsonBody(String(url), answered, answers, withStatus, given, state, history),
		};
	};
	// The page asks where it is, to decide which address a phone should be pointed at.
	g.location = { origin: "https://box.tailnet.ts.net", port: "", pathname: `/c/${SESSION_UNDER_TEST}/` };
	/** Every address the page put in the location bar without loading it. */
	const replaced: string[] = [];
	g.history = { replaceState: (_s: unknown, _t: string, url: string) => void replaced.push(url) };
	let source: any;
	g.EventSource = class {
		constructor(url: string) {
			source = this;
			(this as any).url = url;
		}
		close() {
			(this as any).closed = true;
		}
	};
	// The page polls its own state every few seconds; a test process that inherits that timer never
	// exits. The one-shot timers it also uses are left alone, because startup depends on them. The
	// callback is kept so a test can decide when a poll happens — some behaviour only exists there.
	const realSetInterval = g.setInterval;
	const polls: Array<() => unknown> = [];
	g.setInterval = (fn: () => unknown) => {
		polls.push(fn);
		return 0;
	};
	return {
		made,
		calls,
		// Both, because the feed writes text nodes and the sidebar writes markup.
		rendered: () => made.map((m) => `${m._text ?? ""}\n${(m as any)._html ?? ""}`).join("\n"),
		source: () => source,
		replaced,
		/** Run the page's own polling callback, as the eight-second timer would. */
		poll: async () => {
			for (const fn of polls) await fn();
			await settled();
		},
		/** Resolves when startup is done: opening the event stream is its last step. */
		started: () => until(() => source !== undefined, "the page opened its event stream"),
		resize: () => { for (const callback of resizeCallbacks) callback(); },
		dispose: () => {
			g.setInterval = realSetInterval;
			if (oldResizeObserver === undefined) delete g.ResizeObserver;
			else g.ResizeObserver = oldResizeObserver;
		},
	};
}

/**
 * The browser rules the composer's height depends on. A box sized to its content measures that
 * content; a box with a height of its own measures itself — so `scrollHeight` assigned straight back
 * leaves a box that can only ever grow. And `scrollHeight` leaves the border out, which a
 * border-box has to add back or the text overflows by exactly the border. Both are the difference
 * between a box that fits what is in it and one that shows a scrollbar over it.
 */
function modelComposerHeight(input: any, lineHeight = 20, border = 2, visible = () => true) {
	let height: number | "auto" = "auto";
	const boxHeight = () => {
		const content = lineHeight * String(input.value).split("\n").length;
		return height === "auto" ? content : Math.max(content, height);
	};
	Object.defineProperty(input.style, "height", {
		get: () => (height === "auto" ? "" : height + "px"),
		set: (v: string) => { height = v === "auto" ? "auto" : parseFloat(v); },
	});
	Object.defineProperty(input, "scrollHeight", { get: () => visible() ? boxHeight() : 0 });
	Object.defineProperty(input, "clientHeight", { get: () => visible() ? boxHeight() : 0 });
	Object.defineProperty(input, "offsetHeight", { get: () => visible() ? boxHeight() + border : 0 });
}

const STATE = {
	ok: true, sessionId: "01a0", cwd: "/work/api", model: { id: "m", provider: "p", label: "p/m" },
	modelCatalog: [{ id: "m", provider: "p", name: "M" }], thinkingLevel: "high", busy: false, messageCount: 0,
	queue: { steering: [], followUp: [] },
	// The shape a real session has: pi-loops writes a snapshot, and rendering it is where the page broke.
	runtime: { version: "0.0.0", scheduler: { running: true, leader: true, runs: 0, checks: 0 }, counts: {}, mcp: [{ name: "hub", state: "connected", kind: "stdio", tools: ["a"] }], hooks: { count: 1, events: ["run_end"] }, tools: ["read"], at: new Date().toISOString() },
	automation: { installed: true, dir: "/loops", jobs: [{ id: "cron-a", name: "nightly", schedule: "0 9 * * *", stateful: true, enabled: true, prompt: "check", runs: 3, running: false }], rules: [], inboxNew: 2 },
	piAlive: true,
};

test("the page starts, subscribes, and renders a streamed reply", { timeout: 20_000 }, async () => {
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();

	// If startup throws — anywhere, including while drawing the sidebar — there is no subscription,
	// and the front end silently stops being a front end.
	assert.ok(dom.source(), "an EventSource was created");
	const send = (ev: unknown) => dom.source().onmessage({ data: JSON.stringify(ev) });

	send({ type: "agent_start" });
	send({ type: "message_start" });
	send({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "thinking out loud" } });
	send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "你好！" } });
	send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "有什么可以帮你的吗？" } });
	send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "你好！有什么可以帮你的吗？" }] } });
	send({ type: "agent_end" });

	const shown = dom.rendered();
	assert.match(shown, /你好！有什么可以帮你的吗？/, `the reply reached the page; got:\n${shown.slice(0, 400)}`);
	assert.match(shown, /thinking out loud/);
	// The sidebar drew too, which is the part that was throwing.
	assert.match(shown, /nightly/);
	dom.dispose();
});

test("a page moved to another conversation asks for that one's routes, at that one's address", { timeout: 20_000 }, async () => {
	const dom = stubDom(STATE, { messages: [] });
	(globalThis as any).location.hash = "#loops";
	await new Function(pageScript())();
	await dom.started();
	assert.ok(dom.source().url.startsWith(`/c/${SESSION_UNDER_TEST}/events`), `the stream is the conversation's own; got ${dom.source().url}`);
	assert.ok(dom.calls.some((c) => c.url === `/c/${SESSION_UNDER_TEST}/state`), "and so is its state");

	dom.source().onmessage({ data: JSON.stringify({ type: "page_moved", sessionId: "01b0-moved", seq: 1, epoch: "e1" }) });
	assert.deepEqual(dom.replaced, ["/c/01b0-moved/#loops"], "moving conversations keeps the selected pane");
	const before = dom.calls.length;
	await dom.poll();
	const after = dom.calls.slice(before).map((c) => c.url);
	assert.ok(after.includes("/c/01b0-moved/state"), `the next request goes to the new conversation; got ${after.join(", ")}`);
	assert.ok(!after.some((u) => u.startsWith(`/c/${SESSION_UNDER_TEST}/`)), "and none to the old one");
	dom.dispose();
});

test("the page takes the open key and the pairing code out of the address it was loaded at", { timeout: 20_000 }, async () => {
	// Both are spent by the load that carried them, so a bookmark or a reload of that address is a
	// dead credential at best, and the history list keeps it for anyone who looks.
	const dom = stubDom(STATE, { messages: [] });
	(globalThis as any).location = { ...(globalThis as any).location, search: "?open=k1&pair=123456" };
	await new Function(pageScript())();
	await dom.started();
	assert.deepEqual(dom.replaced, [`/c/${SESSION_UNDER_TEST}/`]);
	dom.dispose();
});

test("a tool call and a dead pi both reach the page", { timeout: 20_000 }, async () => {
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const send = (ev: unknown) => dom.source().onmessage({ data: JSON.stringify(ev) });

	// A tool call reaches the page as part of the assistant's stream, not as a separate event.
	send({ type: "message_start" });
	send({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, id: "c1", toolName: "bash" } });
	send({ type: "message_update", assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, toolCall: { name: "bash", arguments: { command: "ls -la" } } } });
	send({ type: "message_end", message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text: "total 0" }] } });
	send({ type: "pi_exit", code: 1, signal: null, stderr: 'Error: Tool "cron_create" conflicts with /elsewhere' });

	const shown = dom.rendered();
	assert.match(shown, /bash/, "the tool it called");
	assert.match(shown, /ls -la/, "and what it ran");
	assert.match(shown, /total 0/, "and what came back");
	// One block, closed, holding both — not two open ones. A tool that prints two hundred lines
	// should not push the conversation off the screen to do it.
	const tools = dom.made.filter((el: any) => el.tag === "details" && String(el.className) === "row tool");
	assert.equal(tools.length, 1, "the call and its result are one block");
	// And the run of calls is one row of the conversation, not one row per call.
	const groups = dom.made.filter((el: any) => String(el.className) === "row work");
	assert.equal(groups.length, 1, "collected into a single block");
	assert.equal(tools[0]._parent, groups[0], "which is where the call lives");
	assert.equal(tools[0].children.filter((c: any) => c.tag === "pre").length, 2, "arguments and output, both inside it");
	assert.equal(tools[0].open ?? false, false, "and it starts closed");
	// Why pi died belongs on the page: the alternative is a terminal you opened this window to avoid.
	assert.match(shown, /conflicts with \/elsewhere/);
	dom.dispose();
});

test("a capped result counts characters, not the units a string is counted in", { timeout: 20_000 }, async () => {
	/**
	 * The one helper behind a tool result, an extension's message and pi's dying words counted and
	 * cut in UTF-16 code units, so an astral character was two of them and a cut at 8000 could land
	 * between the two halves of one — which a browser draws as a replacement character where the
	 * output should have carried on. `capChars` in src/protocol.ts and `previewText` in
	 * src/session-head.ts have always counted characters, and docs/web-ui-parity.md promises the
	 * same number from this one.
	 */
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const send = (ev: unknown) => dom.source().onmessage({ data: JSON.stringify(ev) });

	const rocket = "\u{1F680}"; // one character, two code units
	// 9000 characters, 17999 code units — over the 8000 cap counted either way, so what is checked
	// is where the cut landed and what it said, not whether there was one.
	send({ type: "message_end", message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text: "a" + rocket.repeat(8999) }] } });

	const cut = dom.made.filter((el: any) => el.tag === "pre" && String(el._text).includes(" chars)")).map((el: any) => String(el._text))[0] ?? "";
	assert.equal(cut.length, "a".length + rocket.repeat(7999).length + "\n… (9000 chars)".length, `cut at 8000 characters, not 8000 code units; got:\n${cut.slice(-40)}`);
	// The count used to be 17999: the code units, not the characters the document promises.
	assert.match(cut, /\(9000 chars\)$/, `and says how many characters there were; got: ${JSON.stringify(cut.slice(-30))}`);
	// A string cut between the halves of a character is drawn as a replacement glyph, and copied out
	// with the rest of it.
	assert.doesNotMatch(cut, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/, "no cut left half of a character behind");
	dom.dispose();
});

test("the thinking-level picker offers every level pi knows, not a list of its own", { timeout: 20_000 }, async () => {
	/**
	 * The levels a model has are asked of pi per model; when that list is unknown — the RPC
	 * failed, or the model reports none — the picker falls back to a list. That list has to be
	 * the whole menu pi accepts (THINKING_LEVELS), not a copy kept by hand: the copy in src/web.mjs
	 * drifted and lost `max`, which pi-loops accepts, and no test named for it. This pins it.
	 */
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	// The picker is the one element that remembers the level list it was drawn from.
	const picker = dom.made.find((e: any) => e.dataset && typeof e.dataset.levels === "string");
	assert.ok(picker, "the thinking picker was drawn");
	const offered = (picker.children as any[]).map((c) => c.value);
	assert.deepEqual(offered, [...THINKING_LEVELS], "the fallback offers every level pi knows, in the order pi names them");
	dom.dispose();
});

/**
 * The sidebar reads jobs.json and triggers.json, which are files on disk — written by earlier
 * versions, by hand, by a half-finished write. A field of the wrong type there used to throw inside
 * `renderSidebar`, and because the whole panel is built as one string and assigned at the end, one
 * bad job took every other job's card with it.
 */
test("a job with the wrong types in it does not blank the sidebar", { timeout: 20_000 }, async () => {
	const automation = {
		installed: true, dir: "/loops",
		jobs: [
			{ id: 1234, schedule: "0 9 * * *", enabled: true, prompt: 7, runs: '<img src=x onerror="alert(1)">', lastError: 500 },
			{ id: "cron-b", name: "healthy", schedule: "every 5m", enabled: true, prompt: "ok", runs: 1 },
		],
		rules: [{ enabled: true, fireOnce: false, action: "notify" }], // no condition at all
		inboxNew: '<b>x</b>',
	};
	const dom = stubDom({ ...STATE, automation }, { messages: [] });
	await new Function(pageScript())();
	await dom.started();

	assert.ok(dom.source(), "startup survived the bad job");
	const shown = dom.rendered();
	assert.match(shown, /healthy/, `the well-formed job still drew; got:\n${shown.slice(0, 600)}`);
	// And nothing out of those files reached the DOM as markup.
	assert.doesNotMatch(shown, /<img src=x/);
	assert.doesNotMatch(shown, /<b>x<\/b>/);
	dom.dispose();
});

test("a job's whole prompt is one click away, and stays open across a redraw", { timeout: 20_000 }, async () => {
	// The prompt used to be sliced to 90 characters with no way to see the rest. The card now holds
	// the whole of it, and the open/closed choice must survive the eight-second redraw of the panel.
	const prompt = "THE_WHOLE_PROMPT_" + "z".repeat(300) + "_END";
	const automation = {
		installed: true, dir: "/loops", inboxNew: 0, rules: [],
		jobs: [{ id: "cron-long", name: "long-prompt", schedule: "every 5m", enabled: true, prompt, runs: 1, cwd: "/work/api" }],
	};
	const dom = stubDom({ ...STATE, automation }, { messages: [] });
	await new Function(pageScript())();
	await dom.started();

	const box = (globalThis as any).document.getElementById("auto");
	assert.ok(dom.rendered().includes(prompt), "the whole prompt is on the page, not a 90-character slice");

	box.querySelectorAll("details[data-key]")[0].open = true;
	await dom.poll(); // the eight-second timer's refresh, which rebuilds the panel
	assert.equal(box.querySelectorAll("details[data-key]")[0].open, true, "the card is still open after the panel redraws");
	dom.dispose();
});

test("the focus on a loop card's button survives the panel's redraw, on the replacement element", { timeout: 20_000 }, async () => {
	// The rebuild mints new elements for every card: without focus carried over, the eight-second
	// poll takes the keyboard off the verb a person is about to press, every time (the J6 flake).
	const automation = {
		installed: true, dir: "/loops", inboxNew: 0, rules: [],
		jobs: [{ id: "cron-hold", name: "hold", schedule: "every 5m", enabled: true, prompt: "p", runs: 1, cwd: "/work/api" }],
	};
	const dom = stubDom({ ...STATE, automation }, { messages: [] });
	await new Function(pageScript())();
	await dom.started();

	const box = (globalThis as any).document.getElementById("auto");
	const before = box.querySelectorAll("[data-state]")[0];
	assert.equal(before.dataset.state, "cron-hold", "the loop's Pause is there to be reached");
	before.focus();
	await dom.poll(); // the eight-second timer's refresh, which rebuilds the panel
	const after = (globalThis as any).document.activeElement;
	assert.equal(after?.dataset?.state, "cron-hold", "the focus is on the same loop's verb");
	assert.notEqual(after, before, "on the replacement element — the one a keypress would reach");
	dom.dispose();
});

test("a loop card's body says where deleting it lives, with its own name in the command", { timeout: 20_000 }, async () => {
	// The web deletes nothing — deliberate — but nothing anywhere said so, and Pause read as the only
	// stop-like verb: a person who wanted a watch gone had no discoverable path (goalcron audit). The
	// answer is the pattern the starter cards already use when a terminal holds the conversation:
	// the body names the one command, with this loop's own name in it, at the point of need.
	const automation = {
		installed: true, dir: "/loops", inboxNew: 0, rules: [],
		jobs: [{ id: "cron-gone", name: "issue-digest", schedule: "every 5m", enabled: true, prompt: "p", runs: 1, cwd: "/work/api" }],
	};
	const dom = stubDom({ ...STATE, automation }, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const shown = dom.rendered();
	assert.ok(shown.includes("/cron remove issue-digest"), "the command, with the loop's own name");
	assert.ok(!shown.includes("/cron remove cron-gone"), "the name a person typed, not the id nobody did");
	dom.dispose();
});

test("a job's skipped overlaps are shown when there are any, and not when there are none", { timeout: 20_000 }, async () => {
	// The terminal side panel and `/cron` both print `skipped overlaps N`; this card is the browser's
	// only place for a job's own numbers, and it did not. The count is the last evidence a loop is
	// losing cadence — the `lastError` a skip writes is cleared by the next run, and this is not.
	const automation = {
		installed: true, dir: "/loops", inboxNew: 0, rules: [],
		jobs: [
			{ id: "cron-behind", name: "behind", schedule: "every 5m", enabled: true, prompt: "p", runs: 9, cwd: "/work/api", collapsed: 3 },
			{ id: "cron-caught-up", name: "caught-up", schedule: "every 5m", enabled: true, prompt: "p", runs: 9, cwd: "/work/api" },
		],
	};
	const dom = stubDom({ ...STATE, automation }, { messages: [] });
	await new Function(pageScript())();
	await dom.started();

	const shown = dom.rendered();
	assert.match(shown, /skipped overlaps 3/, `the count is on the card; got:\n${shown.slice(0, 800)}`);
	assert.equal((shown.match(/skipped overlaps/g) || []).length, 1, "and a job with none stays silent, like both terminal surfaces");
	dom.dispose();
});

test("a rule's condition and action are shown in full", { timeout: 20_000 }, async () => {
	// A rule's condition and action used to be sliced to 80 characters each; a condition you cannot
	// read in full is one you cannot judge, so the card holds both whole now.
	const condition = "WHEN_" + "c".repeat(200) + "_END";
	const action = "THEN_" + "a".repeat(200) + "_DONE";
	const automation = {
		installed: true, dir: "/loops", inboxNew: 0, jobs: [],
		rules: [{ id: "rule-a", condition, action, enabled: true, fireOnce: false }],
	};
	const dom = stubDom({ ...STATE, automation }, { messages: [] });
	await new Function(pageScript())();
	await dom.started();

	const shown = dom.rendered();
	assert.ok(shown.includes(condition), "the whole condition is on the page");
	assert.ok(shown.includes(action), "and the whole action");
	dom.dispose();
});

test("a job with a last error says so before it is opened", { timeout: 20_000 }, async () => {
	// The error line moved into the open body when the card became a <details>, which made a closed
	// card go quiet about a failing job. A one-line hint in the summary puts that back.
	const automation = {
		installed: true, dir: "/loops", inboxNew: 0, rules: [],
		jobs: [{ id: "cron-err", name: "failing", schedule: "every 5m", enabled: true, prompt: "p", runs: 1, lastError: "boom" }],
	};
	const dom = stubDom({ ...STATE, automation }, { messages: [] });
	await new Function(pageScript())();
	await dom.started();

	const box = (globalThis as any).document.getElementById("auto");
	assert.match(box.innerHTML, /peek failing">boom<\/span>/, `the error hint is in the summary; got:\n${box.innerHTML.slice(0, 800)}`);
	dom.dispose();
});

test("your own message is drawn once, not once by you and once by pi", { timeout: 20_000 }, async () => {
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();

	const doc = (globalThis as any).document;
	doc.getElementById("input").value = "你好呀";
	await doc.getElementById("composer").onsubmit({ preventDefault() {} });
	// pi appends what you sent to the session and says so, which is how a second window would learn
	// about it — and how this one used to end up showing everything you typed twice.
	dom.source().onmessage({ data: JSON.stringify({ type: "message_end", message: { role: "user", content: [{ type: "text", text: "你好呀" }] } }) });

	// In the feed: the header's title says it too, as the first thing said.
	const hits = textOf(doc.getElementById("feed")).split("你好呀").length - 1;
	assert.equal(hits, 1, `drawn once; got ${hits} times`);
	dom.dispose();
});

test("an update while you are reading back does not yank the page, and the pill is the way back", { timeout: 20_000 }, async () => {
	/**
	 * A reply that lands while you are scrolled up must not move the page under you — a transcript
	 * you were reading is the one thing this page exists to show, and the terminal never did. The
	 * price of not following is silence, so the pill says something arrived and takes you down when
	 * you ask. The stub has no layout, so the feed's geometry — all the guard reads — is given to it,
	 * the way modelComposerHeight gives the composer its height.
	 */
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const doc = (globalThis as any).document;
	const feed = doc.getElementById("feed");
	const newer = doc.getElementById("newer");
	feed.scrollHeight = 2000;
	feed.clientHeight = 600;
	const land = (text: string) => {
		dom.source().onmessage({ data: JSON.stringify({ type: "message_start" }) });
		dom.source().onmessage({ data: JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text } }) });
	};

	// At the bottom an update follows the newest, which is what makes the guard a guard rather than
	// a page that never moves.
	feed.scrollTop = 1400;
	feed._on.scroll();
	assert.equal(newer.hidden, true, "at the bottom there is nothing to go back to");
	land("first");
	assert.equal(feed.scrollTop, 2000, "and the newest is followed");

	// Scrolled up, the same update leaves the page where it is — and says that it happened.
	feed.scrollTop = 100;
	feed._on.scroll();
	land("second");
	assert.equal(feed.scrollTop, 100, "the page did not move under the reader");
	assert.equal(newer.hidden, false, "and the pill says something is waiting");

	// The pill is the way back, and puts the reader at the newest.
	newer.onclick();
	assert.equal(feed.scrollTop, 2000, "the pill goes to the newest");
	assert.equal(newer.hidden, true, "and then it is out of the way");
	dom.dispose();
});

test("approving a dialog follows its outcome to the bottom; declining it leaves the page where it was", { timeout: 20_000 }, async () => {
	// What you say yes to is what you look at next — a recipe's install confirm approved in a long
	// transcript used to close the dialog and leave the receipt below the fold, where only the pill
	// knew. A no or an Esc is a dismissal, and the page stays where the reading was.
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const doc = (globalThis as any).document;
	const feed = doc.getElementById("feed");
	const ask = doc.getElementById("ask");
	feed.scrollHeight = 2000;
	feed.clientHeight = 600;
	feed.scrollTop = 100;
	feed._on.scroll();
	const send = (ev: unknown) => dom.source().onmessage({ data: JSON.stringify(ev) });

	send({ type: "extension_ui_request", id: "q1", method: "confirm", title: "Install daily-digest?", message: "cron job daily-digest" });
	await settled();
	assert.equal(ask.open, true, "the question is on the screen");
	ask.returnValue = "ok";
	ask._on.close();
	assert.equal(feed.scrollTop, 2000, "the approve follows what becomes of it");

	feed.scrollTop = 100;
	feed._on.scroll();
	send({ type: "extension_ui_request", id: "q2", method: "confirm", title: "Install changelog-draft?", message: "cron job changelog-draft" });
	await settled();
	ask.returnValue = "";
	ask._on.close();
	assert.equal(feed.scrollTop, 100, "the decline leaves the page where it was");
	dom.dispose();
});

test("pi-loops turns have a user row and images, while hidden turns stay hidden", { timeout: 20_000 }, async () => {
	const dom = stubDom(STATE, {
		messages: [
			{ role: "custom", customType: "pi-loops:turn", display: true, content: [{ type: "text", text: "[Trigger row-1] inspect" }, { type: "image", data: "aGVsbG8=" }] },
			{ role: "custom", customType: "pi-loops:turn", display: false, content: "hidden turn" },
		],
	});
	await new Function(pageScript())();
	await dom.started();
	const turns = dom.made.filter((el: any) => el.className === "row user");
	assert.equal(turns.length, 1);
	assert.match(dom.rendered(), /pi-loops/);
	assert.match(dom.rendered(), /\[Trigger row-1\] inspect/);
	assert.doesNotMatch(dom.rendered(), /hidden turn/);
	assert.equal(turns[0].children.filter((child: any) => child.tag === "img").length, 1);
	dom.dispose();
});

test("terminal escape codes do not reach the screen as text", { timeout: 20_000 }, async () => {
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const send = (ev: unknown) => dom.source().onmessage({ data: JSON.stringify(ev) });
	const ESC = "\u001b";

	// A startup banner an extension drew for a terminal, arriving through the session.
	send({ type: "message_end", message: { role: "custom", customType: "notice", content: `${ESC}[38;5;240m╭────╮${ESC}[0m ${ESC}[1m先想后做${ESC}[0m` } });
	// And a reply that arrives coloured, split so that one escape sequence spans two deltas.
	send({ type: "message_start" });
	send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: `hello ${ESC}[1` } });
	send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "m世界" } });

	const shown = dom.rendered();
	assert.doesNotMatch(shown, /\u001b/, "no escape characters");
	assert.doesNotMatch(shown, /38;5;240m/, "and nothing left of the sequence around them");
	assert.match(shown, /╭────╮ 先想后做/, "the text itself survives");
	assert.match(shown, /hello 世界/, "including across the delta that split a sequence in half");
	dom.dispose();
});

test("Enter while an input method is mid-word does not send", { timeout: 20_000 }, async () => {
	// Typing Chinese means Enter picks a candidate from the IME's list. Treating that as "send"
	// posts half a sentence and empties the box you were writing in.
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();

	const doc = (globalThis as any).document;
	const input = doc.getElementById("input");
	let submitted = 0;
	doc.getElementById("composer").requestSubmit = () => submitted++;

	input.value = "ni hao";
	input._on.compositionstart({});
	input.onkeydown({ key: "Enter", shiftKey: false, keyCode: 229, preventDefault() {} });
	assert.equal(submitted, 0, "the input method gets that Enter");

	// And the Enter that follows the very same composition, on the browsers that end it first.
	input._on.compositionend({});
	input.onkeydown({ key: "Enter", shiftKey: false, preventDefault() {} });
	assert.equal(submitted, 0, "and so does the one right after it ends");

	// A while later, with nothing being composed, Enter is a person pressing send.
	const realNow = Date.now;
	Date.now = () => realNow() + 60;
	try {
		input.onkeydown({ key: "Enter", shiftKey: false, preventDefault() {} });
	} finally {
		Date.now = realNow;
	}
	assert.equal(submitted, 1, "then it sends");
	dom.dispose();
});

test("prompt history recalls what was sent, and steps aside on a middle line", { timeout: 20_000 }, async () => {
	// The parity list promises ArrowUp and ArrowDown recall what was sent, while the caret is on the
	// first or last line, so the same keys still move through a multi-line draft. Nothing pinned it:
	// the whole block could be deleted with the suite still green.
	const g = globalThis as any;
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const doc = g.document;
	const input = doc.getElementById("input");

	// Two prompts go out, oldest first.
	for (const text of ["first thing", "second thing"]) {
		input.value = text;
		input.selectionStart = text.length;
		input.oninput();
		doc.getElementById("composer").requestSubmit();
		await settled();
	}

	// A draft that is not empty must come back when you walk forward past the newest prompt.
	input.value = "half-written";
	input.selectionStart = input.value.length;
	input.onkeydown({ key: "ArrowUp", preventDefault() {} });
	assert.equal(input.value, "second thing", "ArrowUp brings back the most recent prompt");
	input.onkeydown({ key: "ArrowUp", preventDefault() {} });
	assert.equal(input.value, "first thing", "and again the one before it");
	input.onkeydown({ key: "ArrowUp", preventDefault() {} });
	assert.equal(input.value, "first thing", "and stops at the oldest");

	input.onkeydown({ key: "ArrowDown", preventDefault() {} });
	assert.equal(input.value, "second thing", "ArrowDown walks forward again");
	input.onkeydown({ key: "ArrowDown", preventDefault() {} });
	assert.equal(input.value, "half-written", "and past the newest restores the draft");

	// On a middle line the arrows belong to the caret: recalling there would make a multi-line
	// prompt impossible to edit with the keyboard.
	input.value = "one\ntwo\nthree";
	input.selectionStart = 5; // inside "two", line two
	input.onkeydown({ key: "ArrowUp", preventDefault() {} });
	assert.equal(input.value, "one\ntwo\nthree", "ArrowUp on a middle line leaves the draft alone");
	input.onkeydown({ key: "ArrowDown", preventDefault() {} });
	assert.equal(input.value, "one\ntwo\nthree", "and so does ArrowDown");

	// On the first line there is nowhere for the caret to go, so the same key recalls history and
	// remembers the whole draft — the half a refactor is most likely to break.
	input.selectionStart = 2; // still on the first line
	input.onkeydown({ key: "ArrowUp", preventDefault() {} });
	assert.equal(input.value, "second thing", "ArrowUp on the first line recalls history");
	input.onkeydown({ key: "ArrowDown", preventDefault() {} });
	assert.equal(input.value, "one\ntwo\nthree", "and coming back restores the whole draft");

	dom.dispose();
});

test("a reply is rendered as Markdown, and cannot smuggle markup through it", { timeout: 20_000 }, async () => {
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const send = (ev: unknown) => dom.source().onmessage({ data: JSON.stringify(ev) });
	const BT = String.fromCharCode(96);

	const reply = [
		"## Findings",
		"",
		"- **one** with " + BT + "code" + BT,
		"- a link: [docs](https://example.com/x)",
		"",
		BT + BT + BT + "sh",
		"echo 1 < 2",
		BT + BT + BT,
		"",
		// What a model can be talked into writing, and what a tool result can contain.
		"<img src=x onerror=alert(1)> and [click](javascript:alert(2))",
	].join("\n");

	send({ type: "message_start" });
	send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: reply } });
	send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: reply }] } });

	const html = dom.rendered();
	assert.match(html, /<h4>Findings<\/h4>/, "headings render");
	assert.match(html, /<li><strong>one<\/strong> with <code>code<\/code><\/li>/, "so do lists, bold and code spans");
	assert.match(html, /<pre class="code" data-lang="sh"><code>echo 1 &lt; 2<\/code><\/pre>/, "and fenced code, with its contents escaped");
	assert.match(html, /<a href="https:\/\/example\.com\/x"[^>]*>docs<\/a>/, "an http link is a link");

	// The two that matter: no tag the model wrote, and no scheme that runs code.
	assert.doesNotMatch(html, /<img/, "markup in the reply stays text");
	assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/, "shown, escaped");
	assert.doesNotMatch(html, /href="javascript:/, "and a javascript: link is not made into one");
	dom.dispose();
});

test("a reply's headings come in three levels and its indented list items nest", { timeout: 20_000 }, async () => {
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const send = (ev: unknown) => dom.source().onmessage({ data: JSON.stringify(ev) });
	const reply = ["# Plan", "## Steps", "### Detail", "- one", "  - one a", "    1. deep", "  - one b", "- two", "", "1. first", "   - under first", "2. second"].join("\n");
	send({ type: "message_start" });
	send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: reply } });
	send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: reply }] } });
	const md = dom.made.find((m: any) => m.className === "md" && String(m._html).includes("Plan"));
	assert.ok(md, "the reply was drawn as Markdown");
	assert.equal(
		md._html,
		"<h3>Plan</h3><h4>Steps</h4><h5>Detail</h5>" +
			"<ul><li>one<ul><li>one a<ol><li>deep</li></ol></li><li>one b</li></ul></li><li>two</li></ul>" +
			"<ol><li>first<ul><li>under first</li></ul></li><li>second</li></ol>",
	);
	dom.dispose();
});

test("a confirmation shows what is about to run, apart from the reasoning", { timeout: 20_000 }, async () => {
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const doc = (globalThis as any).document;

	// What the danger gate sends: the command, a blank line, then why it was stopped.
	dom.source().onmessage({
		data: JSON.stringify({
			type: "extension_ui_request",
			id: "u1",
			method: "confirm",
			title: "Dangerous command",
			message: "rm -rf /var/cache/app /\n\nthis would delete the root filesystem; the allow entry covers /var/cache/app only",
		}),
	});

	assert.equal(doc.getElementById("askBody").textContent, "rm -rf /var/cache/app /", "the command stands on its own");
	assert.match(doc.getElementById("askWhy").textContent, /root filesystem/, "and the reasoning is underneath it");
	assert.equal(doc.getElementById("askWhy").hidden, false);
	dom.dispose();
});

test("a question pi times out closes itself, says it was refused, and a late approve is not reported", { timeout: 20_000 }, async () => {
	// pi refuses a dialog with a `timeout` on its own when it elapses and tells the page nothing. The
	// dialog stayed open, the next question waited behind it, and "approve" printed "approved" for an
	// answer pi had already dropped.
	const shown: any = { ...STATE, pendingAsks: [] };
	const dom = stubDom(shown, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const doc = (globalThis as any).document;
	const ask = doc.getElementById("ask");
	const send = (ev: unknown) => dom.source().onmessage({ data: JSON.stringify(ev) });
	const answers = () => dom.calls.filter((c) => c.url.includes("/ui-response")).map((c) => c.body);

	mock.timers.enable({ apis: ["setTimeout"] });
	try {
		send({ type: "extension_ui_request", id: "q1", method: "confirm", title: "Allow rm?", message: "rm -rf /tmp/x", timeout: 150 });
		assert.equal(ask.open, true, "the question is on the screen");
		send({ type: "extension_ui_request", id: "q2", method: "confirm", title: "Allow push?", message: "git push", timeout: 60_000 });
		mock.timers.tick(149);
		assert.equal(ask.open, true, "not before its time");
		mock.timers.tick(1);
	} finally {
		mock.timers.reset();
	}
	await settled();
	assert.equal(ask.open, false, "it closes when its time is up");
	assert.match(dom.rendered(), /Allow rm\? → timed out with no answer: refused/);
	assert.deepEqual(answers(), [], "nothing is posted for a question pi has already answered");
	// The next question was asked meanwhile; the server still holds it, and the poll draws it.
	shown.pendingAsks = [{ type: "extension_ui_request", id: "q2", method: "confirm", title: "Allow push?", message: "git push", timeout: 59_000 }];
	await dom.poll();
	assert.equal(ask.open, true, "the next question gets the dialog");
	assert.equal(doc.getElementById("askTitle").textContent, "Allow push?");

	// A tab in the background has its timers held back: the time can be up before the timer runs.
	const realNow = Date.now;
	Date.now = () => realNow() + 120_000;
	try {
		ask.returnValue = "ok";
		ask._on.close();
	} finally {
		Date.now = realNow;
	}
	assert.deepEqual(answers(), [], "an approve after the time is up is not sent");
	assert.doesNotMatch(dom.rendered(), /approved/, "and not reported as approved");
	assert.match(dom.rendered(), /Allow push\? → timed out with no answer: refused/);
	dom.dispose();
});

test("creation and composer buttons name their actions in sentence case", () => {
	for (const [id, label] of Object.entries({
		newConv: "+ New conversation", watchFor: "+ Watch for…", attach: "Attach", send: "Send", stop: "Stop",
	})) {
		const button = PAGE.match(new RegExp(`<button[^>]*id="${id}"[^>]*>([^<]*)</button>`));
		assert.equal(button?.[1], label, id);
	}
});

test("Enter in a confirmation dialog hits cancel, not approve", () => {
	/**
	 * A `<form method="dialog">` submits on Enter with whichever button holds the focus, and that is
	 * the whole of what stands between a person and a dangerous command waved through with one key:
	 * the focus starts on cancel, and for `menu button` to select it, cancel is written first. A stub
	 * cannot see either — `querySelector` returns a detached element and `focus()` does nothing — so
	 * this is asserted on the source, the way the soft-keyboard rule below is.
	 */
	const src = PAGE;
	assert.match(src, /dlg\.querySelector\("menu button"\)\?\.focus\(\)/, "the dialog focuses the first menu button");
	assert.doesNotMatch(PAGE, /id="newConv" class="primary"/, "+ New conversation is secondary");

	const at = src.indexOf('<dialog id="ask"');
	assert.notEqual(at, -1, "found the ask dialog in the page");
	const ask = src.slice(at, src.indexOf("</dialog>", at));
	const cancel = ask.indexOf('value="cancel"');
	assert.notEqual(cancel, -1, `the ask dialog has a cancel button; got:\n${ask}`);
	assert.ok(cancel < ask.indexOf('value="ok"'), `cancel is written before approve, so the first menu button is cancel; got:\n${ask}`);
});

test("a count in the panel leads to the list behind it", { timeout: 20_000 }, async () => {
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();

	// "1 tools" is not the question anyone has; which tool is.
	const panel = (globalThis as any).document.getElementById("runtime");
	assert.match(panel.innerHTML, /<button class="count" data-detail="d\d+">1 tools<\/button>/, `got:\n${panel.innerHTML}`);
	dom.dispose();
});

test("an MCP server's last error is shown whole, not cut at 120 characters", { timeout: 20_000 }, async () => {
	// The Runtime box sliced the field to 120 UTF-16 units with no ellipsis. The snapshot the page is
	// handed already carries it redacted, one line, and capped at 160 with `…` (src/pi-loops.ts:607,
	// src/redact.ts:58), so the slice only deleted the ellipsis and the tail — a truncated error that
	// read as a complete one, which is what docs/web-ui-parity.md:152 rules out for a last error. A
	// server that gave up prints `reconnect attempts exhausted (3); last error: ` before the real
	// error even starts.
	const long = "reconnect attempts exhausted (3); last error: " + "x".repeat(160) + "…";
	const runtime = { ...STATE.runtime, mcp: [{ name: "hub", state: "down", kind: "stdio", tools: [], lastError: long }] };
	const dom = stubDom({ ...STATE, runtime }, { messages: [] });
	await new Function(pageScript())();
	await dom.started();

	const panel = (globalThis as any).document.getElementById("runtime");
	assert.ok(panel.innerHTML.includes(long), `the whole error is in the Runtime box, ellipsis and all; got:\n${panel.innerHTML}`);
	dom.dispose();
});

test("the status bar follows the host file the server reads, not the snapshot the session last wrote, and the Loops pane does not repeat it", { timeout: 20_000 }, async () => {
	// The snapshot is written when something changes, at most once a minute, and the host coming up
	// is a change pi-loops may not write for a while. The status bar reads the server's answer.
	const runtime = { ...STATE.runtime, scheduler: { running: true, host: { running: false } }, counts: { jobs: 1, jobsEnabled: 1, rules: 0, rulesEnabled: 0 } };
	const dom = stubDom({ ...STATE, runtime, automation: { ...STATE.automation, hostPid: 4242 } }, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const doc = () => (globalThis as any).document;
	assert.match(textOf(doc().getElementById("sbHost")), /pi-loops running in the background/);
	assert.doesNotMatch(doc().getElementById("runtime").innerHTML, /running in the background|pid 4242/, "one place says it: the status bar");
	dom.dispose();

	const down = stubDom({ ...STATE, runtime: { ...runtime, scheduler: { running: true, host: { running: true, pid: 7 } } }, automation: { ...STATE.automation, hostPid: undefined, paused: "pi-loops is stopped — /pi-loops start" } }, { messages: [] });
	await new Function(pageScript())();
	await down.started();
	assert.equal(textOf(doc().getElementById("sbHost")).trim(), "loops and checks are paused: pi-loops is stopped — /pi-loops start", "a host that went away is gone from the status bar too, with the reason, said once");
	down.dispose();
});

test("the panel shows the project's last rule check; a loop's runs are in the Loops pane", { timeout: 20_000 }, async () => {
	// The "last check" line read only this session's entries, which a check in the background never
	// writes: it was simply gone. The server reads both from the stores now.
	const automation = { ...STATE.automation, lastCheck: { state: "completed", at: "2026-10-30T10:00:00Z" }, lastRun: { label: "nightly", ok: false, findings: 0, at: "2026-10-30T10:05:00Z" } };
	const dom = stubDom({ ...STATE, automation }, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const html = (globalThis as any).document.getElementById("auto").innerHTML;
	assert.match(html, /last check: completed/, `got:\n${html}`);
	assert.doesNotMatch(html, /last run/);
	dom.dispose();
});

test("every time on the page is in one format, the terminal's 24-hour words, ahead as well as behind", { timeout: 20_000 }, async () => {
	const at = new Date();
	at.setHours(15, 5, 0, 0);
	const day = 86_400_000;
	const april = new Date(at.getFullYear() + 1, 3, 3, 9, 0);
	for (const [when, words] of [[at, "15:05"], [new Date(at.getTime() - day), "yesterday 15:05"], [new Date(at.getTime() + day), "tomorrow 15:05"], [april, `Apr 3 ${april.getFullYear()} 09:00`]] as const) {
		const dom = stubDom({ ...STATE, automation: { ...STATE.automation, lastCheck: { state: "completed", at: when.toISOString() } } }, { messages: [] });
		await new Function(pageScript())();
		await dom.started();
		const html = String((globalThis as any).document.getElementById("auto").innerHTML);
		assert.ok(html.includes("last check: completed · " + words + "</div>"), `${words}: ${html}`);
		assert.doesNotMatch(html, /\b(AM|PM)\b/);
		dom.dispose();
	}
});

/**
 * The QR encoder, checked against a frozen matrix rather than against another encoder.
 *
 * This matrix was produced by this code and then *decoded* by OpenCV's QR reader, along with every
 * payload length up to the 106 characters version 6 holds — which is the only property that
 * matters: a scanner reads it. Two bugs were found that way and neither would have shown up in a
 * self-consistent test, because both produced a well-formed picture: a Reed-Solomon generator
 * polynomial built in the wrong direction, and the two copies of the format bits transposed.
 */
const QR_GOLDEN = [
		"11111110001100100111001111111",
		"10000010011000111100101000001",
		"10111010110100000011001011101",
		"10111010100011011100101011101",
		"10111010100110100111101011101",
		"10000010111010110100001000001",
		"11111110101010101010101111111",
		"00000000101000100010100000000",
		"10111110001101011100101111100",
		"11110001011100100011101110001",
		"10101011111101111000000000000",
		"00100101101110010001110101010",
		"10000010000110011101000001100",
		"01010001100011000001011010001",
		"10001011010001111000010011100",
		"11011100101011011010100000010",
		"11001110110010101110100101100",
		"11000100010100000111111110101",
		"10110111011100010100111100100",
		"10001100100110100000100100010",
		"10100110001110011110111110111",
		"00000000111001101100100011111",
		"11111110000001111101101011100",
		"10000010110111010001100010001",
		"10111010100010100100111110100",
		"10111010101011001000100001111",
		"10111010101111011011111111110",
		"10000010000010010010101001010",
		"11111110100100110101010010100",
];

test("the QR encoder still produces the matrix a scanner was shown", async () => {
	const dom = stubDom(STATE, { messages: [] });
	try {
		const encode = new Function(pageScript() + "\nreturn qrMatrix;")();
		await dom.started();
		const qr = encode("https://box.tailnet.ts.net/?pair=123456");
		assert.equal(qr.version, 3);
		assert.equal(qr.mask, 2);
		assert.deepEqual(qr.m.map((row: Int8Array) => Array.from(row).join("")), QR_GOLDEN);
	} finally {
		dom.dispose();
	}
});

test("adding a device shows a code and something to point a camera at", { timeout: 20_000 }, async () => {
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const doc = (globalThis as any).document;

	await doc.getElementById("adddev").onclick();
	assert.equal(doc.getElementById("pairCode").textContent, "123456", "the code, big enough to read across a desk");
	assert.match(doc.getElementById("pairQr").innerHTML, /^<svg[^>]*viewBox="0 0 37 37"/, "and a QR of the address plus the code");
	assert.match(doc.getElementById("pairWhere").textContent, /https:\/\/box\.tailnet\.ts\.net\//, "pointed at the address this browser reached");
	assert.equal(dom.calls.filter((c) => c.url.includes("/pair") && (c.body as any)?.cancel).length, 0, "the code stays armed while the dialog is open");
	dom.dispose();
});

test("on an address only this machine can reach, it says so instead of showing a useless QR or code", { timeout: 20_000 }, async () => {
	const dom = stubDom(STATE, { messages: [] });
	(globalThis as any).location = { origin: "http://127.0.0.1:4173", port: "4173" };
	await new Function(pageScript())();
	await dom.started();
	const doc = (globalThis as any).document;

	await doc.getElementById("adddev").onclick();
	assert.equal(doc.getElementById("pairQr").innerHTML, "", "a QR of 127.0.0.1 would be a lie");
	const where = doc.getElementById("pairWhere");
	const all = (el: any): any[] => [el, ...(el.children ?? []).flatMap(all)];
	assert.deepEqual(all(where).filter((e) => e.className === "cmdline").map((e) => e.children[0].tag + " " + e.children[0]._text), ["code tailscale serve --bg 4173", "code pi-loops restart"], "each command whole, in a code element on a line of its own");
	assert.deepEqual(all(where).filter((e) => e.tag === "code").map((e) => e._text), ["tailscale serve --bg 4173", '[page] host = "0.0.0.0"', "pi-loops restart"], "the setting is code too, inside its sentence");
	const copies = all(where).filter((e) => e.tag === "button");
	assert.deepEqual(copies.map((b) => [b._text, b._parent.children[0]._text]), [["Copy", "tailscale serve --bg 4173"], ["Copy", "pi-loops restart"]], "each with a Copy beside it");
	// The sentence's own words are text nodes around the setting's code, so they are read too.
	const words = (n: any): string => (typeof n === "string" ? n : `${n._text ?? ""} ${(n.children ?? []).map(words).join("")} `);
	const said = words(where).replace(/\s+/g, " ");
	assert.match(said, /This page answers only on this machine\. To reach it from a phone, run tailscale serve --bg 4173 Copy and reload, or set \[page\] host = "0\.0\.0\.0" in config\.toml and run pi-loops restart Copy/);
	assert.doesNotMatch(said, /--host|curl/, "pi-loops has no --host flag to start with, and pairing is no curl command");
	const g = globalThis as any;
	const wrote: string[] = [];
	const was = Object.getOwnPropertyDescriptor(g, "navigator");
	Object.defineProperty(g, "navigator", { configurable: true, value: { clipboard: { writeText: async (t: string) => void wrote.push(t) } } });
	g.isSecureContext = true;
	mock.timers.enable({ apis: ["setTimeout"] });
	try {
		await copies[0].onclick({ stopPropagation() {} });
		assert.deepEqual([wrote, copies[0]._text], [["tailscale serve --bg 4173"], "Copied"], "Copy copies the command");
		mock.timers.tick(1400);
		assert.equal(copies[0]._text, "Copy", "and then says its own label again, not another button's");
	} finally {
		mock.timers.reset();
		if (was) Object.defineProperty(g, "navigator", was);
		else delete g.navigator;
		delete g.isSecureContext;
	}
	assert.equal(doc.getElementById("pairCode").textContent, "", "nor a code no device can use");
	assert.equal(dom.calls.filter((c) => c.url.includes("/pair") && (c.body as any)?.cancel).length, 1, "and the code the server made is retired at once");
	dom.dispose();
});

test("the page's own helpers are all actually reachable", { timeout: 20_000 }, async () => {
	/**
	 * A block comment that is opened and never closed is valid JavaScript. `node --check` accepts it,
	 * the linter does not read this file, and the page still loads — it just quietly has a hole in it
	 * where a hundred lines of code used to be. That is how the QR encoder shipped for about ten
	 * minutes: defined, parsed, and commented out. Asking the page what it can see costs nothing.
	 */
	const dom = stubDom(STATE, { messages: [] });
	const g = globalThis as any;
	const names = ["plain", "markdownToHtml", "inlineMd", "safeHref", "qrMatrix", "qrSvg", "row", "renderMessage", "renderSidebar", "renderRuntime", "handle", "refresh", "onAsk", "copyBtn", "mdInto", "countOf", "applyTheme"];
	await new Function(pageScript() + `\n; globalThis.__seen = {${names.map((n) => `${n}: typeof ${n}`).join(", ")}};`)();
	await settled();

	const missing = names.filter((n) => g.__seen[n] !== "function");
	assert.deepEqual(missing, [], `every helper the page defines is reachable from the page; missing: ${missing.join(", ")}`);
	dom.dispose();
});

test("an empty conversation is a blank feed, and the first message is its first row", { timeout: 20_000 }, async () => {
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const feed = (globalThis as any).document.getElementById("feed");
	assert.equal(feed.children.length, 0, "nothing in the feed: the composer below is what to use");
	assert.doesNotMatch(PAGE, /Enter send · Shift\+Enter newline/, "the composer has no hint row: its placeholder says it");
	dom.source().onmessage({ data: JSON.stringify({ type: "message_end", message: { role: "user", content: [{ type: "text", text: "hi" }] } }) });
	assert.equal(feed.children.length, 1);
	assert.match(dom.rendered(), /hi/);
	dom.dispose();
});

test("[header] on a phone ⋯ is a sheet with the pickers, the cost and every action", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const dom = stubDom(STATE, { messages: [] });
	g.matchMedia = (q: string) => ({ matches: /max-width:(760|900|1100)px/.test(q), addEventListener() {} });
	g.location.hash = "#chat";
	g.history.pushState = () => undefined;
	await new Function(pageScript())();
	await dom.started();
	const byId = (id: string) => g.document.getElementById(id);
	// On a phone the stylesheet hides the pickers, the cost and every action from the header.
	for (const id of ["model", "thinking", "cost", "reload", "find", "undo", "save", "share", "compact", "resume", "theme", "notifyMe", "adddev"]) byId(id)._display = "none";
	byId("menu").showPopover();
	assert.equal(byId("menuBody").children[0], byId("cost"));
	const [conversation, settings] = byId("menuBody").children.slice(1);
	assert.equal(byId("menuBody").children.length, 3);
	assert.equal(conversation.children[0]._text, "Conversation");
	assert.ok(conversation.children[1] === byId("model") && conversation.children[2] === byId("thinking"), "the pickers lead the conversation's group");
	const conversationItems = ["reload", "find", "undo", "save", "share", "compact", "resume"].map(byId);
	assert.equal(conversation.children.length, conversationItems.length + 3);
	assert.ok(conversation.children.slice(3).every((node: any, i: number) => node === conversationItems[i]));
	assert.equal(settings.children[0]._text, "Settings");
	const settingsItems = ["theme", "notifyMe", "adddev"].map(byId);
	assert.equal(settings.children.length, settingsItems.length + 1);
	assert.ok(settings.children.slice(1).every((node: any, i: number) => node === settingsItems[i]));
	assert.equal(byId("menu").style.top, "");
	assert.equal(byId("menu").style.right, "");
	byId("menu").hidePopover();
	const grow = g.document.querySelector("header .grow");
	const header = grow.parentElement.children;
	assert.ok(header.indexOf(byId("model")) >= 0 && header.indexOf(byId("model")) + 1 === header.indexOf(byId("thinking")), "back in the header, in order");
	dom.dispose();
});

test("a page still loading shows no title, no pickers and no turn buttons; the state brings the pickers", { timeout: 20_000 }, async () => {
	// What the page is served with, before its script has a state: read off the served markup, the
	// one place it exists before the script runs.
	const html = PAGE.slice(PAGE.indexOf("<header>"), PAGE.indexOf("</header>")) + PAGE.slice(PAGE.indexOf('<form id="composer">'), PAGE.indexOf("</form>"));
	const tag = (id: string) => new RegExp(`<[a-z]+ [^>]*id="${id}"[^>]*>`).exec(html)?.[0] ?? "";
	assert.match(html, /<b id="title"><\/b>/, "no placeholder title");
	for (const id of ["model", "thinking", "stop", "undo", "compact", "resume"]) assert.match(tag(id), /\bhidden\b/, `${id} waits for the state`);
	const dom = stubDom(STATE, { messages: [] });
	const doc = (globalThis as any).document;
	for (const id of ["model", "thinking"]) doc.getElementById(id).hidden = true;
	await new Function(pageScript())();
	await dom.started();
	assert.deepEqual(["model", "thinking"].map((id) => doc.getElementById(id).hidden), [false, false], "the pickers show with the state");
	assert.equal(doc.getElementById("model").value, "p/m", "holding its model");
	dom.dispose();
});

test("[header] on a desk ⋯ holds only what the header leaves out, and gives it back in order", { timeout: 20_000 }, async () => {
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const doc = (globalThis as any).document;
	const byId = (id: string) => doc.getElementById(id);
	byId("actions").append(...["reload", "find", "undo", "save", "share", "compact", "resume", "theme", "notifyMe", "adddev"].map(byId));
	// Wider than 1000 px of conversation, the stylesheet hides only the browser's settings: ⋯ holds them and nothing else.
	for (const id of ["theme", "notifyMe", "adddev"]) byId(id)._display = "none";
	byId("menu").showPopover();
	assert.deepEqual(byId("menuBody").children.map((g: any) => g.children[0]._text), ["Settings"], "wide: only the settings, and no cost");
	byId("menu").hidePopover();
	// Narrower, it hides the cost and the conversation's rarer actions too; find, undo, compact and resume stay.
	for (const id of ["cost", "reload", "save", "share"]) byId(id)._display = "none";
	byId("menu").showPopover();
	const [cost, conversation, settings] = byId("menuBody").children;
	assert.equal(byId("menuBody").children.length, 3);
	assert.equal(cost, byId("cost"));
	assert.equal(conversation.children[0]._text, "Conversation");
	const conversationItems = ["reload", "save", "share"].map(byId);
	assert.equal(conversation.children.length, conversationItems.length + 1);
	assert.ok(conversation.children.slice(1).every((node: any, i: number) => node === conversationItems[i]));
	assert.equal(settings.children[0]._text, "Settings");
	const settingsItems = ["theme", "notifyMe", "adddev"].map(byId);
	assert.equal(settings.children.length, settingsItems.length + 1);
	assert.ok(settings.children.slice(1).every((node: any, i: number) => node === settingsItems[i]));
	for (const id of ["find", "undo", "compact", "resume"]) assert.equal(byId(id)._parent, byId("actions"));
	byId("menu").hidePopover();
	assert.equal(byId("menuBody").children.length, 0);
	const actionIds = ["reload", "find", "undo", "save", "share", "compact", "resume", "theme", "notifyMe", "adddev"];
	assert.equal(byId("actions").children.length, actionIds.length);
	assert.ok(byId("actions").children.every((node: any, i: number) => node === byId(actionIds[i])));
	dom.dispose();
});

test("[header] the header keeps the title, steps, Find and the status; the pickers, Undo, Compact, Resume and the rest are behind ⋯ at every width (#434)", () => {
	const { css } = pageStyle();
	const hidden = /\.grow>#actions>:not\(([^)]*)\)\{display:none\}/.exec(css)?.[1];
	assert.equal(hidden, "#find", "Find is the one action left in the header");
	assert.match(css, /header>#model,header>#thinking\{display:none\}/, "the pickers are behind ⋯ on a desk too");
	const narrow = /@container \(max-width:1000px\)\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
	assert.doesNotMatch(narrow, /#actions/, "the width no longer changes which actions show");
	const phone = /@media \(max-width:760px\)\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
	assert.match(phone, /\.grow>#actions\{display:none\}/, "on a phone every action is behind ⋯, as before");
	const actions = /<span id="actions">([\s\S]*?)<\/span>/.exec(PAGE)?.[1] ?? "";
	for (const id of ["undo", "find", "compact", "resume", "reload", "save", "share", "adddev", "theme"]) assert.match(actions, new RegExp(`id="${id}"`), `${id} is one of the header's actions, so the sheet lists it`);
});

test("[header] one row: the title gives way first, the header wraps only when it cannot", () => {
	const { css } = pageStyle();
	assert.doesNotMatch(css, /header\{display:grid/);
	assert.match(css, /header>b\{[^}]*flex:1 1 4.5em[^}]*text-overflow:ellipsis/);
	assert.doesNotMatch(css, /#more\{display:none\}/, "⋯ is there at every width: the settings are always behind it");
	const narrow = /@container \(max-width:1000px\)\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
	assert.match(narrow, /\.grow>#cost\{display:none\}/);
	assert.doesNotMatch(narrow, /#expand \.lbl\{display:none\}/, "Steps keeps its label in a narrow desktop conversation");
	const phone = /@media \(max-width:760px\)\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
	assert.doesNotMatch(phone, /#expand \.lbl\{display:none\}/, "a phone's header names Steps too, not an arrow alone (#446)");
	assert.match(narrow, /main:has\(#stop:not\(\[hidden\]\)\) #status\{display:none\}/);
	const tablet = /@media \(max-width:900px\)\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
	assert.doesNotMatch(tablet, /flex-wrap:nowrap/);
});

test("[header] on a desk the dropdown hangs under ⋯, right-aligned to it", { timeout: 20_000 }, async () => {
	const dom = stubDom(STATE, { messages: [] });
	const g = globalThis as any;
	g.innerWidth = 1440;
	await new Function(pageScript())();
	await dom.started();
	const menu = g.document.getElementById("menu");
	g.document.getElementById("more").getBoundingClientRect = () => ({ left: 900, right: 931, top: 10, bottom: 41, width: 31, height: 31 });
	menu.showPopover();
	assert.equal(menu.style.top, "45px");
	assert.equal(menu.style.right, "509px");
	dom.dispose();
});

test("[header] the menu is a popover: Esc and a click outside close it, and no id line or close button is left", { timeout: 20_000 }, async () => {
	assert.match(PAGE, /<div id="menu" popover/);
	assert.match(PAGE, /<button id="more"[^>]*popovertarget="menu"/);
	assert.doesNotMatch(PAGE, /id="sid"|id="menuClose"/);
	assert.doesNotMatch(pageStyle().css, /\.sid\{/);
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const doc = (globalThis as any).document;
	const reload = doc.getElementById("reload");
	reload.tagName = "BUTTON";
	reload._display = "none";
	doc.getElementById("menu").showPopover();
	assert.ok(doc.activeElement === reload, "the first moved control gets focus");
	dom.dispose();
});

test("[header] the title's tooltip is the whole title and the id; untitled, the id alone", { timeout: 20_000 }, async () => {
	const named = stubDom({ ...STATE, sessionName: "A long conversation title" }, { messages: [] });
	await new Function(pageScript())();
	await named.started();
	assert.equal((globalThis as any).document.getElementById("title").title, `A long conversation title\n${SESSION_UNDER_TEST}`);
	named.dispose();
	const unnamed = stubDom({ ...STATE, sessionName: undefined }, { messages: [] });
	await new Function(pageScript())();
	await unnamed.started();
	assert.equal((globalThis as any).document.getElementById("title").title, SESSION_UNDER_TEST);
	unnamed.dispose();
});

test("between 761 and 1100 px a shut drawer takes no Tab stop and casts no shadow", () => {
	const { css } = pageStyle();
	assert.match(css, /@media \(min-width:761px\) and \(max-width:1100px\)\{#loops:not\(\.open\)\{visibility:hidden;box-shadow:none\}\}/);
	assert.match(css, /#loops\{[^}]*transition:transform \.18s ease,visibility 0s linear \.18s/, "it hides after it slid out");
	assert.match(css, /#loops\.open\{transform:none;transition:transform \.18s ease\}/, "and shows before it slides in");
	assert.match(css, /@media \(max-width:1100px\) and \(prefers-reduced-motion:reduce\)\{#loops,#loops\.open\{transition:none\}\}/, "reduced motion: the drawer appears rather than sliding");
});

test("on a touch screen the summaries, ⋯, the watch examples, a today row that opens a card and the status link are thumb-sized", () => {
	const at = (rule: string) => PAGE.lastIndexOf(rule);
	for (const rule of [
		"@media (pointer:coarse){#loops>details>summary{padding:10px 0}}",
		"@media (pointer:coarse){#more{min-width:44px;min-height:44px}}",
		"@media (pointer:coarse){#watchEx button{min-height:44px}}",
		"@media (pointer:coarse){#activitySlot li[data-inb]{min-height:40px;align-items:center}}",
		"@media (pointer:coarse) and (min-width:761px){body{grid-template-rows:minmax(0,1fr) 44px}}",
		"@media (pointer:coarse) and (max-width:760px){body[data-pane=loops]{grid-template-rows:minmax(0,1fr) 44px calc(52px + env(safe-area-inset-bottom))}}",
		"@media (pointer:coarse){.sbar #sbHost{align-self:stretch;display:flex;align-items:center}}",
	]) assert.ok(at(rule) >= 0, rule);
	assert.ok(at("@media (pointer:coarse){#watchEx button{min-height:44px}}") > at("#watchEx button{border:0"), "after the rule that made it 32");
	assert.ok(at("body[data-pane=loops]{grid-template-rows:minmax(0,1fr) 44px") > at("body[data-pane=loops]{grid-template-rows:minmax(0,1fr) 34px"), "after the phone's 34px bar");
});

test("a secondary button's label reads at 7:1 on a card and on the paper in both themes, darker than label text", () => {
	const { tokens, rest } = pageStyle();
	const scheme = (start: string) => Object.fromEntries([...tokens.slice(tokens.indexOf(start)).split("}")[0].matchAll(/--([a-z0-9-]+):([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
	const button = rest.split("}").map((r) => r.replace(/\/\*[\s\S]*?\*\//g, "").trim()).find((r) => r.startsWith("button{cursor:pointer"));
	assert.match(button ?? "", /color:var\(--btn-ink\)/, "a button's label is its own ink, not the label grey");
	const light = scheme(":root{");
	const dark = { ...light, ...scheme("html[data-theme=dark]{") };
	for (const [name, t] of [["light", light], ["dark", dark]] as const) {
		for (const paper of ["panel2", "bg"]) assert.ok(contrast(t["btn-ink"], t[paper]) >= 7, `${name}: on --${paper}`);
		assert.notEqual(t["btn-ink"], t.dim, `${name}: not the label grey`);
	}
});

test("the header's Undo, Compact and Resume each say what they do", () => {
	const actions = /<span id="actions">([\s\S]*?)<\/span>/.exec(PAGE)?.[1] ?? "";
	const attr = (id: string, name: string) => new RegExp(`<button id="${id}"[^>]*\\b${name}="([^"]*)"`).exec(actions)?.[1];
	assert.match(attr("undo", "title") ?? "", /last message.*composer/, "Undo says it takes back the last message into the composer");
	assert.equal(attr("undo", "aria-label"), "Undo the last message", "a screen reader hears what it undoes");
	assert.match(attr("compact", "title") ?? "", /Summarize this conversation/);
	assert.match(attr("resume", "title") ?? "", /earlier conversation/);
	assert.match(PAGE, /<h3 id="sessTitle">Earlier conversations<\/h3>/, "the list Resume opens calls them conversations, as the rail does");
	assert.match(PAGE, /aria-label="Queued for this conversation"/);
});

test("the composer's textarea and the find field are named for a screen reader", () => {
	// A placeholder is a name of last resort, and one the first keystroke erases; watchText already
	// carries its aria-label, and the two fields that did not are the page's most-written one and
	// the find field.
	assert.match(PAGE, /<textarea id="input" placeholder="Message pi" aria-label="Message pi">/, "the composer's own name");
	assert.match(PAGE, /id="findq"[^>]*aria-label="search this conversation"/, "the find field says what it searches");
});

test("the stored theme is applied before the first paint", () => {
	// Applied with the rest of the script, a dark page renders light and then blinks. The test that
	// matters is where the code is, not what it does: it has to be its own tag, above the style.
	const html = PAGE;
	assert.ok(html.indexOf("<script>") < html.indexOf("<style>"), "the theme script comes before the stylesheet");

	const head = headScript();
	assert.match(head, /documentElement\.dataset\.theme/, "and it sets the theme on the root element");

	const g = globalThis as any;
	const root: any = { dataset: {} };
	g.document = { documentElement: root };
	g.localStorage = { getItem: () => "dark" };
	new Function(head)();
	assert.equal(root.dataset.theme, "dark");

	// A browser that blocks site data throws on the accessor itself; the page still has to come up.
	g.localStorage = { getItem: () => { throw new Error("denied"); } };
	root.dataset = {};
	new Function(head)();
	assert.equal(root.dataset.theme, undefined);
});

test("two calls to the same tool keep their own results, in whatever order they finish", { timeout: 20_000 }, async () => {
	/**
	 * Pairing by name alone is only right if results come back in call order, and they do not: two
	 * shells started together finish when they finish. The earlier version also pushed an orphan
	 * result onto the queue it had just failed to match, and every later result for that tool was
	 * off by one for the life of the tab.
	 */
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const send = (ev: unknown) => dom.source().onmessage({ data: JSON.stringify(ev) });
	const tools = () => dom.made.filter((el: any) => el.tag === "details" && String(el.className) === "row tool");
	const textOf = (el: any) => el.children.filter((c: any) => c.tag === "pre").map((c: any) => c._text).join("|");

	send({ type: "message_start" });
	send({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, toolCallId: "call-a", toolName: "bash" } });
	send({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 1, toolCallId: "call-b", toolName: "bash" } });
	// B finishes first.
	send({ type: "message_end", message: { role: "toolResult", toolName: "bash", toolCallId: "call-b", content: [{ type: "text", text: "output-B" }] } });
	send({ type: "message_end", message: { role: "toolResult", toolName: "bash", toolCallId: "call-a", content: [{ type: "text", text: "output-A" }] } });

	assert.equal(tools().length, 2, "two calls, two blocks");
	assert.match(textOf(tools()[0]), /output-A/, "the first call kept its own output");
	assert.match(textOf(tools()[1]), /output-B/, "and so did the second");
	dom.dispose();
});

test("a result nobody called for gets its own block and does not break the next pairing", { timeout: 20_000 }, async () => {
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const send = (ev: unknown) => dom.source().onmessage({ data: JSON.stringify(ev) });
	const tools = () => dom.made.filter((el: any) => el.tag === "details" && String(el.className) === "row tool");
	const textOf = (el: any) => el.children.filter((c: any) => c.tag === "pre").map((c: any) => c._text).join("|");

	// History that starts mid-turn: a result with no call in front of it.
	send({ type: "message_end", message: { role: "toolResult", toolName: "grep", content: [{ type: "text", text: "orphan" }] } });
	send({ type: "message_start" });
	send({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, toolName: "grep" } });
	send({ type: "message_end", message: { role: "toolResult", toolName: "grep", content: [{ type: "text", text: "the real one" }] } });

	assert.equal(tools().length, 2);
	assert.match(textOf(tools()[0]), /orphan/);
	assert.match(textOf(tools()[1]), /the real one/, "the call after it still got its own result");
	dom.dispose();
});

test("a tool call that never returns stops saying it is running", { timeout: 20_000 }, async () => {
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const send = (ev: unknown) => dom.source().onmessage({ data: JSON.stringify(ev) });

	send({ type: "agent_start" });
	send({ type: "message_start" });
	send({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, toolName: "bash" } });
	const block: any = dom.made.filter((el: any) => el.tag === "details" && String(el.className) === "row tool")[0];
	const state = () => block.children[0].children.find((c: any) => c.className === "state")._text;
	assert.equal(state(), "running");
	// You pressed stop, or the turn ended without it.
	send({ type: "agent_end" });
	assert.equal(state(), "stopped", "nothing is coming for it now, and it should stop claiming otherwise");
	dom.dispose();
});

test("the find bar is actually hidden, and a metric tile is clickable where the numbers are", () => {
	const src = PAGE;
	// A rule that sets display beats the browser's own [hidden] rule, so the page has to say it.
	assert.match(src, /#findbar\[hidden\]\{display:none\}/, "the find bar can be hidden at all");

	// The tiles are a <b> and a <span> filling the button, so a click almost never lands on the
	// button itself; the handler has to look upwards for the key.
	const dom = stubDom(STATE, { messages: [] });
	try {
		const script = pageScript();
		assert.match(script, /closest\?\.\("\[data-detail\]"\)/, "the panel's click handler asks upwards for the key");
	} finally {
		dom.dispose();
	}
});

test("events already in the transcript are skipped by number, not by a timer", { timeout: 20_000 }, async () => {
	/**
	 * The page replays the transcript and then subscribes, and the backlog it joins may contain the
	 * same messages. This used to be handled by dropping every message_end for the first 300ms —
	 * which also dropped the live ones whenever the backlog held a turn that was still running.
	 * What arrived instead was a reply frozen as raw Markdown with its tools stuck on "running",
	 * because both of those are finished by a message_end. Found by opening the page and looking.
	 */
	const dom = stubDom(STATE, { messages: [], seq: 7 });
	await new Function(pageScript())();
	await dom.started();
	const send = (ev: unknown) => dom.source().onmessage({ data: JSON.stringify(ev) });

	// Backlog: already in the transcript we replayed.
	send({ type: "message_end", seq: 5, message: { role: "user", content: [{ type: "text", text: "already-seen" }] } });
	// Live: it happened after.
	send({ type: "message_end", seq: 8, message: { role: "user", content: [{ type: "text", text: "brand-new" }] } });

	const shown = dom.rendered();
	assert.doesNotMatch(shown, /already-seen/, "the backlog does not double the transcript");
	assert.match(shown, /brand-new/, "and a live event is not dropped for arriving early");
	dom.dispose();
});

test("the stylesheet does not let one thing style another", () => {
	const src = PAGE;
	// The pairing code used to be `class="code"`, which is also what a fenced code block gets, so
	// every line of code on the page was rendered with .28em of letter-spacing. Seen, not deduced.
	assert.doesNotMatch(src, /id="pairCode" class="code"/, "the pairing code is styled by its id");
	assert.match(src, /#pairCode\{[^}]*letter-spacing/, "and the letter-spacing belongs to it alone");
	// The feed is a column flexbox with a definite height: without this its children shrink, and a
	// tall block — an expanded tool, a long reply — is squeezed with its last line cut in half.
	assert.match(src, /#feed>\*\{flex:0 0 auto\}/, "feed children keep their height");
});

/** The page's stylesheet, and the token block in it (between its markers). */
function pageStyle(): { css: string; tokens: string; rest: string } {
	const html = PAGE;
	const css = html.slice(html.indexOf("<style>") + 7, html.indexOf("</style>"));
	const from = css.indexOf("/* tokens: */");
	const to = css.indexOf("/* :tokens */");
	assert.ok(from >= 0 && to > from, "the token block is marked");
	return { css, tokens: css.slice(from, to), rest: css.slice(0, from) + css.slice(to) };
}

test("the stylesheet carries Inspire's paper and amber in both schemes, and no colour outside its tokens", () => {
	const { tokens, rest } = pageStyle();
	const block = (start: string) => {
		const at = tokens.indexOf(start);
		assert.ok(at >= 0, `a block starting ${start}`);
		return tokens.slice(at, tokens.indexOf("}", at));
	};
	const light = block(":root{");
	for (const [name, value] of [["--bg", "#f2f2f7"], ["--panel", "#ffffff"], ["--panel2", "#efeff4"], ["--brand", "#9a5500"], ["--brand-ink", "#ffffff"], ["--fg", "#111111"]]) assert.ok(light.includes(`${name}:${value};`), `light ${name} is ${value}`);
	for (const dark of [block("html:not([data-theme=light]){"), block("html[data-theme=dark]{")]) {
		for (const [name, value] of [["--bg", "#000000"], ["--panel", "#1c1c1e"], ["--panel2", "#2c2c2e"], ["--brand", "#ffb340"], ["--brand-ink", "#1c1200"], ["--fg", "#f2f2f7"]]) assert.ok(dark.includes(`${name}:${value};`), `dark ${name} is ${value}`);
	}
	// A colour written into a rule is a colour that does not change with the scheme. Read off the
	// declarations, not the selectors: #feed is an id, and spelled in hex digits.
	const stray: string[] = [];
	for (const rule of rest.split("}")) {
		const open = rule.lastIndexOf("{");
		if (open < 0) continue;
		const selector = rule.slice(0, open).trim();
		const declarations = rule.slice(open + 1);
		// A QR code is black on white in either scheme: a scanner needs it.
		if (/#[0-9a-fA-F]{3,8}\b/.test(declarations) && !selector.endsWith(".qr svg")) stray.push(`${selector}{${declarations.trim()}}`);
	}
	assert.deepEqual(stray, [], "no colour outside the tokens");
	assert.doesNotMatch(rest, /--accent/, "the old accent is split: amber to act, a state colour for a dot");
	assert.match(rest, /:focus-visible\{outline:2px solid var\(--brand\)/, "focus is shown, in amber");
	assert.doesNotMatch(rest, /outline:none/, "and no rule hides it");
	assert.match(rest, /button\.primary\{background:var\(--brand\);[^}]*color:var\(--brand-ink\)/, "the primary button is amber");
	assert.match(rest, /#stale\{[^}]*color:var\(--brand-ink\)/, "the stale banner's text is the ink for amber, which white on light amber is not");
	const src = PAGE;
	assert.doesNotMatch(src, /style="color:#/, "a state colour in the panel is a class, not an inline colour");
});

test("a stale completion answer cannot overwrite a newer one", { timeout: 20_000 }, async () => {
	/**
	 * Every keystroke asks for completions and the answers do not come back in order. Typing
	 * "@src/we" quickly showed the whole of src/ — the reply to "@src/" arriving after the reply to
	 * "@src/we" and overwriting it. Found by typing it in a browser.
	 */
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const g = globalThis as any;
	const doc = g.document;

	/** One function per completion request, in the order asked: calling it delivers the answer. */
	const held: Array<() => void> = [];
	let nth = 0;
	g.fetch = async (url: unknown, opts: any) => {
		if (!String(url).includes("/complete")) return { json: async () => ({ success: true }) };
		const which = nth++;
		// The older request answers later — with the wider, staler list.
		const items = which === 0 ? [{ value: "@src/", hint: "dir" }, { value: "@src/args.ts", hint: "file" }] : [{ value: "@src/web.mjs", hint: "file" }];
		return { json: () => new Promise((r) => void (held[which] = () => r({ items }))) };
	};

	const input = doc.getElementById("input");
	assert.equal(typeof input.oninput, "function", "the page installed an input handler");
	input.value = "@src/";
	input.selectionStart = 5;
	input.oninput();
	input.value = "@src/we";
	input.selectionStart = 7;
	input.oninput();
	await until(() => held[0] && held[1], "both completion requests are out");
	held[1]();
	await settled();
	held[0]();
	await settled();
	// render() empties the popup and appends a div per item, so the markup is on the children.
	const html = [...doc.getElementById("pop").children].map((c: any) => c.innerHTML).join(" ");
	assert.match(html, /@src\/web\.mjs/, "the newest answer is the one on screen");
	assert.doesNotMatch(html, /@src\/args\.ts/, `and the stale one never draws; got:\n${html}`);
	dom.dispose();
});

test("undo does not claim to have put a message back when it has not", () => {
	// pi hands back the forked message when there was one. The notice used to say it was in the
	// composer either way.
	const src = PAGE;
	assert.match(src, /\$\("input"\)\.value \? "forked from your last message — it is back in the composer" : "forked from your last message"/);
});

test("the door page is readable on a phone and follows the system theme", () => {
	// It is the first screen a new device sees, and it had neither a viewport nor a colour scheme:
	// desktop-width text, and a white flash on a phone in dark mode.
	const door = renderDoor();
	assert.match(door, /name="viewport"/, "it has a viewport");
	assert.match(door, /name="color-scheme" content="light dark"/, "and follows the system theme");
	assert.match(door, /background:Canvas;color:CanvasText/, "with surfaces that follow it too");
});

test("the door is a heading, one line per way in, and the code field: pi-loops open here, pi-loops pair for another device", () => {
	const door = renderDoor();
	assert.match(door, /<h2[^>]*>This browser has not been here before\.<\/h2>/, "docs/troubleshooting.md quotes it");
	assert.match(door, /<h1>pi-loops<\/h1>/);
	assert.match(door, /pi-loops open<\/code> to sign in there/);
	assert.match(door, /pi-loops pair<\/code> on that computer/);
	assert.match(door, /<label for="pair">Six-digit code/);
	assert.match(door, /id="pair" name="pair" inputmode="numeric" pattern="\[0-9\]\{6\}" required/);
	assert.match(door, /Checking code…/);
	assert.doesNotMatch(door, /That code did not work/);
	assert.doesNotMatch(door, /<pre\b/, "the command is in the line, not a box of its own");
	assert.match(door, /<form method="get"[\s\S]*name="pair"/, "the form is as it was");
});

test("a gap in the event stream reloads the conversation instead of leaving a hole", { timeout: 20_000 }, async () => {
	/**
	 * Appending is what keeps a selection alive and a tool panel open, but it also means an event
	 * that never arrives is simply missing and the page goes quietly out of date. A reconnect, or a
	 * tab the browser suspended, is exactly that. The numbers make it detectable.
	 */
	const dom = stubDom(STATE, { messages: [{ role: "assistant", content: [{ type: "text", text: "from the transcript" }] }], seq: 3 });
	await new Function(pageScript())();
	await dom.started();
	const send = (ev: unknown) => dom.source().onmessage({ data: JSON.stringify(ev) });

	send({ type: "message_end", seq: 4, message: { role: "user", content: [{ type: "text", text: "in order" }] } });
	assert.match(dom.rendered(), /in order/, "the next one in sequence is drawn");

	// 9 means 5 to 8 never arrived.
	send({ type: "message_end", seq: 9, message: { role: "user", content: [{ type: "text", text: "after the gap" }] } });
	await settled();

	const shown = dom.rendered();
	assert.match(shown, /the conversation above was reloaded/, "it says what happened");
	assert.match(shown, /from the transcript/, "and the transcript is taken again");
	assert.doesNotMatch(shown, /after the gap/, "rather than drawing on top of a hole");
	dom.dispose();
});

test("a message carries at most ten images", { timeout: 20_000 }, async () => {
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const doc = (globalThis as any).document;

	(globalThis as any).FileReader = class {
		onload: any;
		result = "data:image/png;base64,AAAA";
		readAsDataURL() { this.onload?.(); }
	};
	const files = Array.from({ length: 12 }, (_, i) => ({ name: `s${i}.png`, type: "image/png" }));
	doc.getElementById("file").onchange({ target: { files, value: "" } });
	await settled();

	assert.equal(doc.getElementById("thumbs").children.length, 10, "ten of them");
	assert.match(dom.rendered(), /up to 10 images per message/, "and it says why the rest are missing");
	dom.dispose();
});

test("clicking outside a dialog closes it; clicking inside does not", { timeout: 20_000 }, async () => {
	// A native <dialog> does not do this on its own: the browser's backdrop takes the click, so the
	// target is the dialog while the point is outside its box.
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const dlg = (globalThis as any).document.getElementById("ask");
	assert.ok(dlg._on?.click, "the page listened for clicks on it");

	dlg.open = true;
	dlg._on.click({ target: dlg, clientX: 50, clientY: 50 });
	assert.equal(dlg.open, true, "a click on the dialog itself is not a click away from it");
	dlg._on.click({ target: dlg, clientX: 500, clientY: 500 });
	assert.equal(dlg.open, false, "a click on the backdrop is");
	dom.dispose();
});

test("a phone's soft keyboard cannot steal the tap on send", () => {
	// Tapping a button beside the box blurs the box, which dismisses the keyboard, which relayouts
	// the page — and the tap lands where the button used to be. Not reproducible in a desktop
	// browser, which is why this is asserted on the source rather than on behaviour.
	const src = PAGE;
	assert.match(src, /form#composer button[\s\S]{0,240}pointerdown[\s\S]{0,80}preventDefault/, "the composer's buttons do not take focus on pointerdown");
});

test("a run of tool calls is one row, and the reply shares it", { timeout: 20_000 }, async () => {
	/**
	 * A turn that reads four files and runs two commands used to spend six rows of the conversation
	 * saying so, and the conversation is the thing being read. Consecutive calls collect; a reply
	 * does not cut the run — it shares the row, and the next call joins it.
	 */
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const send = (ev: unknown) => dom.source().onmessage({ data: JSON.stringify(ev) });
	const groups = () => dom.made.filter((el: any) => String(el.className) === "row work");

	send({ type: "message_start" });
	for (const [i, name] of ["read", "read", "bash"].entries()) {
		send({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: i, toolCallId: "c" + i, toolName: name } });
	}
	assert.equal(groups().length, 1, "three calls, one row");
	assert.equal(groups()[0].children.filter((c: any) => c.tag === "details").length, 3, "with all three inside it");
	// The summary is a <summary> holding a span; the text is on the span.
	const summary = groups()[0].children.find((c: any) => c.tag === "summary");
	assert.match(summary.children.map((c: any) => c._text).join(" "), /bash|read/, "and says what is running");

	// The reply shares the row: its label joins the summary, and the next call joins the run.
	send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 3, delta: "and here is what I found" } });
	const tag = summary.children.find((c: any) => String(c.className) === "tag");
	assert.equal(tag?._text, "assistant", "the reply's label is in the run's row");
	send({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 4, toolCallId: "c9", toolName: "write" } });
	assert.equal(groups().length, 1, "a call after the reply joins the same row");
	dom.dispose();
});

test("a reply can show a picture, and point at a file you can open", { timeout: 20_000 }, async () => {
	/**
	 * "I put the chart in ./out/chart.png" is a sentence you cannot see the chart in, and a page the
	 * model wrote is HTML source in a code block. A path in a reply is a path to something this
	 * process can serve — checked, typed and sandboxed on the way out.
	 */
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const send = (ev: unknown) => dom.source().onmessage({ data: JSON.stringify(ev) });
	const BT = String.fromCharCode(96);

	const reply = [
		"here it is: ![chart](./out/chart.png)",
		"",
		"and the write-up is in [out/report.html](out/report.html), or on [the web](https://example.com/x).",
		"",
		"a link that is not a link: [x](javascript:alert(1))",
	].join("\n");
	send({ type: "message_start" });
	send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: reply } });
	send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: reply }] } });

	const html = dom.rendered();
	assert.match(html, /<img data-file="out\/chart\.png" alt="chart">/, "the picture is a picture");
	assert.match(html, /<a data-file="out\/report\.html" href="#" class="file">/, "the file is something to open");
	// And the token is not in either of them: a page the model wrote can read its own address.
	assert.doesNotMatch(html, /token=/, "no credential in a URL a preview can read");
	assert.match(html, /<a href="https:\/\/example\.com\/x"/, "and a web link is still a web link");
	assert.doesNotMatch(html, /href="javascript:/, "while a scheme of its own is not made into one");

	// The picture's address is made once a key is minted for that one path; the key is spent by the load.
	await settled();
	assert.ok(dom.calls.some((c) => c.url === "/c/test-session/key" && JSON.stringify(c.body) === JSON.stringify({ for: "file", path: "out/chart.png" })), "a key for out/chart.png");
	const img = dom.made.find((m: any) => m.tag === "img" && m.dataset.file === "out/chart.png") as any;
	assert.equal(img?.src, "/c/test-session/file?path=out%2Fchart.png&key=test-key", "and the picture is fetched with it");

	// A file link mints its key when it is clicked, and opens with it.
	const g = globalThis as any;
	const opened: string[] = [];
	g.open = (u: string) => void opened.push(u);
	const link = { dataset: { file: "out/report.html" } };
	let prevented = false;
	g.document.getElementById("feed")._on.click({ target: { closest: (sel: string) => (sel === "a[data-file]" ? link : null) }, preventDefault: () => { prevented = true; } });
	await settled();
	assert.ok(prevented, "the link has no address of its own to follow");
	assert.deepEqual(opened, ["/c/test-session/file?path=out%2Freport.html&key=test-key"], "it opens with a key for that file");
	delete g.open;
	dom.dispose();
});

test("a page served without the token trades the device secret for it, and a first visit keeps the secret", { timeout: 20_000 }, async () => {
	// A reload: no token and no secret in the page, the secret this origin kept, and /token answering.
	const dom = stubDom(STATE, { messages: [] }, new Map(), { "/token": { token: "traded-token" } });
	(globalThis as any).localStorage.setItem(DEVICE_STORAGE_KEY, "s".repeat(64));
	await new Function(pageScript({ token: "", secret: "" }))();
	await dom.started();
	const trade = dom.calls.find((c) => c.url === "/c/test-session/token");
	assert.ok(trade, "the page asked for the token");
	assert.equal(trade?.headers?.["x-pi-web-device-secret"], "s".repeat(64), "with the secret it kept");
	const state = dom.calls.find((c) => c.url === "/c/test-session/state");
	assert.equal(state?.headers?.["x-pi-web-token"], "traded-token", "and every request after carries the token it got");
	assert.ok(dom.calls.indexOf(trade as any) < dom.calls.indexOf(state as any), "and none went before it");
	dom.dispose();

	// A first visit: the token is in the page, and the secret it was handed is kept for next time.
	const first = stubDom(STATE, { messages: [] });
	await new Function(pageScript({ secret: "e".repeat(64) }))();
	await first.started();
	assert.equal((globalThis as any).localStorage.getItem(DEVICE_STORAGE_KEY), "e".repeat(64), "the secret is kept");
	assert.equal(first.calls.some((c) => c.url.endsWith("/token")), false, "and nothing is traded");
	first.dispose();
});

test("the event stream opens with a key minted for it, and a refused stream starts again with a new one", { timeout: 20_000 }, async () => {
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	assert.ok(dom.calls.some((c) => c.url === "/c/test-session/key" && JSON.stringify(c.body) === JSON.stringify({ for: "events" })), "a key for the stream");
	const first = dom.source();
	assert.equal(first.url, "/c/test-session/events?key=test-key", "and the stream carries it");
	first.readyState = 0;
	first.onerror();
	await settled();
	assert.equal(dom.source(), first, "a stream the browser is still retrying is left to it");
	// The page waits three seconds before it starts again; the test moves the clock instead.
	mock.timers.enable({ apis: ["setTimeout"] });
	try {
		first.readyState = 2;
		first.onerror();
		mock.timers.tick(2_999);
		await settled();
		assert.equal(dom.source(), first, "not at once");
		mock.timers.tick(1);
	} finally {
		mock.timers.reset();
	}
	await until(() => dom.source() !== first, "the stream is opened again");
	assert.notEqual(dom.source(), first, "one it gave up on is opened again");
	assert.equal(dom.calls.filter((c) => c.url === "/c/test-session/key").length, 2, "with a key of its own");
	dom.dispose();
});

test("a preview opens with a key minted for it", { timeout: 20_000 }, async () => {
	const dom = stubDom(STATE, { messages: [] }, new Map(), { "/preview": { success: true, id: "p1" } });
	await new Function(pageScript())();
	await dom.started();
	const reply = ["```html", "<p>hi</p>", "```"].join("\n");
	dom.source().onmessage({ data: JSON.stringify({ type: "message_start" }) });
	dom.source().onmessage({ data: JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: reply } }) });
	dom.source().onmessage({ data: JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: reply }] } }) });
	const pre = dom.made.find((m: any) => m.tag === "pre" && m.children.some((c: any) => c.className === "preview")) as any;
	assert.ok(pre, "the block has a preview button");
	const g = globalThis as any;
	const opened: string[] = [];
	g.open = (u: string) => void opened.push(u);
	await pre.children.find((c: any) => c.className === "preview").onclick();
	assert.ok(dom.calls.some((c) => c.url === "/c/test-session/key" && JSON.stringify(c.body) === JSON.stringify({ for: "preview", path: "p1" })), "a key for that preview");
	assert.deepEqual(opened, ["/preview/p1?key=test-key"], "and the preview opens with it");
	delete g.open;
	dom.dispose();
});

test("an image that came back from a tool is shown, not dropped", { timeout: 20_000 }, async () => {
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const send = (ev: unknown) => dom.source().onmessage({ data: JSON.stringify(ev) });

	send({ type: "message_start" });
	send({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, toolCallId: "c1", toolName: "screenshot" } });
	send({
		type: "message_end",
		message: {
			role: "toolResult",
			toolName: "screenshot",
			toolCallId: "c1",
			content: [{ type: "text", text: "took a shot" }, { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }],
		},
	});

	const shot = dom.made.find((el: any) => el.tag === "img" && String(el.className) === "shot");
	assert.ok(shot, "the image block reached the screen");
	assert.match(String(shot.src), /^data:image\/png;base64,iVBORw0KGgo=$/, "as itself, from the message, fetching nothing");
	dom.dispose();
});

test("what arrives while the conversation is reloading lands after it, not before", { timeout: 20_000 }, async () => {
	/**
	 * Taking the transcript again takes a moment, and events keep arriving while it happens. The
	 * feed is emptied before that wait, so nothing already drawn is lost — but an event that lands
	 * during it was being drawn *first* and the transcript appended underneath, putting the newest
	 * message above the conversation it belongs to. They wait their turn now.
	 */
	const g = globalThis as any;
	const dom = stubDom(STATE, { messages: [{ role: "assistant", content: [{ type: "text", text: "from the transcript" }] }], seq: 3 });
	// /history answers slowly, so there is a window to arrive in.
	const realFetch = g.fetch;
	let asked = 0;
	g.fetch = async (url: unknown, opts: any) => {
		const r = await realFetch(url, opts);
		if (!String(url).includes("/history")) return r;
		// The second time, the transcript is taken after the event that opened the gap — which is
		// what a server reports: the number that was current when it answered.
		const seq = ++asked === 1 ? 3 : 40;
		return { json: async () => { await new Promise((res) => setTimeout(res, 120)); return { ...(await r.json()), seq }; } };
	};

	await new Function(pageScript())();
	await dom.started();
	const send = (ev: unknown) => dom.source().onmessage({ data: JSON.stringify(ev) });

	// A gap starts a reload…
	send({ type: "message_end", seq: 40, message: { role: "user", content: [{ type: "text", text: "the one that opened the gap" }] } });
	// …and this arrives while it is happening.
	send({ type: "message_end", seq: 41, message: { role: "user", content: [{ type: "text", text: "sent during the reload" }] } });
	// What is on the screen now, not what was ever created: the whole point is that something was
	// drawn and then removed.
	const onScreen = (el: any): string =>
		[el._text ?? "", el._html ?? "", ...(el.children ?? []).map(onScreen)].join(" ");
	const feed = (globalThis as any).document.getElementById("feed");
	await until(() => asked === 2 && /from the transcript/.test(onScreen(feed)), "the reload drew the transcript again");
	await settled();
	const rows = feed.children.map(onScreen);
	const transcript = rows.findIndex((t: string) => /from the transcript/.test(t));
	const late = rows.findIndex((t: string) => /sent during the reload/.test(t));
	assert.ok(transcript >= 0, `the transcript came back; got:\n${rows.join("\n")}`);
	assert.ok(late >= 0, "and what arrived meanwhile is there");
	assert.ok(late > transcript, `in that order; got:\n${rows.join("\n")}`);
	dom.dispose();
});

test("a page that stops receiving events notices by itself", { timeout: 20_000 }, async () => {
	/**
	 * Everything else here reacts to events, which is no use when the events are what stopped
	 * arriving. A server restarted under an open page, a stream the browser dropped in a background
	 * tab: the page goes on looking alive, drawing what you typed and never showing an answer, until
	 * somebody thinks to reload it. The poll carries the same numbers the stream does, so being
	 * behind is something the page can see.
	 */
	const g = globalThis as any;
	const state: any = { ...STATE, seq: 5, epoch: "aaa" };
	// A real server answers both routes from the same counter, so the history follows the state.
	const history: any = { messages: [{ role: "assistant", content: [{ type: "text", text: "what was there" }] }] };
	Object.defineProperty(history, "seq", { get: () => state.seq });
	Object.defineProperty(history, "epoch", { get: () => state.epoch });
	const dom = stubDom(state, history);
	await new Function(pageScript())();
	await dom.started();
	const doc = g.document;
	const feedText = () => {
		const walk = (el: any): string => [el._text ?? "", el._html ?? "", ...(el.children ?? []).map(walk)].join(" ");
		return walk(doc.getElementById("feed"));
	};

	// The stream has gone quiet and the server has moved on. One poll is not evidence — an event can
	// simply be in flight — so nothing happens on the first.
	state.seq = 9;
	await dom.poll();
	assert.doesNotMatch(feedText(), /connection dropped/, "one poll ahead is not evidence");

	// Twice in a row is.
	await dom.poll();
	assert.match(feedText(), /connection dropped/, "the page says what happened");
	assert.match(feedText(), /what was there/, "and takes the transcript again");

	// A server that has been replaced is noticed at once: its numbers mean nothing next to ours.
	state.epoch = "bbb";
	state.seq = 2;
	await dom.poll();
	assert.match(feedText(), /started over or changed elsewhere/, "a new epoch needs no second opinion");
	dom.dispose();
});

test("a page left open across an upgrade says so", { timeout: 20_000 }, async () => {
	/**
	 * A tab that has been open across an upgrade looks exactly like a current one. The panel even
	 * shows a version — the server's, read live — so the one thing on screen that looks like an
	 * answer to "how old is this page" is answering a different question. Three rounds of "no reply
	 * appears" were spent on a page that could not have received one.
	 */
	const state: any = { ...STATE, version: "9.9.9" };
	const dom = stubDom(state, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const doc = (globalThis as any).document;

	await dom.poll();
	const bar = doc.getElementById("stale");
	assert.equal(bar.hidden, false, "it says something");
	assert.match(bar.textContent, new RegExp("running v" + PAGE_UNDER_TEST.replace(/\./g, "\\.")), "which version this page is");
	assert.match(bar.textContent, /9\.9\.9 is installed/, "which version is installed");
	assert.match(bar.textContent, /Reload/, "and what to do about it");

	// The same version is not news.
	state.version = PAGE_UNDER_TEST;
	doc.getElementById("stale").hidden = true;
	await dom.poll();
	assert.equal(doc.getElementById("stale").hidden, true, "a current page says nothing");
	dom.dispose();
});

test("a stretch of work is one row, and one button opens every one of them", { timeout: 20_000 }, async () => {
	/**
	 * Thinking and tool calls arrive interleaved — think, read, think, run, think — and each one
	 * used to take a row of the conversation. A long agentic turn was thirty rows of plumbing around
	 * three sentences of answer.
	 */
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const send = (ev: unknown) => dom.source().onmessage({ data: JSON.stringify(ev) });
	const doc = (globalThis as any).document;
	const work = () => dom.made.filter((el: any) => String(el.className) === "row work");

	send({ type: "message_start" });
	send({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "first I look" } });
	send({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 1, toolCallId: "c1", toolName: "read" } });
	send({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 2, delta: "then I think again" } });
	send({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 3, toolCallId: "c2", toolName: "bash" } });

	assert.equal(work().length, 1, "thinking and tools together are one row");
	const summary = work()[0].children.find((c: any) => c.tag === "summary");
	assert.match(summary.children.map((c: any) => c._text).join(" "), /think|read|bash/, "which says what is going on");

	// The answer shares the row: its label and copy button sit in the summary, so "ASSISTANT" and
	// the step line are one line, not two — and it does not cut the stretch; the next step joins it.
	send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 4, delta: "here is the answer" } });
	assert.equal(summary.children.find((c: any) => String(c.className) === "tag")?._text, "assistant", "which says who is answering");
	assert.ok(summary.children.some((c: any) => typeof c.onclick === "function"), "and its copy button is there too");
	send({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 5, delta: "more" } });
	assert.equal(work().length, 1, "a step after the answer joins the same row");

	// One button for all of them, remembered.
	doc.getElementById("expand").onclick();
	assert.match(doc.getElementById("expand").textContent, /▾/, "the button says what it will do next");
	dom.dispose();
});

test("a reply without work keeps its own label row", { timeout: 20_000 }, async () => {
	/**
	 * Sharing the row is only where there is a row to share: a turn that is nothing but a reply
	 * has no work, so its label and copy button stay a row of their own.
	 */
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const send = (ev: unknown) => dom.source().onmessage({ data: JSON.stringify(ev) });

	send({ type: "message_start" });
	send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "just a reply" } });
	send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "just a reply" }] } });

	assert.equal(dom.made.filter((el: any) => String(el.className) === "row work").length, 0, "no work row was made for it");
	const roleRows = dom.made.filter((el: any) => String(el.className) === "row " && el.children.some((c: any) => String(c.className) === "role"));
	assert.equal(roleRows.length, 1, "the label row is still there on its own");
	dom.dispose();
});

test("the work row's live line is cut in characters, not the units a string is counted in", { timeout: 20_000 }, async () => {
	/**
	 * The live line says what is happening while it happens, and every other cut in the page counts
	 * characters (docs/web-ui-parity.md, the line on capped tool results). This one used `String.slice`, which counts UTF-16
	 * code units: `"a" + "🚀".repeat(120) + "done"` is 125 characters and 245 code units, so the
	 * preview kept 45 characters of thought and ended on the high half of an emoji, which a browser
	 * draws as a replacement glyph where the line should have carried on.
	 */
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const send = (ev: unknown) => dom.source().onmessage({ data: JSON.stringify(ev) });

	send({ type: "message_start" });
	send({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "a" + "🚀".repeat(120) + "done" } });

	const peek = dom.made.find((el: any) => String(el.className) === "peek" && String(el._text).startsWith(" · a"));
	assert.ok(peek, `the thinking preview is on the row; got ${JSON.stringify(dom.made.map((el: any) => String(el._text)).filter(Boolean).slice(-5))}`);
	const thought = String((peek as any)._text).replace(/^ · /, "");
	assert.equal(Array.from(thought).length, 91, `90 characters of the thought and the ellipsis, not the 45 code units kept; got ${Array.from(thought).length}`);
	assert.doesNotMatch(thought, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/, "no cut left half a character behind");
	dom.dispose();
});

test("a path written in prose becomes something to open, and a picture becomes a picture", { timeout: 20_000 }, async () => {
	/**
	 * "I put it in /home/you/Downloads/report.html" is how a model says where something is, and
	 * until now that was a sentence with a dead end in it.
	 */
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const send = (ev: unknown) => dom.source().onmessage({ data: JSON.stringify(ev) });

	const reply = [
		"做好了：/home/you/Downloads/report.html",
		"",
		"上面那张就是它 —— ~/Downloads/card.png 。",
		"",
		"不受影响的：a/b、http://x.com/y.png、`code/x.png`",
		"",
		"而这个要能点开：`/home/you/Downloads/形式化证明.html`（模型就是这么写路径的）",
		"",
		"这个要显示成图：`~/Downloads/card2.png`",
		"",
		"这个不动：`cat ./a.html`",
	].join("\n");
	send({ type: "message_start" });
	send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: reply } });
	send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: reply }] } });

	const html = dom.rendered();
	assert.match(html, /<a data-file="\/home\/you\/Downloads\/report\.html" href="#" class="file"/, "an absolute path after a full-width colon");
	assert.match(html, /<img data-file="~\/Downloads\/card\.png"/, "and a picture is shown, not linked");
	assert.doesNotMatch(html, /data-file="code/, "an ordinary code span is left as written");
	assert.doesNotMatch(html, /data-file="[^"]*x\.com/, "and a web address is not a file");

	// Backticks around a filename is how a model writes one, and leaving that alone was a rule
	// firing on exactly the case it was meant to serve.
	assert.match(html, /<a data-file="\/home\/you\/Downloads\/[^"]*" href="#" class="file"><code>/, "a code span that is only a path is a link");
	assert.match(html, /<img data-file="~\/Downloads\/card2\.png"/, "and one that is only a picture is the picture");
	assert.match(html, /<code>cat \.\/a\.html<\/code>/, "a span with anything else in it stays a literal string");
	dom.dispose();
});

test("an extension speaking mid-work does not cut the stretch in two", { timeout: 20_000 }, async () => {
	/**
	 * An extension that logs what a tool just did — "wrote 166 lines to x.html" — speaks in the
	 * middle of a stretch of work. As a row of its own it takes a line *and* ends the stretch, so
	 * six steps and thirty-five become three rows of conversation instead of one.
	 */
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const send = (ev: unknown) => dom.source().onmessage({ data: JSON.stringify(ev) });
	const work = () => dom.made.filter((el: any) => String(el.className) === "row work");

	send({ type: "message_start" });
	send({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, toolCallId: "c1", toolName: "write" } });
	send({ type: "message_end", message: { role: "custom", customType: "karpathy", content: "write /home/you/code/x.html | 166 lines" } });
	send({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 1, toolCallId: "c2", toolName: "edit" } });

	assert.equal(work().length, 1, "still one stretch");
	assert.equal(work()[0].children.filter((c: any) => String(c.className) === "note").length, 1, "with the note inside it");

	// Between turns it is a message again, not something buried.
	send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 2, delta: "done" } });
	send({ type: "message_end", message: { role: "custom", customType: "trigger", content: "[Trigger deploy] the build failed twice" } });
	const shown = dom.rendered();
	assert.match(shown, /Trigger deploy/, "a message that arrives between turns is a message");
	assert.equal(work().length, 1, "and does not open a stretch of its own");
	dom.dispose();
});

/**
 * The two things you do between turns rather than during them: summarise what is there, or put it
 * down and start again. Both are typed as often as they are clicked — they are the same habit
 * brought over from a terminal — so the composer has to run them rather than send them.
 */
test("clear, resume and compact are typed as well as clicked", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const dom = stubDom(STATE, { messages: [] });
	const calls: Array<{ url: string; body: unknown }> = [];
	const realFetch = g.fetch;
	g.fetch = async (url: unknown, opts: any) => {
		calls.push({ url: String(url), body: opts?.body ? JSON.parse(opts.body) : undefined });
		if (String(url).includes("/compact")) return { json: async () => ({ success: true, data: { tokensBefore: 150_000, estimatedTokensAfter: 32_000, usage: { cost: { total: 0.03 } } } }) };
		if (String(url).includes("/session/")) return { json: async () => ({ success: true, data: { cancelled: false } }) };
		return realFetch(url, opts);
	};
	await new Function(pageScript())();
	await dom.started();
	const doc = g.document;
	const submit = async (text: string) => {
		doc.getElementById("input").value = text;
		await doc.getElementById("composer").onsubmit({ preventDefault() {} });
		await settled();
	};
	const went = (part: string) => calls.filter((c) => c.url.includes(part));

	await submit("/clear");
	assert.equal(went("/session/new").length, 1, `typing it starts a session; got ${calls.map((c) => c.url).join(", ")}`);
	assert.equal(went("/prompt").length, 0, "and is not delivered to the model as two words");

	// What to keep is the difference between a summary you can work from and one you undo by hand.
	await submit("/compact keep the API shapes");
	assert.deepEqual(went("/compact").pop()?.body, { instructions: "keep the API shapes" });
	// And it says what it did: "context compacted" alone is a line asking to be taken on faith.
	assert.match(dom.rendered(), /context compacted · 150k → 32k · \$0\.030/);
	// pi announces the compaction it was asked for as well, and the page used to answer it a second
	// time with a bare "context compacted" — over the top of a manual one that had just said it
	// failed. The event line is for the compaction nobody asked for.
	dom.source().onmessage({ data: JSON.stringify({ type: "compaction_end", reason: "manual", result: { tokensBefore: 150_000, estimatedTokensAfter: 32_000 } }) });
	await settled();
	assert.equal(dom.rendered().match(/context compacted/g)?.length, 1, "said once");
	// The one that happens on its own is still announced — and truthfully when it did not happen.
	dom.source().onmessage({ data: JSON.stringify({ type: "compaction_end", reason: "threshold", result: null, aborted: false, errorMessage: "quota exceeded" }) });
	await settled();
	assert.match(dom.rendered(), /compaction failed: quota exceeded/, "an auto-compaction that failed does not report success");
	// A summary that came out at 312 tokens is 312, not "0k" — which reads as gone rather than small.
	dom.source().onmessage({ data: JSON.stringify({ type: "compaction_end", reason: "threshold", result: { tokensBefore: 11_000, estimatedTokensAfter: 312 } }) });
	await settled();
	assert.match(dom.rendered(), /11k → 312/);

	await submit("/resume");
	assert.equal(went("/sessions").length, 1, "the picker is the same one the button opens");
	assert.equal(doc.getElementById("sessdlg").open, true, "and it is on the screen");

	// The composer is still a composer: an ordinary message is not intercepted.
	await submit("what does this do?");
	assert.equal(went("/prompt").length, 1);
	g.fetch = realFetch;
	dom.dispose();
});

test("the session you are in is not offered as one to go back to", { timeout: 20_000 }, async () => {
	// pi answers a switch to the file it is already writing by starting an empty session pointed at
	// that file — two sessions with one file between them. The row is shown, because leaving it out
	// makes the list look like it lost one, and it is not a thing to click.
	const g = globalThis as any;
	const dom = stubDom(STATE, { messages: [] });
	const realFetch = g.fetch;
	const sessions = [
		{ file: "/s/now.jsonl", id: "a", first: "the one open now", messages: 4, mtimeMs: Date.now(), current: true },
		{ file: "/s/older.jsonl", id: "b", name: "yesterday's refactor", messages: 22, truncated: true, mtimeMs: Date.now() - 86_400_000, current: false },
	];
	const asked: unknown[] = [];
	g.fetch = async (url: unknown, opts: any) => {
		if (String(url).includes("/sessions")) return { json: async () => ({ sessions }) };
		if (String(url).includes("/session/switch")) { asked.push(JSON.parse(opts.body)); return { json: async () => ({ success: true, data: {} }) }; }
		return realFetch(url, opts);
	};
	await new Function(pageScript())();
	await dom.started();
	const doc = g.document;
	await doc.getElementById("resume").onclick();
	await settled();

	const rows = doc.getElementById("sessBody").children;
	assert.equal(rows.length, 2, "both are listed");
	assert.equal(rows[0].disabled, true, "the one you are in cannot be picked");
	assert.equal(typeof rows[1].onclick, "function");
	// A session is recognised by the conversation, not by a filename or a uuid.
	const shown = rows.map((r: any) => r.children.map((c: any) => c._text).join(" | ")).join("\n");
	assert.match(shown, /the one open now/);
	assert.match(shown, /yesterday's refactor/, "a name set on a session wins over its first message");
	assert.match(shown, /22\+ messages/, "and a count that was cut short says so");
	assert.match(shown, /this conversation/, "the one you are in is called a conversation, as the rail calls it");

	rows[1].onclick();
	await settled();
	assert.deepEqual(asked, [{ file: "/s/older.jsonl" }]);
	g.fetch = realFetch;
	dom.dispose();
});

test("resuming a conversation that is already open in the page goes to it", { timeout: 20_000 }, async () => {
	// One child per conversation: the server answers 409 with where that conversation is. 0.22.8
	// switched to it; stopping at "already open in the page" left you to find it in the list.
	const g = globalThis as any;
	const dom = stubDom(STATE, { messages: [] });
	const realFetch = g.fetch;
	const sessions = [
		{ file: "/s/now.jsonl", id: "a", first: "the one open now", messages: 4, mtimeMs: Date.now(), current: true },
		{ file: "/s/other.jsonl", id: "b", first: "open in another tab", messages: 3, mtimeMs: Date.now() - 60_000, current: false },
	];
	g.fetch = async (url: unknown, opts: any) => {
		if (String(url).includes("/sessions")) return { json: async () => ({ sessions }) };
		if (String(url).includes("/session/switch")) return { json: async () => ({ success: false, error: "that conversation is already open in the page", url: "/c/b/" }) };
		return realFetch(url, opts);
	};
	const assigned: string[] = [];
	g.location.assign = (u: string) => void assigned.push(u);
	g.matchMedia = (q: string) => ({ matches: /max-width:(760|900|1100)px/.test(q), addEventListener() {} });
	await new Function(pageScript())();
	await dom.started();
	const doc = g.document;
	await doc.getElementById("resume").onclick();
	await settled();
	doc.getElementById("sessBody").children[1].onclick();
	await settled();
	assert.deepEqual(assigned, ["/c/b/#chat"], "a phone redirect opens the conversation on Chat");
	assert.doesNotMatch(dom.rendered(), /already open in the page/, "and does not stop at the refusal");
	g.fetch = realFetch;
	dom.dispose();
});

test("the reload after clearing says what was asked for, not that something restarted", { timeout: 20_000 }, async () => {
	// Swapping the session reuses the reload a restarted server gets, which is the right machinery
	// and the wrong sentence: "this conversation started over or changed elsewhere — it was reloaded above" is said
	// over an empty feed to someone who just pressed clear and knows exactly what happened.
	const g = globalThis as any;
	const state: any = { ...STATE, epoch: "e1", seq: 0 };
	// One server, so one epoch: /state and /history agree, and the transcript the reload takes is
	// the new session's.
	const history: any = { messages: [], epoch: "e1", seq: 0 };
	const dom = stubDom(state, history);
	const realFetch = g.fetch;
	g.fetch = async (url: unknown, opts: any) => {
		if (String(url).includes("/session/new")) {
			state.epoch = history.epoch = "e2"; // the server swapped underneath: how the page finds out
			return { json: async () => ({ success: true, data: { cancelled: false } }) };
		}
		return realFetch(url, opts);
	};
	await new Function(pageScript())();
	await dom.started();

	g.document.getElementById("input").value = "/new";
	await g.document.getElementById("composer").onsubmit({ preventDefault() {} });
	await settled();
	await dom.poll();

	const shown = dom.rendered();
	assert.match(shown, /new conversation — the one you left is in the list/, `it says what happened; got:\n${shown.slice(-400)}`);
	assert.doesNotMatch(shown, /started over or changed elsewhere/, "and not the sentence for an epoch nobody asked to change");
	g.fetch = realFetch;
	dom.dispose();
});

test("a swap reloads once, for its reason, under the new id: the new session's events and the old one's wait for the answer", { timeout: 20_000 }, async () => {
	// What a browser sees: the old session's last events, then the new one's (a new epoch) and only
	// then the move, all before the request answers. Reloading on the first new event read the old
	// id's history, which the server opens as that conversation in a pi of its own, and every event
	// after it reloaded the page again, the last time without the reason.
	const g = globalThis as any;
	const state: any = { ...STATE, epoch: "e1", seq: 30 };
	const history: any = { messages: [], epoch: "e1", seq: 30 };
	const dom = stubDom(state, history);
	const realFetch = g.fetch;
	const read: string[] = [];
	g.fetch = async (url: unknown, opts: any) => {
		const u = String(url);
		if (u.includes("/history")) read.push(u);
		if (u.includes("/session/new")) {
			const send = (ev: unknown) => dom.source().onmessage({ data: JSON.stringify(ev) });
			send({ type: "extension_ui_request", seq: 31, epoch: "e1", id: "x", method: "notify", message: "old" });
			state.epoch = history.epoch = "e2";
			history.seq = 34;
			send({ type: "entry_appended", seq: 33, epoch: "e2", entry: { type: "custom", customType: "pi_loops_snapshot", data: {} } });
			send({ type: "page_moved", seq: 34, epoch: "e2", sessionId: "new-id" });
			return { json: async () => ({ success: true, data: { cancelled: false }, sessionId: "new-id" }) };
		}
		return realFetch(url, opts);
	};
	await new Function(pageScript())();
	await dom.started();
	read.length = 0;

	g.document.getElementById("input").value = "/new";
	await g.document.getElementById("composer").onsubmit({ preventDefault() {} });
	await settled();
	await dom.poll();

	assert.deepEqual(read.map((u) => u.replace(/\?.*$/, "")), ["/c/new-id/history"], "one reload, of the new id's history");
	assert.ok(dom.replaced.includes("/c/new-id/"), "and the address moved first");
	const shown = dom.rendered();
	assert.match(shown, /new conversation — the one you left is in the list/);
	assert.doesNotMatch(shown, /started over or changed elsewhere/);
	g.fetch = realFetch;
	dom.dispose();
});

test("the new session announcing itself does not beat the page to the reason", { timeout: 20_000 }, async () => {
	// The race a stand-in cannot lose and a browser never won: pi starts talking the moment it
	// swaps, and those events carry the new epoch — so the reload is already under way when the
	// request that asked for it returns. Found by clicking the button in Chrome, where every clear
	// said "the session restarted" over an empty feed.
	const g = globalThis as any;
	const state: any = { ...STATE, epoch: "e1", seq: 0 };
	const history: any = { messages: [], epoch: "e1", seq: 0 };
	const dom = stubDom(state, history);
	const realFetch = g.fetch;
	g.fetch = async (url: unknown, opts: any) => {
		if (String(url).includes("/session/new")) {
			state.epoch = history.epoch = "e2";
			// The stream gets there first, which is the whole point.
			dom.source().onmessage({ data: JSON.stringify({ type: "entry_appended", seq: 1, epoch: "e2", entry: { type: "custom", customType: "pi_loops_snapshot", data: {} } }) });
			return { json: async () => ({ success: true, data: { cancelled: false } }) };
		}
		return realFetch(url, opts);
	};
	await new Function(pageScript())();
	await dom.started();

	g.document.getElementById("input").value = "/new";
	await g.document.getElementById("composer").onsubmit({ preventDefault() {} });
	await settled();

	const shown = dom.rendered();
	assert.match(shown, /new conversation — the one you left is in the list/, `it still says what happened; got:\n${shown.slice(-400)}`);
	assert.doesNotMatch(shown, /started over or changed elsewhere/);
	g.fetch = realFetch;
	dom.dispose();
});

test("a completion answer in flight does not reopen a list the space just closed", { timeout: 20_000 }, async () => {
	// Typing "/compact keep the summary short" asks for completions on "/compact", closes the list
	// when the space arrives, and then the answer came back and put it back on the screen — so Enter
	// accepted "/compact" instead of sending the line. Every slash command that takes an argument
	// was reachable by mouse and not by typing. Found in Chrome, not by a unit test.
	const g = globalThis as any;
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const doc = g.document;
	const realFetch = g.fetch;
	// The answer is slow, which is the only reason the bug was ever visible: the test holds it.
	let land: (() => void) | undefined;
	g.fetch = async (url: unknown, opts: any) => {
		if (!String(url).includes("/complete")) return realFetch(url, opts);
		return { json: () => new Promise((r) => void (land = () => r({ items: [{ value: "/compact", hint: "" }] }))) };
	};

	const input = doc.getElementById("input");
	input.value = "/compact";
	input.selectionStart = 8;
	input.oninput();
	// The space, before that answer lands.
	input.value = "/compact ";
	input.selectionStart = 9;
	input.oninput();
	await until(() => land, "the completion request is out");
	land?.();
	await settled();

	assert.equal(doc.getElementById("pop").style.display, "none", "the list stays closed");
	g.fetch = realFetch;
	dom.dispose();
});


test("a name cannot reorder the line it is drawn on", { timeout: 20_000 }, async () => {
	// Found by putting one in a session directory and opening the picker: a session named
	// "delete<RLO> evil red" drew as "deleteder live" — a different conversation from the one that
	// would open, in the control that decides which one opens. Terminal escapes were already
	// stripped; these are invisible, and were not.
	const g = globalThis as any;
	const dom = stubDom(STATE, { messages: [] });
	const realFetch = g.fetch;
	const sessions = [
		{ file: "/s/a.jsonl", id: "a", name: "delete\u202e evil \u001b[31mred\u001b[0m", messages: 1, mtimeMs: Date.now(), current: false },
		{ file: "/s/b.jsonl", id: "b", first: "\u2066flipped\u2069 and \u202bembedded\u202c", messages: 1, mtimeMs: Date.now() - 1000, current: false },
	];
	g.fetch = async (url: unknown, opts: any) =>
		String(url).includes("/sessions") ? { json: async () => ({ sessions }) } : realFetch(url, opts);
	await new Function(pageScript())();
	await dom.started();

	await g.document.getElementById("resume").onclick();
	await settled();
	const titles = g.document.getElementById("sessBody").children.map((b: any) => b.children[0].textContent);
	assert.deepEqual(titles, ["delete evil red", "flipped and embedded"], "drawn in the order it is written in");
	for (const t of titles) assert.doesNotMatch(t, /[\u202a-\u202e\u2066-\u2069]/, "and with nothing left that could reorder it");
	g.fetch = realFetch;
	dom.dispose();
});


test("what the machine has that this project does not is counted, apart", { timeout: 20_000 }, async () => {
	const automation = {
		installed: true, dir: "/loops", inboxNew: 0, rules: [],
		jobs: [
			{ id: "cron-a", name: "nightly-report", ref: "nightly-report", schedule: "0 9 * * *", enabled: true, prompt: "check", runs: 3 },
			{ id: "cron-b", name: "here", schedule: "every 5m", enabled: true, prompt: "ok", runs: 1, next: Date.now() + 60_000 },
			// A plain job of another session: the server sends no `next` and says what would wake it.
			{ id: "cron-c", name: "theirs", schedule: "0 9 * * *", enabled: true, prompt: "digest", runs: 4, asleep: "session 01a09f6d — resume it to run" },
		],
		// Everything the machine has that this project does not: counted, because a list that silently
		// drops things is worse than a longer list — and counted apart, because /cron counts jobs and
		// /triggers counts rules, so one number covering both agrees with neither command.
		elsewhere: { jobs: 4, rules: 1 },
	};
	const dom = stubDom({ ...STATE, automation }, { messages: [] });
	await new Function(pageScript())();
	await dom.started();

	const shown = dom.rendered();
	assert.match(shown, /nightly-report/, "the job is on the screen at all");
	assert.match(shown, /theirs[\s\S]*session 01a09f6d — resume it to run/, "a plain job of another session says what would wake it");
	assert.doesNotMatch(shown.split("theirs")[1].split("card")[0], /next /, "and promises no time");
	assert.match(shown, />\+ 4 loops in other projects</, "the loops this project cannot see are counted, and named as loops");
	assert.match(shown, />\+ 1 rule in other projects</, "and the rules separately, the two lines worded alike");
	assert.doesNotMatch(shown, /\/cron all|\/triggers rules/, "the project switcher above is the way there, not a terminal command");
	dom.dispose();
	const inbox = await inboxPage({
		"/inbox?": { ...INBOX, elsewhere: 3 },
		"/conversations": listAnswer([], { projects: OTHER_PROJECTS }),
	});
	assert.match(inbox.dom.rendered(), /^New in other projects$/m, "said, not counted");
	assert.doesNotMatch(inbox.dom.rendered(), /\d+ new in other projects/);
	assert.doesNotMatch(inbox.dom.rendered(), /\/inbox --all/);
	inbox.dom.dispose();
});


test("a next run in April does not render as a time of day", { timeout: 20_000 }, async () => {
	// The time alone was fine while the only jobs with a next run were the every-N-minutes ones,
	// which are always soon. Cron expressions have one now, and a cron expression can be next year:
	// "15:13:25" for next year is not a shorter way of saying it, it is a different thing.
	const g = globalThis as any;
	// Noon today, which is today by construction: `now + 45 minutes` is tomorrow for the last
	// three quarters of an hour of every day, and a test that fails nightly is a test nobody reads.
	const soon = new Date();
	soon.setHours(12, 0, 0, 0);
	const distant = new Date(Date.now() + 112 * 24 * 3600_000);
	const automation = {
		installed: true, dir: "/loops", inboxNew: 0, rules: [], elsewhere: 0,
		jobs: [
			{ id: "cron-soon", name: "in-an-hour", ref: "in-an-hour", schedule: "every 45m", enabled: true, prompt: "p", runs: 1, next: soon.toISOString() },
			{ id: "cron-far", name: "new-year", ref: "new-year", schedule: "0 9 1 1 *", enabled: true, prompt: "p", runs: 1, next: distant.toISOString() },
		],
	};
	const dom = stubDom({ ...STATE, automation }, { messages: [] });
	await new Function(pageScript())();
	await dom.started();

	const shown = dom.rendered();
	assert.match(shown, /next 12:00</, "today keeps the time on its own");
	assert.match(shown, /next [A-Z][a-z]{2} \d{1,2}( \d{4})? \d{2}:\d{2}</, "and anything else says which day");
	dom.dispose();
});


test("a job name and an approval title cannot reorder the lines they are drawn on", { timeout: 20_000 }, async () => {
	// esc() keeps a name out of the markup and does nothing about a bidi override, which is invisible
	// and reorders the line drawn around it. The session picker was stripping them and the panel was
	// not, so a job named "backup<RLO> live evil" drew as something else in the one place you look to
	// see what is scheduled — and so did the title of a dialog asking you to approve a command.
	const automation = {
		installed: true, dir: "/loops", inboxNew: 0, elsewhere: { jobs: 0, rules: 0 },
		jobs: [{ id: "cron-a", name: "backup‮ live evil", ref: "cron-a", schedule: "every 5m", enabled: true, prompt: "run it", runs: 0 }],
		rules: [{ id: "dyn-a", condition: "build ⁦fails⁩", action: "tell me", enabled: true, fireOnce: false }],
	};
	const dom = stubDom({ ...STATE, automation }, { messages: [] });
	await new Function(pageScript())();
	await dom.started();

	const panel = (globalThis as any).document.getElementById("auto").innerHTML;
	assert.match(panel, /backup live evil/, `the name is drawn in the order it is written in; got:\n${panel}`);
	assert.doesNotMatch(panel, /[‪-‮⁦-⁩]/, "with nothing left in it that could reorder the card");
	assert.doesNotMatch(panel, /[ --]/, "and nothing a terminal would have eaten");

	// The same rule above the box a person is about to approve. A title is written by an extension.
	dom.source().onmessage({
		data: JSON.stringify({ type: "extension_ui_request", id: "u9", method: "confirm", title: "delete‮ evil red", message: "rm -rf /" }),
	});
	const title = (globalThis as any).document.getElementById("askTitle").textContent;
	assert.equal(title, "delete evil red", "the dialog says what it is asking about");
	dom.dispose();
});

test("undoing the only message empties the conversation and puts the message back in the composer", { timeout: 20_000 }, async () => {
	// Undo used to clear the feed and replay the transcript itself, and that second copy of resync()
	// drifted from the first. It goes through resync() now, as everything that empties the feed does.
	const g = globalThis as any;
	const dom = stubDom(STATE, { messages: [{ role: "user", content: [{ type: "text", text: "the only thing said" }] }] });
	const realFetch = g.fetch;
	let undone = false;
	g.fetch = async (url: unknown, opts: any) => {
		if (String(url).includes("/undo")) {
			undone = true;
			return { json: async () => ({ success: true, data: { text: "the only thing said" } }) };
		}
		// After the fork there is nothing left on this branch, which is what pi would report.
		if (String(url).includes("/history") && undone) return { json: async () => ({ messages: [], seq: 9 }) };
		return realFetch(url, opts);
	};
	await new Function(pageScript())();
	await dom.started();
	const doc = g.document;
	assert.match(dom.rendered(), /the only thing said/, "the message was there to begin with");

	await doc.getElementById("undo").onclick();
	await settled();

	const onScreen = (el: any): string => [el._text ?? "", el._html ?? "", ...(el.children ?? []).map(onScreen)].join(" ");
	const feed = onScreen(doc.getElementById("feed"));
	assert.match(feed, /forked from your last message — it is back in the composer/, "it says what it did");
	assert.doesNotMatch(feed, /the only thing said/, "the message itself is gone from the feed");
	assert.equal(doc.getElementById("input").value, "the only thing said", "and is back in the composer");
	g.fetch = realFetch;
	dom.dispose();
});

test("undo puts the withdrawn message in the composer of the conversation pi forked into, and leaves no draft in the one it left", { timeout: 20_000 }, async () => {
	// pi's fork answers first and the page hears of the new conversation later, at a poll. The move
	// loaded the new conversation's empty draft over the withdrawn text, and the text stayed as an
	// unsent draft of the conversation where it was sent.
	const g = globalThis as any;
	const tab = new Map<string, string>();
	const dom = stubDom(STATE, { messages: [{ role: "user", content: [{ type: "text", text: "the withdrawn one" }] }] }, tab);
	const realFetch = g.fetch;
	g.fetch = async (url: unknown, opts: any) => {
		if (String(url).includes("/undo")) return { json: async () => ({ success: true, data: { text: "the withdrawn one" } }) };
		return realFetch(url, opts);
	};
	await new Function(pageScript())();
	await dom.started();
	const doc = g.document;
	await doc.getElementById("undo").onclick();
	await settled();
	// pi's move can come late or not at all: until it comes, the text is saved where it is.
	assert.equal(tab.get(`pi-web-draft:${SESSION_UNDER_TEST}`), "the withdrawn one", "before the move, the text is this conversation's draft");
	await new Promise((r) => setTimeout(r, 50));
	dom.source().onmessage({ data: JSON.stringify({ type: "page_moved", sessionId: "01b0-forked", seq: 1, epoch: "e1" }) });
	await settled();
	assert.equal(doc.getElementById("input").value, "the withdrawn one", "the text is in the composer after the move");
	assert.equal(tab.get(`pi-web-draft:${SESSION_UNDER_TEST}`), undefined, "the conversation it was sent in keeps no draft of it");
	assert.equal(tab.get("pi-web-draft:01b0-forked"), "the withdrawn one", "it is the draft of the conversation the person is in");
	g.fetch = realFetch;
	dom.dispose();
});

test("after an undo, a composer the person emptied is not carried over a draft of the conversation the page moves to", { timeout: 20_000 }, async () => {
	// pi's move to the fork can be lost; the next move the page hears of must not replace that
	// conversation's draft with what the composer holds now.
	const g = globalThis as any;
	const tab = new Map<string, string>([["pi-web-draft:01b0-other", "a draft typed there"]]);
	const dom = stubDom(STATE, { messages: [{ role: "user", content: [{ type: "text", text: "the withdrawn one" }] }] }, tab);
	const realFetch = g.fetch;
	g.fetch = async (url: unknown, opts: any) => {
		if (String(url).includes("/undo")) return { json: async () => ({ success: true, data: { text: "the withdrawn one" } }) };
		return realFetch(url, opts);
	};
	await new Function(pageScript())();
	await dom.started();
	const doc = g.document;
	await doc.getElementById("undo").onclick();
	await settled();
	doc.getElementById("input").value = "";
	dom.source().onmessage({ data: JSON.stringify({ type: "page_moved", sessionId: "01b0-other", seq: 1, epoch: "e1" }) });
	await settled();
	assert.equal(doc.getElementById("input").value, "a draft typed there", "the draft of the conversation moved to is loaded");
	assert.equal(tab.get("pi-web-draft:01b0-other"), "a draft typed there", "and kept");
	g.fetch = realFetch;
	dom.dispose();
});

test("a disabled job or rule says so in words, not only by being faint", { timeout: 20_000 }, async () => {
	/**
	 * `/cron` prints `disabled` and the terminal panel `[disabled]`; the browser card only dimmed,
	 * which reads as a drawing glitch as easily as a parked loop. An enabled card is unchanged.
	 */
	const automation = {
		...STATE.automation,
		jobs: [
			{ id: "cron-a", name: "nightly", schedule: "0 9 * * *", stateful: true, enabled: false, prompt: "check", runs: 9, running: false },
			{ id: "cron-b", name: "hourly", schedule: "every 1h", stateful: false, enabled: true, prompt: "look", runs: 2, running: false },
		],
		rules: [
			{ id: "dyn-1", enabled: false, fireOnce: true, condition: "a deploy fails", action: "tell me" },
			{ id: "dyn-2", enabled: true, fireOnce: false, condition: "a PR opens", action: "review it" },
		],
	};
	const dom = stubDom({ ...STATE, automation }, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const html = dom.rendered();
	assert.match(html, />0 9 \* \* \* · disabled</, "the disabled job's line says disabled");
	assert.match(html, />every 1h · in its conversation</, "the plain job is the one marked: it runs in its conversation, not as a loop");
	assert.match(html, />disabled · once</, "the disabled rule says disabled");
	assert.match(html, />repeat</, "the enabled rule is as it was");
	assert.equal(html.match(/disabled/g)?.length, 2, "and nothing else is called disabled");
	dom.dispose();
});

test("every block keeps its time where a touch screen can show it, not only in a tooltip", { timeout: 20_000 }, async () => {
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const send = (ev: unknown) => dom.source().onmessage({ data: JSON.stringify(ev) });
	send({ type: "message_start" });
	send({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "hmm" } });
	send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "done" } });
	send({ type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "done" }] } });
	const stamped = dom.made.filter((el: any) => /^row\b/.test(String(el.className)) && el.title);
	assert.ok(stamped.some((el: any) => String(el.className) === "row work"), "the stretch of work is stamped");
	for (const el of stamped) {
		assert.match(el.dataset.when, /\d{2}:\d{2}/, `${el.className} keeps its time as data, not only as a tooltip`);
		assert.equal(el.dataset.when, el.title, "the same time in both");
	}
	dom.dispose();

	// The DOM stub cannot lay out pseudo-elements. Check both rules inside the touch media query.
	const touch = PAGE.match(/@media \(pointer:coarse\)\{\.row\[data-when\]::after\{([^}]*)\}([^{}]+)\{([^}]*)\}\}/);
	assert.ok(touch, "touch screens show timestamps for all rows and style your own separately");
	assert.ok(touch[1].split(";").includes("content:attr(data-when)"));
	assert.ok(touch[1].split(";").includes("display:block"));
	assert.equal(touch[2], ".row.user[data-when]::after");
	assert.ok(touch[3].split(";").includes("text-align:right"));
});

test("the stop button asks the server to abort the turn", { timeout: 20_000 }, async () => {
	/**
	 * The only way to cancel a running turn from the page. `/rpc` refuses `abort` because it has a
	 * route of its own, and the test of that refusal passed whether or not the button used the route.
	 */
	const g = globalThis as any;
	const dom = stubDom({ ...STATE, busy: true }, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const before = dom.calls.length;
	await g.document.getElementById("stop").onclick();
	const sent = dom.calls.slice(before).map((c) => c.url);
	assert.ok(sent.some((u) => new URL(u, "http://x").pathname === `/c/${SESSION_UNDER_TEST}/abort`), `the stop button posts /abort; got ${JSON.stringify(sent)}`);
	dom.dispose();
});

test("the queue badge shows what is queued and clears it", { timeout: 20_000 }, async () => {
	/**
	 * "queued N ✕" counts pi-loops' rows and pi's own queue together, and a click is the clear. With
	 * nothing queued the badge is not there at all.
	 */
	const g = globalThis as any;
	const quiet = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await quiet.started();
	assert.equal(g.document.getElementById("queue").hidden, true, "nothing queued, no badge");
	quiet.dispose();

	const dom = stubDom({ ...STATE, busy: true, queue: { steering: ["/compact"], followUp: ["/model"] }, requests: [{ id: "r1", text: "and then this" }] }, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const badge = g.document.getElementById("queue");
	assert.equal(badge.hidden, false, "something queued, the badge is shown");
	assert.equal(badge.textContent, "queued 3 ✕", "one row of ours and two of pi's");
	const before = dom.calls.length;
	await badge.onclick();
	const sent = dom.calls.slice(before).map((c) => c.url);
	assert.ok(sent.some((u) => new URL(u, "http://x").pathname === `/c/${SESSION_UNDER_TEST}/queue/clear`), `a click clears the queue; got ${JSON.stringify(sent)}`);
	dom.dispose();
});

test("a model that cannot see images has attach disabled and a pasted image refused", { timeout: 20_000 }, async () => {
	/**
	 * Without this, an image goes into a model that cannot read it and the person finds out from
	 * pi's error. The other side is pinned too, so the check cannot pass by refusing everyone.
	 */
	const g = globalThis as any;
	const onScreen = (el: any): string => [el._text ?? "", el._html ?? "", ...(el.children ?? []).map(onScreen)].join(" ");
	const paste = { clipboardData: { items: [{ type: "image/png", getAsFile: () => ({ type: "image/png" }) }] } };
	g.FileReader = class {
		result = "";
		onload: (() => void) | undefined;
		readAsDataURL() {
			this.result = "data:image/png;base64,QUJD";
			this.onload?.();
		}
	};
	try {
		for (const images of [false, true]) {
			const dom = stubDom({ ...STATE, modelCatalog: [{ id: "m", provider: "p", name: "M", images }] }, { messages: [] });
			await new Function(pageScript())();
			await dom.started();
			const doc = g.document;
			const attach = doc.getElementById("attach");
			doc.getElementById("input")._on.paste(paste);
			const said = /does not take images; the paste was dropped/.test(onScreen(doc.getElementById("feed")));
			if (!images) {
				assert.equal(attach.disabled, true, "attach is disabled");
				assert.match(attach.title, /m does not take images/, "and says why");
				assert.ok(said, "a pasted image is refused, with the reason");
				assert.equal(doc.getElementById("thumbs").children.length, 0, "and nothing was attached");
			} else {
				assert.equal(attach.disabled, false, "a model that sees images can attach");
				assert.equal(said, false, "and a paste is not refused");
				assert.equal(doc.getElementById("thumbs").children.length, 1, "the pasted image is attached");
			}
			dom.dispose();
		}
	} finally {
		delete g.FileReader;
	}
});

test("an image type the page cannot render is refused rather than sent as a broken PNG", { timeout: 20_000 }, async () => {
	// A non-matching type was relabelled "image/png", so an SVG or a TIFF paste went out as PNG bytes
	// that nothing can decode — visible only as a broken thumbnail, with no notice anywhere.
	const g = globalThis as any;
	const dom = stubDom(STATE, { messages: [] });
	g.FileReader = class {
		result = "";
		onload: (() => void) | undefined;
		readAsDataURL() {
			this.result = "data:image/png;base64,QUJD";
			this.onload?.();
		}
	};
	try {
		await new Function(pageScript())();
		await dom.started();
		const doc = g.document;
		const onScreen = (el: any): string => [el._text ?? "", el._html ?? "", ...(el.children ?? []).map(onScreen)].join(" ");

		doc.getElementById("file").onchange({ target: { files: [{ type: "image/svg+xml" }], value: "x" } });
		assert.match(onScreen(doc.getElementById("feed")), /image\/svg\+xml is not an image this can send/, "it says so, the way the ten-image cap does");
		assert.equal(doc.getElementById("thumbs").children.length, 0, "and nothing was attached");

		// The four the picker offers still attach, unchanged.
		doc.getElementById("file").onchange({ target: { files: [{ type: "image/webp" }], value: "x" } });
		assert.equal(doc.getElementById("thumbs").children.length, 1, "a WebP is attached");
	} finally {
		delete g.FileReader;
		dom.dispose();
	}
});

test("Enter on a command already typed in full sends it instead of completing it again", { timeout: 20_000 }, async () => {
	// Typing "/inbox" and pressing Enter turned the composer into "/inbox " and sent nothing: the
	// completion it was already equal to was accepted, and a second Enter was needed to run it. A
	// terminal runs it on the first. Found by typing it in Chrome.
	const g = globalThis as any;
	const dom = stubDom(STATE, { messages: [] });
	const realFetch = g.fetch;
	const sent: Array<{ text?: string }> = [];
	g.fetch = async (url: unknown, opts: any) => {
		if (String(url).includes("/complete")) return { json: async () => ({ items: [{ value: "/inbox", hint: "what is waiting" }] }) };
		if (String(url).includes("/prompt")) {
			sent.push(JSON.parse(opts.body));
			return { json: async () => ({ success: true }) };
		}
		return realFetch(url, opts);
	};
	await new Function(pageScript())();
	await dom.started();
	const doc = g.document;
	const input = doc.getElementById("input");

	input.value = "/inbox";
	input.selectionStart = 6;
	input.oninput();
	await settled();
	assert.equal(doc.getElementById("pop").style.display, "block", "the list is open, as it is in a browser");

	input.onkeydown({ key: "Enter", shiftKey: false, preventDefault() {} });
	await settled();
	assert.deepEqual(sent.map((p) => p.text), ["/inbox"], `one Enter ran it; got ${JSON.stringify(sent)}`);
	assert.equal(input.value, "", "and the composer is empty, not holding a completion it accepted");
	assert.equal(doc.getElementById("pop").style.display, "none", "the list is gone with it");

	// The other half of the claim: a prefix that is genuinely shorter than the candidate still gets
	// completed by Enter, which is what it was always for.
	input.value = "/inb";
	input.selectionStart = 4;
	input.oninput();
	await settled();
	input.onkeydown({ key: "Enter", shiftKey: false, preventDefault() {} });
	await settled();
	assert.equal(input.value, "/inbox ", "Enter on a partial word completes it");
	assert.equal(sent.length, 1, "and sends nothing yet");

	// And Tab still only ever inserts, exact match or not.
	input.value = "/inbox";
	input.selectionStart = 6;
	input.oninput();
	await settled();
	input.onkeydown({ key: "Tab", preventDefault() {} });
	await settled();
	assert.equal(input.value, "/inbox ", "Tab accepts rather than sends");
	assert.equal(sent.length, 1);

	g.fetch = realFetch;
	dom.dispose();
});

test("a reload keeps what is in the composer, in that tab only", { timeout: 20_000 }, async () => {
	// The header's reload button, the banner that says the page is stale and a phone that discards a
	// backgrounded tab all load this page again. A prompt being written is the only copy of itself.
	const tab = new Map<string, string>();
	const first = stubDom(STATE, { messages: [] }, tab);
	await new Function(pageScript())();
	await first.started();
	const box = (globalThis as any).document.getElementById("input");
	box.value = "half a thought, not sent";
	box.oninput();
	assert.equal(tab.get(`pi-web-draft:${SESSION_UNDER_TEST}`), "half a thought, not sent", "what was typed is kept while it is typed");

	// The same tab, loaded again.
	const second = stubDom(STATE, { messages: [] }, tab);
	await new Function(pageScript())();
	await second.started();
	const back = (globalThis as any).document.getElementById("input");
	assert.equal(back.value, "half a thought, not sent", "and is back in the box afterwards");

	// Sending it clears the box and the stored draft with it, so the next load is empty.
	await (globalThis as any).document.getElementById("composer").requestSubmit();
	assert.equal(back.value, "", "sending empties the box");
	assert.equal(tab.get(`pi-web-draft:${SESSION_UNDER_TEST}`), undefined, "and drops the draft");
	second.dispose();
	first.dispose();

	// A second tab of the same address is a tab, not the same draft: its own box stays empty.
	const other = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await other.started();
	assert.equal((globalThis as any).document.getElementById("input").value, "", "another tab is not handed this one's text");
	other.dispose();

	// A browser that blocks site data costs the draft, not the page — the same promise the theme makes.
	const denied = stubDom(STATE, { messages: [] });
	(globalThis as any).sessionStorage = {
		getItem() { throw new Error("denied"); },
		setItem() { throw new Error("denied"); },
		removeItem() { throw new Error("denied"); },
	};
	await new Function(pageScript())();
	await denied.started();
	const typed = (globalThis as any).document.getElementById("input");
	assert.ok(denied.source(), "the page still comes up");
	typed.value = "typed anyway";
	typed.oninput();
	assert.equal(typed.value, "typed anyway", "and the box still holds what is typed into it");
	denied.dispose();
});

test("a draft typed in another conversation of this tab stays with that conversation", { timeout: 20_000 }, async () => {
	// A row of the list loads another conversation in the same tab, and sessionStorage belongs to the
	// tab: one key for every conversation carried half a message from one into the next.
	const tab = new Map<string, string>([["pi-web-draft:another-session", "for that one"]]);
	const dom = stubDom(STATE, { messages: [] }, tab);
	await new Function(pageScript())();
	await dom.started();
	assert.equal((globalThis as any).document.getElementById("input").value, "", "this conversation's box starts empty");
	dom.dispose();
});

test("the composer grows with a multi-line prompt, and shrinks again", { timeout: 20_000 }, async () => {
	// Prompts here are routinely several lines — a loop prompt with its instructions, a pasted
	// error — and the box was 46px for all of them, so it was written and read through a slot.
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const input = (globalThis as any).document.getElementById("input");
	modelComposerHeight(input);

	input.value = ["one", "two", "three", "four", "five", "six"].join("\n");
	input.oninput();
	assert.equal(input.style.height, "122px", "six lines are six lines tall, border included");

	// It comes back down rather than staying at the tallest it has ever been — with a shorter
	// prompt, and with the empty box a send leaves behind.
	input.value = "one\ntwo";
	input.oninput();
	assert.equal(input.style.height, "42px", "a shorter prompt is shorter");
	await (globalThis as any).document.getElementById("composer").requestSubmit();
	assert.equal(input.style.height, "22px", "and the emptied box is back to its resting height");
	dom.dispose();

	// A draft restored at startup is a multi-line prompt in a box nothing has typed into yet, which
	// is where a one-line box is most visible: it is what you see after a reload.
	const tab = new Map<string, string>([[`pi-web-draft:${SESSION_UNDER_TEST}`, "one\ntwo\nthree"]]);
	const reloaded = stubDom(STATE, { messages: [] }, tab);
	modelComposerHeight((globalThis as any).document.getElementById("input"));
	await new Function(pageScript())();
	await reloaded.started();
	assert.equal((globalThis as any).document.getElementById("input").style.height, "62px", "a restored draft comes back as tall as it is");
	reloaded.dispose();
});

test("the model in use is in the picker even when the catalog has never heard of it", { timeout: 20_000 }, async () => {
	// Seen live: a session resolved from --model deepseek onto a cloudflare-ai-gateway model this
	// machine has no credentials for. pi lists only the providers you are configured for, so nothing
	// in the catalog matched — and the picker, which selects by that match, showed an empty control
	// while the Session panel named the model. A blank picker reads as "no model".
	const g = globalThis as any;
	const state = {
		...STATE,
		model: { id: "deepseek-v4", provider: "cloudflare-ai-gateway", label: "cloudflare-ai-gateway/deepseek-v4" },
		modelCatalog: [{ id: "m", provider: "p", name: "M" }],
	};
	const dom = stubDom(state, { messages: [] });
	await new Function(pageScript())();
	await dom.started();

	const picker = g.document.getElementById("model");
	const options = picker.children.flatMap((c: any) => (c.tag === "optgroup" ? c.children : [c]));
	const mine = options.find((o: any) => o.value === "cloudflare-ai-gateway/deepseek-v4");
	assert.ok(mine, `the model in use is one of the options; got ${JSON.stringify(options.map((o: any) => o.value))}`);
	assert.match(mine.textContent, /not in the catalog/, "and says why it is not offered with the rest");
	assert.equal(picker.value, "cloudflare-ai-gateway/deepseek-v4", "and it is the one selected");
	// The provider it belongs to, not lumped in with one that does have credentials.
	const group = picker.children.find((c: any) => c.children.includes(mine));
	assert.equal(group.label, "cloudflare-ai-gateway");
	dom.dispose();
});

test("/sessions and /session export are typed here", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const dom = stubDom(STATE, { messages: [] });
	const calls: Array<{ url: string; body: unknown }> = [];
	const realFetch = g.fetch;
	g.fetch = async (url: unknown, opts: any) => {
		calls.push({ url: String(url), body: opts?.body ? JSON.parse(opts.body) : undefined });
		if (String(url).includes("/sessions")) {
			return { json: async () => ({ sessions: [
				{ id: "01a08416-1111-2222-3333-444444444444", file: "/s/a.jsonl", startedAt: "2026-09-14T13:48:39.061Z", first: "check the\nlogin flow", messages: 3, current: true },
				{ id: "01a08416-5555-6666-7777-888888888888", file: "/s/b.jsonl", startedAt: "2026-09-13T09:00:00.000Z", name: "renamed one", first: "x", messages: 1, current: false },
			] }) };
		}
		if (String(url).includes("/prompt")) return { json: async () => ({ success: true }) };
		return realFetch(url, opts);
	};
	await new Function(pageScript())();
	await dom.started();
	const doc = g.document;
	const submit = async (text: string) => {
		doc.getElementById("input").value = text;
		await doc.getElementById("composer").onsubmit({ preventDefault() {} });
		await settled();
	};
	const went = (part: string) => calls.filter((c) => c.url.includes(part));

	await submit("/sessions");
	assert.equal(went("/prompt").length, 0, "listing is the page's, not a message to the model");
	const shown = dom.rendered();
	// One line: the short id, when, what was first said — one line, newlines gone; the name wins when there is one.
	// When it started, in the page's own time words (its clock(), local), never pi's stored UTC stamp.
	assert.match(shown, /01a08416-1111-22  (?!\d{4}-\d\d-\d\dT)\S[^[]*  \[this one\]  check the login flow/);
	assert.match(shown, /01a08416-5555-66  (?!\d{4}-\d\d-\d\dT)\S[^[]*  renamed one/);

	await submit("/session export /tmp/out.pisession");
	const sent = went("/prompt").pop()?.body as any;
	assert.equal(sent?.text, "/session-export /tmp/out.pisession", "pie's spelling is delivered as the extension's command");

	await submit("/session");
	assert.equal(went("/prompt").length, 1, "a bare /session is answered here, not sent");
	assert.match(dom.rendered(), /usage: \/session export \[path\]/);
	g.fetch = realFetch;
	dom.dispose();
});

test("a tab in the background gives its connection back, and takes a new one when looked at again", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const dom = stubDom(STATE, { messages: [] });
	const stateCalls: number[] = [];
	const realFetch = g.fetch;
	g.fetch = async (url: unknown, opts: any) => {
		if (String(url).includes("/state")) stateCalls.push(Date.now());
		return realFetch(url, opts);
	};
	await new Function(pageScript())();
	await dom.started();
	const first = dom.source();
	assert.ok(first, "subscribed on load");
	const doc = g.document;
	assert.equal(typeof doc._on.visibilitychange, "function", "the page listens for the tab going into the background");

	mock.timers.enable({ apis: ["setTimeout"] });
	try {
		doc.visibilityState = "hidden";
		doc._on.visibilitychange();
		mock.timers.tick(5_000);
		assert.ok(!first.closed, "a moment in the background is not a reason to reconnect later");
		mock.timers.tick(15_000);
		assert.ok(first.closed, "left in the background, the tab closes its stream");
		assert.equal(g.document.getElementById("status").textContent, "paused in background");

		// Back before the grace ran out: nothing happens.
		const before = stateCalls.length;
		doc.visibilityState = "visible";
		doc._on.visibilitychange();
		await new Promise((r) => setImmediate(r));
		assert.notEqual(dom.source(), first, "looked at again, it subscribes anew");
		assert.ok(stateCalls.length > before, "and polls at once, so the seq check can reload what it missed");
		const second = dom.source();
		doc.visibilityState = "hidden";
		doc._on.visibilitychange();
		mock.timers.tick(3_000);
		doc.visibilityState = "visible";
		doc._on.visibilitychange();
		mock.timers.tick(20_000);
		assert.ok(!second.closed, "a quick switch away and back keeps the stream");
		assert.equal(dom.source(), second);
	} finally {
		mock.timers.reset();
		g.fetch = realFetch;
		dom.dispose();
	}
});

test("the status chip says working… during a turn and nothing while idle", { timeout: 20_000 }, async () => {
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const status = (globalThis as any).document.getElementById("status");
	assert.equal(status.textContent, "", "idle is the absence of working…, not a word of its own");
	assert.match(pageStyle().rest, /#status:empty\{display:none\}/, "and an empty chip takes no room");
	dom.source().onmessage({ data: JSON.stringify({ type: "agent_start" }) });
	assert.equal(status.textContent, "working…");
	dom.source().onmessage({ data: JSON.stringify({ type: "agent_end" }) });
	assert.equal(status.textContent, "");
	dom.dispose();
});

test("a send that goes nowhere says so instead of looking alive", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const dom = stubDom(STATE, { messages: [] });
	const realFetch = g.fetch;
	let settle: (v: unknown) => void = () => {};
	g.fetch = async (url: unknown, opts: any) => {
		if (String(url).includes("/prompt")) return new Promise((r) => { settle = r; });
		return realFetch(url, opts);
	};
	await new Function(pageScript())();
	await dom.started();
	const doc = g.document;
	mock.timers.enable({ apis: ["setTimeout"] });
	try {
		doc.getElementById("input").value = "hello?";
		const submitted = doc.getElementById("composer").onsubmit({ preventDefault() {} });
		mock.timers.tick(2_000);
		assert.notEqual(doc.getElementById("status").textContent, "still sending — if it never lands, close the other tabs of this address", "two seconds is a slow model, not a stuck browser");
		mock.timers.tick(5_000);
		assert.equal(doc.getElementById("status").textContent, "still sending — if it never lands, close the other tabs of this address");
		settle({ json: async () => ({ success: true }) });
		await submitted;
		assert.notEqual(doc.getElementById("status").textContent, "still sending — if it never lands, close the other tabs of this address", "delivered: the warning goes");
	} finally {
		mock.timers.reset();
		g.fetch = realFetch;
		dom.dispose();
	}
});

test("the queue lists requests from every source, in order", { timeout: 20_000 }, async () => {
	// docs/web-ui-parity.md: what pi-loops addressed to this conversation is in the same queue as your
	// own messages, with its source, cancellable one at a time. `/state` hands the rows over in the
	// order they run; the page must keep that order and put a ✕ on each.
	const g = globalThis as any;
	const requests = [
		{ id: "11111111-aaaa", source: "person", label: "you", text: "first thing", images: 0, created_at: "2026-06-01T12:00:00Z", mine: true, offered: false },
		{ id: "22222222-bbbb", source: "person", label: "you", text: "second thing", images: 1, created_at: "2026-06-01T12:00:01Z", mine: true, offered: false },
		{ id: "run-3333", source: "cron:cron-a", label: "cron nightly", text: "check", images: 0, created_at: "2026-06-01T11:59:00Z", mine: false, offered: false },
		{ id: "44444444-dddd", source: "person", label: "you", text: "from before", images: 0, created_at: "2026-06-01T11:00:00Z", mine: false, offered: true },
		// An offered row is shown whole: send vouches for every word of it.
		{ id: "55555555-eeee", source: "person", label: "you", text: "long ".repeat(100), images: 0, created_at: "2026-06-01T11:00:00Z", mine: false, offered: true },
	];
	// A slash command typed while busy sits in pi's own queue, not in the file: it is listed too.
	const shown = { ...STATE, busy: true, requests, queue: { steering: [], followUp: ["/inbox"] } };
	const dom = stubDom(shown, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const doc = g.document;
	const box = doc.getElementById("queued");
	assert.equal(box.hidden, false, "the queue is on the screen");
	assert.equal(doc.getElementById("queue").textContent, "queued 6 ✕", "the badge counts the rows and what pi itself holds");
	const lines = box.children.filter((c: any) => String(c.className).startsWith("qrow"));
	assert.deepEqual(lines.map((l: any) => l.children.map((c: any) => c._text).join(" | ")), [
		"you | first thing | ✕",
		"you | second thing [1 image] | ✕",
		"cron nightly | check | ✕",
		"not sent before pi stopped | from before | Send | Discard",
		`not sent before pi stopped | ${"long ".repeat(100)} | Send | Discard`,
		"pi | /inbox",
	], "every source, in the order they run, each with its control; pi's own queue after them");
	assert.equal(lines[4].children[1]._text.length, 500, "an offered row is shown whole");
	assert.equal(lines[4].children[1].className, "qtext full", "wrapped, not ellipsized");
	assert.equal(lines[0].children[1].className, "qtext", "a queued row is still one line");
	// A screen reader does not hear "✕": the glyph hands its title over as the button's name.
	assert.equal((lines[1].children.at(-1) as any)._attrs["aria-label"], "Cancel this before it runs", "the glyph button says what it cancels");
	// The ✕ on the second row cancels that row and no other.
	lines[1].children.at(-1).onclick();
	await settled();
	assert.deepEqual(dom.calls.filter((c) => c.url.includes("/queue/cancel")).map((c) => c.body), [{ id: "22222222-bbbb" }]);
	// A message a previous page left behind is sent only when you say so.
	lines[3].children[2].onclick();
	await settled();
	assert.deepEqual(dom.calls.filter((c) => c.url.includes("/queue/send")).map((c) => c.body), [{ id: "44444444-dddd" }]);
	assert.equal(box.children.some((c: any) => String(c._text).startsWith("send queued")), false, "while a turn runs there is nothing held to send");
	// After Stop, with pi idle and your messages still queued, nothing has to be sent by hand: the
	// holder hands the next row over on its own (owner decision 2026-11-02), and each row keeps its ✕.
	shown.busy = false;
	dom.source().onmessage({ data: JSON.stringify({ type: "agent_end" }) });
	await settled();
	assert.equal(doc.getElementById("queued").children.some((c: any) => String(c._text).startsWith("send queued")), false, "no send-queued button: Stop stopped the turn, not the queue");
	dom.dispose();
});

test("a message nobody took says why and offers to send it here, unless this page's pi is the one standing aside", { timeout: 20_000 }, async () => {
	// docs/web-ui-parity.md: a message pi-loops cannot take says so after fifteen seconds, naming the
	// pid and the reason, with send-here; when the page's own pi stands aside there is no send-here,
	// since anything written then branches the conversation, and the reason says /resume.
	const g = globalThis as any;
	const requests = [
		{ id: "11111111-aaaa", source: "person", label: "you", text: "anyone?", images: 1, created_at: "2026-06-01T12:00:00Z", mine: true, offered: false, stuck: { pid: 4321, line: "not taken by pi 4321 (shows an older copy of this conversation)", button: "send it here instead" } },
		{ id: "22222222-bbbb", source: "person", label: "you", text: "hello?", images: 0, created_at: "2026-06-01T12:00:01Z", mine: true, offered: false, stuck: { pid: 777, line: "not taken by pi 777 (this page's pi shows an older copy of this conversation; /resume to see it)" } },
		{ id: "33333333-cccc", source: "person", label: "you", text: "fresh", images: 0, created_at: "2026-06-01T12:00:02Z", mine: true, offered: false },
		{ id: "44444444-dddd", source: "person", label: "you", text: "busy?", images: 0, created_at: "2026-06-01T12:00:03Z", mine: true, offered: false, stuck: { pid: 999, line: "pi 999 holds this conversation and has not taken it yet (it may be busy)", button: "answer here instead (a branch pi 999 will not see)" } },
	];
	const dom = stubDom({ ...STATE, busy: false, requests }, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const doc = g.document;
	const lines = doc.getElementById("queued").children.filter((c: any) => String(c.className).startsWith("qrow"));
	assert.deepEqual(lines.map((l: any) => l.children.map((c: any) => c._text).join(" | ")), [
		"not taken by pi 4321 (shows an older copy of this conversation) | anyone? [1 image] | Send it here instead | ✕",
		"not taken by pi 777 (this page's pi shows an older copy of this conversation; /resume to see it) | hello? | ✕",
		"you | fresh | ✕",
		"pi 999 holds this conversation and has not taken it yet (it may be busy) | busy? | " +
			"Answer here instead (a branch pi 999 will not see) | ✕",
	], "the server's line and its offer, as given; no offer where sending here is unsafe");
	assert.equal(lines[0].className, "qrow stuck");
	lines[0].children[2].onclick();
	await settled();
	assert.deepEqual(dom.calls.filter((c) => c.url.includes("/queue/send-here")).map((c) => c.body), [{ id: "11111111-aaaa" }], "send-here names that row and no other");
	dom.dispose();
});

test("a send into a page whose own pi stands aside says so, and that pi reads it again", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const dom = stubDom({ ...STATE, requests: [] }, { messages: [] }, new Map(), { "/prompt": { success: true, queued: "p1", aside: { pid: 777 } } });
	await new Function(pageScript())();
	await dom.started();
	const doc = g.document;
	doc.getElementById("input").value = "hello there";
	await doc.getElementById("composer").onsubmit({ preventDefault() {} });
	await settled();
	assert.match(dom.rendered(), /this page shows an older copy of this conversation: your message is answered once it reads the new one/, "the reason and the way out, on the page");
	assert.doesNotMatch(dom.rendered(), /pid|777/, "where, in the page's words, with no pid");
	dom.dispose();
});

test("a send answered elsewhere says so, and one pi refused comes back to the composer with the error", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const dom = stubDom({ ...STATE, requests: [] }, { messages: [] }, new Map(), { "/prompt": { success: true, queued: "p1", elsewhere: { pid: 4321 } } });
	await new Function(pageScript())();
	await dom.started();
	const doc = g.document;
	const input = doc.getElementById("input");
	input.value = "hello there";
	await doc.getElementById("composer").onsubmit({ preventDefault() {} });
	await settled();
	assert.deepEqual(dom.calls.filter((c) => c.url.includes("/prompt")).map((c) => c.body), [{ text: "hello there", images: [] }], "chat text goes to /prompt as text, nothing else");
	const posted = dom.calls.find((c) => c.url.includes("/prompt"));
	assert.deepEqual(
		[posted?.headers?.["x-pi-web-token"], posted?.headers?.["content-type"], posted?.url.includes("token=")],
		["test-token", "application/json", false],
		"the token rides in a header on a post, never in its URL",
	);
	assert.match(dom.rendered(), /open in a terminal: answered there(?!;)/, "owner decision O2: the terminal answers, and the page says so");
	assert.doesNotMatch(dom.rendered(), /pid|4321/, "where, in the page's words, with no pid");
	assert.doesNotMatch(dom.rendered(), /answered there; \/resume to see it/, "with nothing to type after it");
	// The holder found pi refused a message; the server took the row back and says so on the stream.
	input.value = "typed since";
	dom.source().onmessage({ data: JSON.stringify({ type: "send_failed", id: "p1", text: "hello there", images: [{ type: "image", data: "AAAA", mimeType: "image/png" }], error: "pi did not start a turn for it" }) });
	await settled();
	assert.equal(input.value, "hello there\ntyped since", "the text is back in the composer, ahead of what was typed since");
	assert.equal(doc.getElementById("thumbs").children.length, 1, "with its image");
	assert.match(dom.rendered(), /pi did not start a turn for it/, "and the error is on the page");
	assert.match(dom.rendered(), /\nNot sent\n/, "under its own label");
	dom.dispose();
});

test("a message sent while others are queued is not drawn above them", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const queued = [{ id: "r1", label: "you", text: "beta", source: "person" }];
	const dom = stubDom({ ...STATE, requests: queued }, { messages: [] }, new Map(), { "/prompt": { success: true, queued: "p2" } });
	await new Function(pageScript())();
	await dom.started();
	const doc = g.document;
	doc.getElementById("input").value = "gamma";
	await doc.getElementById("composer").onsubmit({ preventDefault() {} });
	await settled();
	assert.doesNotMatch(textOf(doc.getElementById("feed")), /gamma/, "beta runs first: gamma is drawn when pi echoes it, not now");
	dom.dispose();
});


const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
/** What GET /conversations answers, for the project the page is in. */
function listAnswer(rows: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) {
	return {
		cwd: "/work/api",
		more: 0,
		projects: [{ cwd: "/work/api", label: "/work/api", conversations: rows.length }, { cwd: "/work/web", label: "/work/web", conversations: 1 }],
		rows: rows.map((r) => ({ cwd: "/work/api", holder: "none", open: false, needsYou: 0, queued: 0, lastActivityAt: ago(60_000), ...r })),
		...extra,
	};
}
const OTHER_PROJECTS = [
	{ cwd: "/work/api", label: "/work/api", conversations: 1 },
	{ cwd: "/work/web", label: "/work/web", conversations: 1, hasInboxFindings: true },
];
const ROWS = [
	{ sessionId: SESSION_UNDER_TEST, title: "fix the cache", holder: "page", open: true },
	{ sessionId: "held-one", title: "release notes", holder: "terminal" },
	{ sessionId: "loop-one", title: "issue triage", holder: "background", needsYou: 2, queued: 1, lastActivityAt: ago(3 * 86_400_000) },
];
/** The list's rows as drawn: every child of #convs that is a link. */
const rowsOf = () => ((globalThis as any).document.getElementById("convs").children as any[]).filter((c) => c.tag === "a");
/** The text of an element and everything in it. */
const textOf = (el: any): string => `${el._text ?? ""}${(el.children ?? []).map(textOf).join(" ")}`;

async function startPage(state: unknown, answers: Record<string, unknown>, store?: (s: Map<string, string>) => void) {
	const dom = stubDom(state, { messages: [] }, new Map(), answers);
	if (store) {
		const local = new Map<string, string>();
		store(local);
		(globalThis as any).localStorage = { getItem: (k: string) => local.get(k) ?? null, setItem: (k: string, v: string) => void local.set(k, v) };
	}
	await new Function(pageScript())();
	await dom.started();
	return dom;
}

test("a conversation row marks a waiting goal separately from an inbox decision", { timeout: 20_000 }, async () => {
	const dom = await startPage(STATE, { "/conversations": listAnswer([
		{ sessionId: SESSION_UNDER_TEST, title: "check the cache", goalWaiting: true },
		{ sessionId: "another", title: "release notes", needsYou: 1 },
	]) });
	try {
		const [waiting, decision] = rowsOf();
		assert.match(textOf(waiting), /goal: waiting on you/);
		assert.doesNotMatch(textOf(waiting), /⚑/);
		assert.match(textOf(decision), /⚑/);
		assert.doesNotMatch(textOf(decision), /goal: waiting on you/);
	} finally {
		dom.dispose();
	}
});

test("the list shows this project's conversations under a Conversations heading, grouped Today and Earlier when both are there, with the open one marked, and each row is its address", { timeout: 20_000 }, async () => {
	const dom = await startPage(STATE, { "/conversations": listAnswer(ROWS) });
	const call = dom.calls.find((c) => c.url.startsWith("/conversations"));
	assert.ok(call, "the page asked for the list");
	assert.equal(call.url, `/conversations?session=${SESSION_UNDER_TEST}`, "for the project of the conversation it shows");
	assert.equal(call.headers?.["x-pi-web-token"], "test-token", "behind the token");
	const rows = rowsOf();
	assert.deepEqual(rows.map((r) => r.dataset.conv), [SESSION_UNDER_TEST, "held-one", "loop-one"]);
	assert.deepEqual(rows.map((r) => r.href), [`/c/${SESSION_UNDER_TEST}/#chat`, "/c/held-one/#chat", "/c/loop-one/#chat"], "a row loads that conversation's own page, at the conversation, not home");
	assert.match(rows[0].className, /\bon\b/, "the open conversation is marked");
	assert.doesNotMatch(rows[1].className, /\bon\b/);
	const name = (row: any) => row.children[0].children.find((c: any) => c.tag === "b");
	assert.deepEqual(rows.map((r) => name(r)?.title), ["fix the cache", "release notes", "issue triage"], "a title the row cuts with an ellipsis is whole on hover");
	const headings =() => ((globalThis as any).document.getElementById("convs").children as any[]).filter((c) => /^grp\b/.test(c.className)).map((c) => [c.tag, c.className, c._text]);
	assert.deepEqual(headings(), [["h3", "grp", "Conversations"], ["h4", "grp sub", "Today"], ["h4", "grp sub", "Earlier"]], "headed as Needs you and News are, with the days under it");
	const need = rows[2].children[1].children.find((c: any) => c.className === "need");
	assert.deepEqual([need?._text, need?.title, need?._attrs?.["aria-label"]], ["⚑", "needs you", "needs you"], "what needs you is flagged on its row, not counted");
	assert.match(textOf(rows[2]), /queued 1/, "and what is queued for it");
	assert.equal((globalThis as any).document.getElementById("project").value, "/work/api", "the switcher is on this project");
	assert.equal((globalThis as any).document.getElementById("title")._text, "fix the cache", "the header says which conversation this is");
	dom.dispose();
	const today = await startPage(STATE, { "/conversations": listAnswer(ROWS.slice(0, 2)) });
	assert.equal(rowsOf().length, 2);
	assert.deepEqual(headings(), [["h3", "grp", "Conversations"]], "one day has no label of its own");
	today.dispose();
});

test("a row says who holds it: terminal, open, pi-loops, or nothing at all", { timeout: 20_000 }, async () => {
	const dom = await startPage(STATE, {
		"/conversations": listAnswer([
			{ sessionId: "t", title: "a", holder: "terminal" },
			{ sessionId: "to", title: "b", holder: "terminal", open: true },
			{ sessionId: "p", title: "c", holder: "page", open: true },
			{ sessionId: "bg", title: "d", holder: "background" },
			{ sessionId: "n", title: "e", holder: "none" },
		]),
	});
	const tag = (row: any) => row.children[0].children.find((c: any) => c.className === "who")?._text;
	assert.deepEqual(rowsOf().map(tag), ["terminal", "terminal · open here", "open", "pi-loops", undefined]);
	assert.doesNotMatch(dom.rendered(), /\bhost\b/i, "nothing says host");
	dom.dispose();
});

test("a conversation a terminal holds shows the held line above the composer; one that stands aside, or this page's own, does not", { timeout: 20_000 }, async () => {
	const held = "Your terminal has this conversation. What you send here is answered there.";
	const terminal = { kind: "terminal", pid: 4242, mine: false, delivers: true, aside: false };
	let dom = await startPage({ ...STATE, holder: terminal }, { "/conversations": listAnswer(ROWS) });
	const line = (globalThis as any).document.getElementById("held");
	assert.equal(line.hidden, false);
	assert.match(textOf(line), new RegExp(held.replace(/\./g, "\\.")), "the owner's words, exactly");
	assert.equal((globalThis as any).document.getElementById("input").placeholder, "Message (answered in your terminal)…");
	dom.dispose();
	for (const holder of [{ ...terminal, delivers: false, aside: true }, { ...terminal, mine: true }, { kind: "none", mine: false, delivers: false, aside: false }, undefined]) {
		dom = await startPage({ ...STATE, holder }, { "/conversations": listAnswer(ROWS) });
		assert.equal((globalThis as any).document.getElementById("held").hidden, true, JSON.stringify(holder));
		dom.dispose();
	}
});

test("the held line comes from /state, so a list that fails still shows it, and the chat still works", { timeout: 20_000 }, async () => {
	const dom = await startPage({ ...STATE, holder: { kind: "terminal", pid: 1, mine: false, delivers: true, aside: false } }, { "/conversations": { error: "no such project" } });
	assert.equal((globalThis as any).document.getElementById("held").hidden, false);
	assert.match(dom.rendered(), /The conversation list is not available: no such project\. This conversation still works\./);
	assert.ok(dom.source(), "the conversation's stream is up");
	dom.dispose();
});

test("the list has no tabs: every row is shown, the dot marks what changed since this browser last looked, and a terminal's conversation never has one", { timeout: 20_000 }, async () => {
	const rows = [
		{ sessionId: SESSION_UNDER_TEST, title: "this one", lastActivityAt: ago(1000) },
		{ sessionId: "new-since", title: "written since", lastActivityAt: ago(1000) },
		{ sessionId: "read-since", title: "read since", lastActivityAt: ago(5000) },
		{ sessionId: "held-new", title: "held", holder: "terminal", lastActivityAt: ago(1000) },
		{ sessionId: "old", title: "older than this browser", needsYou: 1, lastActivityAt: ago(7_200_000) },
	];
	const dots = () => rowsOf().filter((r) => r.children[0].children.some((c: any) => c.className === "u")).map((r) => r.dataset.conv);
	const dom = await startPage(STATE, { "/conversations": listAnswer(rows) }, (local) => {
		local.set("pi-loops-read-since", String(Date.now() - 3_600_000));
		local.set("pi-loops-read:read-since", String(Date.now()));
		local.set("pi-loops-segment", "needs");
	});
	assert.equal(rowsOf().length, 5, "a choice remembered from before 0.24 filters nothing");
	assert.deepEqual(dots(), ["new-since"], "only what changed since this browser last looked");
	const old = rowsOf().find((r) => r.dataset.conv === "old");
	assert.match(textOf(old), /⚑/, "the row says what needs you");
	assert.doesNotMatch(textOf(old), /⚑\s*\d/, "with a flag, not a count");
	const src = PAGE;
	assert.doesNotMatch(src, /role="tablist"|pi-loops-segment/, "no tab bar above the cards");
	dom.dispose();

	// The first load on a device: everything before it is read.
	const fresh = await startPage(STATE, { "/conversations": listAnswer(rows) }, () => {});
	assert.deepEqual(dots(), [], "nothing is unread on a device's first look");
	fresh.dispose();
});

test("the keyboard moves through the list one row at a time, and Enter opens the row", { timeout: 20_000 }, async () => {
	const dom = await startPage(STATE, { "/conversations": listAnswer(ROWS) });
	const assigned: string[] = [];
	(globalThis as any).location.assign = (u: string) => void assigned.push(u);
	const rows = rowsOf();
	assert.deepEqual(rows.map((r) => r.tabIndex), [0, -1, -1], "one row is in the Tab order: the open one");
	const keydown = (globalThis as any).document.getElementById("convs")._on.keydown;
	let prevented = 0;
	const key = (k: string, target: any) => keydown({ key: k, target, preventDefault: () => prevented++ });
	key("ArrowDown", rows[0]);
	assert.deepEqual(rows.map((r) => r.tabIndex), [-1, 0, -1]);
	key("End", rows[1]);
	assert.deepEqual(rows.map((r) => r.tabIndex), [-1, -1, 0]);
	key("ArrowDown", rows[2]);
	assert.deepEqual(rows.map((r) => r.tabIndex), [-1, -1, 0], "the last row stays the last");
	key("Home", rows[2]);
	key("Enter", rows[0]);
	assert.deepEqual(assigned, [`/c/${SESSION_UNDER_TEST}/#chat`]);
	assert.equal(prevented, 5);
	key("a", rows[0]);
	assert.equal(prevented, 5, "any other key is the browser's");
	dom.dispose();
});

test("the rail's Inbox puts the keyboard on the rows and shows the list from its top, where the inbox is", { timeout: 20_000 }, async () => {
	const dom = await startPage(STATE, { "/conversations": listAnswer(ROWS) });
	const g = globalThis as any;
	const scroller = g.document.getElementById("lscroll");
	scroller.scrollTop = 480;
	g.document.getElementById("railList").onclick();
	const rows = rowsOf();
	assert.equal(g.document.activeElement, rows[0], "the keyboard is on the list's rows");
	assert.deepEqual(rows[0]._focusedWith, { preventScroll: true }, "without scrolling down to the row, past the cards above it");
	assert.equal(scroller.scrollTop, 0, "the list shows its top: Needs you, News and Handled");
	dom.dispose();
});

test("the rail's Inbox focuses its list when it contains cards", { timeout: 20_000 }, async () => {
	const dom = await startPage(STATE, { "/conversations": listAnswer(ROWS), "/inbox?": { ...INBOX, cards: [DECISION_CARD] } });
	const g = globalThis as any, scroller = g.document.getElementById("lscroll");
	scroller.scrollTop = 480;
	g.document.getElementById("railList").onclick();
	assert.equal(g.document.activeElement, scroller);
	assert.deepEqual(scroller._focusedWith, { preventScroll: true });
	assert.equal(scroller.tabIndex, -1, "programmatic focus does not add a Tab stop");
	assert.equal(scroller.scrollTop, 0);
	dom.dispose();
});

test("showing the list asks for no other conversation, and rides on the page's own poll at most every fifteen seconds", { timeout: 20_000 }, async () => {
	const dom = await startPage(STATE, { "/conversations": listAnswer(ROWS) });
	await dom.poll();
	await dom.poll();
	const lists = dom.calls.filter((c) => c.url.startsWith("/conversations"));
	assert.equal(lists.length, 1, "one list for three polls within fifteen seconds");
	const others = dom.calls.filter((c) => c.url.startsWith("/c/") && !c.url.startsWith(`/c/${SESSION_UNDER_TEST}/`));
	assert.deepEqual(others, [], "no other conversation's route: listing starts no pi");
	// pi moving to another conversation (a new session, a resume) is marked at the next poll.
	dom.source().onmessage({ data: JSON.stringify({ type: "page_moved", sessionId: "01b0-moved", seq: 1, epoch: "e1" }) });
	await dom.poll();
	assert.equal(dom.calls.filter((c) => c.url.startsWith("/conversations")).at(-1)?.url, "/conversations?session=01b0-moved");
	dom.dispose();
});

test("choosing another project asks for that project's list by its cwd", { timeout: 20_000 }, async () => {
	const dom = await startPage(STATE, { "/conversations": listAnswer(ROWS) });
	const picker = (globalThis as any).document.getElementById("project");
	assert.deepEqual(picker.children.map((o: any) => o.value), ["/work/api", "/work/web"]);
	assert.deepEqual(picker.children.map((o: any) => o.textContent), ["api", "web"], "the folder's name, which a narrow select does not cut to its tail");
	assert.deepEqual(picker.children.map((o: any) => o.title), ["/work/api", "/work/web"], "the whole path is the title");
	const src = PAGE;
	assert.doesNotMatch(src, /id="cwd"/, "the header does not say the project a second time");
	picker.value = "/work/web";
	picker.onchange();
	await settled();
	assert.equal(dom.calls.filter((c) => c.url.startsWith("/conversations")).at(-1)?.url, `/conversations?session=${SESSION_UNDER_TEST}&cwd=%2Fwork%2Fweb`);
	dom.dispose();
});

test("New conversation opens the listed project in a separate session", { timeout: 20_000 }, async () => {
	const answers: Record<string, unknown> = { "/conversations?": listAnswer(ROWS), "/conversations/new": { url: "/c/new-api/" } };
	const dom = await startPage(STATE, answers);
	const g = globalThis as any;
	g.matchMedia = (q: string) => ({ matches: /max-width:(760|900|1100)px/.test(q), addEventListener() {} });
	g.location.hash = "#inbox";
	const assigned: string[] = [];
	g.location.assign = (u: string) => void assigned.push(u);
	// The open conversation's project starts another pi and leaves this one in place.
	g.document.getElementById("newConv").onclick();
	await settled();
	const openProjectPost = dom.calls.find((c) => c.url === "/conversations/new");
	assert.deepEqual(openProjectPost?.body, { cwd: "/work/api" });
	assert.equal(dom.calls.filter((c) => c.url.endsWith("/session/new")).length, 0, "The current pi stays");
	assert.deepEqual(assigned, ["/c/new-api/#chat"]);
	// Another project picked: the server starts one there, and the page goes to it.
	answers["/conversations?"] = listAnswer([{ sessionId: "w1", title: "web", cwd: "/work/web" }], { cwd: "/work/web" });
	const picker = g.document.getElementById("project");
	picker.value = "/work/web";
	await picker.onchange();
	await settled();
	answers["/conversations/new"] = { url: "/c/new-web/" };
	g.document.getElementById("newConv").onclick();
	await settled();
	const posts = dom.calls.filter((c) => c.url === "/conversations/new");
	assert.deepEqual(posts[1]?.body, { cwd: "/work/web" });
	assert.equal(posts[1]?.headers?.["x-pi-web-token"], "test-token");
	assert.equal(dom.calls.filter((c) => c.url.endsWith("/session/new")).length, 0, "the current pi is left as it is");
	assert.deepEqual(assigned, ["/c/new-api/#chat", "/c/new-web/#chat"]);
	// Refused (the page is full): the reason, and the page stays.
	answers["/conversations/new"] = { __status: 503, __body: { error: "6 conversations are open in the page and none of them is idle; close one to open another" } };
	g.document.getElementById("newConv").onclick();
	await settled();
	assert.match(dom.rendered(), /No new conversation in web: 6 conversations are open in the page/);
	assert.deepEqual(assigned, ["/c/new-api/#chat", "/c/new-web/#chat"]);
	dom.dispose();
});

test("[watch-scope] + Watch for… and Describe your own… open the box here when the picker shows this conversation's project, and the box names it", { timeout: 20_000 }, async () => {
	const answers: Record<string, unknown> = { "/conversations?": listAnswer(ROWS), "/conversations/new": { url: "/c/new-api/" } };
	const dom = await startPage(STATE, answers);
	const g = globalThis as any;
	const assigned: string[] = [];
	g.location.assign = (u: string) => void assigned.push(u);
	for (const id of ["watchFor", "firstRunWatch"]) {
		g.document.getElementById("watch").open = false;
		g.document.getElementById(id).onclick();
		await settled();
		assert.equal(g.document.getElementById("watch").open, true, `${id} opens the box in this conversation`);
	}
	assert.equal(g.document.getElementById("watchHow").textContent, "pi reads this in this conversation, in api, and shows you the watch it would set up. Nothing runs until you say yes.");
	// This project picked again, before the rail has answered for it: its path is the conversation's.
	const picker = g.document.getElementById("project");
	answers["/automation"] = new Promise(() => {});
	picker.value = "/work/web";
	await picker.onchange();
	picker.value = "/work/api";
	await picker.onchange();
	await settled();
	g.document.getElementById("watch").open = false;
	g.document.getElementById("watchFor").onclick();
	await settled();
	assert.equal(g.document.getElementById("watch").open, true, "the same path, with no answer from the rail yet");
	// The same project picked under another spelling of its path, as a realpath on a Mac: the server says it is this one.
	delete answers["/automation"];
	picker.value = "/private/work/api";
	await picker.onchange();
	await settled();
	g.document.getElementById("watch").open = false;
	g.document.getElementById("watchFor").onclick();
	await settled();
	assert.equal(g.document.getElementById("watch").open, true, "the rail's answer says the picked project is this conversation's");
	assert.equal(dom.calls.filter((c) => c.url === "/conversations/new").length, 0, "no new conversation");
	assert.deepEqual(assigned, []);
	dom.dispose();
});

test("[watch-scope] both watch buttons open a conversation in the picked project", { timeout: 20_000 }, async () => {
	const answers: Record<string, unknown> = { "/conversations?": listAnswer(ROWS), "/conversations/new": { url: "/c/new-web/" } };
	const dom = await startPage(STATE, answers);
	const g = globalThis as any;
	const assigned: string[] = [];
	g.location.assign = (u: string) => void assigned.push(u);
	answers["/conversations?"] = listAnswer([{ sessionId: "w1", title: "web", cwd: "/work/web" }], { cwd: "/work/web" });
	answers["/automation"] = { cwd: "/work/web", own: false, automation: { installed: true, jobs: [], rules: [] } };
	const picker = g.document.getElementById("project");
	picker.value = "/work/web";
	await picker.onchange();
	await settled();
	g.document.getElementById("watchFor").onclick();
	await settled();
	assert.match(dom.rendered(), /starting a new conversation in web…/);
	g.document.getElementById("firstRunWatch").onclick();
	await settled();
	const posts = dom.calls.filter((c) => c.url === "/conversations/new");
	assert.deepEqual(posts.map((c) => c.body), [{ cwd: "/work/web" }, { cwd: "/work/web" }]);
	assert.deepEqual(assigned, ["/c/new-web/#watch", "/c/new-web/#watch"]);
	assert.notEqual(g.document.getElementById("watch").open, true, "the box does not open in the conversation of another project");
	answers["/conversations/new"] = { __status: 503, __body: { error: "6 conversations are open in the page and none of them is idle; close one to open another" } };
	g.document.getElementById("watchFor").onclick();
	await settled();
	assert.match(dom.rendered(), /No new conversation in web: 6 conversations are open in the page/);
	assert.equal(assigned.length, 2, "refused: the page stays");
	dom.dispose();
});

test("[watch-scope] a page opened at #watch opens the box once it knows its project, and its address says the pane it shows", { timeout: 20_000 }, async () => {
	const dom = stubDom(STATE, { messages: [] }, new Map(), { "/conversations": listAnswer(ROWS) });
	const g = globalThis as any;
	g.location.hash = "#watch";
	await new Function(pageScript())();
	await dom.started();
	assert.equal(g.document.getElementById("watch").open, true);
	assert.match(g.document.getElementById("watchHow").textContent, /in this conversation, in api, and shows you/);
	assert.equal(g.document.body.dataset.pane, "chat");
	assert.ok(dom.replaced.includes(`/c/${SESSION_UNDER_TEST}/#chat`), `replaced: ${dom.replaced.join(", ")}`);
	dom.dispose();
});

test("a title cannot carry markup or reorder its line", { timeout: 20_000 }, async () => {
	const dom = await startPage(STATE, { "/conversations": listAnswer([{ sessionId: "x1", title: '<img src=x onerror=alert(1)>‮evil' }]) });
	const b = rowsOf()[0].children[0].children.find((c: any) => c.tag === "b");
	assert.equal(b._text, "<img src=x onerror=alert(1)>evil", "drawn as text, the override taken out");
	assert.equal((globalThis as any).document.getElementById("convs").innerHTML, "", "and no markup was assigned");
	dom.dispose();
});

test("on a phone one pane shows at a time, picked by the Inbox, Chat and Loops tabs, and a row opens on Chat", { timeout: 20_000 }, async () => {
	const dom = stubDom(STATE, { messages: [] }, new Map(), { "/conversations": listAnswer(ROWS) });
	const g = globalThis as any;
	g.matchMedia = (q: string) => ({ matches: /max-width:(760|900|1100)px/.test(q), addEventListener() {} });
	g.location.hash = "#loops";
	const pushed: string[] = [];
	g.history.pushState = (_s: unknown, _t: string, url: string) => void pushed.push(url);
	await new Function(pageScript())();
	await dom.started();
	assert.equal(g.document.body.dataset.pane, "loops", "the address picks the pane");
	const scroller = g.document.getElementById("lscroll");
	scroller.scrollTop = 240;
	g.document.getElementById("tabInbox").onclick({ preventDefault() {} });
	assert.equal(g.document.body.dataset.pane, "inbox");
	assert.equal(scroller.scrollTop, 0, "the first visit to Inbox starts at the top");
	assert.deepEqual(pushed, ["#inbox"], "Back returns to the pane before");
	assert.equal(g.document.getElementById("tabInbox").className, "on");
	scroller.scrollTop = 120;
	g.document.getElementById("tabChat").onclick({ preventDefault() {} });
	g.document.getElementById("tabInbox").onclick({ preventDefault() {} });
	assert.equal(scroller.scrollTop, 120, "returning from Chat keeps the Inbox position");
	g.document.getElementById("tabLoops").onclick({ preventDefault() {} });
	g.document.getElementById("tabInbox").onclick({ preventDefault() {} });
	assert.equal(scroller.scrollTop, 120, "returning from Loops keeps the Inbox position");
	g.document.getElementById("tabInbox").onclick({ preventDefault() {} });
	assert.equal(scroller.scrollTop, 0, "a repeated Inbox tap still starts at the top");
	assert.deepEqual(pushed, ["#inbox", "#chat", "#inbox", "#loops", "#inbox"], "only pane transitions add address entries");
	assert.equal(rowsOf()[1].href, "/c/held-one/#chat", "a row opens that conversation on its Chat pane");
	dom.dispose();
});

test("phone Inbox keeps the first surviving visible card in place when a finding arrives while away", { timeout: 20_000 }, async () => {
	const lead = { ...NEWS_CARD, id: "inb-" + "c".repeat(32), createdAt: "2026-04-04T09:04:00Z" };
	const anchor = { ...NEWS_CARD, id: "inb-" + "d".repeat(32), createdAt: "2026-04-04T09:03:00Z" };
	const fresh = { ...NEWS_CARD, id: "inb-" + "e".repeat(32), createdAt: "2026-04-04T09:05:00Z" };
	const answers: Record<string, unknown> = {
		"/conversations": listAnswer([]),
		"/inbox?": { ...INBOX, cards: [lead, anchor] },
	};
	const dom = stubDom(STATE, { messages: [] }, new Map(), answers);
	const g = globalThis as any;
	g.matchMedia = (q: string) => ({ matches: /max-width:(760|900|1100)px/.test(q), addEventListener() {} });
	g.location.hash = "#inbox"; // the person is reading the Inbox, scrolled down
	try {
		await new Function(pageScript())();
		await dom.started();
		const doc = g.document;
		const list = doc.getElementById("lscroll");
		const cards = doc.getElementById("cardsSlot");
		const card = (id: string) => cards.children.find((el: any) => el.dataset.inb === id);
		const paneIsVisible = () => doc.body.dataset.pane === "inbox";
		let scrollTop = 760;
		// The phone's display:none pane has no measurable layout or writable scroll.
		Object.defineProperty(list, "scrollTop", {
			get: () => paneIsVisible() ? scrollTop : 0,
			set: (top: number) => { if (paneIsVisible()) scrollTop = top; },
		});
		list.getBoundingClientRect = () => ({ top: 100, bottom: 500, height: 400 });
		const measureAt = (element: any, offset: number) => {
			element.getBoundingClientRect = () => {
				const height = paneIsVisible() ? 80 : 0;
				const top = 100 + offset + 760 - list.scrollTop;
				return { top, bottom: top + height, height };
			};
		};
		measureAt(card(lead.id), -30);
		measureAt(card(anchor.id), 38);
		doc.getElementById("tabChat").onclick({ preventDefault() {} });
		scrollTop = 0;

		answers["/inbox?"] = { ...INBOX, cards: [fresh, anchor] };
		doc.getElementById("project").onchange();
		await until(() => card(fresh.id), "the Inbox receives a new finding while hidden");
		assert.equal(card(lead.id), undefined);
		measureAt(card(anchor.id), 150);

		doc.getElementById("tabInbox").onclick({ preventDefault() {} });
		assert.equal(list.scrollTop, 872, "the surviving card moves back by the 112 px shift");
		assert.equal(card(anchor.id).getBoundingClientRect().top - list.getBoundingClientRect().top, 38);
	} finally {
		dom.dispose();
	}
});

test("on a phone, Chat shown after the page loaded on another pane fits the composer to its draft and follows the feed's bottom", { timeout: 20_000 }, async () => {
	const tab = new Map<string, string>([[`pi-web-draft:${SESSION_UNDER_TEST}`, "one\ntwo\nthree"]]);
	const setup = () => {
		const dom = stubDom(STATE, { messages: [] }, tab);
		const g = globalThis as any;
		g.matchMedia = (q: string) => ({ matches: /max-width:(760|900|1100)px/.test(q), addEventListener() {} });
		g.location.hash = "#loops";
		const input = g.document.getElementById("input");
		modelComposerHeight(input, 20, 2, () => g.document.body.dataset.pane === "chat");
		const feed = g.document.getElementById("feed");
		Object.defineProperty(feed, "scrollHeight", { get: () => g.document.body.dataset.pane === "chat" ? 2000 : 0 });
		Object.defineProperty(feed, "clientHeight", { get: () => 600 });
		return { dom, g, input, feed };
	};
	const expected = setup();
	expected.g.location.hash = "#chat";
	await new Function(pageScript())();
	await expected.dom.started();
	const chatHeight = expected.input.style.height;
	expected.dom.dispose();

	const { dom, g, input, feed } = setup();
	await new Function(pageScript())();
	await dom.started();
	g.document.getElementById("tabChat").onclick({ preventDefault() {} });
	assert.equal(input.style.height, chatHeight, "the visible composer gets the same measured height as a page opened on Chat");
	assert.equal(feed.scrollTop, 2000, "the feed follows its bottom when Chat first shows");

	feed.scrollTop = 100;
	feed._on.scroll();
	g.document.getElementById("tabLoops").onclick({ preventDefault() {} });
	g.document.getElementById("tabChat").onclick({ preventDefault() {} });
	assert.equal(feed.scrollTop, 100, "showing Chat again keeps a scroll-up choice");
	dom.dispose();
});

test("[phone-home] a phone with no pane in its address opens on the conversation, where a first run's starters are, and stays there when the inbox has something new: the dot says it (#435, #452)", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const phoneMedia = (q: string) => ({ matches: /max-width:(760|900|1100)px/.test(q), addEventListener() {} });
	const empty = stubDom({ ...STATE, automation: { ...STATE.automation, jobs: [], rules: [] } }, { messages: [] }, new Map(), { "/conversations": listAnswer(ROWS), "/inbox?": { ...INBOX, cards: [], starters: STARTERS } });
	g.matchMedia = phoneMedia;
	g.location.hash = "";
	await new Function(pageScript())();
	await empty.started();
	await settled();
	assert.equal(g.document.body.dataset.pane, "chat", "nothing new: the conversation, not a blank Inbox");
	assert.equal(g.document.getElementById("tabChat").className, "on");
	assert.equal(g.document.getElementById("firstRun").hidden, false, "the first run is in the pane that shows");
	assert.equal(g.document.getElementById("startersSlot").parentElement, g.document.getElementById("firstRun"), "one element, in the first run, not copied into the list");
	empty.dispose();
	const news = stubDom(STATE, { messages: [] }, new Map(), { "/conversations": listAnswer(ROWS), "/inbox?": { ...INBOX, cards: [DECISION_CARD] } });
	g.matchMedia = phoneMedia;
	g.location.hash = "";
	await new Function(pageScript())();
	await news.started();
	await settled();
	assert.equal(g.document.body.dataset.pane, "chat", "something new: the page does not move by itself");
	assert.equal(g.document.getElementById("tabDot").hidden, false, "the Inbox tab's dot says it");
	news.dispose();
});

test("the status bar says whether pi-loops runs", { timeout: 20_000 }, async () => {
	let dom = await startPage({ ...STATE, automation: { ...STATE.automation, hostPid: 77 } }, { "/conversations": listAnswer(ROWS) });
	const doc = () => (globalThis as any).document;
	assert.match(textOf(doc().getElementById("sbHost")), /pi-loops running in the background/);
	const src = PAGE;
	assert.match(src, /<footer class="sbar" aria-label="Status"><a id="sbHost" href="\/background"><\/a><\/footer>/, "no loop count beside the pane that lists them, no terminal count beside the rows' terminal tags");
	assert.equal(doc().getElementById("cardsSlot")._text, "", "no count line: the inbox has cards of its own there");
	dom.dispose();
	dom = await startPage(STATE, { "/conversations": listAnswer(ROWS) });
	assert.match(textOf(doc().getElementById("sbHost")), /pi-loops is not running/);
	dom.dispose();
});

test("the frame's class names are its own: nothing in it reuses a name the conversation or the panel styles", () => {
	const { rest } = pageStyle();
	for (const rule of rest.split("}")) {
		const selector = rule.slice(0, rule.lastIndexOf("{")).trim();
		if (!/#rail|#list|\.conv\b|\.sbar|\.tabs|\.held|\.lhead|\.grp/.test(selector)) continue;
		assert.doesNotMatch(selector, /\.(card|row|dot|empty|t|m)\b/, `the frame's rule ${selector} styles one of the page's own names`);
	}
	const src = PAGE;
	assert.match(src, /<aside id="loops"/, "the loops rail is found by its id");
	assert.doesNotMatch(src, /querySelector\("aside"\)/, "not by its tag, which a second column would share");
});


test("a terminal's conversation in a page whose pi has no pi-loops says it is answered here, not there", { timeout: 20_000 }, async () => {
	const dom = await startPage({ ...STATE, holder: { kind: "terminal", pid: 4242, mine: false, delivers: true, aside: false, piLoops: false } }, { "/conversations": listAnswer(ROWS) });
	const line = (globalThis as any).document.getElementById("held");
	assert.equal(line.hidden, false);
	assert.doesNotMatch(textOf(line), /Your terminal has this conversation/, "no promise the page would not keep");
	assert.match(textOf(line), /answered here, beside the terminal/);
	assert.notEqual((globalThis as any).document.getElementById("input").placeholder, "Message (answered in your terminal)…");
	dom.dispose();
});

test("the conversation on the screen is read as of now, not as of the list's last draw", { timeout: 20_000 }, async () => {
	const before = Date.now();
	const dom = await startPage(STATE, { "/conversations": listAnswer([{ sessionId: SESSION_UNDER_TEST, title: "this", lastActivityAt: ago(3_600_000) }]) }, () => {});
	const mark = Number((globalThis as any).localStorage.getItem(`pi-loops-read:${SESSION_UNDER_TEST}`));
	assert.ok(mark >= before, `marked ${mark}, the test began at ${before}`);
	dom.dispose();
});

test("a draft kept under the key before 0.24 comes back once, in this conversation", { timeout: 20_000 }, async () => {
	const tab = new Map<string, string>([["pi-web-draft", "typed before the upgrade"]]);
	const dom = stubDom(STATE, { messages: [] }, tab);
	await new Function(pageScript())();
	await dom.started();
	assert.equal((globalThis as any).document.getElementById("input").value, "typed before the upgrade");
	assert.equal(tab.has("pi-web-draft"), false, "the old key is gone, so no other conversation is handed it");
	assert.equal(tab.get(`pi-web-draft:${SESSION_UNDER_TEST}`), "typed before the upgrade");
	dom.dispose();
});

test("a terminal that answers nothing is not said to answer, and that is the one holder tag with a title", { timeout: 20_000 }, async () => {
	const dom = await startPage(STATE, { "/conversations": listAnswer([{ sessionId: "t1", title: "a", holder: "terminal", delivers: true }, { sessionId: "t2", title: "b", holder: "terminal", delivers: false }, { sessionId: "p1", title: "c", holder: "page" }, { sessionId: "b1", title: "d", holder: "background" }, { sessionId: "o1", title: "e", holder: "none", open: true }]) });
	const tag = (row: any) => row.children[0].children.find((c: any) => c.className === "who");
	const [answers, silent, open, background, openHere] = rowsOf().map(tag);
	assert.deepEqual([answers._text, open._text, background._text, openHere._text], ["terminal", "open", "pi-loops", "open here"]);
	assert.match(silent.title, /answers nothing sent/);
	for (const t of [answers, open, background, openHere]) assert.equal(t.title, undefined, `${t._text}: the label says it`);
	dom.dispose();
});

test("the status bar is the one way to the Background view, and a phone shows it under the Loops pane", () => {
	const src = PAGE;
	const html = src.slice(src.indexOf('<nav id="rail"'), src.indexOf('<div id="menu"'));
	assert.deepEqual([...html.matchAll(/<a [^>]*href="\/background"[^>]*>/g)].map((m) => m[0]), ['<a id="sbHost" href="/background">'], "one link, the status bar's");
	assert.doesNotMatch(src, /What pi-loops is doing in the background/);
	const { css } = pageStyle();
	const phone = /@media \(max-width:760px\)\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
	assert.match(phone, /body:not\(\[data-pane=loops\]\) \.sbar\{display:none\}/);
	assert.match(phone, /body\[data-pane=loops\] \.sbar\{grid-row:2\}/);
});

/** WCAG contrast of two #rrggbb colours. */
function contrast(a: string, b: string): number {
	const lum = (hex: string) => {
		const [r, g, b2] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
		return 0.2126 * r + 0.7152 * g + 0.0722 * b2;
	};
	const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
	return (x + 0.05) / (y + 0.05);
}

test("the placeholder is readable in both schemes", () => {
	const { tokens, rest } = pageStyle();
	const value = (block: string, name: string) => new RegExp(`${name}:([^;]+);`).exec(block)![1].trim();
	const light = tokens.slice(tokens.indexOf(":root{"));
	const dark = tokens.slice(tokens.indexOf("html[data-theme=dark]{"));
	assert.match(rest, /::placeholder\{color:var\(--dim\)/, "the placeholder is themed, not the browser's grey");
	for (const scheme of [light, dark]) {
		for (const paper of ["--panel", "--panel2"]) {
			assert.ok(contrast(value(scheme, "--dim"), value(scheme, paper)) >= 4.5, `placeholder on ${paper}`);
		}
	}
});

test("on a phone the conversation's title has a row of its own in the header", () => {
	const { rest } = pageStyle();
	assert.doesNotMatch(rest, /header>b\{display:none\}/, "the title is never hidden");
});

test("the project picker marks open Inbox findings", { timeout: 20_000 }, async () => {
	const projects = [
		{ cwd: "/work/api", label: "/work/api", conversations: 1 },
		{ cwd: "/work/web", label: "/work/web", conversations: 1, hasInboxFindings: true },
		{ cwd: "/work/tools", label: "/work/tools", conversations: 1 },
	];
	const answers: Record<string, unknown> = { "/conversations": listAnswer(ROWS, { projects }) };
	const dom = await startPage(STATE, answers);
	const picker = (globalThis as any).document.getElementById("project");
	const options = [...picker.children];
	assert.deepEqual(options.map((o: any) => [o.value, o.textContent]), [["/work/api", "api"], ["/work/web", "web · Open findings"], ["/work/tools", "tools"]]);
	answers["/conversations"] = listAnswer(ROWS, { projects: projects.map((p) => ({ ...p, hasInboxFindings: p.cwd !== "/work/web" })) });
	picker.onchange();
	await settled();
	options.forEach((o: any, i: number) => assert.strictEqual(picker.children[i], o, "same projects and selection keep their option nodes"));
	assert.deepEqual(picker.children.map((o: any) => o.textContent), ["api", "web", "tools · Open findings"]);
	assert.deepEqual(picker.children.map((o: any) => o.value), ["/work/api", "/work/web", "/work/tools"]);
	picker.value = "/work/web";
	picker.onchange();
	await settled();
	assert.equal(dom.calls.filter((c) => c.url.startsWith("/conversations")).at(-1)?.url, `/conversations?session=${SESSION_UNDER_TEST}&cwd=%2Fwork%2Fweb`);
	dom.dispose();
});

test("the open conversation keeps its title while the list shows another project", { timeout: 20_000 }, async () => {
	const answers: Record<string, unknown> = { "/conversations": listAnswer(ROWS) };
	const dom = await startPage(STATE, answers);
	const doc = (globalThis as any).document;
	assert.equal(doc.getElementById("title")._text, "fix the cache");
	answers["/conversations"] = listAnswer([{ sessionId: "w1", title: "landing page" }], { cwd: "/work/web" });
	doc.getElementById("project").value = "/work/web";
	doc.getElementById("project").onchange();
	await settled();
	assert.deepEqual(rowsOf().map((r) => r.dataset.conv), ["w1"]);
	assert.equal(doc.getElementById("title")._text, "fix the cache", "still its title, not its id");
	dom.dispose();
});

test("a conversation opened from far down the list is scrolled into view, once", { timeout: 20_000 }, async () => {
	const dom = stubDom(STATE, { messages: [] }, new Map(), { "/conversations": listAnswer([...Array.from({ length: 40 }, (_, i) => ({ sessionId: `x${i}`, title: `x${i}` })), { sessionId: SESSION_UNDER_TEST, title: "far down" }]) });
	const g = globalThis as any;
	const make = g.document.createElement;
	const scrolled: string[] = [];
	g.document.createElement = (t: string) => {
		const e = make(t);
		e.scrollIntoView = () => void scrolled.push(e.dataset.conv);
		return e;
	};
	await new Function(pageScript())();
	await dom.started();
	assert.deepEqual(scrolled, [SESSION_UNDER_TEST]);
	g.document.getElementById("project").onchange();
	await settled();
	assert.deepEqual(scrolled, [SESSION_UNDER_TEST], "a later draw leaves the scroll you chose");
	dom.dispose();
});

test("an untitled conversation is named by its id's first 13 characters, in the list and the header, as the terminal and the CLI name it", { timeout: 20_000 }, async () => {
	const id = "01a1c183-7467-7abc-8def-0123456789ab";
	const dom = await startPage({ ...STATE, sessionName: undefined, messageCount: 3 }, { "/conversations": listAnswer([{ sessionId: id, title: "" }, { sessionId: "01a1c183-7468-7000-8000-000000000000", title: "" }]) });
	const doc = (globalThis as any).document;
	assert.deepEqual(rowsOf().map((r) => r.children[0].children.find((c: any) => c.tag === "b")._text), ["01a1c183-7467", "01a1c183-7468"], "a prefix --session takes, and two started a millisecond apart still differ");
	assert.equal(doc.getElementById("title")._text, SESSION_UNDER_TEST.slice(0, 13), "the header takes the same characters");
	dom.dispose();
});



const DECISION_CARD = { id: "inb-" + "a".repeat(32), kind: "decision", status: "new", headline: "Close #412 as fixed?", waits: "the release branch", verified: true, origin: "loop", loop: { id: "cron-1", name: "issue-triage" }, source: "cron:issue-triage", cwd: "/work/api", createdAt: new Date().toISOString(), runId: "run-1", sessionId: "01a0", hasTranscript: true, fromThisConversation: true };
const NEWS_CARD = { id: "inb-" + "b".repeat(32), kind: "news", status: "new", headline: "<img src=x onerror=alert(1)>", body: "<b>bold</b> stays text", verified: false, origin: "loop", source: "cron:ci-watch", cwd: "/work/api", createdAt: new Date().toISOString(), runId: "run-2", hasTranscript: false, fromThisConversation: false };
const INBOX = { cwd: "/work/api", cards: [DECISION_CARD, NEWS_CARD], more: 0, handled: [], elsewhere: 0, chips: ["Not a bug", "Already fixed", "Duplicate", "Too noisy", "Not now"], decisionChips: ["Wrong call", "Not now", "I'll do it myself", "Not needed"] };

async function inboxPage(answers: Record<string, unknown> = {}) {
	const all: Record<string, unknown> = { "/inbox?": INBOX, ...answers };
	const dom = stubDom(STATE, { messages: [] }, new Map(), all);
	await new Function(pageScript())();
	await dom.started();
	const cards = () => dom.made.filter((m: any) => m.tag === "article" && m.dataset.inb);
	const texts = (el: any): string[] => [el._text, ...el.children.flatMap((c: any) => (c && typeof c === "object" ? texts(c) : []))];
	const button = (card: any, label: string): any => {
		const walk = (el: any): any => (el.tag === "button" && el._text === label ? el : el.children.map((c: any) => (c && typeof c === "object" ? walk(c) : undefined)).find(Boolean));
		return walk(card);
	};
	const click = async (card: any, label: string) => {
		const b = button(card, label);
		assert.ok(b, `a "${label}" button on the card`);
		if (b._parent?.tag === "details" && !b._parent.open) { b._parent.open = true; b._parent._on?.toggle?.(); }
		b.focus();
		card._on.click({ target: b });
		await settled();
	};
	return { dom, cards, texts, button, click, answers: all };
}

test("the inbox shows decisions before news, each row only with a value, and a card names where it came from only when there is more than one loop, and no card says who acts on a yes", { timeout: 20_000 }, async () => {
	const { dom, cards, texts, button } = await inboxPage();
	const [decision, news] = cards();
	assert.deepEqual([decision.dataset.inb, news.dataset.inb], [DECISION_CARD.id, NEWS_CARD.id], "decisions first; each card carries its finding's id");
	const shown = texts(decision).join("|");
	assert.match(shown, /Needs you|Close #412 as fixed\?/);
	for (const label of ["Waiting on", "the release branch"]) assert.ok(shown.includes(label), `${label} in ${shown}`);
	for (const label of ["If you don't", "not said", "from this conversation", "runs in"]) assert.ok(!shown.includes(label), `no ${label}: a row only with a value, and no conversation a yes runs in: ${shown}`);
	assert.equal(decision.children.find((k: any) => k.className === "im")?._text, "issue-triage", "two loops: the decision names its loop");
	assert.ok(!texts(decision).join("|").includes("in the background"), "no line says who acts on a yes");
	assert.equal(news.children.find((k: any) => k.className === "im")?._text, "ci-watch", "news with no loop keeps its origin line");
	for (const label of ["Yes, do it", "No\u2026", "Open the run"]) assert.ok(button(decision, label), label);
	assert.ok(button(news, "Ask pi to investigate"), "a finding's claim is on the card, not behind a disclosure");
	assert.ok(button(news, "Dismiss…"), "and so is its dismissal");
	assert.ok(!allOf(news).some((e: any) => e.tag === "details" && allOf(e).some((k: any) => k._text === "More actions")), "no More actions disclosure");
	assert.equal(button(news, "Open the run"), undefined, "no transcript, no Open the run");
	assert.ok(dom.calls.some((c) => c.url.startsWith("/inbox?session=")), "asked of the global route, not this conversation's");
	dom.dispose();
	const one = await inboxPage({ "/inbox?": { ...INBOX, cards: [DECISION_CARD, { ...DECISION_CARD, id: "inb-" + "c".repeat(32), ifNot: "it stays open" }] } });
	const said = [DECISION_CARD.id, "inb-" + "c".repeat(32)].map((id) => one.texts(one.cards().find((c: any) => c.dataset.inb === id)).join("|"));
	const origins = one.cards().flatMap((c: any) => c.children.filter((k: any) => k && k.className === "im").map((k: any) => k._text));
	assert.deepEqual(origins, [], `one loop: no card names where it came from: ${said.join(" / ")}`);
	assert.ok(said[1].includes("If you don't") && said[1].includes("it stays open"), said[1]);
	one.dom.dispose();
});

test("[news actions] the verbs on the card post nothing until pressed, and focus on one survives a poll", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const { dom, cards, button, answers } = await inboxPage();
	const card = cards().find((c: any) => c.dataset.inb === NEWS_CARD.id);
	assert.ok(allOf(card).some((e: any) => e.tag === "p" && e._text === NEWS_CARD.body), "the body is readable before claiming");
	const claim = button(card, "Ask pi to investigate");
	assert.ok(claim, "the claim is on the card");
	claim.focus();
	assert.equal(dom.calls.some((c: any) => c.url === "/inbox/claim" || c.url === "/inbox/dismiss"), false, "reading posts nothing");
	answers["/inbox?"] = { ...INBOX, cards: [DECISION_CARD, NEWS_CARD] };
	await g.document.getElementById("project").onchange(); await settled();
	const redrawn = latest(cards(), NEWS_CARD.id);
	assert.ok(g.document.activeElement === button(redrawn, "Ask pi to investigate"), "focus returns to the replacement verb");
	assert.equal(dom.calls.some((c: any) => c.url === "/inbox/claim" || c.url === "/inbox/dismiss"), false, "polling posts nothing");
	dom.dispose();
});

test("past the news shown, the newest first and one Show N older below the cards; what the server did not send is said once the list is open", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const many = Array.from({ length: 12 }, (_, i) => ({ ...NEWS_CARD, id: "inb-" + String(i).padStart(32, "e"), headline: `news ${i}` }));
	const { dom } = await inboxPage({ "/inbox?": { ...INBOX, cards: many, more: 4 } });
	const slot = () => g.document.getElementById("cardsSlot").children;
	const slotText = () => JSON.stringify(slot().map((c: any) => c._text));
	assert.doesNotMatch(slotText(), /\+ 4 older/, `closed, one line, not two stacked: ${slotText()}`);
	assert.equal(slot().at(-1)._text, "Show 7 older", "the fold sits at the end of News, below the cards");
	assert.deepEqual(slot().filter((c: any) => c.dataset?.inb).map((c: any) => c.dataset.inb), many.slice(7).reverse().map((c) => c.id), "closed, the newest five show, the newest first");
	slot().at(-1).onclick();
	await settled();
	assert.deepEqual(slot().filter((c: any) => c.dataset?.inb).map((c: any) => c.dataset.inb), [...many].reverse().map((c) => c.id), "open, all of them, the newest first");
	assert.equal(slot().at(-1)._text, "+ 4 older", "open: the ones not sent are said, at the end");
	dom.dispose();
});

test("a question's card shows its command whole, as written, in a field of its own, and its headline names who asks", { timeout: 20_000 }, async () => {
	const command = "true · waits: your review · if not: nothing happens; git push --force origin main";
	const QUESTION_CARD = { ...DECISION_CARD, id: "inb-" + "d".repeat(32), headline: "nightly asks to run a command", question: { tool: "bash", command, reason: "git push --force on main/master" }, waits: "nightly went on without it", ifNot: "it stays undone", verified: false };
	const { dom, cards, texts } = await inboxPage({ "/inbox?": { ...INBOX, cards: [QUESTION_CARD] } });
	const [card] = cards();
	const find = (el: any, ok: (e: any) => boolean): any => (ok(el) ? el : el.children.map((c: any) => (c && typeof c === "object" ? find(c, ok) : undefined)).find(Boolean));
	const code = find(card, (e) => e.tag === "code");
	assert.ok(code, "the command is in a code element");
	assert.deepEqual([code.className, code._text], ["icmd", command], "whole, as written");
	assert.equal(find(card, (e) => e.tag === "b")._text, "nightly asks to run a command", "the headline is who asks, not a command");
	const shown = texts(card);
	for (const label of ["Why it asks", "git push --force on main/master", "The run continued without this action. Yes runs this command once, as written."]) assert.ok(shown.includes(label), `${label} in ${shown.join("|")}`);
	for (const label of ["Waiting on", "nightly went on without it", "If you don't", "it stays undone"]) assert.ok(!shown.includes(label), `tool approval omits ${label}: ${shown.join("|")}`);
	assert.ok(!shown.includes("your review"), "no clause cut from the command");
	assert.match(PAGE, /\.icard \.icmd\{[^}]*font-family:var\(--font-mono\)/, "drawn in the page's monospace face");
	dom.dispose();
});

test("[6.1] a question's card reads as design 6.1: who asks, the command under it with no label, Why it asks, and Yes, run it once, No… and Open the run", { timeout: 20_000 }, async () => {
	const QUESTION_CARD = { ...DECISION_CARD, id: "inb-" + "d".repeat(32), headline: "nightly asks to run a command", question: { tool: "bash", command: "git push --force origin fix/login", reason: "git push --force on main/master" }, waits: "nightly went on without it", ifNot: "it stays undone", verified: false };
	const { dom, cards, texts, button } = await inboxPage({ "/inbox?": { ...INBOX, cards: [QUESTION_CARD, DECISION_CARD] } });
	const [question, decision] = [QUESTION_CARD, DECISION_CARD].map((c) => cards().find((k: any) => k.dataset.inb === c.id));
	const kids = question.children.filter((c: any) => c && typeof c === "object");
	assert.deepEqual([kids.slice(0, 3).map((c: any) => c.tag), kids[0].className, kids[1].className], [["div", "div", "dl"], "ih", "iq"], "the headline, then the command, then the rows");
	assert.equal(kids[1].children[0]._text, "git push --force origin fix/login");
	const shown = texts(question);
	assert.ok(shown.includes("Why it asks") && !shown.includes("Reason") && !shown.includes("Command"), shown.join("|"));
	for (const label of ["Yes, run it once", "No…", "Open the run"]) assert.ok(button(question, label), label);
	assert.equal(button(question, "Yes, do it"), undefined, "a question's yes runs the one command");
	assert.ok(button(decision, "Yes, do it"), "a decision that is no question keeps Yes, do it (design 6.2)");
	dom.dispose();
});

test("[risky] a tool approval that waits is marked Risky command and listed before newer ordinary decisions; Yes stays one click (#466)", { timeout: 20_000 }, async () => {
	const at = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
	const approval = { ...DECISION_CARD, id: "inb-" + "a".repeat(32), createdAt: at(30), headline: "nightly asks to run a command", question: { tool: "bash", command: "git push --force-with-lease origin main", reason: "git push --force on main/master" } };
	const older = { ...DECISION_CARD, id: "inb-" + "b".repeat(32), createdAt: at(60), headline: "label issue #12" };
	const newer = { ...DECISION_CARD, id: "inb-" + "c".repeat(32), createdAt: at(1), headline: "label issue #14 ready-for-agent" };
	const dom = stubDom(STATE, { messages: [] }, new Map(), { "/inbox?": { ...INBOX, cards: [newer, approval, older] } });
	await new Function(pageScript())();
	await dom.started();
	const doc = (globalThis as any).document;
	try {
		const cards = doc.getElementById("needsSlot").children.filter((c: any) => c.tag === "article");
		assert.deepEqual(cards.map((c: any) => [c.dataset.inb, c.className]), [[approval.id, "icard decision risky"], [newer.id, "icard decision"], [older.id, "icard decision"]], "the approval first, though a newer recommendation waits; the rest newest first");
		const head = cards[0].children.find((c: any) => c.className === "ih");
		assert.deepEqual(head.children.map((c: any) => c._text).slice(0, 3), ["⚑", "Risky command", "nightly asks to run a command"], "marked before the text");
		assert.ok(!treeText(cards[1]).includes("Risky command"), "an ordinary decision is not marked");
		const yes = cards[0].children.find((c: any) => c.className === "acts")?.children.find((b: any) => b._text === "Yes, run it once");
		assert.ok(yes, "Yes, run it once is on the card");
		await clickOn(dom, cards[0], yes);
		assert.deepEqual(dom.calls.filter((c: any) => c.url === "/inbox/claim").map((c: any) => c.body?.id), [approval.id], "one click claims it: no second step");
	} finally {
		dom.dispose();
	}
});

test("[risky-action] a control-plane approval with no command is a Risky action that Yes allows once; a command keeps Risky command and run (#477)", { timeout: 20_000 }, async () => {
	const at = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
	const shellAsk = { ...DECISION_CARD, id: "inb-" + "a".repeat(32), createdAt: at(5), headline: "nightly asks to run a command", question: { tool: "bash", command: "git push --force origin main", reason: "git push --force on main/master" } };
	const controlAsk = { ...DECISION_CARD, id: "inb-" + "d".repeat(32), createdAt: at(1), headline: "release-watch asks to use cron_remove", question: { tool: "cron_remove", reason: 'changes what pi-loops runs: cron_remove {"id":"cron-old"} (release-watch)' } };
	const dom = stubDom(STATE, { messages: [] }, new Map(), { "/inbox?": { ...INBOX, cards: [shellAsk, controlAsk] } });
	await new Function(pageScript())();
	await dom.started();
	const doc = (globalThis as any).document;
	try {
		const cards = doc.getElementById("needsSlot").children.filter((c: any) => c.tag === "article");
		const byId = (id: string) => cards.find((c: any) => c.dataset.inb === id);
		const control = treeText(byId(controlAsk.id));
		for (const words of ["Risky action", "Yes allows this action once, as written.", "Yes, allow it once"]) assert.ok(control.includes(words), `${words} in ${control}`);
		assert.ok(!/command|run it/.test(control.replace("cron_remove", "")), `no command and no run on an action: ${control}`);
		const shell = treeText(byId(shellAsk.id));
		for (const words of ["Risky command", "Yes runs this command once, as written.", "Yes, run it once"]) assert.ok(shell.includes(words), `${words} in ${shell}`);
	} finally {
		dom.dispose();
	}
});

test("[thread] a news finding with re is drawn right under its root's card, in the root's group, once; one whose root is not listed is a card of its own", { timeout: 20_000 }, async () => {
	const QUESTION = { ...DECISION_CARD, id: "inb-" + "e".repeat(32), status: "claimed", headline: "nightly asks to run a command", question: { tool: "bash", command: "git push --force origin main", reason: "git push --force on main/master" }, line: "Not run (the loop was removed)" };
	const REPLY = { ...NEWS_CARD, id: "inb-" + "f".repeat(32), headline: "Your yes to `git push --force origin main` could not be started (the loop was removed).", body: "The command was not run.", re: QUESTION.id };
	const ORPHAN = { ...NEWS_CARD, id: "inb-" + "9".repeat(32), headline: "Your yes to `ls` was started and did not finish (it was stopped).", body: undefined, re: "inb-" + "8".repeat(32) };
	const { dom } = await inboxPage({ "/inbox?": { ...INBOX, cards: [DECISION_CARD, REPLY, ORPHAN], handled: [QUESTION] } });
	const drawn = (slot: string) => (globalThis as any).document.getElementById(slot).children.filter((c: any) => c && c.tag === "article").map((c: any) => [c.dataset.inb, c.className]);
	assert.deepEqual(drawn("needsSlot"), [[DECISION_CARD.id, "icard decision"]]);
	assert.deepEqual(drawn("cardsSlot"), [[ORPHAN.id, "icard news"], [QUESTION.id, "icard decision"], [REPLY.id, "icard news reply"]], "the reply follows its root under Handled, and is not in News too");
	dom.dispose();
	const alone = await inboxPage({ "/inbox?": { ...INBOX, cards: [REPLY], handled: [] } });
	assert.deepEqual(drawn("cardsSlot"), [[REPLY.id, "icard news"]], "a root that is gone: drawn on its own");
	alone.dom.dispose();
	assert.match(PAGE, /\.icard\.reply\{[^}]*margin-left:/, "a reply is set in under its root");
});

test("a finding's HTML is shown as text and creates no element", { timeout: 20_000 }, async () => {
	const { dom, cards, texts } = await inboxPage();
	const news = cards()[1];
	assert.ok(texts(news).includes("<img src=x onerror=alert(1)>"));
	assert.ok(texts(news).includes("<b>bold</b> stays text"));
	assert.ok(!dom.made.some((m: any) => m.tag === "img" || m.tag === "b" && m._text === "bold"), "no element from the finding's markup");
	assert.ok(!cards().some((c: any) => String(c._html ?? "").includes("onerror")), "and nothing went through innerHTML");
	dom.dispose();
});

test("Yes posts the finding's id and this conversation, nothing else, and says it runs in the background", { timeout: 20_000 }, async () => {
	const { dom, cards, texts, click } = await inboxPage({ "/inbox/claim": { ok: true, id: DECISION_CARD.id, said: "Y1", lane: "@cron-1", line: "Running in the background, in the run that reported it." } });
	await click(cards()[0], "Yes, do it");
	const post = dom.calls.find((c) => c.url === "/inbox/claim");
	assert.deepEqual(post?.body, { id: DECISION_CARD.id, from: SESSION_UNDER_TEST });
	assert.equal(post?.headers?.["x-pi-web-token"], "test-token");
	assert.ok(cards().some((c: any) => c.dataset.inb === DECISION_CARD.id && texts(c).includes("Running in the background, in the run that reported it.")), "the card says where it runs");
	assert.ok(!dom.calls.some((c) => c.url === "/conversations/new"), "a yes starts no conversation");
	dom.dispose();
});

test("an answered decision's receipt is scrolled into view, so the press cannot read as nothing happened", { timeout: 20_000 }, async () => {
	// The receipt settles into Handled, below the news: in a long inbox that is outside the
	// viewport, and the answered card simply vanished. What you answer is what you look at next.
	const { dom, cards, click } = await inboxPage({ "/inbox/claim": { ok: true, id: DECISION_CARD.id, said: "Y1", lane: "@cron-1", line: "Running in the background, in the run that reported it." } });
	await click(cards()[0], "Yes, do it");
	const receipt = cards().filter((c: any) => c.dataset.inb === DECISION_CARD.id).at(-1);
	assert.ok(receipt, "the receipt is drawn");
	assert.deepEqual(receipt._scrolledTo, { block: "nearest" }, "and it is the thing in view after the press");
	dom.dispose();
});
/** The reason box's field, wherever in the box it is drawn. */
const fieldOf = (why: any): any => why.children.flatMap((c: any) => (c && typeof c === "object" ? [c, ...c.children] : [])).find((c: any) => c && c.tag === "input");
const walk = (el: any): any[] => [el, ...(el.children ?? []).flatMap((c: any) => (c && typeof c === "object" ? walk(c) : []))];
const actsOf = (card: any): string[][] => walk(card).filter((e: any) => e.tag === "button").map((b: any) => [b._text, b.dataset.act]);
const whyOf = (card: any): any => allOf(card).find((c: any) => c.className === "why");
const latest = (cards: any[], id: string) => cards.filter((c: any) => c.dataset.inb === id).at(-1);
const lastPost = (dom: any, route: string) => dom.calls.filter((c: any) => c.url === route).map((c: any) => c.body);

test("[form] Dismiss… and No… open one form: the reasons, a comment box, Submit and Cancel, shown at once, with the focus on the first reason", { timeout: 20_000 }, async () => {
	const { dom, cards, button } = await inboxPage({ "/inbox?": { ...INBOX, cards: [NEWS_CARD, DECISION_CARD] } });
	const g = globalThis as any;
	const news = latest(cards(), NEWS_CARD.id);
	const why = whyOf(news);
	assert.equal(why.hidden, true);
	assert.equal(button(news, "Dismiss…")._attrs["aria-expanded"], "false");
	await clickOn(dom, news, button(news, "Dismiss…"));
	const reasons = walk(whyOf(latest(cards(), NEWS_CARD.id))).filter((e: any) => e.dataset?.act === "reason");
	const openNews = latest(cards(), NEWS_CARD.id);
	const form = whyOf(openNews);
	assert.equal(form.children[0]._text, "Why dismiss it? (optional)");
	assert.deepEqual(reasons.map((b: any) => [b._text, b._attrs["aria-pressed"]]), ["Not a bug", "Already fixed", "Duplicate", "Too noisy", "Not now"].map((x) => [x, "false"]));
	const field = fieldOf(form);
	assert.equal(field.placeholder, undefined);
	assert.ok(walk(form).some((e: any) => e.tag === "span" && e._text === "Comment"));
	assert.deepEqual(walk(form).filter((e: any) => e.tag === "button").map((b: any) => b._text), [...INBOX.chips, "Submit", "Cancel"]);
	assert.equal(button(openNews, "Dismiss…")._attrs["aria-expanded"], "true");
	assert.equal(g.document.activeElement, reasons[0]);
	const decision = latest(cards(), DECISION_CARD.id);
	await clickOn(dom, decision, button(decision, "No…"));
	assert.equal(whyOf(latest(cards(), DECISION_CARD.id)).children[0]._text, "Why not? (optional)");
	assert.deepEqual(walk(whyOf(latest(cards(), DECISION_CARD.id))).filter((e: any) => e.dataset?.act === "reason").map((b: any) => b._text), INBOX.decisionChips);
	const question = { ...DECISION_CARD, id: "inb-" + "d".repeat(32), question: { command: "true" } };
	const qpage = await inboxPage({ "/inbox?": { ...INBOX, cards: [question] } });
	await qpage.click(qpage.cards()[0], "No…");
	assert.equal(whyOf(qpage.cards()[0]).children[0]._text, "Why not? (optional)");
	assert.deepEqual(walk(whyOf(qpage.cards()[0])).filter((e: any) => e.dataset?.act === "reason").map((b: any) => b._text), INBOX.chips);
	dom.dispose(); qpage.dom.dispose();
});

async function clickOn(dom: any, card: any, button: any) { button.focus(); card._on.click({ target: button }); await settled(); }

test("a decision's No… offers the decision's reasons, not a finding's; Wrong call is posted at Submit and says it goes to the loop's next run", { timeout: 20_000 }, async () => {
	const { dom, cards, button, click } = await inboxPage({ "/inbox?": { ...INBOX, cards: [DECISION_CARD] }, "/inbox/dismiss": { ok: true, line: "Dismissed. Your reason goes to issue-triage's next run." } });
	let card = cards()[0]; await click(card, "No…"); card = latest(cards(), DECISION_CARD.id);
	const wrong = walk(whyOf(card)).find((e: any) => e.dataset?.reason === "Wrong call");
	await clickOn(dom, card, wrong);
	assert.deepEqual(lastPost(dom, "/inbox/dismiss"), []);
	card = latest(cards(), DECISION_CARD.id); await click(card, "Submit");
	assert.deepEqual(lastPost(dom, "/inbox/dismiss"), [{ id: DECISION_CARD.id, reason: "Wrong call" }]);
	assert.match(latest(cards(), DECISION_CARD.id).children.find((e: any) => e.className === "cstat")._text, /goes to issue-triage's next run/);
	dom.dispose();
});

test("[form] Submit with nothing chosen and nothing typed dismisses with no reason, at the press",  { timeout: 20_000 }, async () => {
	const { dom, cards, button } = await inboxPage({ "/inbox/dismiss": { ok: true, line: "Dismissed. A rule reported it and keeps no notes, so nobody is told." } });
	const card = latest(cards(), NEWS_CARD.id);
	await clickOn(dom, card, button(card, "Dismiss…"));
	await clickOn(dom, latest(cards(), NEWS_CARD.id), button(latest(cards(), NEWS_CARD.id), "Submit"));
	assert.deepEqual(lastPost(dom, "/inbox/dismiss"), [{ id: NEWS_CARD.id }]);
	const line = latest(cards(), NEWS_CARD.id).children.find((e: any) => e.className === "cstat");
	assert.equal((globalThis as any).document.activeElement.className, "cstat");
	assert.equal((globalThis as any).document.activeElement._text, line._text);
	assert.match(line._text, /nobody is told/);
	await (globalThis as any).document.getElementById("project").onchange(); await settled();
	const drawn = latest(cards(), NEWS_CARD.id).children.find((e: any) => e.className === "cstat");
	assert.notEqual(drawn, line, "the poll draws the card again");
	assert.equal((globalThis as any).document.activeElement, drawn, "the line keeps the focus across the next redraw");
	dom.dispose();
});

test("[form] one reason at a time: pressing another moves the choice, pressing the chosen one clears it, and nothing is sent before Submit", { timeout: 20_000 }, async () => {
	const { dom, cards, button } = await inboxPage({ "/inbox/dismiss": { ok: true, line: "Dismissed." } });
	let card = latest(cards(), NEWS_CARD.id);
	await clickOn(dom, card, button(card, "Dismiss…")); card = latest(cards(), NEWS_CARD.id);
	const reason = (label: string) => walk(whyOf(card)).find((e: any) => e.dataset?.reason === label);
	await clickOn(dom, card, reason("Duplicate"));
	await clickOn(dom, card, reason("Too noisy"));
	assert.deepEqual(walk(whyOf(card)).filter((e: any) => e.dataset?.act === "reason").filter((e: any) => e._attrs["aria-pressed"] === "true").map((e: any) => e.dataset.reason), ["Too noisy"]);
	await clickOn(dom, card, reason("Too noisy"));
	assert.equal(walk(whyOf(card)).filter((e: any) => e.dataset?.act === "reason").some((e: any) => e._attrs["aria-pressed"] === "true"), false);
	await clickOn(dom, card, reason("Not a bug"));
	assert.deepEqual(lastPost(dom, "/inbox/dismiss"), []);
	await clickOn(dom, card, button(card, "Submit"));
	assert.deepEqual(lastPost(dom, "/inbox/dismiss"), [{ id: NEWS_CARD.id, reason: "Not a bug" }]);
	dom.dispose();
});

test("[form] a reason and a comment go as one reason, the reason, a colon and the comment; a comment alone goes as typed; the comment holds what fits beside the longest reason in 500 characters", { timeout: 20_000 }, async () => {
	const { dom, cards, button } = await inboxPage({ "/inbox/dismiss": { ok: true, line: "Dismissed." } });
	const news = latest(cards(), NEWS_CARD.id);
	await clickOn(dom, news, button(news, "Dismiss…"));
	let form = whyOf(latest(cards(), NEWS_CARD.id));
	assert.equal(fieldOf(form).maxLength, 485);
	const choice = walk(form).find((e: any) => e.dataset?.reason === "Already fixed");
	await clickOn(dom, latest(cards(), NEWS_CARD.id), choice);
	form = whyOf(latest(cards(), NEWS_CARD.id)); fieldOf(form).value = "  fixed in #12 "; fieldOf(form)._on.input();
	await clickOn(dom, latest(cards(), NEWS_CARD.id), button(latest(cards(), NEWS_CARD.id), "Submit"));
	assert.deepEqual(lastPost(dom, "/inbox/dismiss"), [{ id: NEWS_CARD.id, reason: "Already fixed: fixed in #12" }]);
	dom.dispose();
	const decisionPage = await inboxPage({ "/inbox?": { ...INBOX, cards: [DECISION_CARD] }, "/inbox/dismiss": { ok: true, line: "Dismissed." } });
	const decision = decisionPage.cards()[0]; await decisionPage.click(decision, "No…");
	assert.equal(fieldOf(whyOf(decisionPage.cards()[0])).maxLength, 481);
	decisionPage.dom.dispose();
	const alone = await inboxPage({ "/inbox/dismiss": { ok: true, line: "Dismissed." } });
	let c = latest(alone.cards(), NEWS_CARD.id); await alone.click(c, "Dismiss…"); c = latest(alone.cards(), NEWS_CARD.id);
	fieldOf(whyOf(c)).value = "generated file"; fieldOf(whyOf(c))._on.input();
	await alone.click(c, "Submit");
	assert.deepEqual(lastPost(alone.dom, "/inbox/dismiss"), [{ id: NEWS_CARD.id, reason: "generated file" }]); alone.dom.dispose();
});

test("[form] Enter in the comment box submits, but not the Enter an input method is still using; Esc or Cancel closes the form, sends nothing, and gives the focus back to Dismiss… or No…", { timeout: 20_000 }, async () => {
	const { dom, cards, button } = await inboxPage({ "/inbox/dismiss": { ok: true, line: "Dismissed." } });
	const g = globalThis as any;
	try {
		let card = latest(cards(), NEWS_CARD.id); await clickOn(dom, card, button(card, "Dismiss…")); card = latest(cards(), NEWS_CARD.id);
		let why = whyOf(card), field = fieldOf(why), no = button(card, "Dismiss…");
		why._on.keydown({ key: "Escape", target: field, preventDefault() {} });
		assert.equal(why.hidden, true); assert.equal(g.document.activeElement.dataset.act, "no"); assert.equal(no._attrs["aria-expanded"], "false");
		await clickOn(dom, card, no); card = latest(cards(), NEWS_CARD.id); await clickOn(dom, card, button(card, "Cancel"));
		assert.equal(whyOf(latest(cards(), NEWS_CARD.id)).hidden, true);
		card = latest(cards(), NEWS_CARD.id); await clickOn(dom, card, button(card, "Dismiss…")); card = latest(cards(), NEWS_CARD.id); why = whyOf(card); field = fieldOf(why);
		for (const event of [{ key: "Enter", isComposing: true, target: field }, { key: "Enter", keyCode: 229, target: field }]) why._on.keydown({ ...event, preventDefault() {} });
		field._on.compositionstart({}); why._on.keydown({ key: "Enter", target: field, preventDefault() {} });
		field._on.compositionend({}); why._on.keydown({ key: "Enter", target: field, preventDefault() {} });
		assert.deepEqual(lastPost(dom, "/inbox/dismiss"), []);
		await new Promise((r) => setTimeout(r, 60));
		why._on.keydown({ key: "Enter", target: field, preventDefault() {} }); await settled();
		assert.deepEqual(lastPost(dom, "/inbox/dismiss"), [{ id: NEWS_CARD.id }]);
	} finally {
		dom.dispose();
	}
});

test("[form] a Submit that fails keeps the form as it was, says Not sent on the card across a redraw, and gives the focus back to Submit", { timeout: 20_000 }, async () => {
	const { dom, cards, button } = await inboxPage({ "/inbox/dismiss": { __status: 503, __body: { error: "pi-loops is restarting" } } });
	let card = latest(cards(), NEWS_CARD.id); await clickOn(dom, card, button(card, "Dismiss…")); card = latest(cards(), NEWS_CARD.id);
	await clickOn(dom, card, walk(whyOf(card)).find((e: any) => e.dataset?.reason === "Duplicate"));
	card = latest(cards(), NEWS_CARD.id); fieldOf(whyOf(card)).value = "wait"; fieldOf(whyOf(card))._on.input();
	await clickOn(dom, card, button(card, "Submit")); card = latest(cards(), NEWS_CARD.id);
	assert.match(card.children.find((e: any) => e.className === "cstat")._text, /Not sent: pi-loops is restarting\. Try again\./);
	assert.equal(whyOf(card).hidden, false); assert.equal(walk(whyOf(card)).find((e: any) => e.dataset?.reason === "Duplicate")._attrs["aria-pressed"], "true");
	assert.equal(fieldOf(whyOf(card)).value, "wait"); assert.equal((globalThis as any).document.activeElement, button(card, "Submit"));
	(globalThis as any).document.getElementById("project").onchange(); await settled(); card = latest(cards(), NEWS_CARD.id);
	assert.match(card.children.find((e: any) => e.className === "cstat")._text, /Not sent: pi-loops is restarting\. Try again\./);
	dom.dispose();
});

test("[no countdown] Yes, do it, Ask pi to investigate and Yes, run it once post at the press, stay off while the post is out, and no card counts down or offers Undo", { timeout: 20_000 }, async () => {
	const question = { ...DECISION_CARD, id: "inb-" + "d".repeat(32), question: { command: "true" } };
	const { dom, cards, button, texts } = await inboxPage({ "/inbox?": { ...INBOX, cards: [DECISION_CARD, NEWS_CARD, question] }, "/inbox/claim": { ok: true, line: "Running in the background, in the run that reported it." } });
	const g = globalThis as any;
	const cases = [[DECISION_CARD.id, "Yes, do it"], [NEWS_CARD.id, "Ask pi to investigate"], [question.id, "Yes, run it once"]] as const;
	for (const [index, [id, label]] of cases.entries()) {
		let c = latest(cards(), id);
		const yes = button(c, label); yes.focus(); c._on.click({ target: yes });
		assert.equal(lastPost(dom, "/inbox/claim").length, index + 1);
		assert.ok(cards().every((x: any) => !texts(x).some((t: string) => /in a\s+moment/.test(t)) && !actsOf(x).some((a) => a[0] === "Undo" || a[1] === "undo")));
		await settled(); c = latest(cards(), id);
		assert.equal(g.document.activeElement.className, "cstat");
		assert.equal(g.document.activeElement._text, c.children.find((e: any) => e.className === "cstat")._text);
		assert.ok(cards().every((x: any) => !texts(x).some((t: string) => /in a\s+moment/.test(t)) && !actsOf(x).some((a) => a[0] === "Undo" || a[1] === "undo")));
	}
	dom.dispose();
	let release: (v: unknown) => void = () => {};
	const held = new Promise((r) => { release = r; });
	const busy = await inboxPage({ "/inbox?": { ...INBOX, cards: [DECISION_CARD] }, "/inbox/claim": held });
	let c = busy.cards()[0]; const yes = busy.button(c, "Yes, do it"); yes.focus(); c._on.click({ target: yes });
	assert.equal(lastPost(busy.dom, "/inbox/claim").length, 1);
	g.document.getElementById("project").onchange(); await settled(); c = latest(busy.cards(), DECISION_CARD.id);
	assert.ok(actsOf(c).every((a) => walk(c).find((e: any) => e.tag === "button" && e._text === a[0])?.disabled));
	c._on.click({ target: busy.button(c, "Yes, do it") }); assert.equal(lastPost(busy.dom, "/inbox/claim").length, 1);
	release({ ok: true, line: "Running in the background, in the run that reported it." }); await settled();
	assert.match(latest(busy.cards(), DECISION_CARD.id).children.find((e: any) => e.className === "cstat")._text, /Running in the background/);
	busy.dom.dispose();
});

test("the Loops pane lists loops: no inbox count and no summary line, and its rail button says Inbox for the list", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const dom = stubDom({ ...STATE, automation: { ...STATE.automation, inboxNew: 9, inboxDecisions: 4 } }, { messages: [] }, new Map(), { "/inbox?": { ...INBOX, more: 3 } });
	await new Function(pageScript())();
	await dom.started();
	const panel = String(g.document.getElementById("auto").innerHTML);
	assert.doesNotMatch(panel, /inbox <b>|job\(s\)|rule\(s\)/, panel);
	const src = PAGE;
	assert.match(src, /<button type="button" id="railList" class="on" title="Inbox" aria-label="Inbox">/, "the rail and the phone's tab bar name the pane one way");
	assert.match(src, /<nav id="list" aria-label="Inbox">/);
	assert.match(src, /<span>Inbox<\/span><\/a>/);
	dom.dispose();
});

test("more new findings than the cards show is a count, with no terminal command", { timeout: 20_000 }, async () => {
	const dom = stubDom(STATE, { messages: [] }, new Map(), { "/inbox?": { ...INBOX, more: 3 } });
	await new Function(pageScript())();
	await dom.started();
	assert.match(dom.rendered(), /^\+ 3 older$/m);
	assert.doesNotMatch(dom.rendered(), /\/inbox lists/);
	dom.dispose();
});

test("a control has a title only when it says what its label does not", { timeout: 20_000 }, async () => {
	const src = PAGE;
	const html = src.slice(src.indexOf('<nav id="rail"'), src.indexOf('<div id="menu"'));
	const tag = (id: string) => new RegExp(`<[a-z]+ [^>]*id="${id}"[^>]*>`).exec(html)?.[0] ?? `#${id} missing`;
	for (const id of ["watchFor", "newConv", "model", "expand", "reload", "find", "share", "adddev", "theme", "notifyMe"]) {
		assert.doesNotMatch(tag(id), /\btitle=/, `${id} repeats its label in a title`);
	}
	for (const id of ["railList", "project", "thinking", "cost", "save", "more", "undo", "compact", "resume"]) assert.match(tag(id), /\btitle="[^"]+"/, `${id} keeps its title`);
	assert.match(tag("drawer"), /\btitle="Loops"/);
	for (const [id, label] of [["find", "Search this conversation"], ["adddev", "Add a device"], ["model", "Model"]]) assert.match(tag(id), new RegExp(`aria-label="${label}"`), `${id} keeps its name for a screen reader`);
	// An aria-label replaces the text as the accessible name, and the text is what says the theme.
	assert.doesNotMatch(tag("theme"), /aria-label=/, "theme: <x> is its own name, so the state is read out");
	assert.equal(tag("clear"), "#clear missing", "Only one button starts a conversation");
	const dom = await startPage(STATE, {});
	const doc = (globalThis as any).document;
	assert.equal(doc.getElementById("theme")._text, "Theme: system", "the theme in words, not a glyph");
	doc.getElementById("theme").onclick();
	assert.equal(doc.getElementById("theme")._text, "Theme: light");
	doc.getElementById("expand").onclick();
	assert.equal(doc.getElementById("theme").title, undefined, "no title written when the theme changes");
	assert.equal(doc.getElementById("expand").title, undefined, "nor when the steps open");
	dom.dispose();
});

test("the Loops pane shows Goal only while a goal is set, and has no This conversation section", { timeout: 20_000 }, async () => {
	const src = PAGE;
	assert.doesNotMatch(src, /<summary>This conversation<\/summary>/, "the conversation is on screen; the model is in the header");
	let dom = await startPage(STATE, {});
	const doc = () => (globalThis as any).document;
	assert.equal(doc().getElementById("goalBox").hidden, true, "no goal: no section that says none");
	assert.equal(doc().getElementById("goalbar").hidden, true, "and no bar above the composer");
	dom.dispose();
	dom = await startPage({ ...STATE, goal: { condition: "tests pass", status: "pursuing", iterations: 2, maxContinuations: 8, lastReason: "3 tests still fail" } }, {});
	assert.equal(doc().getElementById("goalBox").hidden, false);
	assert.deepEqual(doc().getElementById("goal").children.map((c: any) => c._text), ["tests pass", "pursuing (2/8)", "evaluator: 3 tests still fail"]);
	dom.dispose();
});

test("an active goal says its state above the composer, where it is answered", { timeout: 20_000 }, async () => {
	const doc = () => (globalThis as any).document;
	const barText = () => {
		const bar = doc().getElementById("goalbar");
		return bar.children.map((c: any) => c._text).join("");
	};
	let dom = await startPage({ ...STATE, goal: { condition: "tests pass", status: "pursuing", iterations: 2, maxContinuations: 8, lastReason: "3 tests still fail" } }, {});
	assert.equal(doc().getElementById("goalbar").hidden, false);
	assert.equal(barText(), "Goal: tests pass — pursuing (2/8) — 3 tests still fail");
	dom.dispose();
	dom = await startPage({ ...STATE, goal: { condition: "tests pass", status: "waiting", iterations: 2, lastReason: "which branch should I use?" } }, {});
	assert.equal(barText(), "Goal: tests pass — waits on you — which branch should I use? Answer here and the goal goes on.", "a question keeps its own mark");
	dom.dispose();
	dom = await startPage({ ...STATE, goal: { condition: "tests pass", status: "waiting", iterations: 0, lastReason: "the deploy target is yours to pick" } }, {});
	assert.equal(barText(), "Goal: tests pass — waits on you — the deploy target is yours to pick. Answer here and the goal goes on.", "a reason without a mark gets a stop");
	dom.dispose();
	dom = await startPage({ ...STATE, goal: { condition: "tests pass", status: "paused", iterations: 3, lastReason: "evaluator failed" } }, {});
	assert.equal(barText(), "Goal: tests pass — paused — evaluator failed — /goal resume to continue");
	dom.dispose();
	dom = await startPage({ ...STATE, goal: { condition: "tests pass", status: "budget_limited", iterations: 8, lastReason: "the auth suite still fails on the redirect case" } }, {});
	assert.equal(barText(), "Goal: tests pass — budget limited — the auth suite still fails on the redirect case — /goal resume to continue", "the state's own reason is the evaluator's work-reason: the way back is the bar's to say");
	dom.dispose();
	dom = await startPage({ ...STATE, goal: { condition: "tests pass", status: "budget_limited", iterations: 8, lastReason: "goal continuation limit reached (8); resume with /goal resume" } }, {});
	assert.equal(barText(), "Goal: tests pass — budget limited — goal continuation limit reached (8); resume with /goal resume", "the reason already says how to resume");
	dom.dispose();
	dom = await startPage({ ...STATE, goal: { condition: "tests pass", status: "achieved", iterations: 2 } }, {});
	assert.equal(doc().getElementById("goalbar").hidden, true, "achieved is said in the conversation, not held on screen");
	assert.equal(doc().getElementById("goalBox").hidden, false, "but the rail keeps the detail");
	dom.dispose();
});

test("the Newer pill anchors above the whole composer cluster, so the lines there are never under it", () => {
	const src = PAGE;
	const wrap = src.slice(src.indexOf('<div id="composerWrap">'), src.indexOf('<form id="composer">'));
	assert.ok(wrap.includes('id="newer"'), "the pill is a child of the cluster it floats above");
	assert.ok(wrap.includes('id="queued"') && wrap.includes('id="held"') && wrap.includes('id="goalbar"'), "the cluster is every line above the composer");
	assert.match(src, /#composerWrap\{position:relative\}/, "and the wrapper is its positioning context");
	assert.match(src, /\.held\{[^}]*overflow-wrap:anywhere/, "a long unbroken word in a status line wraps instead of widening the page");
});

test("a finding another page already handled says so; a failed post keeps the buttons", { timeout: 20_000 }, async () => {
	const taken = await inboxPage({ "/inbox/claim": { __status: 409, __body: { error: "already claimed", status: "claimed" } } });
	await taken.click(taken.cards()[0], "Yes, do it");
	assert.ok(taken.cards().some((c: any) => taken.texts(c).includes("Already claimed.")), "not 'elsewhere': the claim that won may be this very conversation's");
	taken.dom.dispose();
	const down = await inboxPage({ "/inbox/claim": { __status: 503, __body: { error: "pi-loops is restarting" } } });
	await down.click(down.cards()[0], "Yes, do it");
	const card = down.cards().filter((c: any) => c.dataset.inb === DECISION_CARD.id).at(-1);
	assert.ok(down.texts(card).includes("Not sent: pi-loops is restarting. Try again."));
	assert.equal(down.button(card, "Yes, do it").disabled, false, "and Yes can be pressed again");
	(globalThis as any).document.getElementById("project").onchange(); await settled();
	assert.ok(down.texts(down.cards().filter((c: any) => c.dataset.inb === DECISION_CARD.id).at(-1)).includes("Not sent: pi-loops is restarting. Try again."));
	down.dom.dispose();
});

test("Open the run opens the run's lines read-only, as text", { timeout: 20_000 }, async () => {
	const { dom, cards, click } = await inboxPage({ "/inbox/run": { id: DECISION_CARD.id, runId: "run-1", lines: [{ kind: "assistant", text: "found <script>x</script> in the log" }] } });
	await click(cards()[0], "Open the run");
	assert.ok(dom.calls.some((c) => c.url === `/inbox/run?id=${DECISION_CARD.id}`));
	const detail = (globalThis as any).document.getElementById("detail");
	assert.equal(detail.open, true);
	const body = (globalThis as any).document.getElementById("detailBody");
	assert.deepEqual(body.children.map((c: any) => c._text), ["assistant: found <script>x</script> in the log"]);
	assert.ok(!dom.calls.some((c) => c.body !== undefined && c.url.includes("/inbox/run")), "nothing is posted");
	const close = (globalThis as any).document.getElementById("detailClose");
	assert.equal(typeof close.onclick, "function", "the dialog's close button is wired: it sits in no form that would close it");
	close.onclick();
	assert.equal(detail.open, false, "and closes the dialog");
	dom.dispose();
});

test("inbox card buttons, reasons and the comment box are at least 32 px tall (40 on a touch screen), and the card wraps rather than scroll sideways", () => {
	const src = PAGE;
	assert.match(src, /\.icard button\{min-height:32px/);
	assert.match(src, /\.icard input\{width:100%;box-sizing:border-box;min-width:0;min-height:32px/);
	assert.match(src, /@media \(pointer:coarse\)\{button,select,\.icard button,\.icard input\{min-height:40px\}\}/);
	assert.match(src, /\.icard\{[^}]*overflow-wrap:anywhere/);
	assert.match(src, /\.icard \.acts,\.icard \.why>\.opts,\.icard \.why>\.choices\{display:flex;flex-wrap:wrap/);
	assert.match(src, /\.icard \.why\[hidden\]\{display:none\}/);
	assert.match(src, /\.icard \.why>\.cmt>span\{color:var\(--dim\);font-size:var\(--fs-xs\)\}/);
	assert.doesNotMatch(src, /\.icard \.why>\.cmt\{[^}]*font-size:/);
	assert.match(src, /\.icard \.why button\[aria-pressed=true\]/);
	const phone = src.slice(src.indexOf("@media (max-width:900px){"), src.indexOf("@media (max-width:760px){"));
	assert.match(phone, /\.icard input\{font-size:var\(--fs-lg\)\}/);
	assert.doesNotMatch(src, /\.why>\.typed/);
});

test("a yes's card follows the server: the line of its answer's state, as it moves; the counts are asked for again at once", { timeout: 20_000 }, async () => {
	const { dom, cards, texts, click, answers } = await inboxPage({ "/inbox/claim": { ok: true, id: DECISION_CARD.id, said: "Y1", line: "Running in the background, in the run that reported it." } });
	const before = dom.calls.length;
	// The server now lists it as handled, with the line of its answer's state.
	answers["/inbox?"] = { ...INBOX, cards: [NEWS_CARD], handled: [{ ...DECISION_CARD, status: "claimed", line: "Waiting to run", cancel: true }] };
	await click(cards()[0], "Yes, do it");
	await settled();
	const after = dom.calls.slice(before).map((c) => c.url);
	assert.ok(after.some((u) => u.startsWith("/conversations?")), `the list's counts are asked for again with the cards; got ${after.join(", ")}`);
	assert.ok(after.some((u) => u.endsWith("/state")), "and the panel's");
	// The card on the screen now: the newest one drawn for it (a redraw makes new elements).
	const card = () => cards().filter((c: any) => c.dataset.inb === DECISION_CARD.id).at(-1);
	assert.ok(texts(card()).includes("Waiting to run"), "the server's line, not the answer's");
	answers["/inbox?"] = { ...INBOX, cards: [NEWS_CARD], handled: [{ ...DECISION_CARD, status: "claimed", line: "Done · Closed #412." }] };
	await (globalThis as any).document.getElementById("project").onchange();
	await settled();
	assert.ok(texts(card()).includes("Done · Closed #412."));
	dom.dispose();
});
test("a handled card keeps its Open the run: reading the transcript is not an answer", { timeout: 20_000 }, async () => {
	// The card is exactly where the person looks for what became of it; its run is still there.
	const done = { ...DECISION_CARD, status: "claimed", line: "Done · Closed #412." };
	const { dom, cards, texts, button, click } = await inboxPage({
		"/inbox?": { ...INBOX, cards: [NEWS_CARD], handled: [done] },
		"/inbox/run": { id: DECISION_CARD.id, runId: "run-1", lines: [{ kind: "assistant", text: "the diff closes it" }] },
	});
	const card = () => cards().filter((c: any) => c.dataset.inb === DECISION_CARD.id).at(-1);
	assert.ok(texts(card()).includes("Done · Closed #412."));
	for (const label of ["Yes, do it", "No…"]) assert.equal(button(card(), label), undefined, `a handled card has no ${label}`);
	assert.ok(button(card(), "Open the run"), "but its transcript still opens");
	await click(card(), "Open the run");
	assert.ok(dom.calls.some((c) => c.url === `/inbox/run?id=${DECISION_CARD.id}`));
	const body = (globalThis as any).document.getElementById("detailBody");
	assert.deepEqual(body.children.map((c: any) => c._text), ["assistant: the diff closes it"]);
	const noTranscript = { ...NEWS_CARD, id: "inb-" + "e".repeat(32), status: "dismissed", line: "Dismissed" };
	const other = await inboxPage({ "/inbox?": { ...INBOX, cards: [], handled: [noTranscript] } });
	assert.equal(other.button(other.cards().filter((c: any) => c.dataset.inb === noTranscript.id).at(-1), "Open the run"), undefined, "no transcript, no Open the run");
	other.dom.dispose();
	dom.dispose();
});

test("a disabled card button looks disabled, and a disabled button does not change on hover", () => {
	const src = PAGE;
	assert.match(src, /\.icard button:disabled\{[^}]*opacity:\.45[^}]*cursor:default/);
	assert.doesNotMatch(src, /\.icard button:disabled:hover\{background:transparent/, "a transparent hover outranks button.primary: a disabled Yes would lose its amber");
	assert.match(src, /\.icard button:disabled:not\(\.primary\):hover\{background:transparent;color:var\(--btn-ink\)\}/, "an ordinary one keeps its resting look");
	assert.match(src, /\.icard button\.primary:disabled:hover\{background:var\(--brand\);color:var\(--brand-ink\);filter:none\}/, "and the amber one keeps its amber");
});

test("Cancel on a yes that waits posts the finding's id; the same card is open again with its buttons; one too late says why", { timeout: 20_000 }, async () => {
	const waiting = { ...DECISION_CARD, status: "claimed", line: "Waiting to run", cancel: true };
	const { dom, cards, texts, button, click, answers } = await inboxPage({
		"/inbox?": { ...INBOX, cards: [NEWS_CARD], handled: [waiting] },
		"/inbox/cancel": { ok: true, id: DECISION_CARD.id, line: "Cancelled. The question is open again" },
		"/inbox/dismiss": { __status: 503, __body: { error: "pi-loops is restarting" } },
	});
	const card = () => cards().filter((c: any) => c.dataset.inb === DECISION_CARD.id).at(-1);
	assert.ok(texts(card()).includes("Waiting to run"));
	for (const label of ["Yes, do it", "No\u2026"]) assert.equal(button(card(), label), undefined, `a handled card has no ${label}`);
	// The server now lists the same finding as new again.
	answers["/inbox?"] = { ...INBOX, cards: [{ ...DECISION_CARD, status: "new" }, NEWS_CARD], handled: [] };
	await click(card(), "Cancel");
	await settled();
	assert.deepEqual(dom.calls.find((c) => c.url === "/inbox/cancel")?.body, { id: DECISION_CARD.id });
	assert.ok(texts(card()).includes("Cancelled. The question is open again"), texts(card()).filter(Boolean).join(" | "));
	const withdraw = (el: any): boolean => (el.tag === "button" && el.dataset?.act === "withdraw") || el.children.some((c: any) => c && typeof c === "object" && withdraw(c));
	assert.equal(withdraw(card()), false, "nothing to cancel twice");
	for (const label of ["Yes, do it", "No\u2026"]) assert.ok(button(card(), label), `the card open again has ${label}`);
	const receipt = () => card().children.find((e: { className: string }) => e.className === "cstat");
	const redraw = async () => {
		await (globalThis as any).document.getElementById("project").onchange();
		await settled();
	};
	assert.equal(receipt().hidden, false, "the cancellation is shown while the form is closed");
	await click(card(), "No…");
	assert.equal(receipt().hidden, true, "the stale message is hidden in the new form");
	await redraw();
	assert.equal(receipt().hidden, true, "the message remains hidden on redraw");
	await click(card(), "Cancel");
	assert.equal(receipt().hidden, false, "the previous receipt returns after the form closes");
	await click(card(), "No…");
	await click(card(), "Submit");
	assert.match(receipt()._text, /Not sent: pi-loops is restarting/);
	assert.equal(receipt().hidden, false, "a fresh error is visible while the form is open");
	assert.equal(whyOf(card()).hidden, false);
	dom.dispose();
	const late = await inboxPage({ "/inbox?": { ...INBOX, cards: [NEWS_CARD], handled: [waiting] }, "/inbox/cancel": { __status: 409, __body: { error: "it has already started: stop it instead" } } });
	const lateCard = () => late.cards().filter((c: any) => c.dataset.inb === DECISION_CARD.id).at(-1);
	await late.click(lateCard(), "Cancel");
	await settled();
	assert.ok(late.texts(lateCard()).includes("It has already started: stop it instead."), late.texts(lateCard()).filter(Boolean).join(" | "));
	late.dom.dispose();
});
test("an open form keeps its reason, comment and selection across redraws; focus follows the card's answer",  { timeout: 20_000 }, async () => {
	const { dom, cards, click, button, answers } = await inboxPage({ "/inbox/claim": { ok: true, id: NEWS_CARD.id, delivery: "page", conversation: "01a0", line: "Running in its conversation." } });
	const g = globalThis as any;
	const decision = () => latest(cards(), DECISION_CARD.id);
	const why = (card: any) => whyOf(card);
	const field = (card: any) => fieldOf(why(card));
	await click(decision(), "No…");
	let reason = walk(why(decision())).find((e: any) => e.dataset?.reason === "Not needed");
	await clickOn(dom, decision(), reason);
	const original = field(decision());
	original.value = "the release is Friday"; original._on.input?.(); original.focus(); original.selectionStart = 4; original.selectionEnd = 11;
	const kept = (how: string, act: string, focus = true) => {
		const card = decision();
		assert.notEqual(field(card), original, `${how}: the card was drawn again`);
		assert.equal(why(card).hidden, false, `${how}: the form is still open`);
		assert.equal(walk(why(card)).find((e: any) => e.dataset?.reason === "Not needed")._attrs["aria-pressed"], "true", `${how}: reason stays selected`);
		assert.equal(field(card).value, "the release is Friday", `${how}: with what was typed`);
		if (act === "comment") assert.deepEqual([field(card).selectionStart, field(card).selectionEnd], [4, 11], `${how}: and the selection`);
		if (focus) {
			const current = act === "comment" ? field(card) : button(card, act);
			assert.equal(g.document.activeElement, current, `${how}: and the focus`);
			assert.deepEqual(current._focusedWith, { preventScroll: true }, `${how}: focus does not move the reading position`);
		}
	};
	await g.document.getElementById("project").onchange(); await settled(); kept("the poll", "comment");
	button(decision(), "Submit").focus();
	await g.document.getElementById("project").onchange(); await settled(); kept("Submit", "Submit");
	answers["/inbox?"] = { ...INBOX, cards: [DECISION_CARD], handled: [] };
	await click(cards().filter((c: any) => c.dataset.inb === NEWS_CARD.id).at(-1), "Ask pi to investigate");
	kept("a button", "Submit", false);
	assert.equal(g.document.activeElement.className, "cstat", "the answer's line takes the focus");
	await click(decision(), "Cancel");
	assert.equal(why(decision()).hidden, true);
	await g.document.getElementById("project").onchange(); await settled();
	assert.equal(why(decision()).hidden, true, "a closed form stays closed across a redraw");
	await click(decision(), "No…");
	assert.equal(field(decision()).value, "the release is Friday");
	assert.equal(walk(why(decision())).find((e: any) => e.dataset?.reason === "Not needed")._attrs["aria-pressed"], "true");
	dom.dispose();
});


const AWAY_AS_OF = new Date().toISOString();
const AWAY = { cwd: "/work/api", since: new Date(Date.parse(AWAY_AS_OF) - 9 * 3_600_000).toISOString(), asOf: AWAY_AS_OF, runs: 41, failedRuns: 3, findings: 3, decisions: 1, fromThisConversation: 1, costUsd: 0.41 };
const allText = (el: any): string => [el._text, ...(el.children ?? []).map((c: any) => (c && typeof c === "object" ? allText(c) : ""))].join("");
const slotLines = (id: string) => allOf((globalThis as any).document.getElementById(id)).filter((e: any) => e.className === "seenline");
const lineAt = (seconds: number) => new Date(Date.parse(AWAY_AS_OF) + seconds * 1000).toISOString();

test("[new line] a card filed after the cursor and not after the answer's asOf is new; with no cursor the last day is; the line sits above the new cards at the top of each group, the newest first, and never in Handled", { timeout: 20_000 }, async () => {
	const oldDecision = { ...DECISION_CARD, createdAt: AWAY.since };
	const newDecision = { ...DECISION_CARD, id: "inb-" + "c".repeat(32), createdAt: lineAt(-1) };
	const oldNews = { ...NEWS_CARD, createdAt: AWAY.since };
	const newNews = { ...NEWS_CARD, id: "inb-" + "d".repeat(32), createdAt: lineAt(-2) };
	const future = { ...NEWS_CARD, id: "inb-" + "e".repeat(32), createdAt: lineAt(1) };
	const handled = { ...NEWS_CARD, id: "inb-" + "f".repeat(32), createdAt: lineAt(-3), status: "dismissed", line: "Dismissed" };
	const { dom } = await inboxPage({ "/inbox?": { ...INBOX, cards: [oldDecision, newDecision, oldNews, future, newNews], handled: [handled], failing: [{ id: "cron-x", label: "nightly", streak: 2 }], away: AWAY } });
	const needs = (globalThis as any).document.getElementById("needsSlot").children;
	assert.deepEqual(needs.map((e: any) => e.className), ["grp", "seenline", "icard decision", "icard decision"]);
	assert.deepEqual([needs[2].dataset.inb, needs[3].dataset.inb], [newDecision.id, oldDecision.id], "the newest first");
	assert.deepEqual(needs[1].children.map((e: any) => e.tag), ["h4", "span", "button", "div"]);
	assert.equal(needs[1].children[0]._text, "New since you last looked");
	assert.equal(needs[1].children[1]._attrs["aria-hidden"], "true");
	assert.deepEqual(needs[1].children.map((e: any) => e._text).filter(Boolean), ["New since you last looked", "Mark project seen"]);
	const cardsSlot = (globalThis as any).document.getElementById("cardsSlot").children;
	const newsLine = cardsSlot.find((e: any) => e.className === "seenline");
	assert.equal(cardsSlot[cardsSlot.indexOf(newsLine) + 1].dataset.inb, newNews.id);
	assert.equal(cardsSlot[cardsSlot.indexOf(newsLine) + 2].dataset.inb, oldNews.id, "the old ones follow the new ones");
	assert.equal(allOf(newsLine).filter((e: any) => e.tag === "button").length, 0);
	assert.equal(slotLines("cardsSlot").length, 1, "Handled has no line");
	assert.doesNotMatch(allText(newsLine), /\d/);
	dom.dispose();
	const older = { ...NEWS_CARD, id: "inb-" + "9".repeat(32), createdAt: lineAt(-25 * 3600) };
	const recent = { ...NEWS_CARD, id: "inb-" + "8".repeat(32), createdAt: lineAt(-23 * 3600) };
	const olders = [1, 2, 3, 4, 5].map((n) => ({ ...older, id: "inb-" + String(n).repeat(32), createdAt: lineAt(-(25 + n) * 3600) }));
	const { dom: noCursor } = await inboxPage({ "/inbox?": { ...INBOX, cards: [...olders, older, recent], away: { ...AWAY, since: null } } });
	assert.equal((globalThis as any).document.getElementById("cardsSlot").children.at(-1)._text, "Show 2 older", "past a day, cards are seen before and fold");
	const firstWindowLine = slotLines("cardsSlot")[0];
	assert.equal((globalThis as any).document.getElementById("cardsSlot").children[(globalThis as any).document.getElementById("cardsSlot").children.indexOf(firstWindowLine) + 1].dataset.inb, recent.id, "the last day includes 23 hours and excludes 25 hours");
	noCursor.dispose();
	const { dom: allNew } = await inboxPage({ "/inbox?": { ...INBOX, cards: [{ ...NEWS_CARD, createdAt: lineAt(-1) }], away: AWAY } });
	const allNewKids = (globalThis as any).document.getElementById("cardsSlot").children;
	assert.equal(allNewKids[1].className, "seenline", "all-new line follows the heading");
	allNew.dispose();
	const { dom: allOld } = await inboxPage({ "/inbox?": { ...INBOX, cards: [{ ...NEWS_CARD, createdAt: AWAY.since }], away: AWAY } });
	assert.equal(slotLines("cardsSlot").length, 0, "all-old cards have no line"); allOld.dispose();
	const { dom: noAway } = await inboxPage({ "/inbox?": { ...INBOX, cards: [{ ...NEWS_CARD, createdAt: lineAt(-1) }], away: null } });
	assert.equal(slotLines("cardsSlot").length, 0); noAway.dispose();
});

test("[new line] the conversation row waits for inbox attention", { timeout: 20_000 }, async () => {
	let resolveInbox: (value: unknown) => void = () => {};
	const pendingInbox = new Promise((resolve) => { resolveInbox = resolve; });
	const dom = await startPage(STATE, { "/conversations": listAnswer(ROWS), "/inbox?": pendingInbox });
	const row = () => rowsOf().find((r) => r.dataset.conv === SESSION_UNDER_TEST);
	await until(() => row(), "the conversation row while Inbox is pending");
	assert.equal(row()?._scrolledTo, undefined, "the open row has not scrolled before Inbox settles");

	const oldDecision = { ...DECISION_CARD, createdAt: AWAY.since };
	const recentNews = { ...NEWS_CARD, createdAt: lineAt(-1) };
	resolveInbox({ ...INBOX, cards: [oldDecision, recentNews], away: AWAY });
	await until(() => slotLines("cardsSlot").length === 1, "the recent news line");
	const needsSlot = (globalThis as any).document.getElementById("needsSlot");
	assert.match(allText(needsSlot), /Needs you/);
	assert.ok(allOf(needsSlot).some((e: any) => e.dataset?.inb === oldDecision.id), "the old pending decision is drawn");
	assert.equal(row()?._scrolledTo, undefined, "Inbox attention keeps the open row from scrolling");
	assert.equal(slotLines("cardsSlot")[0]._scrolledTo, undefined, "the new line is not programmatically scrolled");
	dom.dispose();

	const newsOnly = await startPage(STATE, { "/conversations": listAnswer(ROWS), "/inbox?": { ...INBOX, cards: [recentNews], away: AWAY } });
	await settled();
	assert.equal(slotLines("cardsSlot").length, 1);
	assert.equal(row()?._scrolledTo, undefined, "a new finding alone keeps the Inbox at the top");
	newsOnly.dispose();

	const withoutAttention = await startPage(STATE, { "/conversations": listAnswer(ROWS), "/inbox?": { ...INBOX, cards: [recentNews], away: null } });
	await until(() => row()?._scrolledTo !== undefined, "the open row when there is no Inbox attention");
	assert.deepEqual(row()?._scrolledTo, { block: "nearest" }, "with no attention, the open row is shown");
	withoutAttention.dispose();
});

test("[new line] a listed reply filed since the cursor makes its thread new, and brings its thread up: the line goes above the new threads at the top", { timeout: 20_000 }, async () => {
	const root = { ...DECISION_CARD, createdAt: AWAY.since };
	const reply = { ...NEWS_CARD, id: "inb-" + "1".repeat(32), re: root.id, createdAt: lineAt(-1) };
	let page = await inboxPage({ "/inbox?": { ...INBOX, cards: [root, reply], away: AWAY } });
	let children = (globalThis as any).document.getElementById("needsSlot").children;
	assert.equal(children[1].className, "seenline", "line precedes the root thread"); page.dom.dispose();
	const oldB = { ...root, id: "inb-" + "2".repeat(32), createdAt: lineAt(-10 * 3600) };
	const newC = { ...root, id: "inb-" + "3".repeat(32), createdAt: lineAt(-2) };
	page = await inboxPage({ "/inbox?": { ...INBOX, cards: [root, reply, oldB, newC], away: AWAY } });
	children = (globalThis as any).document.getElementById("needsSlot").children;
	assert.equal(children.filter((e: any) => e.className === "seenline").length, 1);
	assert.deepEqual(children.filter((e: any) => e.dataset?.inb).map((e: any) => e.dataset.inb), [root.id, reply.id, newC.id, oldB.id], "a new reply brings its thread up, and stays under its root");
	assert.equal(children[children.findIndex((e: any) => e.className === "seenline") + 1].dataset.inb, root.id);
	page.dom.dispose();
	page = await inboxPage({ "/inbox?": { ...INBOX, cards: [root], handled: [{ ...reply, status: "claimed", line: "Done" }], away: AWAY } });
	assert.equal(slotLines("needsSlot").filter((e: any) => e.children.some((c: any) => c.tag === "h4")).length, 0, "handled reply does not count: no New-since line"); page.dom.dispose();
});

test("[new line] under a closed News only cards seen before fold away, the oldest, under Show N older at the end, and the line stands above the new cards at the top", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const before = new Date(Date.parse(AWAY.since) - 1000).toISOString();
	const news = Array.from({ length: 7 }, (_, i) => ({ ...NEWS_CARD, id: "inb-" + String(i + 1).repeat(32), createdAt: i < 5 ? before : lineAt(i - 8) }));
	let page = await inboxPage({ "/inbox?": { ...INBOX, cards: news, away: AWAY } });
	let children = g.document.getElementById("cardsSlot").children;
	const heading = children.findIndex((e: any) => e.tagName === "H3" && e._text === "News");
	assert.equal(children[heading + 1].className, "seenline", "the line stands right under the heading");
	assert.deepEqual(children.filter((e: any) => e.dataset?.inb).map((e: any) => e.dataset.inb), [news[6], news[5], news[4], news[3], news[2]].map((c) => c.id), "the new ones first, then the newest of those seen before");
	assert.equal(children.at(-1)._text, "Show 2 older");
	children.at(-1).focus();
	children.at(-1).onclick();
	await settled();
	children = g.document.getElementById("cardsSlot").children;
	assert.equal(children.filter((e: any) => e.dataset?.inb).length, 7);
	const firstRevealed = () => g.document.getElementById("cardsSlot").children.find((e: { dataset?: { inb?: string } }) => e.dataset?.inb === news[1].id);
	assert.equal(g.document.activeElement, firstRevealed(), "focus moves to the first revealed card");
	assert.equal(firstRevealed().tabIndex, -1, "the card is not a new Tab stop");
	await g.document.getElementById("project").onchange();
	await settled();
	assert.equal(g.document.activeElement, firstRevealed(), "the replacement card retains focus");
	children = g.document.getElementById("cardsSlot").children;
	const line = children.find((e: any) => e.className === "seenline");
	assert.equal(children[children.indexOf(line) + 1].dataset.inb, news[6].id);
	page.dom.dispose();
	const allNew = news.map((c, i) => ({ ...c, createdAt: lineAt(i - 8) }));
	page = await inboxPage({ "/inbox?": { ...INBOX, cards: allNew, away: AWAY } });
	children = g.document.getElementById("cardsSlot").children;
	assert.equal(children.filter((e: any) => /^Show \d+ older$/.test(e._text)).length, 0, "nothing new is folded");
	assert.equal(children.filter((e: any) => e.dataset?.inb).length, 7);
	assert.equal(children[children.findIndex((e: any) => e.className === "seenline") + 1].dataset.inb, allNew[6].id);
	page.dom.dispose();
});

test("[new line] Show older keeps focus across an Inbox refresh", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const oldNews = Array.from({ length: 7 }, (_, i) => ({ ...NEWS_CARD, id: "inb-" + String(i + 1).repeat(32), createdAt: lineAt(-10 * 3600 - i) }));
	const { dom, answers } = await inboxPage({ "/inbox?": { ...INBOX, cards: oldNews } });
	const slot = () => g.document.getElementById("cardsSlot");
	const picker = g.document.getElementById("project");
	const original = slot().children.at(-1);
	assert.equal(original._text, "Show 2 older");
	original.focus();

	answers["/inbox?"] = { ...INBOX, cards: oldNews };
	await picker.onchange(); await settled();
	const replacement = slot().children.at(-1);
	assert.notEqual(replacement, original, "the Inbox refresh replaced the button");
	assert.equal(g.document.activeElement, replacement, "the replacement button holds focus");
	assert.deepEqual(replacement._focusedWith, { preventScroll: true }, "restoring focus does not scroll");

	answers["/inbox?"] = { ...INBOX, cards: oldNews.slice(0, 5) };
	await picker.onchange(); await settled();
	assert.equal(slot().children.some((child: any) => child.dataset?.act === "more"), false, "five cards leave no fold button");
	const list = g.document.getElementById("lscroll");
	assert.equal(g.document.activeElement, list, "focus falls back to the Inbox list");
	assert.equal(list.tabIndex, -1, "the list can receive fallback focus without becoming a Tab stop");
	dom.dispose();
});

test("[new line] Mark project seen keeps visible News", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const oldRoots = Array.from({ length: 3 }, (_, i) => ({ ...NEWS_CARD, id: "inb-" + String(i + 1).repeat(32), createdAt: lineAt(-10 * 3600 - i) }));
	const recentRoots = Array.from({ length: 7 }, (_, i) => ({ ...NEWS_CARD, id: "inb-" + "56789ab"[i].repeat(32), createdAt: lineAt(-8 + i) }));
	const threadedRoot = { ...NEWS_CARD, id: "inb-" + "c".repeat(32), createdAt: lineAt(-12 * 3600) };
	const recentReply = { ...NEWS_CARD, id: "inb-" + "d".repeat(32), re: threadedRoot.id, createdAt: lineAt(-1) };
	const cards = [...oldRoots, threadedRoot, ...recentRoots, recentReply];
	const initial = { ...INBOX, cards, away: AWAY };
	const { dom, answers } = await inboxPage({ "/inbox?": initial, "/inbox/seen": { since: AWAY_AS_OF } });
	const slot = () => g.document.getElementById("cardsSlot");
	const picker = g.document.getElementById("project");
	const ids = () => allOf(slot()).filter((e: any) => e.dataset?.inb).map((e: any) => e.dataset.inb);
	assert.equal(ids().length, 9, "eight visible roots and the recent reply are attached");
	const visibleIds = [threadedRoot.id, recentReply.id, ...recentRoots.slice().reverse().map((c) => c.id)];
	assert.deepEqual(ids(), visibleIds);
	assert.equal(slot().children.at(-1)._text, "Show 3 older");
	const mark = allOf(slot()).find((e: any) => e.dataset?.act === "seen");
	mark.onclick(); await settled();
	assert.deepEqual(ids(), visibleIds, "all eight visible threads remain attached in order");
	assert.equal(slot().children.at(-1)._text, "Show 3 older");
	assert.equal(slotLines("cardsSlot").length, 0, "the new marker clears");

	answers["/inbox?"] = { ...initial, away: { ...AWAY, since: AWAY_AS_OF, asOf: lineAt(20) } };
	await picker.onchange(); await settled();
	assert.deepEqual(ids(), visibleIds, "the next response keeps the same cards and order");
	assert.equal(slot().children.at(-1)._text, "Show 3 older");
	assert.equal(slotLines("cardsSlot").length, 0);

	answers["/inbox?"] = { ...initial, away: null };
	await picker.onchange(); await settled();
	assert.deepEqual(ids(), visibleIds, "the opened items stay when a response omits the away summary");
	assert.equal(slot().children.at(-1)._text, "Show 3 older");

	answers["/inbox?"] = { ...INBOX, cwd: "/work/web", cards: [], away: { ...AWAY, cwd: "/work/web" } };
	picker.value = "/work/web"; await picker.onchange(); await settled();
	answers["/inbox?"] = { ...initial, away: { ...AWAY, since: AWAY_AS_OF, asOf: lineAt(20) } };
	picker.value = AWAY.cwd; await picker.onchange(); await settled();
	assert.deepEqual(ids(), visibleIds, "the project's visibility bound survives switching away and back");
	assert.equal(slot().children.at(-1)._text, "Show 3 older");

	const filed = { ...NEWS_CARD, id: "inb-" + "e".repeat(32), createdAt: lineAt(120) };
	answers["/inbox?"] = { ...INBOX, cards: [...cards, filed], away: { ...AWAY, since: AWAY_AS_OF, asOf: lineAt(121) } };
	await picker.onchange(); await settled();
	assert.equal(slotLines("cardsSlot").length, 1, "a later open finding gets a new marker");
	assert.equal(ids()[0], filed.id, "the later finding is first");
	dom.dispose();
});

test("[new line] Mark project seen posts the latest answer's asOf, says Marking… across a poll, and on success the lines go, the dot with them, and the focus stays in the list", { timeout: 20_000 }, async () => {
	let release: (value: unknown) => void = () => {};
	const pending = new Promise((resolve) => { release = resolve; });
	const { dom, answers } = await inboxPage({ "/inbox?": { ...INBOX, cards: [NEWS_CARD], away: AWAY }, "/inbox/seen": pending });
	const g = globalThis as any;
	const later = lineAt(10);
	for (const seconds of [5, 10]) { answers["/inbox?"] = { ...INBOX, cards: [NEWS_CARD], away: { ...AWAY, asOf: lineAt(seconds) } }; await g.document.getElementById("project").onchange(); await settled(); }
	let mark = allOf(g.document.getElementById("cardsSlot")).find((e: any) => e.dataset?.act === "seen");
	mark.focus(); mark.onclick();
	assert.deepEqual(dom.calls.find((c: any) => c.url === "/inbox/seen")?.body, { cwd: AWAY.cwd, at: later });
	mark = allOf(g.document.getElementById("cardsSlot")).find((e: any) => e.dataset?.act === "seen");
	assert.equal(mark._text, "Marking…"); assert.equal(mark._attrs["aria-disabled"], "true"); mark.onclick();
	assert.equal(dom.calls.filter((c: any) => c.url === "/inbox/seen").length, 1);
	answers["/inbox?"] = { ...INBOX, cards: [NEWS_CARD], away: { ...AWAY, asOf: lineAt(20) } };
	await g.document.getElementById("project").onchange(); await settled();
	// Identity, not data-act: the stub keeps a detached button as activeElement after a redraw.
	const keptFocus = g.document.activeElement === allOf(g.document.getElementById("cardsSlot")).find((e: any) => e.dataset?.act === "seen");
	release({ since: later }); await settled();
	assert.equal(slotLines("cardsSlot").length, 0);
	assert.equal(g.document.getElementById("railDot").hidden, true);
	const focusInList = g.document.activeElement === g.document.getElementById("lscroll");
	assert.equal(g.document.getElementById("lscroll").tabIndex, -1);
	assert.ok(dom.made.some((e: any) => e.dataset?.inb === NEWS_CARD.id), "cards stay"); dom.dispose();
	assert.equal(keptFocus, true, "the focused button survives a poll redraw");
	assert.equal(focusInList, true, "after success the focus stays in the list");
	const fresh = await inboxPage({ "/inbox?": { ...INBOX, cards: [NEWS_CARD], away: AWAY } });
	assert.equal(slotLines("cardsSlot")[0]._scrolledTo, undefined, "default line is in view"); fresh.dom.dispose();
});

test("[new line] a refused Mark project seen keeps the line and says why under it, once", { timeout: 20_000 }, async () => {
	const decision = { ...DECISION_CARD, createdAt: lineAt(-1) }, news = { ...NEWS_CARD, createdAt: lineAt(-2) };
	const { dom } = await inboxPage({ "/inbox?": { ...INBOX, cards: [decision, news], away: AWAY }, "/inbox/seen": { __status: 404, __body: { error: "no such project" } } });
	const g = globalThis as any, mark = allOf(g.document.getElementById("needsSlot")).find((e: any) => e.dataset?.act === "seen");
	mark.focus(); mark.onclick(); await settled();
	const lines = [...slotLines("needsSlot"), ...slotLines("cardsSlot")];
	assert.equal(lines.length, 2);
	const stats = [...allOf(g.document.getElementById("needsSlot")), ...allOf(g.document.getElementById("cardsSlot"))].filter((e: any) => e.className === "seenstat" && e._text);
	assert.equal(stats.length, 1); assert.equal(stats[0]._text, "Not marked: no such project. Try again."); assert.equal(stats[0]._attrs.role, "status");
	const action = allOf(lines[0]).find((e: any) => e.tag === "button"); assert.ok(action); assert.equal(action._attrs?.["aria-disabled"], undefined); dom.dispose();
});

test("[clear] bulk dismissal lives in Project actions, not the new-since line, and is hidden without a matching finding", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const stale = { ...NEWS_CARD, createdAt: "2020-01-01T00:00:00Z" };
	const page = await inboxPage({ "/inbox?": { ...INBOX, cards: [stale], away: AWAY } });
	const menu = g.document.getElementById("projectActions");
	assert.equal(menu.hidden, false, "a dismissible finding makes the project action available");
	assert.match(PAGE, /<details id="projectActions"[^>]* hidden><summary>Project actions<\/summary>/);
	const body = g.document.getElementById("projectActionsBody");
	assert.ok(allText(body).includes("Tool approvals stay open."), "the scope explanation is visible");
	assert.ok(allOf(body).some((e: any) => e.tag === "button" && e._text === "Dismiss open findings in this project"));
	assert.equal(slotLines("needsSlot").length, 0, "no clear-only line when no card is new");
	assert.equal(g.document.getElementById("railDot").hidden, true, "stale cards are not needs-attention");
	page.dom.dispose();

	const question = { ...DECISION_CARD, question: { tool: "bash", command: "true", reason: "approval" } };
	const approvalsOnly = await inboxPage({ "/inbox?": { ...INBOX, cards: [question], away: AWAY } });
	assert.equal(g.document.getElementById("projectActions").hidden, true, "tool approvals alone have no bulk-dismiss action");
	approvalsOnly.answers["/inbox?"] = { ...INBOX, cards: [question], more: 1, away: AWAY };
	await g.document.getElementById("project").onchange(); await settled();
	assert.equal(g.document.getElementById("projectActions").hidden, false, "unlisted findings are in scope");
	approvalsOnly.dom.dispose();

	const machine = await inboxPage({ "/inbox?": { ...INBOX, cwd: null, cards: [stale], away: undefined } });
	assert.equal(g.document.getElementById("projectActions").hidden, true, "no project means no project action");
	assert.ok(machine.dom.made.some((e: any) => e.dataset?.inb === stale.id), "the cards are still listed");
	machine.dom.dispose();
});

test("[clear] Project actions posts the selected project, keeps pending state and receipt through redraw", { timeout: 20_000 }, async () => {
	let release: (value: unknown) => void = () => {};
	const pending = new Promise((resolve) => { release = resolve; });
	const stale = { ...NEWS_CARD, createdAt: "2020-01-01T00:00:00Z" };
	const { dom, answers } = await inboxPage({ "/inbox?": { ...INBOX, cards: [stale], away: AWAY }, "/inbox/clear": pending });
	const g = globalThis as any;
	const menu = () => g.document.getElementById("projectActions");
	const body = () => g.document.getElementById("projectActionsBody");
	menu().open = true;
	const clear = () => allOf(body()).find((e: any) => e.dataset?.act === "clear");
	clear().focus(); clear().onclick();
	assert.deepEqual(dom.calls.find((c: any) => c.url === "/inbox/clear")?.body, { cwd: AWAY.cwd });
	assert.equal(clear()._text, "Clearing…"); assert.equal(clear()._attrs["aria-disabled"], "true");
	assert.equal(menu().open, true, "the disclosure stays open while the request is pending");
	clear().onclick();
	assert.equal(dom.calls.filter((c: any) => c.url === "/inbox/clear").length, 1);
	answers["/inbox?"] = { ...INBOX, cards: [], handled: [{ ...stale, status: "dismissed", line: "Dismissed" }], away: AWAY };
	release({ ok: true, dismissed: 1, left: 1, line: "Cleared 1; 1 question still waits for its answer." });
	await settled();
	const receipt = allOf(body()).filter((e: any) => e._attrs?.role === "status" && e._text);
	assert.equal(receipt.length, 1); assert.equal(receipt[0]._text, "Cleared 1; 1 question still waits for its answer.");
	assert.equal(menu().open, true, "the disclosure stays open after a poll redraw");
	assert.ok(dom.calls.filter((c: any) => c.url.startsWith("/inbox?")).length >= 2, "the list re-reads after a clear");
	dom.dispose();
});

test("[clear] refusal stays readable and separate for each project across switching", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const staleA = { ...NEWS_CARD, createdAt: "2020-01-01T00:00:00Z" };
	const staleB = { ...NEWS_CARD, id: "inb-" + "c".repeat(32), cwd: "/work/web", createdAt: "2020-01-01T00:00:00Z" };
	const a = { ...INBOX, cards: [staleA], away: AWAY };
	const b = { ...INBOX, cwd: "/work/web", cards: [staleB], away: { ...AWAY, cwd: "/work/web" } };
	const { dom, answers } = await inboxPage({ "/inbox?": a, "/inbox/clear": { __status: 404, __body: { error: "no such project" } } });
	const body = () => g.document.getElementById("projectActionsBody");
	const clear = () => allOf(body()).find((e: any) => e.dataset?.act === "clear");
	clear().onclick(); await settled();
	assert.ok(allOf(body()).some((e: any) => e._attrs?.role === "status" && e._text === "Not cleared: no such project. Try again."));
	answers["/inbox?"] = b;
	const picker = g.document.getElementById("project"); picker.value = "/work/web"; await picker.onchange(); await settled();
	assert.equal(allOf(body()).some((e: any) => e._text === "Not cleared: no such project. Try again."), false, "A's refusal is not shown in B");
	answers["/inbox?"] = a; picker.value = "/work/api"; await picker.onchange(); await settled();
	assert.ok(allOf(body()).some((e: any) => e._attrs?.role === "status" && e._text === "Not cleared: no such project. Try again."), "A's refusal returns with A");
	dom.dispose();
});

test("[new line] Mark project seen belongs to its project across held posts", { timeout: 20_000 }, async () => {
	let releaseA: (value: unknown) => void = () => {}, releaseB: (value: unknown) => void = () => {};
	const postA = new Promise((resolve) => { releaseA = resolve; });
	const postB = new Promise((resolve) => { releaseB = resolve; });
	const aAt = lineAt(1), bAt = lineAt(2);
	const projectA = { ...INBOX, cards: [NEWS_CARD], away: { ...AWAY, asOf: aAt } };
	const cardB = { ...NEWS_CARD, id: "inb-" + "a".repeat(32), headline: "website finding" };
	const projectB = { ...INBOX, cwd: "/work/web", cards: [cardB], away: { ...AWAY, cwd: "/work/web", asOf: bAt } };
	const { dom, answers } = await inboxPage({ "/inbox?": projectA, "/inbox/seen": postA });
	const g = globalThis as any, picker = g.document.getElementById("project");
	const mark = (slot: string) => allOf(g.document.getElementById(slot)).find((e: any) => e.dataset?.act === "seen");
	mark("cardsSlot").onclick(); await settled();
	mark("cardsSlot").onclick();
	assert.equal(dom.calls.filter((c: any) => c.url === "/inbox/seen").length, 1, "A's duplicate press sends once");
	answers["/inbox?"] = projectB; answers["/inbox/seen"] = postB;
	picker.value = "/work/web"; await picker.onchange(); await settled();
	assert.equal(mark("cardsSlot")._text, "Mark project seen", "B has its own idle control");
	mark("cardsSlot").onclick(); await settled();
	const bMark = mark("cardsSlot");
	const posts = dom.calls.filter((c: any) => c.url === "/inbox/seen");
	assert.deepEqual(posts.map((c: any) => c.body), [{ cwd: "/work/api", at: aAt }, { cwd: "/work/web", at: bAt }]);
	releaseA({ __status: 503, __body: { error: "project A refused" } }); await settled();
	assert.equal(mark("cardsSlot")._text, "Marking…", "A's late refusal leaves B pending");
	assert.equal(mark("cardsSlot") === bMark, true, "A's off-screen reply does not redraw B");
	assert.equal(allOf(g.document.getElementById("cardsSlot")).some((e: any) => e.className === "seenstat" && e._text), false, "A's error stays off B");
	releaseB({ since: bAt }); await settled();
	assert.equal(slotLines("cardsSlot").length, 0, "B success clears its local new line");
	assert.equal(allOf(g.document.getElementById("cardsSlot")).some((e: any) => e.dataset?.inb === cardB.id), true, "B's finding stays open");
	answers["/inbox?"] = projectA; picker.value = "/work/api"; await picker.onchange(); await settled();
	assert.equal(slotLines("cardsSlot").length, 1, "returning to A shows its new line");
	assert.equal(allOf(g.document.getElementById("cardsSlot")).some((e: any) => e.className === "seenstat" && e._text === "Not marked: project A refused. Try again."), true, "A's refusal appears under A's line");
	dom.dispose();
});

test("the rail's and the tab bar's Inbox carry a dot, not a count, while Needs you has a card or a New since you last looked line shows, and say so to a screen reader", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const shown = () => [g.document.getElementById("railDot").hidden, g.document.getElementById("tabDot").hidden, g.document.getElementById("railList")._attrs?.["aria-label"], g.document.getElementById("tabInbox")._attrs?.["aria-label"]];
	const needs = [false, false, "Inbox, needs attention", "Inbox, needs attention"];
	const news = [false, false, "Inbox, something new", "Inbox, something new"];
	const off = [true, true, "Inbox", "Inbox"];
	let page = await inboxPage(); assert.deepEqual(shown(), needs, "a pending decision needs attention"); page.dom.dispose();
	page = await inboxPage({ "/inbox?": { ...INBOX, cards: [NEWS_CARD], away: null } }); assert.deepEqual(shown(), off, "News without a new line has no dot"); page.dom.dispose();
	page = await inboxPage({ "/inbox?": { ...INBOX, cards: [], failing: [{ id: "cron-a", label: "nightly", streak: 5 }] } }); assert.deepEqual(shown(), off, "failures do not mark the Inbox"); page.dom.dispose();
	const oldDecision = { ...DECISION_CARD, createdAt: AWAY.since };
	const freshNews = { ...NEWS_CARD, createdAt: lineAt(-1) };
	page = await inboxPage({ "/inbox?": { ...INBOX, cards: [freshNews], away: AWAY } }); assert.deepEqual(shown(), news, "only new News is something new"); page.dom.dispose();
	page = await inboxPage({ "/inbox?": { ...INBOX, cards: [oldDecision, freshNews], away: AWAY }, "/inbox/seen": { ok: true } }); assert.deepEqual(shown(), needs);
	const mark = allOf(g.document.getElementById("cardsSlot")).find((e: any) => e.dataset?.act === "seen"); assert.ok(slotLines("cardsSlot").length); mark.focus(); mark.onclick(); await settled();
	assert.equal(slotLines("cardsSlot").length, 0, "Mark project seen removes the new News line");
	assert.deepEqual(shown(), needs, "the open decision keeps the dot and needs-attention name"); page.dom.dispose();
	const html = PAGE, rail = /<button type="button" id="railList"[^>]*>([\s\S]*?)<\/button>/.exec(html)?.[1] ?? "";
	assert.match(rail, /<path d="M3 13h5l2 3h4l2-3h5"\/><path d="M5 5h14l2 8v6H3v-6z"\/>/);
	assert.match(rail, /<span class="nd" id="railDot" hidden aria-hidden="true"><\/span>$/);
	assert.match(html, /<a href="#inbox" id="tabInbox">[^]*?<span class="nd" id="tabDot" hidden aria-hidden="true"><\/span><span>Inbox<\/span><\/a>/);
	assert.match(html, /\.nd\{[^}]*width:8px;height:8px;border-radius:50%;background:var\(--brand\)/); assert.match(html, /\.nd\[hidden\]\{display:none\}/);
});

test("[other-project attention] a raw outside count needs a selectable foreign finding", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const withoutFindings = listAnswer([]);
	const withFindings = listAnswer([], { projects: OTHER_PROJECTS });
	const inbox = { ...INBOX, cards: [NEWS_CARD], elsewhere: 3 };
	const { dom, answers } = await inboxPage({
		"/conversations": withoutFindings,
		"/inbox?": inbox,
	});
	const doc = g.document;
	const picker = doc.getElementById("project");
	const slot = doc.getElementById("cardsSlot");
	const shown = () => [doc.getElementById("railDot").hidden, doc.getElementById("tabDot").hidden, doc.getElementById("railList")._attrs?.["aria-label"], doc.getElementById("tabInbox")._attrs?.["aria-label"]];
	const quiet = [true, true, "Inbox", "Inbox"];
	const foreign = [false, false, "Inbox, new in other projects", "Inbox, new in other projects"];
	let finishRefresh = () => {};
	try {
		assert.deepEqual(shown(), quiet, "a selectable project without findings does not create attention");
		const card = slot.children.find((child: any) => child.dataset.inb === NEWS_CARD.id);
		assert.ok(card);
		card.focus();
		answers["/inbox?"] = new Promise<void>((resolve) => { finishRefresh = resolve; });
		answers["/conversations"] = withFindings;
		picker.onchange();
		await until(() => picker.children[1]?._text === "web · Open findings", "the marker appears before the Inbox response");
		assert.deepEqual(shown(), foreign);
		assert.equal(slot.children[0]._text, "New in other projects");
		answers["/conversations"] = withoutFindings;
		picker.onchange();
		await until(() => picker.children[1]?._text === "web", "the marker leaves before the Inbox response");
		assert.deepEqual(shown(), quiet);
		assert.equal(slot.children[0]._text, "News", "the cross-project note is gone");
		assert.ok(slot.children.includes(card), "the list update keeps the same card");
		assert.equal(doc.activeElement, card);
	} finally {
		answers["/inbox?"] = inbox;
		finishRefresh();
		await settled();
		dom.dispose();
	}
});

test("[other-project attention] the shared Inbox dot follows local priority and the cue leads News", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const shown = () => [g.document.getElementById("railDot").hidden, g.document.getElementById("tabDot").hidden, g.document.getElementById("railList")._attrs?.["aria-label"], g.document.getElementById("tabInbox")._attrs?.["aria-label"]];
	const needs = [false, false, "Inbox, needs attention", "Inbox, needs attention"];
	const news = [false, false, "Inbox, something new", "Inbox, something new"];
	const off = [true, true, "Inbox", "Inbox"];
	let page = await inboxPage({
		"/inbox?": { ...INBOX, cards: [], elsewhere: 2 },
		"/conversations": listAnswer(ROWS, { projects: OTHER_PROJECTS }),
	});
	assert.deepEqual(shown(), [false, false, "Inbox, new in other projects", "Inbox, new in other projects"], "the shared dot says where the open findings are");
	assert.deepEqual(g.document.getElementById("cardsSlot").children.map((e: any) => e._text), ["New in other projects"], "the cue appears without local cards");
	page.dom.dispose();
	page = await inboxPage({
		"/inbox?": { ...INBOX, cards: [DECISION_CARD, NEWS_CARD], elsewhere: 2 },
		"/conversations": listAnswer(ROWS, { projects: OTHER_PROJECTS }),
	});
	assert.deepEqual(shown(), needs, "a local decision keeps priority over other-project findings");
	assert.equal(g.document.getElementById("needsSlot").children[0]._text, "Needs you", "the pending decision heading has no clear-only line");
	const decisionCards = g.document.getElementById("cardsSlot").children;
	assert.deepEqual(decisionCards.map((e: any) => e._text || e.dataset?.inb), ["New in other projects", "News", NEWS_CARD.id], "the cue follows Needs you and precedes the visible local News card");
	page.dom.dispose();
	const freshNews = { ...NEWS_CARD, createdAt: lineAt(-1) };
	page = await inboxPage({
		"/inbox?": { ...INBOX, cards: [freshNews], away: AWAY, elsewhere: 2 },
		"/conversations": listAnswer(ROWS, { projects: OTHER_PROJECTS }),
	});
	assert.deepEqual(shown(), news, "a local new-News line keeps the existing new label");
	const cards = g.document.getElementById("cardsSlot").children;
	assert.equal(slotLines("needsSlot").length, 0, "News remains in cardsSlot");
	const cue = cards.findIndex((e: any) => e.className === "lnote" && e._text === "New in other projects");
	const heading = cards.findIndex((e: any) => e.tag === "h3" && e._text === "News");
	const newsCard = cards.findIndex((e: any) => e.dataset?.inb === freshNews.id);
	assert.equal(cue, 0, "the other-project cue is first in cardsSlot");
	assert.ok(cue < heading, "the cue is before the News heading");
	assert.ok(heading < newsCard, "the cue is before the visible local News card");
	page.dom.dispose();
	page = await inboxPage({ "/inbox?": { ...INBOX, cards: [], elsewhere: 0 } });
	assert.deepEqual(shown(), off, "no local or other-project findings clears both dots and names");
	assert.equal(g.document.getElementById("cardsSlot").children.length, 0, "no cue remains when other-project findings are gone");
	page.dom.dispose();
});

test("[new line] the line's style: an amber label and hairline, a row that wraps, and a 40 px Mark project seen on touch", () => {
	assert.match(PAGE, /\.seenline\{display:flex;flex-wrap:wrap;align-items:center;column-gap:8px;min-width:0\}/);
	assert.match(PAGE, /\.seenline \.seenlabel\{[^}]*font-size:var\(--fs-xs\)[^}]*color:var\(--brand\)/);
	assert.match(PAGE, /\.seenline \.seenrule\{[^}]*border-top:1px solid var\(--brand\)/);
	assert.match(PAGE, /@media \(pointer:coarse\)\{\.seenline button\{min-height:40px\}\}/); assert.doesNotMatch(PAGE, new RegExp(["away", "Slot"].join("")));
	assert.doesNotMatch(PAGE, new RegExp("\\.away\\{"));
});

test("sentences on a card and a loop row are 13 px, and marks stay 11 px", () => {
	assert.doesNotMatch(PAGE, /whoacts/);
	assert.match(PAGE, /\.loopx \.signal\{display:block;overflow-wrap:anywhere;font-size:var\(--fs-sm\)\}/);
	assert.doesNotMatch(PAGE, /\.loopx \.signal\.note\{[^}]*font-size/);
	assert.match(PAGE, /\.icard \.vf,\.icard \.when\{[^}]*font-size:var\(--fs-xs\)/); assert.match(PAGE, /\.card \.m\{[^}]*var\(--fs-xs\)/); assert.match(PAGE, /\.sbar\{[^}]*font-size:var\(--fs-xs\)/);
	assert.match(PAGE, /--fs-xs:11px;--fs-sm:13px;--fs-md:15px;--fs-lg:18px;/);
});

test("the page's clock takes a stamp or a number, and says nothing for a time it cannot read", () => {
	const src = pageScript();
	const body = /\/\* clock: \*\/([\s\S]*?)\/\* :clock \*\//.exec(src)?.[1];
	assert.ok(body, "the clock is between its markers");
	const clock = new Function(`${body}; return clock;`)() as (at: unknown) => string;
	const at = new Date();
	at.setHours(9, 14, 0, 0);
	assert.equal(clock(at.toISOString()), "09:14");
	assert.equal(clock(at.getTime()), "09:14", "a number of milliseconds, as a search hit or a file's mtime carries it");
	for (const bad of ["garbage", undefined, null, Number.NaN, 0 / 0]) assert.equal(clock(bad), "", String(bad));
});

test("the page's since words are src/seen.ts's, across midnight, in two time zones", async () => {
	const { sinceWords } = await import("../src/seen.ts");
	const src = pageScript();
	// The clock block whole, as the Background view takes it: sinceWords and the helpers it shares with clock.
	const body = /\/\* clock: \*\/([\s\S]*?)\/\* :clock \*\//.exec(src)?.[1];
	assert.ok(body?.includes("function sinceWords(sinceMs, nowMs)"), "the page has its copy");
	const page = new Function(`${body}; return sinceWords;`)() as (a: number, b: number) => string;
	const was = process.env.TZ;
	try {
		for (const tz of ["Asia/Shanghai", "America/New_York"]) {
			process.env.TZ = tz;
			const base = new Date("2026-03-10T12:00").getTime();
			for (let h = 0; h < 24 * 400; h += 7) for (const at of [base, new Date("2026-11-01T00:30").getTime(), new Date("2027-01-01T00:20").getTime()]) {
				assert.equal(page(at - h * 3_600_000, at), sinceWords(at - h * 3_600_000, at), `${tz}: ${h} hours before ${new Date(at).toString()}`);
			}
		}
	} finally {
		if (was === undefined) delete process.env.TZ;
		else process.env.TZ = was;
	}
});


const STARTERS = [
	{ name: "daily-digest", summary: "Every morning, one finding.", line: "Every morning, one finding.", readsOnly: true, needsTracker: true },
	{ name: "pr-watch", summary: "Watches the open pull requests.", line: "Watches the open pull requests.", readsOnly: true, needsTracker: true },
	{ name: "changelog-draft", summary: "Drafts the changelog entry.", line: "Drafts the changelog entry.", readsOnly: true, needsTracker: false },
];
async function startersPage(answers: Record<string, unknown> = {}, state: unknown = STATE) {
	const all: Record<string, unknown> = { "/inbox?": { ...INBOX, cards: [], starters: STARTERS }, ...answers };
	const dom = stubDom(state, { messages: [] }, new Map(), all);
	await new Function(pageScript())();
	await dom.started();
	const g = globalThis as any;
	const cards = () => dom.made.filter((m: any) => m.dataset?.starter && g.document.getElementById("startersSlot").children.includes(m));
	const button = (el: any, label: string): any => (el.tag === "button" && el._text === label ? el : el.children.map((c: any) => (c && typeof c === "object" ? button(c, label) : undefined)).find(Boolean));
	return { dom, cards, button, answers: all, g };
}

test("an empty project shows three starters, each its name, one line and Add, and Add runs the wizard with the constant command", { timeout: 20_000 }, async () => {
	let release: (v: unknown) => void = () => {};
	const added = new Promise((r) => (release = r));
	const { dom, cards, button, g } = await startersPage({ "/prompt": added });
	assert.deepEqual(cards().map((c: any) => c.dataset.starter), ["daily-digest", "pr-watch", "changelog-draft"]);
	for (const c of cards()) assert.doesNotMatch(allText(c), /reads only|tracker|about \$/, "no meta line");
	assert.match(allText(cards()[0]), /^daily-digestEvery morning, one finding\.Add/, "the name, one line, and Add — no price: the first run is not a purchase");
	for (const c of cards()) assert.doesNotMatch(allText(c), /≈ \$\d+\/day/, "no cost chip on a starter");
	button(cards()[2], "Add").onclick();
	await settled();
	const posts = dom.calls.filter((c) => c.url === `/c/${SESSION_UNDER_TEST}/prompt`);
	assert.deepEqual(posts.map((c) => c.body), [{ text: "/recipe add changelog-draft --level report" }], "exactly what a person may type, at report");
	assert.ok(button(cards()[2], "Adding\u2026")?.disabled, "Adding\u2026 while the wizard runs");
	await g.document.getElementById("project").onchange();
	await settled();
	assert.ok(button(cards()[2], "Adding\u2026"), "a poll in between keeps it");
	assert.ok(button(cards()[0], "Add") && !button(cards()[0], "Add").disabled, "the others stay live");
	release({ success: true });
	await settled();
	// The prompt's return is the queueing, not the install: the wizard runs for minutes, and a
	// second press would send the whole handoff again (#782). Add stays inert for the page session.
	assert.ok(button(cards()[2], "Adding…")?.disabled, "the wizard runs for minutes: Add stays inert once the prompt is accepted");
	assert.ok(allText(cards()[2]).includes("Asked in the conversation — answer its questions there."), "the card says where the install is");
	const before = dom.calls.filter((c) => c.url === `/c/${SESSION_UNDER_TEST}/prompt`).length;
	button(cards()[2], "Adding…").onclick();
	await settled();
	assert.equal(dom.calls.filter((c) => c.url === `/c/${SESSION_UNDER_TEST}/prompt`).length, before, "a second press sends nothing");
	assert.ok(!dom.made.some((m: any) => m._text === "or describe a loop"), "+ Watch for… is the one way to describe a loop");
	assert.ok(allText(g.document.getElementById("startersSlot")).includes("These are packaged recipes — /recipe lists them all, the advanced ones included."), "the cards say the word, so /recipe and the rest are findable");
	dom.dispose();
});

test("a starter's line shows whole, never cut, and a starter that costs nothing shows no cost", { timeout: 20_000 }, async () => {
	const long = "Watches the open pull requests for what stalls them — a red check, a conflict, a review nobody answered — and reports only what changed since last time.";
	const { dom, cards } = await startersPage({ "/inbox?": { ...INBOX, cards: [], starters: [{ ...STARTERS[1], summary: "Not shown.", line: long }] } });
	assert.equal(allText(cards()[0]), `pr-watch${long}Add`);
	dom.dispose();
});

test("a starter the pi refuses says why; a terminal-held conversation shows the terminal command instead of Add", { timeout: 20_000 }, async () => {
	const refused = await startersPage({ "/prompt": { success: false, error: "/recipe is not a command in this session (pi's terminal commands are not available over rpc)" } });
	refused.button(refused.cards()[0], "Add").onclick();
	await settled();
	assert.match(allText(refused.cards()[0]), /Not added: \/recipe is not a command in this session/);
	assert.ok(refused.button(refused.cards()[0], "Add") && !refused.button(refused.cards()[0], "Add").disabled, "nothing was queued: Add is live again at once");
	refused.dom.dispose();
	const held = await startersPage({}, { ...STATE, holder: { kind: "terminal", pid: 7, mine: false, delivers: true } });
	const card = held.cards()[1];
	assert.equal(held.button(card, "Add"), undefined, "no Add: the wizard's resume would wait on a turn the terminal runs");
	assert.ok(allText(card).includes("Add it from your terminal: /recipe add pr-watch --level report"), "the same command Add would send, at report");
	assert.ok(held.button(card, "Copy"), "with a copy button");
	assert.ok(!held.dom.calls.some((c) => c.url.endsWith("/prompt")), "nothing is sent");
	held.dom.dispose();
	const none = await startersPage({ "/inbox?": { ...INBOX, cards: [] } });
	assert.equal(none.g.document.getElementById("startersSlot").children.length, 0, "no starters in the answer, none drawn");
	none.dom.dispose();
});

test("[first run] an empty conversation in a project with no loop shows what a loop is, the starters and Describe your own…, in the conversation's place", { timeout: 20_000 }, async () => {
	const section = /<section id="firstRun" hidden aria-labelledby="firstRunH">([\s\S]*?)<\/section>\s*<div id="feed" role="log"/.exec(PAGE)?.[1] ?? "";
	assert.match(section, /^\s*<h2 id="firstRunH">Loops work while you are away<\/h2>\s*<p>A loop runs on a schedule in the background, keeps notes between runs, and puts what it finds in your inbox\. Start with one of these, or describe your own\.<\/p>\s*<button type="button" id="firstRunWatch">Describe your own…<\/button>\s*$/, "the heading, one paragraph and a secondary button, directly before the feed");
	const { dom, cards, button, g } = await startersPage();
	const doc = g.document;
	assert.equal(doc.getElementById("firstRun").hidden, false, "nothing said yet and starters offered: the first run shows");
	assert.equal(doc.getElementById("startersSlot")._parent, doc.getElementById("firstRun"), "the starters are in it");
	// On a phone the section is taller than the fold, and what is last in it is what is hidden. The
	// one action the copy names — describe your own — must not be the hidden one: the cards are
	// browsing, the button is doing. It sits before them (mobile audit, 390×844: the button's hit
	// test landed on the composer).
	// A phone's fold hides the section's end (390×844: the button's hit test landed on the composer),
	// and Describe your own… is the one action the copy names. The cards are browsing and may scroll
	// out; the doing may not. The stub does not nest the static markup, so the order is pinned where
	// it is decided: statically the button follows the copy (the markup pin above), and the cards go
	// in after it, never before it.
	const place = /function placeStarters\(\) \{[\s\S]*?\n\}/.exec(fs.readFileSync(path.join(process.cwd(), "src", "web", "page.js"), "utf8"))?.[0] ?? "";
	assert.ok(place.includes("first.append(slot)"), "the cards go after Describe your own…, never before it");
	assert.equal(cards().length, 3);
	assert.ok(!allOf(doc.getElementById("startersSlot")).some((e: any) => e.className === "grp"), "its own heading says what Start with a loop said");
	for (const c of cards()) assert.notEqual(button(c, "Add").className, "primary", "a starter's Add is secondary: one primary at a time");
	doc.getElementById("firstRunWatch").onclick();
	assert.equal(doc.getElementById("watch").open, true, "Describe your own… opens the Watch for… box");
	dom.dispose();
	assert.match(PAGE, /#firstRun #startersSlot\{grid-template-columns:repeat\(auto-fit,minmax\(min\(100%,12rem\),1fr\)\)/, "one column on a phone, up to three when there is room");
	assert.match(PAGE, /#firstRun\[hidden\]\{display:none\}/, "hidden means hidden: its display:grid would beat the browser's own rule");
	assert.match(PAGE, /#firstRun\{flex:1 1 auto;min-height:0;overflow-y:auto;/, "it takes the empty feed's room and scrolls itself: one box, not two");
	assert.match(PAGE, /#firstRun:not\(\[hidden\]\)\+#feed\{flex:0 1 auto;padding-top:0;padding-bottom:0\}/);
});

test("[first run] the first message, a conversation with messages or no starter hides the first run, and the starters go back to the end of the list; an error row does not", { timeout: 20_000 }, async () => {
	const { dom, g } = await startersPage();
	const doc = g.document;
	assert.equal(doc.getElementById("startersSlot")._parent, doc.getElementById("firstRun"));
	// A message pi refused is an error row of the page's own: nothing was said.
	dom.source().onmessage({ data: JSON.stringify({ type: "send_failed", text: "hello", error: "model not available — check credentials" }) });
	assert.ok(allOf(doc.getElementById("feed")).some((e: any) => /\berr\b/.test(e.className ?? "")), "the refusal is in the feed");
	assert.equal(doc.getElementById("firstRun").hidden, false, "an error row is not a message: the first run stays");
	assert.equal(doc.getElementById("startersSlot")._parent, doc.getElementById("firstRun"));
	// Said in another window of this conversation: the stream is the only news of it.
	dom.source().onmessage({ data: JSON.stringify({ type: "message_end", message: { role: "user", content: [{ type: "text", text: "what does this repository do?" }] } }) });
	assert.equal(doc.getElementById("firstRun").hidden, true, "something was said: the conversation has the pane");
	assert.equal(doc.getElementById("startersSlot")._parent, doc.getElementById("lscroll"), "the one slot is back in the list");
	assert.deepEqual(allOf(doc.getElementById("startersSlot")).filter((e: any) => e.className === "grp").map(textOf), ["Start with a loop"], "under its list heading");
	dom.dispose();
	const said = await startersPage({}, { ...STATE, messageCount: 3 });
	assert.equal(said.g.document.getElementById("firstRun").hidden, true, "a conversation with messages shows them");
	assert.equal(said.cards().length, 3, "the starters are still offered, in the list");
	said.dom.dispose();
	const none = await startersPage({ "/inbox?": { ...INBOX, cards: [] } });
	assert.equal(none.g.document.getElementById("firstRun").hidden, true, "no starter came: an empty conversation explains itself");
	none.dom.dispose();
});


test("[first run] at home the starters are in the list, where home shows them, and they go back to the conversation's place in Chat (#484)", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const state = { ...STATE, automation: { ...STATE.automation, jobs: [], rules: [] } };
	const dom = stubDom(state, { messages: [] }, new Map(), { "/inbox?": { ...INBOX, cards: [], starters: STARTERS } });
	g.location.hash = "#inbox";
	await new Function(pageScript())();
	await dom.started();
	await settled();
	const doc = g.document;
	const cards = () => dom.made.filter((m: any) => m.dataset?.starter && doc.getElementById("startersSlot").children.includes(m));
	const heads = () => allOf(doc.getElementById("startersSlot")).filter((e: any) => e.className === "grp").map(textOf);
	try {
		assert.equal(doc.body.dataset.pane, "inbox");
		assert.equal(doc.getElementById("firstRun").hidden, true, "home hides the conversation, so the first run is not where the starters wait");
		assert.notEqual(doc.getElementById("startersSlot")._parent, doc.getElementById("firstRun"), "the starters stay in the list");
		assert.deepEqual(heads(), ["Start with a loop"], "under their list heading");
		assert.equal(cards().length, 3);
		assert.ok(allText(doc.getElementById("startersSlot")).includes("When your loops find something or need you, it lands here."), "the empty inbox says what the inbox is for");
		doc.getElementById("tabChat").onclick({ preventDefault() {} });
		assert.equal(doc.getElementById("firstRun").hidden, false, "Chat shows the first run");
		assert.equal(doc.getElementById("startersSlot")._parent, doc.getElementById("firstRun"), "with the starters in it");
		assert.deepEqual(heads(), [], "its own heading says it");
		assert.ok(!allText(doc.getElementById("startersSlot")).includes("it lands here"), "in the conversation the first run's own words say it; the line is the inbox's");
		doc.getElementById("tabInbox").onclick({ preventDefault() {} });
		assert.equal(doc.getElementById("startersSlot")._parent, doc.getElementById("lscroll"), "home again: the list");
	} finally {
		g.location.hash = "";
		dom.dispose();
	}
});

const WATCH_EXAMPLE = "When ~/build.done appears, run cargo test and show me the result";
/** A select titled as the terminal's watch question, built by the module the terminal uses. */
function watchAsk(id: string, plan: WatchPlan, over: Record<string, unknown> = {}) {
	const card = planCard(plan, { now: Date.parse("2026-11-05T10:00:00"), pollSecs: 600, home: "/home/me" });
	return { type: "extension_ui_request", id, method: "select", title: askTitle(card), options: watchOptions(plan), ...over };
}
const RULE: WatchPlan = { kind: "rule", rule: { condition: "~/build.done appears", action: "run cargo test and show me the result", cwd: "/work/api" }, where: "chat", once: true };
/** A proposal as the create tools write it, of the conversation the page under test shows unless `session` says otherwise. */
function proposedRule(n: number, over: Partial<DynamicTriggerRule> = {}, session = SESSION_UNDER_TEST): Proposal {
	const at = new Date(Date.now() - 2 * 60_000).toISOString();
	return { kind: "rule", rule: { id: `dyn-${String(n).repeat(32).slice(0, 32)}`, condition: "~/build.done appears", action: "run cargo test and show me the result", cwd: "/work/api", enabled: false, fireOnce: true, promoteToChat: true, createdAt: at, proposed: { at, session }, ...over } as DynamicTriggerRule };
}
function proposedJob(n: number, over: Partial<LoopJob> = {}, session = SESSION_UNDER_TEST): Proposal {
	const at = new Date(Date.now() - 2 * 60_000).toISOString();
	return { kind: "schedule", job: { id: `cron-${String(n).repeat(8).slice(0, 8)}`, schedule: { kind: "cron", expr: "0 9 * * *" }, prompt: "read TODO.md and tell me about new unchecked items", cwd: "/work/api", stateful: true, enabled: false, catchUp: true, createdAt: at, proposed: { at, session }, ...over } };
}
/** The cards `GET /watch` answers with, drawn by the server's own helper: the page and the server agree by construction. */
const listed = (...ps: Proposal[]) => ({ proposals: ps.map((p) => proposalCard(p, { now: Date.now(), pollSecs: 600, home: "/home/me" })!) });
/** Every text node under an element, in order: what a person reads on the card. */
function treeText(el: any): string {
	return [el._text ?? "", ...(el.children ?? []).map(treeText)].filter(Boolean).join(" ");
}
/** The parts of a proposal's card the tests act on, found from the card element itself. */
function cardParts(card: any) {
	const buttons = (el: any): any[] => (el.children ?? []).flatMap((c: any) => (c.tag === "button" ? [c, ...buttons(c)] : buttons(c)));
	const acts = card.children.find((c: any) => c.className === "acts");
	const others = card.children.find((c: any) => c.className === "acts others");
	return {
		text: treeText(card),
		acts: (acts?.children ?? []).map((b: any) => b._text),
		others,
		otherOptions: (others?.children ?? []).map((c: any) => c.children?.[0]?._text),
		notes: (others?.children ?? []).map((c: any) => c.children?.[1]?._text ?? ""),
		button: (label: string) => buttons(card).find((b) => b._text === label),
		buttons: buttons(card).length,
		status: card.children.find((c: any) => c.className === "cstat")?._text ?? "",
	};
}
/** The server's answer to a yes on a rule set up in this conversation, once. */
const CONVERSATION_ONCE = { "/watch/answer": { outcome: "set", line: "set up", receipt: "Set up in this conversation, once" } };
async function watchPage(answers: Record<string, unknown> = {}, state: Record<string, unknown> = {}, history: unknown = { messages: [] }) {
	// The answer route first: the stub answers a fetch with the first key its address contains.
	const all: Record<string, unknown> = { "/watch/answer": { outcome: "set", line: "set up", receipt: "Set up in the background" }, "/watch": { proposals: [] }, ...answers };
	const dom = stubDom({ ...STATE, cwd: "/work/api", ...state }, history, new Map(), all);
	await new Function(pageScript())();
	await dom.started();
	await settled();
	const doc = (globalThis as any).document;
	const send = (ev: unknown) => dom.source().onmessage({ data: JSON.stringify(ev) });
	const cards = (where: "modal" | "feed") => dom.made.filter((m: any) => m.className === "icard decision proposal" && (where === "modal" ? m._parent === doc.getElementById("watchCards") : m._parent?.className === "row proposal" && doc.getElementById("feed").children.includes(m._parent)));
	const read = async (sentence: string) => {
		doc.getElementById("watchText").value = sentence;
		doc.getElementById("watchRead").onclick();
		await settled();
	};
	/** The create tool's result in the same turn, as pi streams it: the proposal it wrote is then listed. */
	const proposedNow = async (toolName: "new_trigger" | "cron_create", ...ps: Proposal[]) => {
		all["/watch"] = listed(...ps);
		const p = ps.at(-1)!;
		send({ type: "message_end", message: { role: "toolResult", toolName, toolCallId: "c1", content: [{ type: "text", text: `proposed ${p.kind === "rule" ? "dynamic trigger" : "cron job"}` }], details: { id: p.kind === "rule" ? p.rule.id : p.job.id, proposed: true } } });
		await settled();
	};
	const answered = () => dom.calls.filter((c) => c.url.endsWith("/watch/answer")).map((c) => c.body);
	return { dom, doc, send, cards, read, proposedNow, answered, all };
}

test("the Watch for… box opens with three examples and no caption, and an example fills it", { timeout: 20_000 }, async () => {
	const { dom, doc } = await watchPage();
	doc.getElementById("watchFor").onclick();
	const dlg = doc.getElementById("watch");
	assert.equal(dlg.open, true, "the box opened");
	const ex = doc.getElementById("watchEx").children;
	assert.equal(ex.length, 3, "three examples, and nothing else");
	assert.equal(ex.filter((e: any) => e.tag === "button").length, 3);
	const src = PAGE;
	assert.match(src, /<h3 id="watchTitle">Watch for…<\/h3>/);
	assert.doesNotMatch(src, /\$\("watchTitle"\)\.textContent =/, "the title is the button's words, whatever the project");
	assert.match(src, /<textarea id="watchText" rows="3" aria-label="[^"]+" aria-describedby="watchHow" placeholder="A time or a thing to wait for, and what to do then"><\/textarea>/, "the box is named for a screen reader, with no label above it");
	assert.doesNotMatch(src, /<label for="watchText">/);
	const texts = ex.filter((e: any) => e.tag === "button").map((e: any) => e._text);
	assert.ok(texts.includes(WATCH_EXAMPLE) && texts.includes("每 30 分钟看一下 CI，红了告诉我"), `English and Chinese: ${texts.join(" | ")}`);
	ex.find((e: any) => e._text === WATCH_EXAMPLE).onclick();
	assert.equal(doc.getElementById("watchText").value, WATCH_EXAMPLE, "the example is in the box");
	dom.dispose();
});

test("the Watch for… box says the sentence goes into this conversation and nothing runs before a yes", { timeout: 20_000 }, async () => {
	const { dom, doc } = await watchPage();
	doc.getElementById("watchFor").onclick();
	const how = doc.getElementById("watchHow");
	assert.equal(how.hidden, false, "the line shows while the box is open");
	assert.match(PAGE, /<div id="watchHow">pi reads this in this conversation and shows you the watch it would set up\. Nothing runs until you say yes\.<\/div>\s*<div id="watchEx">/, "one line under the box, before the examples");
	assert.match(PAGE, /<textarea id="watchText"[^>]* aria-describedby="watchHow"/, "a screen reader reads it with the box");
	assert.match(PAGE, /#watchHow\{[^}]*color:var\(--dim\)/, "dim, as the dialog's other secondary text");
	assert.match(PAGE, /<button type="button" id="watchRead" class="primary">Read it<\/button>/, "the button keeps its words");
	dom.dispose();
});

test("a sentence with no time and nothing to wait for gets the now card, and nothing is sent", { timeout: 20_000 }, async () => {
	const { dom, doc, read, send, cards } = await watchPage();
	doc.getElementById("watchFor").onclick();
	await read("run the tests");
	assert.match(treeText(doc.getElementById("watchCards")), /This reads like something to do now, not something to watch\./);
	assert.ok(!dom.calls.some((c) => c.url.endsWith("/prompt")), "no message was sent");
	assert.equal(doc.getElementById("watchText").value, "run the tests", "and the box keeps the sentence");
	// Weekdays, nightly, noon and midnight are times too; a bare "now" or "fix" is not.
	for (const sentence of ["Nightly, back up the database", "At noon check CI", "Ping me on Friday about the release", "remind me at noon", "On Mondays, summarise merged PRs", "Weekly digest of open issues", "在周一提醒我", "Saturdays, run the backup", "Sundays, send me the digest", "Mondays and Thursdays, summarise merged PRs", "at 9am read the inbox", "at 7pm summarise the day", "in an hour check the deploy", "in 20 minutes ping me", "twice a day look at CI", "weeknights, back up the notes", "later today remind me about the release"]) {
		await read(sentence);
		assert.deepEqual(dom.calls.filter((c) => c.url.endsWith("/prompt")).at(-1)?.body, { text: `Watch for: ${sentence}`, images: [] }, `${sentence} goes to the model`);
		send({ type: "message_end", message: { role: "user", content: [{ type: "text", text: `Watch for: ${sentence}` }] } });
		send({ type: "agent_end" });
	}
	const prompts = () => dom.calls.filter((c) => c.url.endsWith("/prompt")).length;
	for (const sentence of ["run the tests now", "fix the failing test", "Run the tests"]) {
		const before = prompts();
		await read(sentence);
		assert.equal(prompts(), before, `${sentence} is a thing to do now`);
	}
	// Every example reaches the model as the chat message `Watch for: <sentence>`.
	const examples = doc.getElementById("watchEx").children.filter((e: any) => e.tag === "button").map((e: any) => e._text);
	for (const sentence of examples) {
		await read(sentence);
		const sent = dom.calls.filter((c) => c.url.endsWith("/prompt")).at(-1);
		assert.deepEqual(sent?.body, { text: `Watch for: ${sentence}`, images: [] }, sentence);
		send({ type: "message_end", message: { role: "user", content: [{ type: "text", text: `Watch for: ${sentence}` }] } });
		send({ type: "agent_end" });
	}
	assert.equal(cards("modal").filter((c: any) => c.className === "plan").length, 0, "no plan card: these were not answered with one");
	dom.dispose();
});

test("a turn that ends with no plan shows pi's reply and keeps the box", { timeout: 20_000 }, async () => {
	const { dom, doc, read, send } = await watchPage();
	doc.getElementById("watchFor").onclick();
	await read("When the build is done, tell me");
	send({ type: "message_end", message: { role: "user", content: [{ type: "text", text: "Watch for: When the build is done, tell me" }] } });
	send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Which file says the build is done?" }] } });
	send({ type: "agent_end" });
	const cards = doc.getElementById("watchCards");
	assert.match(treeText(cards), /pi needs more before it can set this up/);
	assert.match(treeText(cards), /Which file says the build is done\?/);
	assert.match(treeText(cards), /Edit the sentence above and read it again\./);
	assert.deepEqual(cards.children.at(-1)._scrolledTo, { block: "start" }, "scrolled to the top of the box, as a plan card is");
	assert.equal(doc.getElementById("watchText").value, "When the build is done, tell me");
	assert.equal(doc.getElementById("watch").open, true, "the box is still open");
	dom.dispose();
});

test("a terminal that holds the conversation answers the sentence there", { timeout: 20_000 }, async () => {
	const { dom, doc, read } = await watchPage({ "/prompt": { success: true, queued: "r1", elsewhere: { pid: 4242 } } });
	doc.getElementById("watchFor").onclick();
	await read(WATCH_EXAMPLE);
	// What a terminal does with it, and no more: both tools ask there before they create.
	assert.equal(doc.getElementById("watchStatus").textContent, "Your terminal has this conversation and answers what you send: it asks you there before it sets anything up.");
	assert.doesNotMatch(dom.rendered(), /pid|4242/, "where, in the page's words, with no pid");
	assert.equal(doc.getElementById("watchStatus").hidden, false);
	assert.ok(!dom.calls.some((c) => c.url.endsWith("/ui-response")));
	dom.dispose();
});

test("a proposal of the open conversation is drawn in the transcript as the question card: the headline, its rows without Command, the first option, Other… and Cancel; another conversation's is not", { timeout: 20_000 }, async () => {
	const danger = proposedRule(2, { action: "rm -rf ~/build\nCommand: fake" });
	const { dom, doc, cards } = await watchPage({ "/watch": listed(proposedRule(1), proposedJob(3, {}, "other-session"), danger) });
	assert.equal(cards("feed").length, 2, "this conversation's two, and not the other conversation's");
	assert.equal(cards("modal").length, 0);
	assert.notEqual(doc.getElementById("ask").open, true, "no dialog");
	const card = cardParts(cards("feed")[0]);
	assert.match(card.text, /^⚑ Set up this watch\? 2m /, "the question card's grammar: the flag, the headline, its age");
	assert.match(card.text, /When ~\/build\.done appears Looks every 10 minutes What it does run cargo test and show me the result/);
	assert.doesNotMatch(card.text, /Command|\/new-trigger/, "the terminal keeps the command line");
	assert.deepEqual(card.acts, ["Set it up in this conversation, once", "Other…", "Cancel"], "the first option is the one primary button");
	assert.equal(card.button("Set it up in this conversation, once").className, "primary");
	assert.equal(card.others.hidden, true, "the other options wait behind Other…");
	card.button("Other…").onclick();
	assert.equal(card.others.hidden, false);
	assert.deepEqual(card.otherOptions, ["Set it up in this conversation, every time", "Set it up in the background, once", "Set it up in the background, every time"]);
	assert.equal(cards("feed")[0]._parent.children.some((c: any) => c.className === "role"), false, "no role tag over it: the headline says what it is");
	const careful = cards("feed")[1];
	assert.match(treeText(careful), /Careful When this runs and reaches rm recursive\+force on \$HOME or ~, pi-loops does not run it: it asks you in the inbox/);
	assert.match(treeText(careful), /What it does rm -rf ~\/build\nCommand: fake/, "the action's second line stays in its row");
	assert.equal(careful.children.find((c: any) => c.tag === "dl").children.find((d: any) => d.className === "bad")?._text.startsWith("When this runs"), true, "the danger in the danger colour");
	dom.dispose();
});

test("a click posts the option to /watch/answer once, and the receipt or the already-answered line replaces the buttons", { timeout: 20_000 }, async () => {
	const ps = [proposedRule(1), proposedJob(2), proposedJob(4), proposedRule(5)];
	const { dom, cards, answered, all } = await watchPage({ ...CONVERSATION_ONCE, "/watch": listed(...ps) });
	const [rule, job, cancelled, refused] = cards("feed");
	const first = cardParts(rule);
	first.button("Set it up in this conversation, once").onclick();
	first.button("Set it up in this conversation, once").onclick();
	await settled();
	assert.deepEqual(answered(), [{ kind: "rule", id: `dyn-${"1".repeat(32)}`, answer: "Set it up in this conversation, once" }], "one post, with the option's own words");
	const receipt = cardParts(rule);
	assert.equal(receipt.status, "Set up in this conversation, once", "the server's receipt words");
	assert.equal(receipt.buttons, 0, "a receipt has nothing to press");
	assert.match(receipt.text, /When ~\/build\.done appears/, "the rows stay, as text");

	all["/watch/answer"] = { outcome: "already", was: "cancelled", line: "already answered: cancelled" };
	cardParts(job).button("Other…").onclick();
	cardParts(job).button("Set it up, checked first").onclick();
	await settled();
	assert.deepEqual(answered().at(-1), { kind: "schedule", id: "cron-22222222", answer: "Set it up, checked first" });
	assert.equal(cardParts(job).status, "already answered: cancelled", "another surface answered first");
	assert.equal(cardParts(job).buttons, 0);

	all["/watch/answer"] = { outcome: "cancelled", line: "cancelled: cron-44444444 is removed and nothing ran" };
	cardParts(cancelled).button("Cancel").onclick();
	await settled();
	assert.deepEqual(answered().at(-1), { kind: "schedule", id: "cron-44444444", answer: "Cancel" });
	assert.equal(cardParts(cancelled).status, "Cancelled. Nothing runs.");

	all["/watch/answer"] = { __status: 400, __body: { error: "not one of the watch's options" } };
	cardParts(refused).button("Cancel").onclick();
	await settled();
	assert.equal(cardParts(refused).status, "Not answered: not one of the watch's options");
	assert.equal(cardParts(refused).button("Cancel").disabled, false, "and it can be answered again");
	dom.dispose();
});

test("a cancelled watch re-reads the state now: the proposed row leaves the rail with the cancel, not at the next poll", { timeout: 20_000 }, async () => {
	// Cancel removes the job server-side, and a rail that still says proposed offers Answer on a ghost.
	const { dom, cards } = await watchPage({ "/watch/answer": { outcome: "cancelled", line: "cancelled: cron-22222222 is removed and nothing ran" }, "/watch": listed(proposedJob(2)) });
	const states = () => dom.calls.filter((c: any) => c.url.endsWith("/state")).length;
	const before = states();
	cardParts(cards("feed")[0]).button("Cancel").onclick();
	await settled();
	assert.equal(cardParts(cards("feed")[0]).status, "Cancelled. Nothing runs.");
	assert.ok(states() > before, "the state is asked again now, as it is when one is set up");
	dom.dispose();
});

test("[inbox-proposals] another conversation's proposal in this project waits under Needs you with its buttons, once; this conversation's stays in its transcript; a proposed row leads to its card (#465)", { timeout: 20_000 }, async () => {
	// GET /watch scoped to the inbox's project says which watches are there (`here`).
	const scoped = (...ps: Array<[Proposal, boolean]>) => ({ proposals: ps.map(([p, here]) => ({ ...proposalCard(p, { now: Date.now(), pollSecs: 600, home: "/home/me" })!, here })) });
	const away = proposedJob(3, {}, "other-session");
	const otherProject = proposedRule(7, {}, "third-session");
	const mine = proposedRule(1);
	const automation = { installed: true, dir: "/loops", inboxNew: 0, jobs: [{ ...away.job, schedule: "every day at 09:00", proposed: true }], rules: [] };
	const { dom, doc, cards, answered, all, send } = await watchPage({ "/watch": scoped([away, true], [otherProject, false], [mine, true]), "/inbox?": { ...INBOX, cards: [] } }, { automation });
	const g = globalThis as any;
	try {
		const watchCall = dom.calls.find((c: any) => c.url.startsWith("/watch?"));
		assert.match(watchCall?.url ?? "", /^\/watch\?session=/, "the list is asked scoped, as the inbox is");
		const needs = doc.getElementById("needsSlot");
		const inInbox = needs.children.filter((c: any) => c.className === "icard decision proposal");
		assert.equal(inInbox.length, 1, "only the other conversation's proposal of this project");
		assert.equal(inInbox[0].dataset.proposal, "schedule:cron-33333333");
		assert.match(treeText(inInbox[0]), /Proposed in another conversation/);
		assert.equal(needs.children[0]._text, "Needs you", "under Needs you, with no other decision there");
		assert.equal(doc.getElementById("allClear").hidden, true, "a proposal needs you: the inbox is not all clear (#484)");
		assert.deepEqual(cards("feed").map((c: any) => c.dataset.proposal), [`rule:dyn-${"1".repeat(32)}`], "this conversation's proposal is in its transcript only");
		assert.equal(doc.getElementById("railDot").hidden, false, "a proposal that waits lights the Inbox dot");

		// The row in Loops leads to the card.
		g.document.body.dataset.pane = "chat";
		const answer = [...doc.getElementById("auto").querySelectorAll("[data-answer]")].find((b: any) => b.dataset.answer === "schedule:cron-33333333");
		assert.equal(answer?._text, "Answer");
		answer.onclick({ preventDefault() {}, stopPropagation() {} });
		assert.equal(g.document.body.dataset.pane, "inbox", "Answer goes to the card, in the inbox");

		// Answered from the inbox once, with the same route; the card is its receipt.
		const card = cardParts(inInbox[0]);
		card.button("Set it up in the background").onclick();
		card.button("Set it up in the background").onclick();
		await settled();
		assert.deepEqual(answered(), [{ kind: "schedule", id: "cron-33333333", answer: "Set it up in the background" }], "one post");
		assert.equal(cardParts(inInbox[0]).status, "Set up in the background");
		assert.equal(cardParts(inInbox[0]).buttons, 0);
		// The list no longer has it: the receipt stays for a while, and no card waits.
		all["/watch"] = scoped([mine, true]);
		const asked = dom.calls.filter((c: any) => c.url.startsWith("/watch?")).length;
		send({ type: "agent_end" });
		await settled();
		assert.ok(dom.calls.filter((c: any) => c.url.startsWith("/watch?")).length > asked, "the list was asked again");
		const needs2 = doc.getElementById("needsSlot").children.filter((c: any) => c.className.startsWith("icard decision proposal"));
		assert.equal(needs2.length, 0, "nothing answered is a need: the receipt leaves Needs you");
		assert.ok(!doc.getElementById("needsSlot").children.some((c: any) => c._text === "Needs you"), "the heading goes with it");
		const after = doc.getElementById("cardsSlot").children.filter((c: any) => c.className.startsWith("icard decision proposal"));
		assert.equal(after.length, 1, "the receipt stays for a while, in Handled");
		assert.equal(cardParts(after[0]).buttons, 0, "and nothing on it waits");
	} finally {
		dom.dispose();
	}
});

test("a loop row's Answer clicked before the proposal list knows the card still lands on it [answer-nav]", { timeout: 20_000 }, async () => {
	// The rail learns the row from /automation and the card's key from /watch: a click in between
	// used to do nothing at all, and the person never knew why.
	const scoped = (...ps: Array<[Proposal, boolean]>) => ({ proposals: ps.map(([p, here]) => ({ ...proposalCard(p, { now: Date.now(), pollSecs: 600, home: "/home/me" })!, here })) });
	const away = proposedJob(3, {}, "other-session");
	const automation = { installed: true, dir: "/loops", inboxNew: 0, jobs: [{ ...away.job, schedule: "every day at 09:00", proposed: true }], rules: [] };
	const { dom, doc, all } = await watchPage({ "/watch": { proposals: [] }, "/inbox?": { ...INBOX, cards: [] } }, { automation });
	const g = globalThis as any;
	try {
		g.document.body.dataset.pane = "chat";
		const answer = [...doc.getElementById("auto").querySelectorAll("[data-answer]")].find((b: any) => b.dataset.answer === "schedule:cron-33333333");
		assert.equal(answer?._text, "Answer", "the row offers Answer before the card is known");
		all["/watch"] = scoped([away, true]);
		answer.onclick({ preventDefault() {}, stopPropagation() {} });
		await until(() => g.document.body.dataset.pane === "inbox", "the click stands and the landing navigates");
		assert.equal(g.document.body.dataset.pane, "inbox", "the click asks again and lands in the inbox");
		assert.ok(doc.getElementById("needsSlot").children.some((c: any) => c.dataset.proposal === "schedule:cron-33333333"), "its card is there");
	} finally {
		dom.dispose();
	}
});

test("an Answer click before the proposal is even written still lands, with no second click [answer-nav-stands]", { timeout: 20_000 }, async () => {
	// The one look again can still be too early: the proposal itself is not written yet. The click
	// stands, and the materialization that finds the card navigates — no dead click, no second click.
	const scoped = (...ps: Array<[Proposal, boolean]>) => ({ proposals: ps.map(([p, here]) => ({ ...proposalCard(p, { now: Date.now(), pollSecs: 600, home: "/home/me" })!, here })) });
	const away = proposedJob(3, {}, "other-session");
	const automation = { installed: true, dir: "/loops", inboxNew: 0, jobs: [{ ...away.job, schedule: "every day at 09:00", proposed: true }], rules: [] };
	const { dom, doc, all, send } = await watchPage({ "/watch": { proposals: [] }, "/inbox?": { ...INBOX, cards: [] } }, { automation });
	const g = globalThis as any;
	try {
		g.document.body.dataset.pane = "chat";
		const answer = [...doc.getElementById("auto").querySelectorAll("[data-answer]")].find((b: any) => b.dataset.answer === "schedule:cron-33333333");
		answer.onclick({ preventDefault() {}, stopPropagation() {} });
		await settled();
		assert.equal(g.document.body.dataset.pane, "chat", "nothing to land on yet: the click stands, nothing moves");
		all["/watch"] = scoped([away, true]);
		send({ type: "message_end", message: { role: "toolResult", toolName: "cron_create", toolCallId: "c1", content: [{ type: "text", text: "proposed cron job" }], details: { id: "cron-33333333", proposed: true } } });
		await until(() => g.document.body.dataset.pane === "inbox", "the materialization navigates with no second click");
		assert.ok(doc.getElementById("needsSlot").children.some((c: any) => c.dataset.proposal === "schedule:cron-33333333"), "its card is there");
	} finally {
		dom.dispose();
	}
});

test("a proposal answered on another surface leaves the transcript; a receipt answered here stays", { timeout: 20_000 }, async () => {
	const { dom, cards, send, all } = await watchPage({ ...CONVERSATION_ONCE, "/watch": listed(proposedRule(1), proposedJob(2)) });
	cardParts(cards("feed")[0]).button("Set it up in this conversation, once").onclick();
	await settled();
	all["/watch"] = listed();
	send({ type: "agent_end" });
	await settled();
	assert.deepEqual(cards("feed").map((c: any) => cardParts(c).status), ["Set up in this conversation, once"], "the card that waited is gone, answered elsewhere; the receipt drawn here stays");
	dom.dispose();
});

test("the Loops panel says proposed of a proposed job or rule, from any conversation, and disabled of one a person turned off", { timeout: 20_000 }, async () => {
	const job = proposedJob(3, {}, "other-session");
	const rule = proposedRule(1);
	const automation = {
		installed: true, dir: "/loops", inboxNew: 0,
		jobs: [{ id: job.kind === "schedule" ? job.job.id : "", name: "todo-watch", schedule: "every day at 09:00", stateful: true, enabled: false, prompt: "p" }, { id: "cron-99999999", name: "off-job", schedule: "every hour", stateful: true, enabled: false, prompt: "q" }],
		rules: [{ id: rule.kind === "rule" ? rule.rule.id : "", condition: "~/build.done appears", action: "notify", enabled: false, fireOnce: true }, { id: "dyn-" + "9".repeat(32), condition: "off rule", action: "notify", enabled: false, fireOnce: false }],
	};
	const { dom, doc } = await watchPage({ "/watch": listed(rule, job) }, { automation });
	const panel = String(doc.getElementById("auto").innerHTML);
	assert.match(panel, /todo-watch<\/b><span class="m">every day at 09:00 · proposed</, "a proposed job, of another conversation");
	assert.match(panel, /off-job<\/b><span class="m">every hour · disabled</, "a job a person turned off");
	assert.match(panel, /~\/build\.done appears<\/b><span class="m">proposed · once</, "a proposed rule");
	assert.match(panel, /off rule<\/b><span class="m">disabled · repeat</, "a rule a person turned off");
	dom.dispose();
});

test("the Loops panel says proposed from the state's own field, before /watch has answered", { timeout: 20_000 }, async () => {
	const automation = {
		installed: true, dir: "/loops", inboxNew: 0,
		jobs: [{ id: "cron-11111111", name: "todo-watch", schedule: "every day at 09:00", stateful: true, enabled: false, proposed: true, prompt: "p" }],
		rules: [{ id: "dyn-" + "1".repeat(32), condition: "~/build.done appears", action: "notify", enabled: false, proposed: true, fireOnce: true }],
	};
	const { dom, doc } = await watchPage({ "/watch": { proposals: [] } }, { automation });
	const panel = String(doc.getElementById("auto").innerHTML);
	assert.match(panel, /todo-watch<\/b><span class="m">every day at 09:00 · proposed</, "a proposed job, with no proposal listed yet");
	assert.match(panel, /~\/build\.done appears<\/b><span class="m">proposed · once</, "a proposed rule, with no proposal listed yet");
	dom.dispose();
});

test("a page moved to another conversation draws that conversation's proposals, and none of the one it left", { timeout: 20_000 }, async () => {
	const { dom, cards, send, all } = await watchPage({ "/watch": listed(proposedRule(1), proposedJob(2)) });
	cardParts(cards("feed")[0]).button("Set it up in this conversation, once").onclick();
	await settled();
	all["/watch"] = listed(proposedJob(2), proposedJob(3, {}, "01b0-moved"));
	send({ type: "page_moved", sessionId: "01b0-moved", seq: 1, epoch: "e1" });
	send({ type: "reread", why: "read again", seq: 2, epoch: "e1" });
	await settled();
	await settled();
	assert.deepEqual(cards("feed").map((c: any) => c.dataset.proposal), ["schedule:cron-33333333"], "the new conversation's proposal; the receipt and the card of the one left are gone");
	dom.dispose();
});

test("a proposal the turn wrote is drawn in the box while it reads the sentence; Set it up closes the box, gives the composer back and refreshes the state and the inbox", { timeout: 20_000 }, async () => {
	const before = proposedJob(9);
	const { dom, doc, read, proposedNow, cards, all } = await watchPage({ ...CONVERSATION_ONCE, "/watch": listed(before) });
	const dlg = doc.getElementById("watch");
	doc.getElementById("watchFor").onclick();
	await read(WATCH_EXAMPLE);
	assert.equal(doc.getElementById("watchStatus").textContent, "pi is reading it…");
	await proposedNow("new_trigger", before, proposedRule(1));
	assert.equal(cards("modal").length, 1, "the new proposal, in the box");
	assert.deepEqual(cards("feed").map((c: any) => c.dataset.proposal), ["schedule:cron-99999999"], "one that was there before the sentence stays in the transcript");
	assert.equal(doc.getElementById("watchStatus").hidden, true, "the reading line is gone");
	assert.equal(doc.getElementById("watchEx").hidden, true, "and the examples give the plan their room");
	assert.equal(doc.getElementById("watchHow").hidden, true, "with the line that says where the sentence goes");
	const card = cardParts(cards("modal")[0]);
	const primaries = [doc.getElementById("watchRead"), ...cards("modal")[0].children.flatMap((c: any) => c.children ?? [])].filter((b: any) => b.className === "primary");
	assert.deepEqual(primaries.map((b: any) => b._text), ["Set it up in this conversation, once"], "the first option is the one primary button while a plan is shown");
	assert.deepEqual(cards("modal")[0]._scrolledTo, { block: "start" }, "the card is scrolled to the top of the box, so what it says comes before its buttons");
	const calls = dom.calls.length;
	card.button("Set it up in this conversation, once").onclick();
	await settled();
	assert.equal(dlg.open, false, "closed once it is set up");
	assert.equal(doc.activeElement, doc.getElementById("input"), "and the composer has the focus");
	assert.equal(cards("feed").length, 2, "the receipt is in the transcript, once");
	assert.equal(cardParts(cards("feed")[1]).status, "Set up in this conversation, once");
	await settled();
	const fetched = dom.calls.slice(calls).map((c) => c.url);
	assert.ok(fetched.some((u) => /\/state$/.test(u)), `the state was fetched: ${fetched.join(", ")}`);
	assert.ok(fetched.some((u) => /\/inbox(\?|$)/.test(u)), `the inbox was fetched: ${fetched.join(", ")}`);
	// Cancel closes it too; an answer that failed keeps it, with the reason on the card.
	doc.getElementById("watchFor").onclick();
	await read(WATCH_EXAMPLE);
	await proposedNow("new_trigger", proposedRule(2));
	all["/watch/answer"] = { outcome: "cancelled", line: "cancelled" };
	cardParts(cards("modal")[0]).button("Cancel").onclick();
	await settled();
	assert.equal(dlg.open, false);
	doc.getElementById("watchFor").onclick();
	await read("Every morning at 9, read TODO.md and tell me about new unchecked items");
	await proposedNow("cron_create", proposedJob(3));
	all["/watch/answer"] = { __status: 500, __body: { error: "could not answer the watch" } };
	cardParts(cards("modal")[0]).button("Set it up in the background").onclick();
	await settled();
	assert.equal(dlg.open, true, "the box stays");
	assert.equal(cardParts(cards("modal")[0]).status, "Not answered: could not answer the watch");
	dom.dispose();
});

test("a watch set up clears the sentence; one cancelled keeps it for rewording", { timeout: 20_000 }, async () => {
	// A set-up watch exists now: the sentence that made it is spent, and left in the box it reads
	// as an invitation to read it again — into the server's duplicate-name error. A cancelled one
	// made nothing: the sentence stays, to reword or to read again.
	const { dom, doc, read, proposedNow, cards, all } = await watchPage({ ...CONVERSATION_ONCE });
	doc.getElementById("watchFor").onclick();
	await read(WATCH_EXAMPLE);
	await proposedNow("new_trigger", proposedRule(1));
	cardParts(cards("modal")[0]).button("Set it up in this conversation, once").onclick();
	await settled();
	assert.equal(doc.getElementById("watchText").value, "", "set up: the sentence is spent");
	doc.getElementById("watchFor").onclick();
	await read("Every morning at 9, read TODO.md");
	await proposedNow("cron_create", proposedJob(3));
	all["/watch/answer"] = { outcome: "cancelled", line: "cancelled" };
	cardParts(cards("modal")[0]).button("Cancel").onclick();
	await settled();
	assert.equal(doc.getElementById("watchText").value, "Every morning at 9, read TODO.md", "cancelled: the sentence stays, to reword");
	dom.dispose();
});

test("a proposal still waiting when the page opens is drawn once, after the transcript", { timeout: 20_000 }, async () => {
	const history = { messages: [{ role: "user", content: [{ type: "text", text: `Watch for: ${WATCH_EXAMPLE}` }] }] };
	const { dom, doc, cards, send } = await watchPage({ "/watch": listed(proposedRule(1)) }, {}, history);
	assert.equal(cards("feed").length, 1, "one card");
	const feed = doc.getElementById("feed");
	const at = (re: RegExp) => feed.children.findIndex((r: any) => re.test(treeText(r)));
	assert.ok(at(/Watch for: When ~\/build\.done appears/) >= 0 && at(/Watch for: When ~\/build\.done appears/) < at(/Set up this watch\?/), "below the conversation it belongs to");
	send({ type: "agent_end" });
	await settled();
	await dom.poll();
	assert.equal(cards("feed").length, 1, "the next list draws nothing more");
	dom.dispose();
});

test("a sentence queued behind a busy turn waits for its own turn's plan, not the earlier turn's reply", { timeout: 20_000 }, async () => {
	const { dom, doc, read, send, proposedNow, cards } = await watchPage();
	doc.getElementById("watchFor").onclick();
	send({ type: "agent_start" });
	await read(WATCH_EXAMPLE);
	// The earlier turn ends first: its reply is not this sentence's answer.
	send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done with the earlier thing" }] } });
	send({ type: "agent_end" });
	await settled();
	assert.doesNotMatch(treeText(doc.getElementById("watchCards")), /pi needs more/, "no false 'needs more'");
	assert.equal(doc.getElementById("watchStatus").textContent, "pi is reading it…", "still waiting");
	// Then the sentence's own turn: pi echoes it, and the proposal lands in the box.
	send({ type: "agent_start" });
	send({ type: "message_end", message: { role: "user", content: [{ type: "text", text: `Watch for: ${WATCH_EXAMPLE}` }] } });
	await proposedNow("new_trigger", proposedRule(1));
	assert.equal(cards("modal").length, 1, "the card is in the box");
	send({ type: "agent_end" });
	assert.doesNotMatch(treeText(doc.getElementById("watchCards")), /pi needs more/);
	dom.dispose();
});

test("closing the box moves a waiting card into the conversation, where it can still be answered", { timeout: 20_000 }, async () => {
	// The layout rule, pinned in the page's own stylesheet: the body scrolls, the menu does not, the
	// card's buttons stick to the bottom of what is in view.
	const page = PAGE;
	assert.match(page, /#watch\{[^}]*max-height:90dvh;overflow:hidden\}/);
	assert.match(page, /#watch\[open\]\{display:flex;flex-direction:column\}/, "a closed dialog stays closed: the flex layout applies only while it is open");
	assert.match(page, /#watchBody\{overflow:auto;min-height:0;flex:1 1 auto\}/);
	assert.match(page, /#watchCards \.proposal>\.acts:not\(\.others\)\{position:sticky;bottom:0/, "the buttons stick to the bottom of the box, and Other…'s list scrolls");
	const { dom, doc, read, proposedNow, cards, answered } = await watchPage(CONVERSATION_ONCE);
	doc.getElementById("watchFor").onclick();
	await read(WATCH_EXAMPLE);
	await proposedNow("new_trigger", proposedRule(1));
	const dlg = doc.getElementById("watch");
	const waiting = cards("modal")[0];
	assert.equal(cards("feed").length, 0, "while the box is open, the card is only there");
	// Closed by any means (the close button, a click outside, the browser's own Escape): the box
	// closes, and the card that waits for its click goes into the conversation, the same one.
	doc.getElementById("watchClose").onclick();
	assert.equal(dlg.open, false, "the box closes");
	assert.deepEqual(cards("feed"), [waiting], "the waiting card is in the transcript, once");
	assert.equal(dlg._on.cancel, undefined, "nothing is designed around Escape");
	doc.getElementById("watchFor").onclick();
	assert.equal(doc.getElementById("watchCards").children.length, 0, "the box reopens empty: the card stays in the conversation");
	assert.equal(doc.getElementById("watchEx").hidden, false, "with its examples");
	assert.equal(doc.getElementById("watchHow").hidden, false, "and the line that says where the sentence goes");
	assert.equal(doc.getElementById("watchRead").className, "primary", "and Read it as the button to press");
	cardParts(waiting).button("Set it up in this conversation, once").onclick();
	await settled();
	assert.deepEqual(answered(), [{ kind: "rule", id: `dyn-${"1".repeat(32)}`, answer: "Set it up in this conversation, once" }], "answered from the conversation");
	assert.equal(cardParts(waiting).status, "Set up in this conversation, once");
	assert.equal(cards("feed").length, 1, "its receipt is the same card");
	dom.dispose();
});

test("[watch-words] each choice under Other… has its one consequence line tied to its button, and a posting card disables every choice", { timeout: 20_000 }, async () => {
	let release: (v: unknown) => void = () => undefined;
	const pending = new Promise((r) => (release = r));
	const { dom, cards, answered } = await watchPage({ "/watch/answer": pending, "/watch": listed(proposedJob(1)) });
	const el = cards("feed")[0];
	const card = cardParts(el);
	card.button("Other…").onclick();
	assert.equal(card.others.hidden, false);
	for (const c of card.others.children) {
		assert.equal(c.className, "choice");
		assert.deepEqual(c.children.map((x: any) => [x.tag, x.className ?? ""]), [["button", ""], ["div", "choice-note"]]);
		assert.equal(c.children[0]._attrs?.["aria-describedby"], c.children[1].id, "the note describes its button");
	}
	assert.deepEqual(card.otherOptions, ["Set it up, checked first", "Set it up in this conversation"]);
	assert.deepEqual(card.notes, ["Runs in the background; a checker reviews findings before they reach your inbox.", "Runs in the conversation that proposed it; results appear there."]);
	card.button("Set it up, checked first").onclick();
	await settled();
	for (const label of ["Set it up in the background", "Other…", "Set it up, checked first", "Set it up in this conversation", "Cancel"]) assert.equal(card.button(label).disabled, true, `${label} waits for the server`);
	release({ outcome: "set", line: "set up", receipt: "Set up, checked first" });
	await settled();
	await settled();
	assert.deepEqual(answered(), [{ kind: "schedule", id: "cron-11111111", answer: "Set it up, checked first" }]);
	assert.equal(cardParts(el).buttons, 0);
	assert.equal(cardParts(el).status, "Set up, checked first");
	dom.dispose();
});

test("[watch-words] the card's next run is in the page's clock words, follows GET /watch, and goes once it is past", { timeout: 20_000 }, async () => {
	const wasTz = process.env.TZ;
	const realNow = Date.now;
	process.env.TZ = "Asia/Shanghai";
	const start = realNow();
	let shift = new Date("2026-12-09T15:00").getTime() - start;
	Date.now = () => realNow() + shift;
	try {
		const daily = proposedJob(1);
		const monday = proposedJob(2, { schedule: { kind: "cron", expr: "0 9 * * 1" } });
		const rule = proposedRule(3);
		const once = proposedJob(4, { schedule: { kind: "once", at: new Date("2026-12-10T09:00").getTime() } });
		const { dom, cards, send, all } = await watchPage({ "/watch": listed(daily, monday, rule, once) });
		const whenOf = (c: any) => c.children.find((x: any) => x.tag === "dl").children.find((x: any) => x.tag === "dd")._text;
		const [d, m, r, o] = cards("feed");
		assert.equal(whenOf(d), "every day at 09:00 · next tomorrow 09:00");
		assert.doesNotMatch(treeText(d), /\d{4}-\d\d-\d\d/, "no terminal timestamp");
		assert.equal(whenOf(m), "every Monday at 09:00 · next Mon 09:00");
		assert.doesNotMatch(whenOf(r), / · next /, "a rule has no next run");
		assert.equal(whenOf(o), "once · next tomorrow 09:00", "a once says its time once");
		// A later listing moves the words on the card drawn already.
		const card = listed(daily).proposals[0];
		const onceBefore = listed(once).proposals[0];
		all["/watch"] = { proposals: [{ ...card, nextAt: new Date("2026-12-11T09:00").toISOString() }, onceBefore] };
		send({ type: "agent_end" });
		await settled();
		assert.ok(cards("feed")[0] === d, "the same card");
		assert.equal(whenOf(d), "every day at 09:00 · next Fri 09:00");
		// Past its next run, the card says none until a listing says the one after; a once past its
		// time takes the listing's row, which says the time again.
		shift = new Date("2026-12-11T10:00").getTime() - realNow();
		all["/watch"] = { proposals: [{ ...card, nextAt: new Date("2026-12-11T09:00").toISOString() }, ...listed(once).proposals] };
		send({ type: "agent_end" });
		await settled();
		assert.equal(whenOf(d), "every day at 09:00");
		assert.ok(cards("feed").includes(o), "the same once card, still waiting");
		assert.equal(whenOf(o), "once 2026-12-10 09:00", "a once past its time keeps its time");
		dom.dispose();
	} finally {
		Date.now = realNow;
		if (wasTz === undefined) delete process.env.TZ;
		else process.env.TZ = wasTz;
	}
});

test("[watch-words] the receipt is the server's words, and the server's line when it sends none", { timeout: 20_000 }, async () => {
	const { dom, cards, all } = await watchPage({ "/watch/answer": { outcome: "set", line: "set up: x", receipt: "Set up X" }, "/watch": listed(proposedJob(1), proposedJob(2)) });
	const [a, b] = cards("feed");
	cardParts(a).button("Set it up in the background").onclick();
	await settled();
	assert.equal(cardParts(a).status, "Set up X");
	all["/watch/answer"] = { outcome: "set", line: "set up: x" };
	cardParts(b).button("Set it up in the background").onclick();
	await settled();
	assert.equal(cardParts(b).status, "set up: x");
	dom.dispose();
});

test("[watch-words] a card from a server without notes or nextAt still draws its choices", { timeout: 20_000 }, async () => {
	const at = new Date(Date.now() - 60_000).toISOString();
	const old = { kind: "schedule", id: "cron-11111111", session: SESSION_UNDER_TEST, at, label: "todo", rows: [["When", "every day at 09:00"], ["What it does", "read TODO.md"]], options: ["Set it up in the background", "Set it up, checked first", "Cancel"] };
	const { dom, cards } = await watchPage({ "/watch": { proposals: [old] } });
	const card = cardParts(cards("feed")[0]);
	card.button("Other…").onclick();
	assert.deepEqual(card.others.children.map((c: any) => [c.className, c.children.length]), [["choice", 1]], "a plain choice, with no note");
	assert.equal(card.otherOptions[0], "Set it up, checked first");
	assert.match(card.text, /When every day at 09:00 What it does/, "no next run");
	dom.dispose();
});

test("[watch-words] an inbox card of another conversation takes each listing's next run, as a card here does", { timeout: 20_000 }, async () => {
	const away = proposedJob(1, {}, "other-session");
	const at = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
	const card = { ...listed(away).proposals[0], here: true };
	const { dom, doc, send, all } = await watchPage({ "/watch": { proposals: [{ ...card, nextAt: at(2) }] }, "/inbox?": { ...INBOX, cards: [] } });
	const [el] = doc.getElementById("needsSlot").children.filter((c: any) => c.className === "icard decision proposal");
	const whenDd = el.children.find((x: any) => x.tag === "dl").children.find((x: any) => x.tag === "dd");
	const first = whenDd._text;
	assert.match(first, / · next /);
	all["/watch"] = { proposals: [{ ...card, nextAt: at(4) }] };
	send({ type: "agent_end" });
	await settled();
	assert.equal(doc.getElementById("needsSlot").children.filter((c: any) => c.className === "icard decision proposal")[0], el, "the same card");
	assert.match(whenDd._text, / · next /);
	assert.notEqual(whenDd._text, first, "the inbox card follows the listing");
	dom.dispose();
});

test("[watch-words] an inbox card of another conversation says where its result goes without naming this conversation", { timeout: 20_000 }, async () => {
	const away = proposedRule(3, {}, "other-session");
	const scoped = { proposals: [{ ...proposalCard(away, { now: Date.now(), pollSecs: 600, home: "/home/me" })!, here: true }] };
	const { dom, doc } = await watchPage({ "/watch": scoped, "/inbox?": { ...INBOX, cards: [] } });
	const [el] = doc.getElementById("needsSlot").children.filter((c: any) => c.className === "icard decision proposal");
	const card = cardParts(el);
	card.button("Other…").onclick();
	const chat = card.notes[card.otherOptions.indexOf("Set it up in this conversation, every time")];
	assert.match(chat, /the conversation that proposed it/);
	for (const n of card.notes) assert.doesNotMatch(n, /this conversation/, n);
	dom.dispose();
});

test("an ask with no message draws no empty body box", { timeout: 20_000 }, async () => {
	// The wizard's level question is all in the title; the body pre still rendered, a bordered empty
	// box above the choices (verify-ask-choices). Nothing empty earns a frame.
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const doc = (globalThis as any).document;
	doc.getElementById("ask").returnValue = "";
	dom.source().onmessage({ data: JSON.stringify({ type: "extension_ui_request", id: "q-empty", method: "select", title: "Autonomy level for pr-watch", options: ["alpha", "beta"] }) });
	await settled();
	const body = doc.getElementById("askBody");
	assert.equal(body.hidden, true, "no message, no box");
	doc.getElementById("ask")._on.close();
	await settled();
	// A message still draws it.
	dom.source().onmessage({ data: JSON.stringify({ type: "extension_ui_request", id: "q-full", method: "confirm", title: "t", message: "run this" }) });
	await settled();
	assert.equal(body.hidden, false, "a message keeps its box");
	assert.equal(body.textContent, "run this");
	doc.getElementById("ask")._on.close();
	await settled();
	dom.dispose();
});

test("save's row says where the file went and the words open it", { timeout: 20_000 }, async () => {
	// The feedback was a 70-character machine filename with no directory — unparseable, unclickable
	// (header audit). The row now links the artifact itself: what was saved, one click away.
	const dom = stubDom(STATE, { messages: [] }, new Map(), {
		"/export": { success: true, data: { path: "pi-session-x.html", display: "/work/api/pi-session-x.html" } },
		"/key": { key: "k-save" },
	});
	await new Function(pageScript())();
	await dom.started();
	const doc = (globalThis as any).document;
	doc.getElementById("save").onclick();
	await settled();
	const feed = doc.getElementById("feed");
	const link = dom.made.find((m: any) => m.tag === "a" && typeof m.href === "string" && m.href.includes("/file?path="));
	assert.ok(link, "the row links the artifact");
	let up = link;
	while (up?._parent) up = up._parent;
	const inFeed = (n: any): boolean => n === link || (n?.children ?? []).some((c: any) => inFeed(c));
	assert.ok(inFeed(doc.getElementById("feed")), "and the link is in the feed, not just made");
	assert.equal(link.textContent, "/work/api/pi-session-x.html", "where it went, in words");
	assert.equal(link.target, "_blank", "opened beside the conversation, not instead of it");
	assert.match(link.href, /^\/c\/[\w-]+\/file\?path=.+&key=k-save$/, "a navigation carries no header: the address takes the minted key, as every file link here does");
	assert.ok(dom.rendered().includes("saved "), "still the save row");
	dom.dispose();
});

test("a select's choices are rows the whole text fits in, the first checked; the answer is the checked row", { timeout: 20_000 }, async () => {
	// The wizard's level question was a bare native select sized to its longest option: 700px in a
	// 672px dialog at desktop, 831px in 362px on a phone, the option text clipped unreadable and the
	// other levels invisible until the dropdown opened (recipe audit). Rows wrap instead.
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const doc = (globalThis as any).document;
	const long = "report — read, and file findings; nothing is written, nothing is sent, nothing is shared";
	doc.getElementById("ask").returnValue = "";
	dom.source().onmessage({ data: JSON.stringify({ type: "extension_ui_request", id: "q-level", method: "select", title: "Autonomy level for pr-watch", options: [long, "propose — read, and draft changes for you to approve", "full — read, write, and run within its never-rules"] }) });
	await settled();
	assert.equal(doc.getElementById("ask").open, true);
	const field = doc.getElementById("askField");
	assert.ok(!dom.made.some((m: any) => m.tag === "select" && field.children.includes(m)), "no native select to overflow its dialog");
	const radios = dom.made.filter((m: any) => m.tag === "input" && m.type === "radio");
	assert.equal(radios.length, 3, "one row a choice");
	assert.equal(radios[0].checked, true, "the first is the standing answer, as the select's first option was");
	assert.ok(dom.rendered().includes(long), "the whole text of a choice is on the screen, not clipped in a closed dropdown");
	// Nothing touched: the standing answer is the first, as the select's was.
	const answers = () => dom.calls.filter((c) => c.url.includes("/ui-response")).map((c) => c.body);
	radios[1].checked = true;
	if (radios[1].onchange) radios[1].onchange();
	doc.getElementById("ask").returnValue = "ok";
	doc.getElementById("ask")._on.close();
	await settled();
	assert.deepEqual(answers()[0]?.value, "propose — read, and draft changes for you to approve", "the checked row is the answer");
	dom.dispose();
	// Untouched: the first row answers.
	const dom2 = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom2.started();
	dom2.source().onmessage({ data: JSON.stringify({ type: "extension_ui_request", id: "q-two", method: "select", title: "t", options: ["alpha", "beta"] }) });
	await settled();
	(globalThis as any).document.getElementById("ask").returnValue = "ok";
	(globalThis as any).document.getElementById("ask")._on.close();
	await settled();
	const posted = dom2.calls.filter((c) => c.url.includes("/ui-response")).map((c) => c.body);
	assert.equal(posted[0]?.value, "alpha", "untouched, the first row answers");
	dom2.dispose();
});

test("a select titled as the terminal's watch question is a dialog like any other: the page draws a watch only from GET /watch", { timeout: 20_000 }, async () => {
	const { dom, doc, send, cards } = await watchPage();
	send(watchAsk("ask-1", RULE));
	await settled();
	assert.equal(cards("feed").length, 0);
	assert.equal(doc.getElementById("ask").open, true, "the dialog, as any select");
	dom.dispose();
});


const minAgo = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
/** Keep this timestamp on today's date so midnight cannot change the count during a test. */
const todayMinAgo = (min: number) => { const midnight = new Date(); midnight.setHours(0, 0, 0, 0); return new Date(Math.max(Date.now() - min * 60_000, midnight.getTime())).toISOString(); };
/** `min` minutes after local midnight: always today, and distinct for distinct `min`, whatever the clock. "Ago" clamps to midnight and ties near 00:00. */
const todayMinAfter = (min: number) => { const midnight = new Date(); midnight.setHours(0, 0, 0, 0); return new Date(midnight.getTime() + min * 60_000).toISOString(); };
function activityAnswer(): any {
	const runs = [1, 2, 3, 4, 5].map((n) => ({ id: `run-${n}`, kind: "run", source: { id: "cron-1", name: "issue-triage", gone: false }, finishedAt: todayMinAgo(6 - n), ok: true, stopped: false, findings: n === 2 ? 1 : 0, seconds: 5, carded: n <= 3, inboxIds: [], inChat: n <= 3, fromThisConversation: true }));
	const rule = { id: "t-1", kind: "rule", source: { id: "dyn-1", name: "~/build.done appears", gone: false }, finishedAt: todayMinAgo(0), ok: true, stopped: false, findings: 1, seconds: 3, text: "hello, world <img src=x>", carded: false, inboxIds: [`inb-${"c".repeat(32)}`], inChat: false, fromThisConversation: true };
	return { cwd: "/work/api", items: [rule, ...runs.reverse()], more: 0, failed: 0, attention: { decisions: 1, news: 2, newDecisions: [{ id: "inb-d1", cwd: "/work/api", headline: "Ship it?" }], failing: [] } };
}

async function activityPage(answer: any, opts: { secure?: boolean; permission?: string } = {}, answers: Record<string, unknown> = {}) {
	const g = globalThis as any;
	const fired: Array<{ title: string; body: string; tag: string }> = [];
	const notifications: Array<{ onclick?: () => void; close(): void }> = [];
	let asked = 0;
	g.isSecureContext = opts.secure ?? true;
	g.Notification = class {
		static permission = opts.permission ?? "granted";
		static async requestPermission() {
			asked++;
			g.Notification.permission = "granted"; // as a browser does once the person says yes
			return "granted";
		}
		onclick?: () => void;
		constructor(title: string, o: { body: string; tag: string }) {
			fired.push({ title, body: o.body, tag: o.tag });
			notifications.push(this);
		}
		close() {}
	};
	answers["/activity"] = answer;
	const dom = stubDom(STATE, { messages: [] }, new Map(), answers);
	await new Function(pageScript())();
	await dom.started();
	const doc = g.document;
	const slot = () => doc.getElementById("activitySlot");
	const texts = (el: any): string[] => [el._text, ...el.children.flatMap((c: any) => (c && typeof c === "object" ? texts(c) : []))];
	const done = () => {
		dom.dispose();
		delete g.Notification;
		delete g.isSecureContext;
	};
	return { dom, doc, slot, texts, fired, notifications, asked: () => asked, done };
}

test("Today groups adjacent failures without hiding run details or Inbox links", async () => {
	const answer = activityAnswer();
	const failed = { ...answer.items[1], ok: false, error: "probe timed out" };
	const linked = { ...failed, id: "linked", source: { id: "cron-2" }, inboxIds: ["inb-1"] };
	answer.items = [
		failed,
		{ ...failed, id: "again", costUsd: 0.012, warning: "fallback model" },
		{ ...failed, id: "third", seconds: 17 },
		{ ...failed, id: "different", error: "connection refused" },
		{ ...failed, id: "later" },
		{ ...failed, id: "other", source: { ...failed.source, id: "cron-2" } },
		linked,
		{ ...failed, id: "stopped", stopped: true },
		{ ...failed, id: "last" },
	];
	const { slot, texts, done } = await activityPage(answer);
	try {
		slot().children[0]._on.click();
		const rows = slot().children[1].children;
		assert.equal(rows.length, 7);
		const group = texts(rows[0]).join(" ");
		assert.match(group, /issue-triage ×3 · probe timed out/);
		assert.equal(group.split("probe timed out").length, 2);
		assert.match(group, /fallback model.*\$0\.012.*17s/);
		assert.match(texts(rows[1]).join(""), /connection refused/);
		assert.equal(rows[4].dataset.inb, "inb-1");
		assert.match(texts(rows[5]).join(""), /stopped/);
	} finally {
		done();
	}
});

test("the Loops pane's today line opens to list every run and rule result as text", { timeout: 20_000 }, async () => {
	const answer = activityAnswer();
	answer.items.push({ id: "odd", kind: "run", source: { id: 7, name: { evil: "<b>x</b>" }, gone: true }, finishedAt: todayMinAgo(30), ok: false, stopped: false, error: 42, findings: "lots", seconds: "x", carded: true, inboxIds: "no" });
	const { dom, slot, texts, done } = await activityPage(answer);
	try {
		assert.ok(dom.calls.some((c) => c.url.startsWith("/activity?session=")), "asked of the global route");
		const closed = slot();
		assert.equal(closed.children.length, 1, "closed, the strip is its one line");
		const head = closed.children[0];
		assert.match(PAGE, /<aside id="loops"[^>]*>\s*<div><h2>Loops<\/h2><div id="activitySlot"><\/div>/, "the today line lives in the Loops pane");
		assert.match(texts(head).join(""), /^Today: \$0\.00 · \[object Object\] \(removed\) failed ▸$/);
		head._on.click();
		const list = slot().children[1];
		assert.equal(list.children.length, 7, "open, a row for each item");
		const rows = list.children.map((li: any) => texts(li).join("|"));
		assert.match(rows[0], /rule ~\/build\.done appears · matched · in inbox · hello, world <img src=x>/);
		assert.equal(rows.filter((r: string) => r.includes("in chat")).length, 3, "the carded runs of this conversation say they are in it too; a row with no conversation does not");
		assert.equal(list.children[0].dataset.inb, `inb-${"c".repeat(32)}`, "a rule result points at its card");
		assert.match(rows[6], /\[object Object\] \(removed\) · 42/, "a field of any JSON type is drawn as text");
		assert.ok(!dom.made.some((m: any) => m.tag === "img" || m.tag === "b"), "and creates no element");
		head._on.click();
		assert.equal(slot().children.length, 1, "and closes again");
	} finally {
		done();
	}
});

test("the Loops pane's today line says what today cost and whether each loop's latest run is ok", { timeout: 20_000 }, async () => {
	const midnight = new Date();
	midnight.setHours(0, 0, 0, 0);
	const yesterday = new Date(midnight.getTime() - 60_000).toISOString();
	const priced = activityAnswer();
	for (const [n, cost] of [[0, 0.005], [1, 0.0123], [2, 0.02]] as const) priced.items[n].costUsd = cost;
	priced.items.push({ ...priced.items[1], id: "old", finishedAt: yesterday, costUsd: 5 });
	const failing = activityAnswer();
	failing.items.push({ ...failing.items[1], id: "bad", ok: false, error: "model refused", finishedAt: new Date(Date.now() + 1000).toISOString() });
	const quiet = activityAnswer();
	quiet.items = quiet.items.filter((i: any) => i.kind === "rule");
	const checkFailed = activityAnswer();
	checkFailed.items = [{ ...checkFailed.items[0], ok: false, error: "the check failed", text: undefined }];
	// The answer kept the newest items and cut some of today's: every number is a floor.
	const cut = { ...activityAnswer(), more: 40 };
	// It cut only yesterday's: today's numbers are whole.
	const cutYesterday = { ...priced, more: 40 };
	for (const [answer, want] of [
		[{ ...activityAnswer(), items: [] }, "Nothing ran today yet."],
		[quiet, "Today: $0.00 · all ok"],
		[priced, "Today: $0.04 · all ok"],
		[failing, "Today: $0.00 · issue-triage failed"],
		[checkFailed, "Today: $0.00 · rule ~/build.done appears failed"],
		[cut, "Today: $0.00+ · all ok"],
		[{ ...failing, more: 40 }, "Today: $0.00+ · issue-triage failed"],
		[cutYesterday, "Today: $0.04 · all ok"],
	] as const) {
		const { slot, texts, done } = await activityPage(answer);
		try {
			const head = slot().children[0];
			assert.equal(head.className, "strip-head");
			// With nothing in the last day there is no list, so the line opens nothing.
			const empty = !answer.items.length;
			assert.equal(texts(head).join(""), want + (empty ? "" : " ▸"), JSON.stringify(answer.items.map((i: any) => i.id)));
			assert.equal(!!head.disabled, empty, "only a line with a list behind it opens");
			assert.match(texts(head).join("").trimStart(), /^(Today: |Nothing ran today yet\.)/);
		} finally {
			done();
		}
	}
});

test("the Loops pane's today line names each loop whose latest run failed, newest first, and not one that ran fine since", { timeout: 20_000 }, async () => {
	const fail = (id: string, name: string, at: string, kind = "run") => ({ id, kind, source: { id: "src-" + name, name, gone: false }, finishedAt: at, ok: false, stopped: false, error: "boom", findings: 0, inboxIds: [] });
	const withFailures = (...failures: any[]) => {
		const answer = activityAnswer();
		answer.items = [...failures, ...answer.items];
		return answer;
	};
	for (const [answer, want] of [
		[activityAnswer(), "Today: $0.00 · all ok"],
		[withFailures(fail("f1", "dep-watch", todayMinAgo(1))), "Today: $0.00 · dep-watch failed"],
		[withFailures(fail("f1", "b", todayMinAgo(3)), fail("f2", "a", todayMinAgo(2)), fail("f3", "b", todayMinAgo(1))), "Today: $0.00 · b, a failed"],
		[withFailures(fail("f1", "~/x appears", todayMinAgo(1), "rule")), "Today: $0.00 · rule ~/x appears failed"],
		[withFailures(fail("f1", "a", todayMinAfter(1)), fail("f2", "b", todayMinAfter(2)), fail("f3", "c", todayMinAfter(3)), fail("f4", "d", todayMinAfter(4))), "Today: $0.00 · d, c, b +1 more failed"],
		[withFailures(fail("f1", "<b>x</b>", todayMinAgo(1))), "Today: $0.00 · <b>x</b> failed"],
	] as const) {
		const { dom, slot, texts, done } = await activityPage(answer);
		try {
			const head = slot().children[0];
			assert.equal(texts(head).join(""), want + " ▸");
			assert.ok(!dom.made.some((m: any) => m.tag === "b"), "a name is drawn as text and creates no element");
		} finally {
			done();
		}
	}

	const answer = activityAnswer();
	const midnight = new Date(); midnight.setHours(0, 0, 0, 0);
	const t0 = midnight.getTime() + 60_000;
	const recovered = { ...answer.items.find((i: any) => i.kind === "run"), id: "recovered", finishedAt: new Date(t0 + 60_000).toISOString(), ok: true };
	answer.items = [answer.items[0], { ...fail("f1", "issue-triage", todayMinAgo(2)), finishedAt: new Date(t0).toISOString() }, recovered];
	const { slot, texts, done } = await activityPage(answer);
	try {
		const head = slot().children[0];
		assert.equal(texts(head).join(""), "Today: $0.00 · all ok now ▸", "a loop that failed today and ran fine since is ok now");
		head._on.click();
		const failedRow = slot().children[1].children.find((li: any) => li.className.includes("bad") && texts(li).join(" ").includes("boom"));
		assert.ok(failedRow, "the recovered failure remains as a red row in the opened list");
	} finally {
		done();
	}
});

test("[budget] a day the daily budget paused says so on the today line, and its stopped row says why", { timeout: 20_000 }, async () => {
	const reason = "stopped by today's $5.00 daily budget ($2.10 already spent, $0.00 in flight); raise [limits] daily_budget_usd or wait for midnight";
	const paused = (answer: any) => ({ ...answer, attention: { ...answer.attention, budget: { day: "2026-12-09", spent: 5.2, cap: 5 } } });
	const held = activityAnswer();
	held.items.unshift({ ...held.items[1], id: "held", stopped: true, ok: false, error: reason, finishedAt: todayMinAfter(1) });
	const heldAndFailing = activityAnswer();
	heldAndFailing.items.unshift({ ...heldAndFailing.items[1], id: "bad", ok: false, error: "model refused", finishedAt: new Date(Date.now() + 1000).toISOString() });
	for (const [answer, want] of [
		[paused(held), "Today: $0.00 · dispatching is paused until tomorrow ▸"],
		[paused(heldAndFailing), "Today: $0.00 · issue-triage failed · dispatching is paused until tomorrow ▸"],
		[paused({ ...activityAnswer(), items: [] }), "Nothing ran today yet. · dispatching is paused until tomorrow"],
		[held, "Today: $0.00 · all ok ▸"],
	] as const) {
		const { slot, texts, done } = await activityPage(answer);
		try {
			assert.equal(texts(slot().children[0]).join(""), want, "the line reads the answer's attention.budget, and only that");
		} finally {
			done();
		}
	}

	const rows = activityAnswer();
	const stopped = (id: string, extra: any) => ({ ...rows.items[1], id, stopped: true, ok: false, ...extra });
	rows.items = [stopped("budget", { error: reason }), stopped("quit", { error: "aborted" }), stopped("person", { stoppedBy: "person", error: "stopped by a person" }), stopped("bare", {}), stopped("taken", { error: "taken back: a window opened this conversation" })];
	const { slot, texts, done } = await activityPage(rows);
	try {
		slot().children[0]._on.click();
		const lines = slot().children[1].children.map((li: any) => texts(li).join("|"));
		assert.match(lines[0], new RegExp(`issue-triage · ${reason.replace(/[$()[\]]/g, "\\$&")}`), "a budget stop says the budget, in the words /cron runs uses");
		assert.match(lines[1], /issue-triage · stopped · 5s/, "a bare abort, from a quit or a restart, stays stopped");
		assert.match(lines[2], /issue-triage · stopped by you/);
		assert.match(lines[3], /issue-triage · stopped · 5s/);
		assert.match(lines[4], /issue-triage · stopped: taken back: a window opened this conversation · 5s/, "another reason still says the run was stopped");
	} finally {
		done();
	}
});

test("removed-loop activity still has a today line with no current loop or rule", { timeout: 20_000 }, async () => {
	const answer = activityAnswer();
	answer.items = answer.items.filter((i: any) => i.kind === "run").slice(0, 1).map((i: any) => ({ ...i, source: { ...i.source, gone: true } }));
	const state = { ...STATE, automation: { ...STATE.automation, jobs: [], rules: [] } };
	const dom = await startPage(state, { "/conversations": listAnswer(ROWS), "/activity": answer });
	try {
		const head = (globalThis as any).document.getElementById("activitySlot").children[0];
		const summary = head.children.find((c: any) => c.className === "strip-summary");
		assert.equal([summary._text, ...summary.children.map((c: any) => c._text)].join(""), "Today: $0.00 · all ok");
	} finally {
		dom.dispose();
	}
});

test("a project with no loop, rule or activity has no today line", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	// A job that runs in its conversation is no loop: the strip's answer never counts its runs.
	for (const jobs of [[], [{ ...STATE.automation.jobs[0], stateful: false }]]) {
		const answer = { ...activityAnswer(), items: [] };
		const dom = await startPage({ ...STATE, automation: { ...STATE.automation, jobs, rules: [] } }, { "/conversations": listAnswer(ROWS), "/activity": answer });
		try {
			assert.equal(g.document.getElementById("activitySlot").children.length, 0, JSON.stringify(jobs));
		} finally {
			dom.dispose();
		}
	}
});

test("the page names no terminal command: the strip's count of older runs, and a pane with no snapshot yet", { timeout: 20_000 }, async () => {
	const answer = activityAnswer();
	answer.more = 3;
	const { slot, texts, done } = await activityPage(answer);
	try {
		slot().children[0]._on.click();
		const rows = slot().children[1].children.map((li: any) => texts(li).join("|"));
		assert.equal(rows.at(-1), "… 3 more in the last day", "a person on the page has no terminal to type /cron in");
	} finally {
		done();
	}
	const g = globalThis as any;
	const dom = await startPage({ ...STATE, runtime: undefined }, { "/conversations": listAnswer(ROWS) });
	try {
		assert.equal(g.document.getElementById("runtime").textContent, "no snapshot yet");
	} finally {
		dom.dispose();
	}
});

test("[run-warning-visible] a strip row says the run fell back from its pinned model", { timeout: 20_000 }, async () => {
	const answer = activityAnswer();
	answer.items[1] = { ...answer.items[1], warning: "pinned model a/b is unavailable (no auth configured); using fake/fake-model <b>x</b>" };
	const { dom, slot, texts, done } = await activityPage(answer);
	try {
		slot().children[0]._on.click();
		const rows = slot().children[1].children.map((li: any) => texts(li).join("|"));
		assert.match(rows[1], /issue-triage · 0 findings · ! pinned model a\/b is unavailable \(no auth configured\); using fake\/fake-model <b>x<\/b>/);
		assert.doesNotMatch(rows[2], /pinned model/, "a clean run says nothing more");
		assert.ok(!dom.made.some((m: any) => m.tag === "b"), "drawn as text");
	} finally {
		done();
	}
});

test("main has no activity slot and the page has no loop activity label", () => {
	const main = /<main>([\s\S]*?)<\/main>/.exec(PAGE)?.[1] ?? "";
	assert.doesNotMatch(main, /activitySlot/);
	assert.doesNotMatch(PAGE, /loop activity/i);
});

test("the strip draws 96 items open within 200 ms", { timeout: 20_000 }, async () => {
	const answer = activityAnswer();
	answer.items = Array.from({ length: 96 }, (_, i) => ({ ...answer.items[1], id: `run-${i}`, finishedAt: minAgo(i * 15) }));
	const { slot, done } = await activityPage(answer);
	try {
		const t0 = performance.now();
		slot().children[0]._on.click();
		const ms = performance.now() - t0;
		assert.equal(slot().children[1].children.length, 96);
		assert.ok(ms < 200, `drawn in ${ms.toFixed(1)} ms`);
	} finally {
		done();
	}
});

test("the tab title has a dot while this project has a new decision or news, and the app badge is a flag, never a count", { timeout: 20_000 }, async () => {
	const answer = activityAnswer();
	const g = globalThis as any;
	const badges: unknown[][] = [];
	const cleared: number[] = [];
	const was = Object.getOwnPropertyDescriptor(g, "navigator");
	Object.defineProperty(g, "navigator", { configurable: true, value: { setAppBadge: (...a: unknown[]) => void badges.push(a), clearAppBadge: () => void cleared.push(1) } });
	const { dom, doc, done } = await activityPage(answer);
	try {
		assert.equal(doc.title, "• pi-loops");
		assert.ok(badges.length > 0 && badges.every((a) => a.length === 0), `the badge is set with no number: ${JSON.stringify(badges)}`);
		answer.attention = { ...answer.attention, decisions: 0 };
		await dom.poll();
		assert.equal(doc.title, "• pi-loops", "news alone keeps the dot");
		answer.attention = { ...answer.attention, decisions: 4, news: 0 };
		await dom.poll();
		assert.equal(doc.title, "• pi-loops", "a decision alone keeps the dot, and no number");
		assert.equal(cleared.length, 0);
		answer.attention = { ...answer.attention, decisions: 0 };
		await dom.poll();
		assert.equal(doc.title, "pi-loops");
		assert.equal(cleared.length, 1, "nothing new clears the badge");
		assert.ok(badges.every((a) => a.length === 0), JSON.stringify(badges));
	} finally {
		done();
		if (was) Object.defineProperty(g, "navigator", was);
		else delete g.navigator;
	}
});

test("notifications fire only for new decisions while the tab is hidden and switched on", { timeout: 20_000 }, async () => {
	const answer = activityAnswer();
	const { dom, doc, fired, asked, done } = await activityPage(answer, { permission: "default" });
	try {
		assert.equal(asked(), 0, "permission is asked only from the click");
		const toggle = doc.getElementById("notifyMe");
		assert.equal(toggle._text, "Notifications: off");
		await toggle._on.click();
		assert.equal(asked(), 1);
		assert.equal(toggle._text, "Notifications: on");
		answer.attention = { ...answer.attention, newDecisions: [{ id: "inb-d2", cwd: "/work/web", headline: "Merge it?" }, ...answer.attention.newDecisions] };
		await dom.poll();
		assert.equal(fired.length, 0, "a visible tab is not interrupted");
		doc.visibilityState = "hidden";
		answer.attention = { ...answer.attention, news: 9 };
		await dom.poll();
		assert.equal(fired.length, 0, "news never interrupts");
		answer.attention = { ...answer.attention, newDecisions: [{ id: "inb-d3", cwd: "/work/web", headline: "Deploy now?" }, ...answer.attention.newDecisions] };
		await dom.poll();
		assert.deepEqual(fired, [{ title: "A decision needs you", body: "Deploy now?", tag: "d:inb-d3" }], "a decision anywhere on the machine");
		answer.attention = { ...answer.attention, failing: [{ jobId: "cron-1", name: "issue-triage", streak: 3, key: "cron-1:7" }] };
		await dom.poll();
		answer.attention = { ...answer.attention, budget: { day: "2026-11-05", spent: 5.5, cap: 5 } };
		await dom.poll();
		assert.equal(fired.length, 1, "neither repeated failures nor the reached budget interrupts the tab");
		doc.getElementById("tabLoops").onclick({ preventDefault() {} });
		doc.visibilityState = "visible";
	} finally {
		done();
	}
});

test("a decision notification opens its project's exact Inbox finding", { timeout: 20_000 }, async () => {
	const answer = activityAnswer();
	const finding = { ...DECISION_CARD, id: "inb-notified", headline: "Deploy the site?" };
	const answers: Record<string, unknown> = {
		[`/conversations?session=${SESSION_UNDER_TEST}&cwd=%2Fwork%2Fweb`]: listAnswer([], { cwd: "/work/web" }),
		[`/inbox?session=${SESSION_UNDER_TEST}&cwd=%2Fwork%2Fweb`]: { ...INBOX, cwd: "/work/web", cards: [finding] },
		"/conversations?": listAnswer(ROWS),
		"/inbox?": INBOX,
	};
	const { dom, doc, notifications, done } = await activityPage(answer, {}, answers);
	try {
		await doc.getElementById("notifyMe")._on.click();
		doc.visibilityState = "hidden";
		answer.attention = { ...answer.attention, newDecisions: [{ id: finding.id, cwd: "/work/web", headline: finding.headline }] };
		await dom.poll();
		assert.equal(notifications.length, 1);
		notifications[0].onclick?.();
		await settled();
		const picker = doc.getElementById("project");
		assert.equal(picker.value, "/work/web");
		assert.equal(doc.activeElement.dataset.inb, finding.id, "the named decision receives focus");
	} finally {
		done();
	}
});

test("a decision notification refreshes stale project choices before routing", { timeout: 20_000 }, async () => {
	const answer = activityAnswer();
	const finding = { ...DECISION_CARD, id: "inb-late-project", headline: "Refresh this project?" };
	const projects = [
		{ cwd: "/work/api", label: "/work/api", conversations: 3 },
		{ cwd: "/work/new", label: "/work/new", conversations: 1, hasInboxFindings: true },
	];
	const answers: Record<string, unknown> = {
		[`/conversations?session=${SESSION_UNDER_TEST}&cwd=%2Fwork%2Fnew`]: listAnswer([], { cwd: "/work/new", projects }),
		[`/inbox?session=${SESSION_UNDER_TEST}&cwd=%2Fwork%2Fnew`]: { ...INBOX, cwd: "/work/new", cards: [finding] },
		"/conversations?": listAnswer(ROWS, { projects: projects.slice(0, 1) }),
		"/inbox?": INBOX,
	};
	const { dom, doc, notifications, done } = await activityPage(answer, {}, answers);
	try {
		await doc.getElementById("notifyMe")._on.click();
		doc.visibilityState = "hidden";
		answer.attention = { ...answer.attention, newDecisions: [{ id: finding.id, cwd: "/work/new", headline: finding.headline }] };
		answers["/conversations?"] = listAnswer(ROWS, { projects });
		await dom.poll();
		notifications[0].onclick?.();
		await settled();
		assert.equal(doc.getElementById("project").value, "/work/new");
		assert.equal(doc.activeElement.dataset.inb, finding.id);
	} finally {
		done();
	}
});

test("a decision notification for a removed project leaves Inbox on the current project", { timeout: 20_000 }, async () => {
	const answer = activityAnswer();
	const answers: Record<string, unknown> = { "/conversations?": listAnswer(ROWS), "/inbox?": INBOX };
	const { dom, doc, notifications, done } = await activityPage(answer, {}, answers);
	try {
		await doc.getElementById("notifyMe")._on.click();
		doc.visibilityState = "hidden";
		answer.attention = { ...answer.attention, newDecisions: [{ id: "inb-gone", cwd: "/work/web", headline: "Gone?" }] };
		await dom.poll();
		const picker = doc.getElementById("project");
		assert.ok(picker.children.some((option: { value: string }) => option.value === "/work/web"));
		answers["/conversations?"] = listAnswer(ROWS, { projects: [{ cwd: "/work/api", label: "/work/api", conversations: 3 }] });
		notifications[0].onclick?.();
		await settled();
		assert.equal(picker.value, "/work/api");
		assert.ok(!picker.children.some((option: { value: string }) => option.value === "/work/web"));
		assert.equal(doc.body.dataset.pane, "inbox");
		assert.equal(doc.activeElement, doc.getElementById("lscroll"), "a missing card falls back to the Inbox list");
		assert.ok(!dom.calls.some((c) => c.url.includes("cwd=%2Fwork%2Fweb")));
	} finally {
		done();
	}
});

test("a decision notification arriving late does not take focus after the person changes pane", { timeout: 20_000 }, async () => {
	const answer = activityAnswer();
	const answers: Record<string, unknown> = {
		"/conversations?": listAnswer(ROWS, { projects: [{ cwd: "/work/api", label: "/work/api", conversations: 3 }] }),
		"/inbox?": INBOX,
	};
	const { dom, doc, notifications, done } = await activityPage(answer, {}, answers);
	const originalFetch = (globalThis as any).fetch;
	let release: (value: unknown) => void = () => {};
	let requested = false;
	try {
		await doc.getElementById("notifyMe")._on.click();
		doc.visibilityState = "hidden";
		answer.attention = { ...answer.attention, newDecisions: [{ id: "inb-delayed", cwd: "/work/new", headline: "Wait?" }] };
		await dom.poll();
		(globalThis as any).fetch = (url: unknown, opts?: unknown) => String(url).startsWith("/conversations?")
			? new Promise((resolve) => { requested = true; release = resolve; })
			: originalFetch(url, opts);
		notifications[0].onclick?.();
		await until(() => requested, "the project discovery request starts");
		const chat = doc.getElementById("tabChat");
		chat.focus();
		chat.onclick({ preventDefault() {} });
		release({ json: async () => listAnswer(ROWS, { projects: [
			{ cwd: "/work/api", label: "/work/api", conversations: 3 },
			{ cwd: "/work/new", label: "/work/new", conversations: 1 },
		] }) });
		await settled();
		assert.equal(doc.body.dataset.pane, "chat");
		assert.equal(doc.activeElement, chat, "the completed route leaves the person's focus alone");
	} finally {
		(globalThis as any).fetch = originalFetch;
		done();
	}
});

test("a blocked notification switch says the way back, as the insecure one says what it needs", { timeout: 20_000 }, async () => {
	// Denied is the dead end of the permission journey: browsers hide the way back in site settings
	// few people can find, and the switch said only the fact (notify audit). Its sibling — the
	// insecure-context state — carries what it needs in the same breath; this one now does too.
	const { doc, done } = await activityPage(activityAnswer(), { permission: "denied" });
	try {
		const toggle = doc.getElementById("notifyMe");
		assert.match(toggle._text, /blocked for this site/, "the fact first");
		assert.match(toggle._text, /site settings/, "and the way back, since the browser hides it");
		assert.equal(toggle.disabled, true, "and a disabled button is the doing-nothing");
	} finally {
		done();
	}
});

test("on plain http the notification switch says it needs https or localhost and does nothing", { timeout: 20_000 }, async () => {
	const { doc, asked, done } = await activityPage(activityAnswer(), { secure: false });
	try {
		const toggle = doc.getElementById("notifyMe");
		assert.equal(toggle._text, "Notifications need https or localhost");
		assert.equal(toggle.disabled, true);
		await toggle._on.click();
		assert.equal(asked(), 0);
	} finally {
		done();
	}
});

test("the Today disclosure keeps keyboard focus, the exact result and list position through refresh", { timeout: 20_000 }, async () => {
	const answer = activityAnswer();
	const { dom, doc, slot, done } = await activityPage(answer);
	try {
		const header = slot().children[0];
		header.focus();
		header._on.click(); // Enter on a focused button opens and redraws it.
		assert.equal(doc.activeElement, slot().children[0], "opening keeps focus on the header");
		assert.deepEqual(slot().children[0]._focusedWith, { preventScroll: true });
		const list = slot().children[1];
		const result = list.children.find((row: any) => row.dataset.activityId === "t-1");
		assert.equal(result.dataset.inb, `inb-${"c".repeat(32)}`);
		result.focus();
		list.scrollTop = 240;
		answer.items.unshift({ ...answer.items[0], id: "t-2" });

		await dom.poll();
		const refreshed = slot().children[1];
		const sameResult = refreshed.children.find((row: any) => row.dataset.activityId === "t-1");
		assert.ok(sameResult, "the same activity ID is rendered again");
		assert.equal(doc.activeElement, sameResult, "focus follows that result, not its old DOM node");
		assert.deepEqual(sameResult._focusedWith, { preventScroll: true });
		assert.equal(refreshed.scrollTop, 240, "refresh keeps the reader's list position");

		answer.items = answer.items.filter((item: any) => item.id !== "t-1");
		await dom.poll();
		const fallback = slot().children[0];
		assert.equal(doc.activeElement, fallback, "a vanished result returns focus to the enabled header");
		assert.deepEqual(fallback._focusedWith, { preventScroll: true });
		assert.equal(slot().children[1].scrollTop, 240, "row removal also keeps the list position");
	} finally {
		done();
	}
});

test("a today row that leads to a card takes the focus and opens the Inbox on Enter", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const answer = activityAnswer();
	const dom = stubDom(STATE, { messages: [] }, new Map(), { "/activity": answer });
	g.matchMedia = (q: string) => ({ matches: /max-width:(760|900|1100)px/.test(q), addEventListener() {} });
	g.location.hash = "#loops";
	await new Function(pageScript())();
	await dom.started();
	const slot = g.document.getElementById("activitySlot");
	slot.children[0]._on.click();
	const row = slot.children[1].children.find((li: any) => li.dataset.inb);
	assert.equal(row.tabIndex, 0);
	row._on.keydown({ key: "Enter", preventDefault() {} });
	assert.equal(g.document.body.dataset.pane, "inbox");
	dom.dispose();
});

test("the Loops activity row unfolds an older News finding and focuses its exact card", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const older = Array.from({ length: 7 }, (_, i) => ({
		...NEWS_CARD,
		id: `inb-${String(i + 20).padStart(32, "0")}`,
		headline: `older finding ${i}`,
		createdAt: new Date(Date.now() - (i + 2) * 86_400_000).toISOString(),
	}));
	const target = older[6].id;
	const activity = activityAnswer();
	activity.items[0].inboxIds = [target];
	const dom = await startPage(STATE, { "/conversations": listAnswer(ROWS), "/inbox?": { ...INBOX, cards: older }, "/activity": activity });
	try {
		const slot = g.document.getElementById("activitySlot");
		slot.children[0]._on.click();
		const row = slot.children[1].children.find((li: any) => li.dataset.inb === target);
		assert.ok(row, "the activity row carries the exact finding id");
		row._on.click();
		await settled();
		const card = g.document.activeElement;
		assert.equal(card.dataset.inb, target, "the older card is unfolded and focused");
		assert.equal(card.tabIndex, -1, "the article is programmatically focusable");
		assert.deepEqual(card._focusedWith, { preventScroll: true }, "focus itself does not scroll");
		assert.deepEqual(card._scrolledTo, { block: "nearest" }, "then the exact card scrolls into view");
	} finally {
		dom.dispose();
	}
});

test("the Loops activity row reveals a handled reply under folded News", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const roots = Array.from({ length: 7 }, (_, i) => ({
		...NEWS_CARD,
		id: `inb-${String(i + 30).padStart(32, "0")}`,
		headline: `seen newer root ${i}`,
		createdAt: new Date(Date.now() - (i + 1) * 60_000).toISOString(),
	}));
	const root = { ...NEWS_CARD, id: `inb-${"c".repeat(32)}`, headline: "older open root", createdAt: new Date(Date.now() - 20 * 60_000).toISOString() };
	const reply = { ...NEWS_CARD, id: `inb-${"d".repeat(32)}`, headline: "handled reply", status: "claimed", line: "Done.", re: root.id };
	const activity = activityAnswer();
	activity.items[0].inboxIds = [reply.id];
	const dom = await startPage(STATE, { "/conversations": listAnswer(ROWS), "/inbox?": { ...INBOX, cards: [...roots, root], handled: [reply] }, "/activity": activity });
	try {
		const cards = () => g.document.getElementById("cardsSlot").children;
		const card = (id: string) => cards().find((e: any) => e.dataset?.inb === id);
		assert.equal(card(root.id), undefined, "the old root starts folded");
		assert.equal(card(reply.id), undefined, "its handled reply starts absent with the folded thread");
		assert.equal(cards().at(-1)._text, "Show 3 older");
		const slot = g.document.getElementById("activitySlot");
		slot.children[0]._on.click();
		const row = slot.children[1].children.find((li: any) => li.dataset.inb === reply.id);
		row._on.click();
		await settled();
		assert.equal(card(root.id) !== undefined, true, "the older thread root is revealed");
		assert.equal(card(reply.id) !== undefined, true, "the handled reply is rendered under its root");
		assert.equal(g.document.activeElement === card(reply.id), true, "the exact reply receives focus");
		assert.deepEqual(card(reply.id)._focusedWith, { preventScroll: true });
		assert.deepEqual(card(reply.id)._scrolledTo, { block: "nearest" });
	} finally {
		dom.dispose();
	}
});

test("the Loops activity row reveals its card in closed Handled", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const finding = { ...NEWS_CARD, status: "claimed", line: "Done." };
	const activity = activityAnswer();
	activity.items[0].inboxIds = [finding.id];
	const dom = await startPage(STATE, { "/conversations": listAnswer(ROWS), "/inbox?": { ...INBOX, cards: [], handled: [finding] }, "/activity": activity });
	try {
		const slot = g.document.getElementById("activitySlot");
		const card = () => g.document.getElementById("cardsSlot").children.find((e: any) => e.dataset.inb === finding.id);
		assert.equal(card().hidden, true, "settled cards start folded");
		slot.children[0]._on.click();
		const row = slot.children[1].children.find((li: any) => li.dataset.inb === finding.id);
		row._on.click();
		await settled();
		assert.equal(card().hidden, false);
		assert.equal(g.document.activeElement, card());
	} finally {
		dom.dispose();
	}
});

test("the Loops activity row opens its finding in the project shown and focuses that card", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const activity = activityAnswer();
	activity.items[0].inboxIds = [NEWS_CARD.id];
	const answers: Record<string, unknown> = { "/conversations": listAnswer(ROWS), "/inbox?": INBOX, "/activity": activity };
	const dom = await startPage(STATE, answers);
	try {
		const picker = g.document.getElementById("project");
		answers["/conversations"] = listAnswer(ROWS, { cwd: "/work/web" });
		answers["/inbox?"] = { ...INBOX, cwd: "/work/web" };
		answers["/activity"] = { ...activity, cwd: "/work/web" };
		picker.value = "/work/web";
		picker.onchange();
		await settled();
		const slot = g.document.getElementById("activitySlot");
		slot.children[0]._on.click();
		const row = slot.children[1].children.find((li: any) => li.dataset.inb === NEWS_CARD.id);
		row._on.click();
		await settled();
		assert.equal(g.document.activeElement.dataset.inb, NEWS_CARD.id, "the linked finding is focused");
		assert.equal(picker.value, "/work/web", "the picker stays on the project shown");
		assert.equal(dom.calls.filter((c) => c.url.startsWith("/inbox?")).at(-1)?.url, `/inbox?session=${SESSION_UNDER_TEST}&cwd=%2Fwork%2Fweb`, "the inbox stays on that project");
	} finally {
		dom.dispose();
	}
});

test("the Loops activity row refreshes an Inbox that has not seen its finding", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const activity = activityAnswer();
	activity.items[0].inboxIds = [NEWS_CARD.id];
	const answers: Record<string, unknown> = {
		"/conversations": listAnswer(ROWS),
		"/inbox?": { ...INBOX, cards: [] },
		"/activity": activity,
	};
	const dom = await startPage(STATE, answers);
	try {
		assert.equal(g.document.getElementById("cardsSlot").children.length, 0, "the loaded Inbox has no matching card yet");
		const slot = g.document.getElementById("activitySlot");
		slot.children[0]._on.click();
		const row = slot.children[1].children.find((li: any) => li.dataset.inb === NEWS_CARD.id);
		answers["/inbox?"] = { ...INBOX, cards: [NEWS_CARD] };
		const calls = () => dom.calls.filter((c) => c.url.startsWith("/inbox?")).length;
		const before = calls();
		row._on.click();
		await settled();
		assert.equal(calls(), before + 1, "the activity result reads the current Inbox once");
		assert.equal(g.document.activeElement.dataset.inb, NEWS_CARD.id, "the new finding receives focus");
	} finally {
		dom.dispose();
	}
});

test("the Loops activity row drops a delayed result after a newer project selection", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const activity = activityAnswer();
	activity.items[0].inboxIds = [NEWS_CARD.id];
	const answers: Record<string, unknown> = { "/conversations": listAnswer(ROWS), "/inbox?": INBOX, "/activity": activity };
	const dom = await startPage(STATE, answers);
	try {
		const picker = g.document.getElementById("project");
		answers["/conversations"] = listAnswer(ROWS, { cwd: "/work/web" });
		answers["/inbox?"] = { ...INBOX, cwd: "/work/web", cards: [] };
		answers["/activity"] = { ...activity, cwd: "/work/web" };
		picker.value = "/work/web";
		picker.onchange();
		await settled();
		const originalFetch = g.fetch;
		let release: (value: unknown) => void = () => {};
		let blockNextInbox = true;
		g.fetch = (url: unknown, opts?: unknown) => {
			if (blockNextInbox && String(url).startsWith("/inbox?")) {
				blockNextInbox = false;
				return new Promise((resolve) => { release = resolve; });
			}
			return originalFetch(url, opts);
		};
		const slot = g.document.getElementById("activitySlot");
		slot.children[0]._on.click();
		const row = slot.children[1].children.find((li: any) => li.dataset.inb === NEWS_CARD.id);
		row._on.click();
		await until(() => !blockNextInbox, "the finding waits for the Inbox to list it");
		answers["/conversations"] = listAnswer(ROWS, { cwd: "/work/tools" });
		answers["/inbox?"] = { ...INBOX, cwd: "/work/tools", cards: [] };
		picker.value = "/work/tools";
		picker.onchange();
		picker.focus();
		await settled();
		release({ json: async () => ({ ...INBOX, cwd: "/work/web" }) });
		await settled();
		assert.equal(picker.value, "/work/tools", "the newer picker selection remains active");
		assert.equal(g.document.activeElement, picker, "the delayed navigation leaves the picker focused");
	} finally {
		dom.dispose();
	}
});

test("the Loops pane's today line wraps and its rows do not scroll sideways on a phone", () => {
	const src = PAGE;
	assert.match(src, /#activitySlot \.strip-head\{[^}]*min-height:32px[^}]*\}/);
	assert.match(src, /#activitySlot \.strip-summary\{[^}]*min-width:0;overflow-wrap:anywhere\}/);
	assert.match(src, /#activitySlot li \.t\{[^}]*overflow-wrap:anywhere/);
	assert.match(src, /#activitySlot li\[data-inb\]:focus-visible\{outline:2px solid var\(--brand\)/);
	assert.match(src, /#activitySlot ul\{[^}]*overflow-y:auto;overflow-x:hidden/);
	assert.doesNotMatch(src, /#activitySlot ul\{max-height:50vh\}/, "the Loops pane scrolls as one page");
	assert.match(src, /@media \(pointer:coarse\)\{#activitySlot \.strip-head\{height:auto;min-height:44px\}\}/, "the head is at least 44 px and grows when its words wrap");
	assert.match(src, /<title>pi-loops<\/title>/);
});

test("on a touch screen a message's copy button is 44 px each way, taken from its margins and not from the row", () => {
	const src = PAGE;
	const last = (re: RegExp) => [...src.matchAll(new RegExp(re.source, "g"))].at(-1)?.index ?? -1;
	const role = /@media \(pointer:coarse\)\{\.role button\{min-width:44px;min-height:44px;margin:-6px 0\}\}/;
	const work = /@media \(pointer:coarse\)\{details\.work>summary>button\{min-width:44px;min-height:44px;margin:-14px 0\}\}/;
	assert.match(src, role, "a label row: 44 - 2 \u00d7 6 is the 32 px it had on a phone");
	assert.match(src, /@media \(pointer:coarse\) and \(min-width:901px\)\{\.role button\{margin:-13px 0\}\}/, "and 44 - 2 \u00d7 13 the line of text it had wider than 900 px");
	assert.match(src, work, "a work row's summary: 44 - 2 \u00d7 14 is the line of text it had");
	assert.match(src, /@media \(pointer:coarse\)\{details\.work\{overflow-x:clip;overflow-y:visible\}\}/, "and the work row does not clip it back to its 35 px summary");
	assert.ok(src.search(/details\.work\{overflow-x:clip/) > src.search(/details\.work\{[^}]*overflow:hidden/), "after the rule that clips the row");
	// Same specificity as the rules that make them small, so they win by coming after them.
	assert.ok(src.search(role) > last(/\.role button\{min-height:32px\}/), "after the phone's 32 px");
	assert.ok(src.search(work) > last(/details\.work>summary>button\{[^}]*min-height:0/), "after the summary's own rule");
});

test("on a touch screen the copy buttons are drawn in full and a loop row's buttons are thumb-sized", () => {
	const src = PAGE;
	const last = (re: RegExp) => [...src.matchAll(new RegExp(re.source, "g"))].at(-1)?.index ?? -1;
	// Always there with no hover to wait for, so set in the dim colour that reads at 4.5:1, not faded.
	for (const sel of [".role button", "details.work>summary>button", "details.tool>summary>button", "details.card button.copy"]) {
		const esc = sel.replace(/[.>]/g, "\\$&");
		assert.match(src, new RegExp(`@media \\(pointer:coarse\\)\\{${esc}\\{opacity:1\\}\\}`), `${sel}: opacity 1`);
		assert.doesNotMatch(src, new RegExp(`@media \\(pointer:coarse\\)\\{${esc}\\{opacity:\\.`), `${sel}: not faded`);
		assert.match(src, new RegExp(`(?:^|[\\n}])${esc}\\{[^}]*color:var\\(--faint\\)`), `${sel}: in the dim colour`);
	}
	const rows = /@media \(pointer:coarse\)\{\.card button,\.loopx \.acts button,\.loopx \.runline button,\.loopx \.confirm>button\{min-height:40px\}\}/;
	assert.match(src, rows, "a loop row's Run, Pause and the rest get the 40 px every other button there gets");
	assert.ok(src.search(rows) > last(/\.card button,\.role button\{min-height:32px\}/), "after the phone's 32 px");
	assert.ok(src.search(rows) > last(/@media \(max-width:420px\)\{\.loopx \.acts button/), "after the narrow phone's 36 px");
	const copy = /@media \(pointer:coarse\)\{details\.card button\.copy\{min-width:44px;min-height:44px;margin:-14px 0\}\}/;
	assert.match(src, copy, "a loop card's copy button is 44 px each way");
	assert.match(src, /details\.card button\.copy\{[^}]*position:absolute/, "placed absolutely, so the card is as tall as it was");
});

test("a rule result's card names its rule's condition on the origin line", { timeout: 20_000 }, async () => {
	const RULE_CARD = { ...NEWS_CARD, id: "inb-" + "c".repeat(32), headline: "hello, world.", body: "test result: ok", origin: "rule", source: "trigger:local:dynamic", rule: { id: "dyn-1", condition: "when ~/build.done appears" } };
	const { dom, cards, texts } = await inboxPage({ "/inbox?": { ...INBOX, cards: [RULE_CARD, DECISION_CARD] } });
	const rule = cards().find((c: any) => c.dataset.inb === RULE_CARD.id);
	assert.ok(texts(rule).some((t) => t.startsWith("rule when ~/build.done appears")), texts(rule).join("|"));
	dom.dispose();
});


const feedText = () => {
	const walk = (el: any): string => [el._text ?? "", el._html ?? "", ...(el.children ?? []).map(walk)].join(" ");
	return walk((globalThis as any).document.getElementById("feed"));
};

test("a reload that starts while another replays what it held draws each message once, in order", { timeout: 20_000 }, async () => {
	// The shape that drew the conversation twice: a gap starts a reload, and while its /history is
	// out the server's epoch changes, so the events held for the replay carry the new one. Replaying
	// the first starts a second reload, which clears the feed; the replay must not go on drawing the
	// rest into it, or the second reload's history draws them again.
	const state: any = { ...STATE, seq: 5, epoch: "aaa" };
	const history: any = { messages: [{ role: "assistant", content: [{ type: "text", text: "LATE" }] }], seq: 5, epoch: "aaa" };
	const dom = stubDom(state, history);
	const g = globalThis as any;
	const realFetch = g.fetch;
	const answers: any[] = [];
	g.fetch = async (url: unknown, opts?: any) => {
		const r = await realFetch(url, opts);
		if (!String(url).includes("/history") || !answers.length) return r;
		const snap = answers.length > 1 ? answers.shift() : answers[0];
		return { status: 200, json: async () => snap };
	};
	try {
		await new Function(pageScript())();
		await dom.started();
		const send = (ev: unknown) => dom.source().onmessage({ data: JSON.stringify(ev) });
		const before = dom.calls.length;
		answers.push({ ...history, seq: 5, epoch: "aaa" }, { messages: [...history.messages, { role: "user", content: [{ type: "text", text: "LATEQ" }] }], seq: 2, epoch: "bbb" });
		send({ type: "agent_end", seq: 7, epoch: "aaa" });
		state.seq = 2;
		state.epoch = "bbb";
		send({ type: "agent_start", seq: 1, epoch: "bbb" });
		send({ type: "message_end", message: { role: "user", content: [{ type: "text", text: "LATEQ" }] }, seq: 2, epoch: "bbb" });
		await settled();
		const text = feedText();
		assert.equal((text.match(/LATEQ/g) ?? []).length, 1, `the held message is drawn once; the feed: ${text.replace(/\s+/g, " ").trim()}`);
		assert.match(text, /LATE(?!Q)[\s\S]*LATEQ/, "and after the message before it");
		assert.equal(dom.calls.slice(before).filter((c) => c.url.includes("/history")).length, 2, "the second reload still happens: it is what brings the new epoch's messages");
	} finally {
		dom.dispose();
	}
});

test("the terminal's answer arrives as one numbered reread: one reload, with its reason, and no gap after it", { timeout: 20_000 }, async () => {
	const state: any = { ...STATE, seq: 3, epoch: "aaa" };
	const history: any = { messages: [{ role: "user", content: [{ type: "text", text: "QUESTION" }] }], seq: 3, epoch: "aaa" };
	const dom = stubDom(state, history);
	try {
		await new Function(pageScript())();
		await dom.started();
		const send = (ev: unknown) => dom.source().onmessage({ data: JSON.stringify(ev) });
		const before = dom.calls.length;
		history.messages = [...history.messages, { role: "assistant", content: [{ type: "text", text: "ANSWER" }] }];
		history.seq = 4;
		send({ type: "reread", why: "your terminal answered — the conversation above was read again", seq: 4, epoch: "aaa" });
		await settled();
		send({ type: "message_start", seq: 5, epoch: "aaa" });
		await settled();
		const text = feedText();
		assert.equal(dom.calls.slice(before).filter((c) => c.url.includes("/history")).length, 1, "one reload, and the next event is no gap");
		assert.match(text, /your terminal answered/);
		assert.doesNotMatch(text, /reconnected|started over or changed elsewhere/, "the reason is the reread's, not a guess");
		assert.equal((text.match(/ANSWER/g) ?? []).length, 1);
	} finally {
		dom.dispose();
	}
});

test("while the terminal answers, the held line says since when", { timeout: 20_000 }, async () => {
	const since = new Date(Date.now() - 60_000).toISOString();
	const dom = stubDom({ ...STATE, holder: { kind: "terminal", pid: 9, mine: false, delivers: true, aside: false, piLoops: true, turnSince: since } }, { messages: [] });
	try {
		await new Function(pageScript())();
		await dom.started();
		const held = (globalThis as any).document.getElementById("held");
		const words = [held._text, ...held.children.map((c: any) => c._text)].join(" ");
		assert.match(words, /answering since \d/);
	} finally {
		dom.dispose();
	}
});

test("a day of rule results and no runs does not lead with 0 runs", { timeout: 20_000 }, async () => {
	const answer = activityAnswer();
	answer.items = answer.items.filter((i: any) => i.kind === "rule");
	const { slot, texts, done } = await activityPage(answer);
	try {
		assert.equal(texts(slot().children[0]).join(" ").replace(/\s+/g, " ").trim(), "Today: $0.00 · all ok ▸");
	} finally {
		done();
	}
});

test("a held conversation read again shows its three run cards, and a card saved while the page looks is drawn as it lands", { timeout: 20_000 }, async () => {
	const card = (title: string) => ({ role: "pi-loops:view", title, lines: [] });
	const state: any = { ...STATE, seq: 3, epoch: "aaa" };
	const history: any = { messages: [{ role: "user", content: [{ type: "text", text: "start a loop" }] }, card("cron todo · 5s · 0 findings"), card("cron todo · 4s · 1 finding"), card("cron todo FAILED · 2s · <b>500</b>")], seq: 3, epoch: "aaa" };
	const dom = stubDom(state, history);
	try {
		await new Function(pageScript())();
		await dom.started();
		const send = (ev: unknown) => dom.source().onmessage({ data: JSON.stringify(ev) });
		history.seq = 4;
		send({ type: "reread", why: "your terminal answered — the conversation above was read again", seq: 4, epoch: "aaa" });
		await settled();
		const text = feedText();
		assert.equal((text.match(/cron todo/g) ?? []).length, 3, `three cards after the reload; the feed: ${text.replace(/\s+/g, " ").trim()}`);
		assert.match(text, /start a loop[\s\S]*5s · 0 findings[\s\S]*4s · 1 finding[\s\S]*FAILED · 2s · <b>500<\/b>/, "in file order, as text");
		assert.ok(!dom.made.some((m: any) => m.tag === "b"), "a card's text creates no element");
		// A view a terminal drew has columns: its row is the one notice the style sheet keeps in monospace.
		const views = dom.made.filter((m: any) => m.className === "row notice view" && m.children.some((c: any) => String(c._text).includes("cron todo")));
		assert.ok(views.length >= 3, "each card is drawn as a view row");
		send({ type: "entry_appended", entry: { type: "custom", customType: "pi-loops:view", data: { title: "cron todo · 3s · 2 findings", lines: [] } }, seq: 5, epoch: "aaa" });
		send({ type: "entry_appended", entry: { type: "custom", customType: "trigger_result", data: { state: "completed" } }, seq: 6, epoch: "aaa" });
		await settled();
		assert.equal((feedText().match(/cron todo/g) ?? []).length, 4, "the card saved by the page's pi is drawn once; another entry is not");
	} finally {
		dom.dispose();
	}
});

test("the strip says in chat only for a carded run of the conversation on the screen", { timeout: 20_000 }, async () => {
	const answer = activityAnswer();
	answer.items = answer.items.filter((i: any) => i.kind === "run" && i.carded).map((i: any, n: number) => ({ ...i, inChat: n === 0 }));
	const { slot, texts, done } = await activityPage(answer);
	try {
		slot().children[0]._on.click();
		const rows = slot().children[1].children.map((li: any) => texts(li).join("|"));
		assert.deepEqual(rows.map((r: string) => r.includes("in chat")), [true, false, false], "a card another conversation got, or none, is no chat marker");
	} finally {
		done();
	}
});

test("a run card in the transcript and replayed as it landed is drawn once, by its entry id", { timeout: 20_000 }, async () => {
	const state: any = { ...STATE, seq: 3, epoch: "aaa" };
	const history: any = { messages: [{ role: "user", content: [{ type: "text", text: "start a loop" }] }, { role: "pi-loops:view", id: "c9", title: "cron todo · 5s · 0 findings", lines: [] }], seq: 3, epoch: "aaa" };
	const dom = stubDom(state, history);
	try {
		await new Function(pageScript())();
		await dom.started();
		const send = (ev: unknown) => dom.source().onmessage({ data: JSON.stringify(ev) });
		send({ type: "entry_appended", entry: { type: "custom", customType: "pi-loops:view", id: "c9", data: { title: "cron todo · 5s · 0 findings", lines: [] } }, seq: 4, epoch: "aaa" });
		send({ type: "entry_appended", entry: { type: "custom", customType: "pi-loops:view", id: "c10", data: { title: "cron todo · 4s · 1 finding", lines: [] } }, seq: 5, epoch: "aaa" });
		await settled();
		const text = feedText();
		assert.equal((text.match(/5s · 0 findings/g) ?? []).length, 1, "the card already in the transcript is not drawn again");
		assert.equal((text.match(/4s · 1 finding/g) ?? []).length, 1, "a new card is drawn");
		history.messages = [...history.messages, { role: "pi-loops:view", id: "c10", title: "cron todo · 4s · 1 finding", lines: [] }];
		history.seq = 6;
		send({ type: "reread", why: "your terminal answered — the conversation above was read again", seq: 6, epoch: "aaa" });
		await settled();
		assert.equal((feedText().match(/cron todo/g) ?? []).length, 2, "a reload draws each card once again");
	} finally {
		dom.dispose();
	}
});


const LOOP_RUN = `run-${"c".repeat(32)}`;
/** Every element under `root` (the stub's children), depth first. */
const allUnder = (root: any): any[] => [root, ...(root.children ?? []).flatMap((c: any) => (c && typeof c === "object" ? allUnder(c) : []))];
const loopSlot = () => (globalThis as any).document.getElementById("auto").querySelectorAll("[data-loopx]")[0];
const buttonIn = (root: any, label: string) => allUnder(root).find((e) => e.tag === "button" && e._text === label);
const press = (b: any) => b.onclick({ preventDefault() {}, stopPropagation() {} });
const loopState = (job: Record<string, unknown>, rules: unknown[] = []) => ({ ...STATE, automation: { ...STATE.automation, jobs: [{ id: "cron-aaaaaaaa", name: "pr-watch", schedule: "every 15m", stateful: true, enabled: true, prompt: "watch", runs: 12, ...job }], rules } });

test("a running loop row has Stop this run; the confirm opens inline, survives a redraw, and Keep running closes it with nothing sent", { timeout: 20_000 }, async () => {
	const state = loopState({ running: true, run: { runId: LOOP_RUN, since: new Date(Date.now() - 120_000).toISOString() } });
	const dom = await startPage(state, { "/loops/stop": { ok: true, stopping: "run" } });
	try {
		assert.match(textOf(loopSlot()), /running 2m/);
		press(buttonIn(loopSlot(), "Stop this run"));
		assert.match(textOf(loopSlot()), /Stop this run of pr-watch\? Its notes are not updated\. The next run happens on schedule\./);
		assert.equal(buttonIn(loopSlot(), "Stop this run"), undefined, "the confirm takes the button's place");
		await dom.poll();
		assert.ok(buttonIn(loopSlot(), "Stop it"), "the 8-second redraw keeps the confirm open");
		press(buttonIn(loopSlot(), "Keep running"));
		assert.ok(buttonIn(loopSlot(), "Stop this run"));
		assert.doesNotMatch(textOf(loopSlot()), /Stop this run of/);
		assert.equal(dom.calls.filter((c) => c.url.includes("/loops/stop")).length, 0, "Keep running sends nothing");
	} finally {
		dom.dispose();
	}
});

test("Stop it posts the whole run id to /loops/stop; the row says stopping, then stopped by you once the run is gone", { timeout: 20_000 }, async () => {
	const state: any = loopState({ running: true, run: { runId: LOOP_RUN, since: new Date().toISOString() } });
	const dom = await startPage(state, { "/loops/stop": { ok: true, stopping: "run" } });
	try {
		press(buttonIn(loopSlot(), "Stop this run"));
		press(buttonIn(loopSlot(), "Stop it"));
		await settled();
		const sent = dom.calls.filter((c) => c.url.includes("/loops/stop"));
		assert.deepEqual(sent.map((c) => [c.url, c.body, c.headers?.["x-pi-web-token"]]), [["/loops/stop", { runId: LOOP_RUN }, "test-token"]], "not under /c/<session>/: it starts no pi");
		assert.match(textOf(loopSlot()), /stopping…/);
		state.automation.jobs[0] = { ...state.automation.jobs[0], running: false, run: undefined, lastEnd: { runId: LOOP_RUN, stoppedBy: "person" } };
		await dom.poll();
		assert.match(textOf(loopSlot()), /Stopped by you\./, "the record says a person stopped it");
		press(buttonIn(loopSlot(), "OK"));
		assert.doesNotMatch(textOf(loopSlot()), /Stopped by you/);
		// A second run that ended on its own before the stop landed: the row does not claim the stop.
		const next = `run-${"e".repeat(32)}`;
		state.automation.jobs[0] = { ...state.automation.jobs[0], running: true, run: { runId: next, since: new Date().toISOString() } };
		await dom.poll();
		press(buttonIn(loopSlot(), "Stop this run"));
		press(buttonIn(loopSlot(), "Stop it"));
		await settled();
		state.automation.jobs[0] = { ...state.automation.jobs[0], running: false, run: undefined, lastEnd: { runId: next } };
		await dom.poll();
		assert.match(textOf(loopSlot()), /The run ended\./);
		assert.doesNotMatch(textOf(loopSlot()), /Stopped by you/);
	} finally {
		dom.dispose();
	}
});

test("a run that ends while its confirm is open says so; a stop that came too late says the run finished first", { timeout: 20_000 }, async () => {
	const state: any = loopState({ running: true, schedule: "once at 09:00", run: { runId: LOOP_RUN, since: new Date().toISOString() } });
	const dom = await startPage(state, { "/loops/stop": { ok: false, finished: true } });
	try {
		press(buttonIn(loopSlot(), "Stop this run"));
		assert.match(textOf(loopSlot()), /It will not run again by itself\./, "a one-shot's confirm");
		state.automation.jobs[0] = { ...state.automation.jobs[0], running: false, run: undefined };
		await dom.poll();
		assert.match(textOf(loopSlot()), /This run has finished\./);
		assert.equal(buttonIn(loopSlot(), "Stop it"), undefined);
		press(buttonIn(loopSlot(), "OK"));
		state.automation.jobs[0] = { ...state.automation.jobs[0], running: true, run: { runId: `run-${"d".repeat(32)}`, since: new Date().toISOString() } };
		await dom.poll();
		press(buttonIn(loopSlot(), "Stop this run"));
		press(buttonIn(loopSlot(), "Stop it"));
		await settled();
		assert.match(textOf(loopSlot()), /It finished before the stop reached it\./);
	} finally {
		dom.dispose();
	}
});

test("a loop row shows its 30-day signal and one suggestion; Keep and the suggestion post only the job, the key and the choice", { timeout: 20_000 }, async () => {
	const suggestion = { kind: "slower", key: "slower:cron-aaaaaaaa:every 15m", label: "Run hourly instead" };
	const dom = await startPage(loopState({ signal: { findings30d: 6, claimed30d: 0, dismissed30d: 6, quietStreak: 12 }, suggestion }), { "/loops/tune": { ok: true, kept: true } });
	try {
		assert.equal(allUnder(loopSlot()).find((e: any) => /^signal/.test(e.className))?._text, "6 findings in 30 days · 6 dismissed · no findings in the last 12 runs", "only the parts that are not zero");
		assert.ok(buttonIn(loopSlot(), "Run hourly instead"));
		press(buttonIn(loopSlot(), "Keep"));
		await settled();
		assert.deepEqual(dom.calls.filter((c) => c.url === "/loops/tune").map((c) => c.body), [{ jobId: "cron-aaaaaaaa", key: suggestion.key, choice: "keep" }]);
	} finally {
		dom.dispose();
	}
});

test("a loop card offers Pause or Resume except for a proposal; each posts its enabled state", { timeout: 20_000 }, async () => {
	const state: any = loopState({});
	state.automation.jobs.push(
		{ ...state.automation.jobs[0], id: "cron-bbbbbbbb", name: "off", enabled: false },
		{ ...state.automation.jobs[0], id: "cron-cccccccc", name: "proposed", enabled: false, proposed: { id: "proposal" } },
	);
	const dom = await startPage(state, { "/loops/state": { ok: true, enabled: false, line: "paused" } });
	try {
		const buttons = () => (globalThis as any).document.getElementById("auto").querySelectorAll("[data-state]") as any[];
		assert.deepEqual(buttons().map((b) => [b.dataset.state, b._text]), [["cron-aaaaaaaa", "Pause"], ["cron-bbbbbbbb", "Resume"]]);
		press(buttons()[0]);
		await settled();
		press(buttons()[1]);
		await settled();
		assert.deepEqual(dom.calls.filter((c) => c.url === "/loops/state").map((c) => c.body), [
			{ jobId: "cron-aaaaaaaa", enabled: false }, { jobId: "cron-bbbbbbbb", enabled: true },
		]);
	} finally {
		dom.dispose();
	}
});

test("a rule card offers Pause or Resume except for a proposal; each posts its enabled state to /rules/state", { timeout: 20_000 }, async () => {
	const state: any = loopState({});
	state.automation.rules = [
		{ id: "dyn-aaaaaaaa", condition: "build done", action: "print it", enabled: true, fireOnce: false },
		{ id: "dyn-bbbbbbbb", condition: "deploy finished", action: "tell me", enabled: false, fireOnce: true },
		{ id: "dyn-cccccccc", condition: "tests pass", action: "say so", enabled: false, fireOnce: false, proposed: { id: "proposal" } },
	];
	const dom = await startPage(state, { "/rules/state": { ok: true, enabled: false, line: "paused" } });
	try {
		const buttons = () => (globalThis as any).document.getElementById("auto").querySelectorAll("[data-rulestate]") as any[];
		assert.deepEqual(buttons().map((b) => [b.dataset.rulestate, b._text]), [["dyn-aaaaaaaa", "Pause"], ["dyn-bbbbbbbb", "Resume"]], "a proposed rule keeps its Answer instead");
		press(buttons()[0]);
		await settled();
		press(buttons()[1]);
		await settled();
		assert.deepEqual(dom.calls.filter((c) => c.url === "/rules/state").map((c) => c.body), [
			{ ruleId: "dyn-aaaaaaaa", enabled: false }, { ruleId: "dyn-bbbbbbbb", enabled: true },
		]);
	} finally {
		dom.dispose();
	}
});

test("a refused Pause on a rule row says why in the row itself, where a closed card still shows it", { timeout: 20_000 }, async () => {
	const state: any = loopState({});
	state.automation.rules = [{ id: "dyn-aaaaaaaa", condition: "build done", action: "print it", enabled: true, fireOnce: false }];
	const dom = await startPage(state, { "/rules/state": { __status: 404, __body: { error: "no such rule" } } });
	try {
		const auto = () => (globalThis as any).document.getElementById("auto");
		press(auto().querySelectorAll("[data-rulestate]")[0]);
		await settled();
		const html: string = auto()._html;
		const card = html.slice(html.indexOf('data-key="rule:dyn-aaaaaaaa"'));
		const summary = card.slice(0, card.indexOf("</summary>"));
		assert.match(summary, /Could not do that: no such rule/);
	} finally {
		dom.dispose();
	}
});

test("[wake-me] a loop row shows its next wake and its quiet, as the loop asked; each ✕ posts only the job to /loops/wake, as /cron set --wake - does", { timeout: 20_000 }, async () => {
	const at = new Date(Date.now() + 20 * 60_000).toISOString();
	const quietUntil = new Date(Date.now() + 2 * 86_400_000).toISOString();
	const state: any = loopState({ wake: { at, note: "check CI on #12" }, quiet: { until: quietUntil, why: "nothing changes over the weekend" } });
	const dom = await startPage(state, { "/loops/wake": { ok: true, removed: true } });
	try {
		assert.match(textOf(loopSlot()), /next wake .+, asked by the loop: "check CI on #12"/);
		assert.match(textOf(loopSlot()), /quiet until .+, asked by the loop: "nothing changes over the weekend"/);
		const xs = allUnder(loopSlot()).filter((e: any) => e.tag === "button" && e._text === "✕");
		assert.equal(xs.length, 2, "a ✕ on each line");
		assert.equal(dom.calls.filter((c) => c.url === "/loops/wake").length, 0, "drawing them sends nothing");
		press(xs[1]);
		await settled();
		assert.deepEqual(dom.calls.filter((c) => c.url === "/loops/wake").map((c) => [c.url, c.body, c.headers?.["x-pi-web-token"]]), [["/loops/wake", { jobId: "cron-aaaaaaaa" }, "test-token"]], "not under /c/<session>/: it starts no pi");
		await until(() => /Removed\. It runs on its schedule\./.test(textOf(loopSlot())), "the row says what the ✕ did");
		state.automation.jobs[0] = { ...state.automation.jobs[0], wake: undefined, quiet: undefined };
		await dom.poll();
		assert.doesNotMatch(textOf(loopSlot()), /next wake|quiet until|Removed/, "the next draw shows the loop as it is now");
	} finally {
		dom.dispose();
	}
});

test("a loop row is its name, schedule and run on one line; the 30-day line only when it is not zero", { timeout: 20_000 }, async () => {
	const zero = { signal: { findings30d: 0, claimed30d: 0, dismissed30d: 0, quietStreak: 0 }, runs: 0 };
	const dom = await startPage(loopState({ ...zero, name: undefined, label: "cron-5f1c0a2b" }), {});
	try {
		const html = String((globalThis as any).document.getElementById("auto").innerHTML);
		assert.ok(html.includes(
			'<summary><span class="t"><span class="nm"><b>cron-5f1c0a2b</b><span class="m">every 15m</span>' +
			'</span><button data-run="cron-aaaaaaaa">Run</button></span>',
		), "the name and schedule wrap together, with Run at the end of the first line");
		assert.doesNotMatch(html, /runs 0/, "no runs yet: no count");
		assert.equal(allUnder(loopSlot()).filter((e: any) => /^signal/.test(e.className)).length, 0, "nothing in 30 days: no line");
		const css = pageStyle().rest;
		assert.match(css, /details\.card>summary \.t\{[^}]*flex:1 1 0[^}]*flex-wrap:nowrap/, "the row beside ▸ never wraps away from it");
		assert.match(css, /details\.card>summary \.nm\{[^}]*flex-wrap:wrap/);
	} finally {
		dom.dispose();
	}
	const some = await startPage(loopState({ signal: { findings30d: 3, claimed30d: 1, dismissed30d: 0, quietStreak: 0 }, runs: 4 }), {});
	try {
		assert.doesNotMatch(String((globalThis as any).document.getElementById("auto").innerHTML), /runs 4/, "the loop row does not repeat the day's run total");
		assert.equal(allUnder(loopSlot()).find((e: any) => /^signal/.test(e.className))?._text, "3 findings in 30 days · 1 claimed");
	} finally {
		some.dispose();
	}
});

test("a suggestion that changed under the page says so instead of acting; nothing applies itself", { timeout: 20_000 }, async () => {
	const suggestion = { kind: "pause", key: "pause:cron-aaaaaaaa:every 15m", label: "Pause" };
	const dom = await startPage(loopState({ signal: { findings30d: 6, claimed30d: 0, dismissed30d: 6, quietStreak: 0 }, suggestion }), { "/loops/tune": { __status: 409, __body: { error: "the suggestion changed" } } });
	try {
		await dom.poll();
		assert.equal(dom.calls.filter((c) => c.url === "/loops/tune").length, 0, "drawing a suggestion sends nothing");
		press(buttonIn(loopSlot(), "Pause"));
		await settled();
		assert.deepEqual(dom.calls.filter((c) => c.url === "/loops/tune").map((c) => c.body), [{ jobId: "cron-aaaaaaaa", key: suggestion.key, choice: "apply" }]);
		assert.match(textOf(loopSlot()), /The suggestion changed/);
	} finally {
		dom.dispose();
	}
});

test("a rule that waits for a path says what it waits for and when it looks next", { timeout: 20_000 }, async () => {
	const today = new Date();
	const nextLookAt = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 9, 22).toISOString();
	const rule = { id: "dyn-1", condition: "~/build.done appears", action: "tell me", enabled: true, fireOnce: true, waitsFor: "~/build.done", look: "no model call until the file exists", nextLookAt };
	const dom = await startPage({ ...STATE, automation: { ...STATE.automation, rules: [rule, { id: "dyn-2", condition: "the build is green", action: "x", enabled: true }] } }, {});
	try {
		const looks = (globalThis as any).document.getElementById("auto").querySelectorAll("[data-rulelook]");
		assert.equal(looks.length, 1, "only the rule that waits for a path");
		assert.equal(looks[0]._text, "waits for ~/build.done · next look 09:22 · no model call until the file exists", "in the browser's local time, the page's one format");
	} finally {
		dom.dispose();
	}
});

test("the loop row's confirm is built around clicks only, and at 390 px its buttons stack at full width and at least 32 px tall", () => {
	const src = PAGE;
	const row = src.slice(src.indexOf("function drawLoopRow"), src.indexOf("function drawLoopRow") + 4000);
	assert.doesNotMatch(row, /keydown|Escape|key ===/, "no key handler: closing by any means loses nothing");
	const { rest } = pageStyle();
	assert.match(rest, /@media \(max-width:420px\)\{\.loopx \.acts button,\.loopx \.runline button,\.loopx \.confirm>button\{flex:1 1 100%;min-height:36px\}\}/);
	assert.match(rest, /\.loopx \.confirm\{[^}]*overflow-wrap:anywhere/, "long names wrap instead of pushing the panel sideways");
});

test("the strip says a run a person stopped was stopped by you, and any other stop just stopped", { timeout: 20_000 }, async () => {
	const answer = activityAnswer();
	answer.items = [
		{ id: "mine", kind: "run", source: { id: "cron-1", name: "pr-watch", gone: false }, finishedAt: minAgo(1), ok: false, stopped: true, stoppedBy: "person", findings: 0, seconds: 8, carded: false, inboxIds: [] },
		{ id: "quit", kind: "run", source: { id: "cron-1", name: "pr-watch", gone: false }, finishedAt: minAgo(2), ok: false, stopped: true, findings: 0, seconds: 8, carded: false, inboxIds: [] },
	];
	const { slot, texts, done } = await activityPage(answer);
	try {
		slot().children[0]._on.click();
		const rows = slot().children[1].children.map((li: any) => texts(li).join("|"));
		assert.match(rows[0], /pr-watch · stopped by you · 8s/);
		assert.match(rows[1], /pr-watch · stopped · 8s/);
		assert.doesNotMatch(rows[1], /by you/);
	} finally {
		done();
	}
});

test("a click anywhere outside the loop row closes its confirm and sends nothing; a running row says running once", { timeout: 20_000 }, async () => {
	const state = loopState({ running: true, run: { runId: LOOP_RUN, since: new Date().toISOString() } });
	const dom = await startPage(state, {});
	try {
		const doc = (globalThis as any).document;
		const html = doc.getElementById("auto").innerHTML;
		assert.doesNotMatch(html, /running · runs/, "the card's count line leaves running to the row's own line");
		assert.match(textOf(loopSlot()), /running now/);
		press(buttonIn(loopSlot(), "Stop this run"));
		assert.ok(buttonIn(loopSlot(), "Stop it"));
		doc._on.click({ target: { closest: () => null } });
		assert.equal(buttonIn(loopSlot(), "Stop it"), undefined, "closed");
		assert.ok(buttonIn(loopSlot(), "Stop this run"));
		assert.equal(dom.calls.filter((c) => c.url.includes("/loops/stop")).length, 0, "and nothing was sent");
	} finally {
		dom.dispose();
	}
});

/** A time within the hour as the page's clock says it: "21:25", or "tomorrow 00:10" across midnight. */
function soonWords(iso: string): string {
	const at = new Date(iso);
	const hhmm = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
	return at.toDateString() === new Date().toDateString() ? hhmm : `tomorrow ${hhmm}`;
}

test("right after Apply the row's next run and the note say one time, in one format, and the note is set apart from the signal", { timeout: 20_000 }, async () => {
	const stale = new Date(Date.now() + 5 * 60_000).toISOString();
	const nextAt = new Date(Date.now() + 50 * 60_000).toISOString();
	const suggestion = { kind: "slower", key: "slower:cron-aaaaaaaa:every 15m", label: "Run hourly instead" };
	const state: any = loopState({ next: stale, signal: { findings30d: 0, claimed30d: 0, dismissed30d: 0, quietStreak: 12 }, suggestion });
	const dom = await startPage(state, { "/loops/tune": { ok: true, op: "set", line: "now every 1h", schedule: "every 1h", nextAt } });
	try {
		// The answer is in, and the state is refreshed with the new schedule and its computed next time.
		state.automation.jobs[0] = { ...state.automation.jobs[0], schedule: "every 1h", next: nextAt, suggestion: undefined };
		press(buttonIn(loopSlot(), "Run hourly instead"));
		await settled();
		const shown = soonWords(nextAt);
		const html = (globalThis as any).document.getElementById("auto").innerHTML;
		assert.ok(html.includes(`next ${shown}`), `the row's next run is the applied one: ${html.slice(0, 400)}`);
		const note = allUnder(loopSlot()).find((e: any) => e.className === "signal note");
		assert.equal(note?._text, `now every 1h · next ${shown}`, "the note says the same time the same way");
		assert.ok(allUnder(loopSlot()).some((e: any) => e.className === "signal" && e._text === "no findings in the last 12 runs"), "on its own line, apart from the signal");
		assert.match(pageStyle().rest, /\.loopx \.note\{border-top:1px solid var\(--line\)/);
	} finally {
		dom.dispose();
	}
});

test("a loop row's next run is the one in its state: a suggestion's answer does not stand in for it", { timeout: 20_000 }, async () => {
	const stored = new Date(Date.now() + 5 * 60_000).toISOString();
	const suggestion = { kind: "slower", key: "slower:cron-aaaaaaaa:every 15m", label: "Run hourly instead" };
	const state: any = loopState({ next: stored, signal: { findings30d: 0, claimed30d: 0, dismissed30d: 0, quietStreak: 12 }, suggestion });
	const answers: Record<string, unknown> = {};
	const dom = await startPage(state, answers);
	// The answer names the new schedule's next time. The row waits for the state to say it.
	const nextAt = new Date(Date.now() + 60 * 60_000).toISOString();
	answers["/loops/tune"] = { ok: true, op: "set", line: "now every 1h", schedule: "every 1h", nextAt };
	const shown = (iso: string) => "next " + soonWords(iso);
	try {
		state.automation.jobs[0] = { ...state.automation.jobs[0], schedule: "every 1h", suggestion: undefined };
		press(buttonIn(loopSlot(), "Run hourly instead"));
		await settled();
		assert.ok((globalThis as any).document.getElementById("auto").innerHTML.includes(shown(stored)), "the row shows its state's next time");
		// The next draw drops the note, and the row still follows the state.
		await dom.poll();
		const html = (globalThis as any).document.getElementById("auto").innerHTML;
		assert.ok(!html.includes(shown(nextAt)), `the answer's time is not the row's: ${html.slice(0, 400)}`);
		assert.ok(html.includes(shown(stored)), "the row still shows the state's answer");
	} finally {
		dom.dispose();
	}
});

test("a loop row's signal line and its note each take their own line, so the note never runs on after the quiet runs", () => {
	// The loop rows in the side panel are not inside a flex column, so a span would run on inline.
	const html = PAGE;
	assert.match(html, /\.loopx \.signal\{display:block[;}]/);
});


test("the Watch now-check reads common time words as a watch, and a word that only starts like a weekday as nothing", () => {
	const script = pageScript();
	const decl = (name: string) => new RegExp(`^(?:const|function) ${name}\\b.*$`, "m").exec(script)?.[0] ?? "";
	const fn = /^function readsLikeNow[\s\S]*?^}/m.exec(script)?.[0] ?? "";
	const readsLikeNow = new Function(`${decl("WATCH_TIME")}\n${decl("WATCH_WAIT")}\n${fn}\nreturn readsLikeNow;`)() as (s: string) => boolean;
	for (const watch of [
		"remind me in a few minutes to check CI",
		"check CI next week",
		"check CI this afternoon",
		"check CI at nine",
		"review deps quarterly",
		"review deps biweekly",
		"今晚看一下 CI",
		"Every morning at 9, read TODO.md",
		"check CI on Mondays",
		"post a summary on fri",
	]) assert.equal(readsLikeNow(watch), false, watch);
	for (const now of ["run the montage script", "summarize the sunset photos", "check the wedding list", "fix the satellite build", "the ship sunk", "tell everyone the build is fixed"]) assert.equal(readsLikeNow(now), true, now);
});


test("the cost badge waits for a cost, and the composer says only Message pi", { timeout: 20_000 }, async () => {
	for (const [stats, want] of [
		[{ cost: 0, tokens: { total: 0 }, contextUsage: { percent: 0 } }, ""],
		[{ cost: 0.0001, tokens: { total: 400 }, contextUsage: { percent: 0 } }, ""],
		[{ cost: 0.002, tokens: { total: 0 }, contextUsage: { percent: 0 } }, ""],
		[{ cost: 0.002, tokens: { total: 400 }, contextUsage: { percent: 0 } }, "$0.002 · <1k · ctx 0%"],
		[{ cost: 0.0123, tokens: { total: 4200 }, contextUsage: { percent: 3 } }, "$0.012 · 4k · ctx 3%"],
	] as const) {
		const dom = stubDom(STATE, { messages: [] }, new Map(), { "/stats": stats });
		await new Function(pageScript())();
		await dom.started();
		await dom.poll();
		const doc = (globalThis as any).document;
		assert.equal(doc.getElementById("cost").textContent, want, JSON.stringify(stats));
		dom.dispose();
	}
	const src = PAGE;
	assert.ok(src.includes('<textarea id="input" placeholder="Message pi" aria-label="Message pi">'), "/ and @ are left to the pop-ups they open");
});

test("the cost badge takes no room until something is spent, at every width", { timeout: 20_000 }, async () => {
	const dom = stubDom(STATE, { messages: [] }, new Map(), { "/stats": { cost: 0, tokens: { total: 0 }, contextUsage: { percent: 0 } } });
	await new Function(pageScript())();
	await dom.started();
	await dom.poll();
	const doc = (globalThis as any).document;
	assert.equal(doc.getElementById("cost").hidden, true, "nothing spent: no empty pill");
	dom.dispose();
	const crumbs = stubDom(STATE, { messages: [] }, new Map(), { "/stats": { cost: 0.0001, tokens: { total: 400 }, contextUsage: { percent: 0 } } });
	await new Function(pageScript())();
	await crumbs.started();
	await crumbs.poll();
	assert.equal((globalThis as any).document.getElementById("cost").hidden, true, "400 tokens for a hundredth of a cent: still no pill, rather than $0.000 · 0k");
	crumbs.dispose();
	const spent = stubDom(STATE, { messages: [] }, new Map(), { "/stats": { cost: 0.0123, tokens: { total: 4200 }, contextUsage: { percent: 3 } } });
	await new Function(pageScript())();
	await spent.started();
	await spent.poll();
	assert.equal((globalThis as any).document.getElementById("cost").hidden, false, "a cost: the pill");
	spent.dispose();
});

test("a Loops row says each thing once: no prompt peek for a named loop, no quiet under an error, no id or cwd, a rule named by its condition", { timeout: 20_000 }, async () => {
	const rule = { id: "dyn-1", condition: "~/build.done appears", action: "run cargo test", enabled: true, fireOnce: true };
	const long = { ...rule, id: "dyn-2", condition: "x".repeat(100) };
	const named = await startPage(loopState({ prompt: "watch the open PRs", fired: new Date().toISOString(), cwd: "/home/u/api", signal: { findings30d: 0, claimed30d: 0, dismissed30d: 0, quietStreak: 4 }, lastError: "model refused" }, [rule, long]), {});
	try {
		const html = (globalThis as any).document.getElementById("auto").innerHTML;
		const job = html.slice(html.indexOf('data-key="job:'), html.indexOf('data-key="rule:'));
		assert.doesNotMatch(job, /class="m peek">watch the open PRs/, "pr-watch says what it is; its prompt is in the body");
		assert.match(job, /<pre class="full">watch the open PRs<\/pre>/);
		assert.doesNotMatch(job, /\bid cron-|cwd \/home\/u\/api/, "the copy button has the id, the project select the cwd");
		assert.match(job, /<div class="m">last fired /);
		assert.equal(allUnder(loopSlot()).some((e: any) => /no findings in the last/.test(e._text ?? "")), false, "a failing loop's empty runs are its error, said once");
		const rules = html.slice(html.indexOf('data-key="rule:'));
		assert.match(rules, /<b>~\/build\.done appears<\/b><span class="m">once<\/span>/, "the rule's title is what it waits for");
		assert.doesNotMatch(rules.slice(0, rules.indexOf('data-key="rule:dyn-2')), /when ~\/build\.done appears/, "and it is not said again");
		assert.match(rules, /<b>x{80}…<\/b>/);
		assert.match(rules, new RegExp(`<pre class="full">when x{100}</pre>`), "a cut condition is whole in the body");
	} finally {
		named.dispose();
	}
	const unnamed = await startPage(loopState({ name: undefined, prompt: "watch the open PRs" }), {});
	try {
		assert.match((globalThis as any).document.getElementById("auto").innerHTML, /class="m peek">watch the open PRs/, "an unnamed loop is told apart by its prompt");
	} finally {
		unnamed.dispose();
	}
});

test("a proposal read back from the transcript fetches nothing: only one that lands live does; a card drawn before is drawn again once", { timeout: 20_000 }, async () => {
	// A reload of the conversation replays it, the create tools' results included. Read as live, each
	// old result would fetch the watches again.
	const history: any = { messages: [] };
	const { dom, cards, send } = await watchPage({ "/watch": listed(proposedJob(1)) }, {}, history);
	assert.equal(cards("feed").length, 1, "the proposal waits");
	history.messages = [{ role: "toolResult", toolName: "cron_create", toolCallId: "c0", content: [{ type: "text", text: "proposed cron job cron-11111111" }], details: { id: "cron-11111111", proposed: true } }];
	const before = dom.calls.filter((c) => c.url.endsWith("/watch")).length;
	send({ type: "reread", why: "read again", seq: 99, epoch: "x" });
	await settled();
	assert.equal(dom.calls.filter((c) => c.url.endsWith("/watch")).length, before, "no fetch for a result read back");
	assert.equal(cards("feed").length, 1, "and the waiting card is in the transcript drawn again, once");
	assert.equal(cardParts(cards("feed")[0]).status, "", "still waiting");
	dom.dispose();
});


test("the list reads the inbox as one block, what needs you, then news and what was handled, then the conversations, and the starters last", { timeout: 20_000 }, async () => {
	const { dom, cards } = await inboxPage();
	const doc = (globalThis as any).document;
	const [decision, news] = cards();
	assert.ok(doc.getElementById("needsSlot").children.includes(decision), "a decision is under Needs you");
	assert.ok(doc.getElementById("cardsSlot").children.includes(news), "news is under it");
	assert.ok(!doc.getElementById("needsSlot").children.includes(news));
	dom.dispose();
	// The slots are the list's markup: their order is the order a person reads.
	const html = PAGE;
	const scroll = /<div class="lscroll" id="lscroll">([\s\S]*?)\n {2}<\/div>/.exec(html)?.[1] ?? "";
	assert.deepEqual([...scroll.matchAll(/id="([^"]+)"/g)].map((m) => m[1]), ["pausedNote", "failingNote", "loopFilter", "needsSlot", "cardsSlot", "allClear", "convs", "startersSlot"], "loops that cannot run lead the inbox (#437), then loops that keep failing (#464), then one loop's filter (#442); an empty inbox's all-clear stands where its cards would (#484)");
});

/** Every element under el, el first. */
const allOf = (el: any): any[] => [el, ...(el.children ?? []).flatMap((c: any) => (c && typeof c === "object" ? allOf(c) : []))];
/** The Handled heading's toggle in the cards' slot. */
const handledToggle = () => allOf((globalThis as any).document.getElementById("cardsSlot")).find((e: any) => e.tag === "button" && e.className === "grpt");

test("switching Inbox projects clears old cards and ignores delayed list responses", { timeout: 20_000 }, async () => {
	const { dom, answers } = await inboxPage({ "/conversations": listAnswer(ROWS) });
	const g = globalThis as any;
	const doc = g.document;
	const slotText = (id: string) => textOf(doc.getElementById(id));
	const staleCard = { ...DECISION_CARD, id: "inb-" + "d".repeat(32), headline: "STALE_WEB_CARD", cwd: "/work/web" };
	const staleRow = { sessionId: "stale-web", title: "STALE_WEB_ROW", cwd: "/work/web" };
	let resolveInbox!: (value: unknown) => void;
	let resolveList!: (value: unknown) => void;
	answers["/inbox?"] = new Promise((resolve) => { resolveInbox = resolve; });
	answers["/conversations"] = new Promise((resolve) => { resolveList = resolve; });
	const picker = doc.getElementById("project");
	picker.value = "/work/web";
	picker.onchange();
	assert.doesNotMatch(slotText("cardsSlot") + slotText("needsSlot"), /Close #412 as fixed\?/, "old Inbox cards clear as soon as a different project is selected");
	assert.doesNotMatch(slotText("convs"), /fix the cache|release notes|issue triage/, "old conversation rows clear before the new response arrives");
	doc.getElementById("newConv").onclick();
	assert.deepEqual(dom.calls.find((c) => c.url === "/conversations/new")?.body, { cwd: "/work/web" });

	picker.value = "/work/api";
	picker.onchange();
	answers["/inbox?"] = { ...INBOX, cwd: "/work/web", cards: [{ ...staleCard, headline: "Release website notes?" }] };
	answers["/conversations"] = listAnswer([{ ...staleRow, title: "website notes" }], { cwd: "/work/web" });
	picker.value = "/work/web";
	picker.onchange();
	await settled();
	resolveInbox({ __status: 200, __body: { ...INBOX, cwd: "/work/web", cards: [staleCard] } });
	resolveList({ __status: 200, __body: listAnswer([staleRow], { cwd: "/work/web" }) });
	await settled();
	assert.ok(slotText("needsSlot").includes("Release website notes?"), "the current selection keeps its decision");
	assert.doesNotMatch(slotText("needsSlot") + slotText("cardsSlot"), /STALE_WEB_CARD/, "a late Inbox answer from the previous selection is ignored");
	assert.ok(slotText("convs").includes("website notes"), "the current selection keeps its conversation");
	assert.doesNotMatch(slotText("convs"), /STALE_WEB_ROW/, "a late conversation answer from the previous selection is ignored");
	dom.dispose();
});

test("switching Inbox projects keeps a local receipt in its response project", { timeout: 20_000 }, async () => {
	const { dom, cards, click, answers } = await inboxPage({ "/inbox/dismiss": { ok: true, line: "Dismissed here." } });
	const picker = (globalThis as any).document.getElementById("project");
	await click(cards().find((c: any) => c.dataset.inb === NEWS_CARD.id), "Dismiss…");
	await click(cards().filter((c: any) => c.dataset.inb === NEWS_CARD.id).at(-1), "Submit");
	assert.ok(textOf((globalThis as any).document.getElementById("cardsSlot")).includes("Dismissed here."), "the local receipt appears under the Inbox response that received the action");
	answers["/inbox?"] = { ...INBOX, cwd: "/work/web", cards: [] };
	picker.value = "/work/web";
	picker.onchange();
	await settled();
	assert.doesNotMatch(textOf((globalThis as any).document.getElementById("cardsSlot")), /Dismissed here\./, "the API project's local receipt is absent from the website Inbox");
	dom.dispose();
});

test("every group label of the list is a heading: Needs you, News, Handled and Start with a loop are h3, with the same words", { timeout: 20_000 }, async () => {
	const SETTLED = { ...DECISION_CARD, id: "inb-" + "5".repeat(32), status: "claimed", line: "Done · Closed #412." };
	const { dom } = await inboxPage({ "/inbox?": { ...INBOX, handled: [SETTLED] } });
	const heads = (slot: string) => allOf((globalThis as any).document.getElementById(slot)).filter((e: any) => /^grp\b/.test(e.className)).map((e: any) => [e.tag, e.className, textOf(e).trim()]);
	assert.deepEqual(heads("needsSlot"), [["h3", "grp", "Needs you"]]);
	assert.deepEqual(heads("cardsSlot"), [["h3", "grp", "News"], ["h3", "grp", "Handled"]]);
	assert.equal(handledToggle()?.type, "button", "Handled's words are a button inside its heading");
	dom.dispose();
	const starters = await startersPage({}, { ...STATE, messageCount: 3 });
	assert.deepEqual(heads("startersSlot"), [["h3", "grp", "Start with a loop"]]);
	starters.dom.dispose();
	assert.match(PAGE, /\.grp\{margin:0;/, "a heading keeps the label's look: no margin of its own");
});

test("Handled is closed on load: a settled card hides, a yes that can be cancelled stays, and the toggle shows the rest across a redraw", { timeout: 20_000 }, async () => {
	const SETTLED = { ...DECISION_CARD, id: "inb-" + "5".repeat(32), status: "claimed", line: "Done · Closed #412." };
	const WAITING = { ...DECISION_CARD, id: "inb-" + "6".repeat(32), status: "claimed", line: "Waiting to run", cancel: true };
	const { dom, cards } = await inboxPage({ "/inbox?": { ...INBOX, cards: [NEWS_CARD], handled: [SETTLED, WAITING] } });
	const g = globalThis as any;
	const hidden = (id: string) => cards().filter((c: any) => c.dataset.inb === id).at(-1)?.hidden;
	assert.equal(hidden(SETTLED.id), true, "a settled card is out of sight");
	assert.equal(hidden(WAITING.id), false, "a yes the person can still cancel is not");
	assert.equal(hidden(NEWS_CARD.id), false, "news is never folded");
	assert.equal(handledToggle()._attrs?.["aria-expanded"], "false");
	handledToggle().onclick();
	assert.equal(hidden(SETTLED.id), false, "the toggle shows what was handled");
	assert.equal(handledToggle()._attrs?.["aria-expanded"], "true");
	await g.document.getElementById("project").onchange();
	await settled();
	assert.equal(hidden(SETTLED.id), false, "open stays open across the list's redraw");
	handledToggle().onclick();
	assert.equal(hidden(SETTLED.id), true, "and closes again");
	assert.match(PAGE, /\.icard\[hidden\]\{display:none\}/, "a hidden card is not drawn, whatever .icard's display");
	dom.dispose();
});

test("Handled shows the newest cards first and keeps replies with their root", { timeout: 20_000 }, async () => {
	const older = { ...NEWS_CARD, id: "inb-" + "5".repeat(32), status: "claimed", createdAt: "2026-08-01T12:00:00Z", line: "Done" };
	const newer = { ...older, id: "inb-" + "6".repeat(32), createdAt: "2026-08-01T13:00:00Z" };
	const firstReply = { ...newer, id: "inb-" + "7".repeat(32), re: older.id, createdAt: "2026-08-01T14:00:00Z" };
	const nextReply = { ...firstReply, id: "inb-" + "8".repeat(32), createdAt: "2026-08-01T15:00:00Z" };
	const local = { ...NEWS_CARD, createdAt: "2026-08-01T12:30:00Z" };
	const listed = { ...INBOX, cards: [local], handled: [older, newer, firstReply, nextReply] };
	const { dom, cards, click, answers } = await inboxPage({ "/inbox?": listed, "/inbox/dismiss": { ok: true, line: "Dismissed." } });
	await click(latest(cards(), local.id), "Dismiss…");
	answers["/inbox?"] = { ...listed, cards: [] };
	await click(latest(cards(), local.id), "Submit");
	handledToggle().onclick();
	const slot = (globalThis as any).document.getElementById("cardsSlot");
	const visible = slot.children.filter((c: { hidden: boolean; dataset?: { inb?: string } }) => c.dataset?.inb && !c.hidden);
	assert.deepEqual(visible.map((c: { dataset: { inb: string } }) => c.dataset.inb), [newer.id, local.id, older.id, firstReply.id, nextReply.id]);
	dom.dispose();
});

test("under a closed Handled, a card acted on in this page stays for a minute, then folds away", { timeout: 20_000 }, async () => {
	const { dom, cards, click, answers } = await inboxPage({ "/inbox?": { ...INBOX, cards: [NEWS_CARD] }, "/inbox/claim": { ok: true, id: NEWS_CARD.id, line: "Running in the background, in the run that reported it." } });
	const g = globalThis as any;
	const card = () => cards().filter((c: any) => c.dataset.inb === NEWS_CARD.id).at(-1);
	answers["/inbox?"] = { ...INBOX, cards: [], handled: [{ ...NEWS_CARD, status: "claimed", line: "Running" }] };
	await click(card(), "Ask pi to investigate");
	await settled();
	assert.equal(card().hidden, false, "what you just did stays in sight");
	assert.equal(handledToggle()._attrs?.["aria-expanded"], "false", "with Handled closed");
	const realNow = Date.now;
	Date.now = () => realNow() + 61_000;
	try {
		await g.document.getElementById("project").onchange();
		await settled();
		assert.equal(card().hidden, true, "a minute later it is settled, and folds");
	} finally {
		Date.now = realNow;
	}
	dom.dispose();
});

test("the Handled toggle keeps the focus when it is pressed and when the list is drawn again", { timeout: 20_000 }, async () => {
	const SETTLED = { ...DECISION_CARD, id: "inb-" + "5".repeat(32), status: "claimed", line: "Done · Closed #412." };
	const { dom } = await inboxPage({ "/inbox?": { ...INBOX, cards: [NEWS_CARD], handled: [SETTLED] } });
	const g = globalThis as any;
	handledToggle().focus();
	handledToggle().onclick();
	assert.equal(g.document.activeElement, handledToggle(), "the new toggle has the focus, so its state is read out and a second press closes it");
	assert.equal(handledToggle()._attrs?.["aria-expanded"], "true");
	await g.document.getElementById("project").onchange();
	await settled();
	assert.equal(g.document.activeElement, handledToggle(), "and keeps it across the list's redraw");
	dom.dispose();
});

test("under a closed Handled, a thread whose reply is still new stays in sight, and a settled thread folds", { timeout: 20_000 }, async () => {
	const ROOT = { ...DECISION_CARD, id: "inb-" + "c".repeat(32), status: "claimed", line: "Done · Closed #412." };
	const REPLY = { ...NEWS_CARD, id: "inb-" + "d".repeat(32), headline: "The run that closed #412 left a note.", re: ROOT.id };
	const { dom, cards, answers } = await inboxPage({ "/inbox?": { ...INBOX, cards: [REPLY], handled: [ROOT] } });
	const g = globalThis as any;
	const hidden = (id: string) => cards().filter((c: any) => c.dataset.inb === id).at(-1)?.hidden;
	assert.equal(handledToggle()._attrs?.["aria-expanded"], "false", "with Handled closed");
	assert.equal(hidden(ROOT.id), false, "a handled card whose reply is new stays");
	assert.equal(hidden(REPLY.id), false, "and so does the reply under it");
	answers["/inbox?"] = { ...INBOX, cards: [], handled: [ROOT, { ...REPLY, status: "dismissed", line: "Dismissed" }] };
	await g.document.getElementById("project").onchange();
	await settled();
	assert.equal(hidden(ROOT.id), true, "once the reply is settled too, the thread folds");
	assert.equal(hidden(REPLY.id), true);
	dom.dispose();
});

test("under a closed Handled, a card acted on here and not drawn above stays for a minute, then folds away, or is gone when the server lists it nowhere", { timeout: 20_000 }, async () => {
	const { dom, cards, click, answers } = await inboxPage({ "/inbox?": { ...INBOX, cards: [NEWS_CARD] }, "/inbox/claim": { ok: true, id: NEWS_CARD.id, line: "Running in the background, in the run that reported it." } });
	const g = globalThis as any;
	const slot = g.document.getElementById("cardsSlot");
	const drawn = () => allOf(slot).filter((c: any) => c.tag === "article" && c.dataset?.inb === NEWS_CARD.id);
	// Still listed as news, but the oldest and folded under Show N older: the page draws it with what it did, under Handled.
	const others = [1, 2, 3, 4, 5].map((n) => ({ ...NEWS_CARD, id: "inb-" + String(n).repeat(32) }));
	answers["/inbox?"] = { ...INBOX, cards: [NEWS_CARD, ...others] };
	await click(cards().filter((c: any) => c.dataset.inb === NEWS_CARD.id).at(-1), "Ask pi to investigate");
	await settled();
	assert.equal(drawn().length, 1, "drawn once, under Handled");
	assert.equal(drawn()[0].hidden, false, "what you just did stays in sight");
	assert.equal(handledToggle()._attrs?.["aria-expanded"], "false", "with Handled closed");
	const realNow = Date.now;
	Date.now = () => realNow() + 61_000;
	try {
		await g.document.getElementById("project").onchange();
		await settled();
		assert.equal(drawn()[0].hidden, true, "a minute later it folds");
		handledToggle().onclick();
		assert.equal(drawn()[0].hidden, false, "and the toggle shows it");
		handledToggle().onclick();
		answers["/inbox?"] = { ...INBOX, cards: [], handled: [] };
		await g.document.getElementById("project").onchange();
		await settled();
		assert.equal(drawn().length, 0, "listed nowhere and a minute old, it is gone");
	} finally {
		Date.now = realNow;
	}
	dom.dispose();
});

test("a clipped news preview has a measured reading disclosure that keeps its state and focus", { timeout: 20_000 }, async () => {
	const text = "The nightly build failed on the integration step because the cache server refused the connection. ".repeat(3);
	const LONG = { ...NEWS_CARD, id: "inb-" + "7".repeat(32), body: text };
	const FIT = { ...NEWS_CARD, id: "inb-" + "6".repeat(32), body: text };
	const LONG_DECISION = { ...DECISION_CARD, id: "inb-" + "8".repeat(32), body: text, waits: text };
	const QUESTION = { ...DECISION_CARD, id: "inb-" + "9".repeat(32), headline: "nightly asks to run a command", question: { tool: "bash", command: text, reason: "a long command" } };
	const { dom, cards } = await inboxPage({ "/inbox?": { ...INBOX, cards: [LONG_DECISION, QUESTION, LONG, FIT, NEWS_CARD] } });
	const g = globalThis as any;
	const latestCard = (id: string) => cards().filter((c: any) => c.dataset.inb === id).at(-1);
	const body = (id: string) => allOf(latestCard(id)).find((e: any) => e.tag === "p");
	const toggle = (id: string) => allOf(latestCard(id)).find((e: any) => e.tag === "button" && e.className === "news-read");
	const setSize = (p: any, scrollHeight: number, clientHeight: number) => {
		Object.defineProperties(p, { scrollHeight: { configurable: true, value: scrollHeight }, clientHeight: { configurable: true, value: clientHeight } });
	};
	assert.ok(text.length > 180);
	let p = body(LONG.id);
	assert.equal(p._text, text, "the whole text remains selectable");
	assert.deepEqual([p.className, p.tabIndex, p._attrs?.role, p._on?.click, p._on?.keydown], ["ib clamp", undefined, undefined, undefined, undefined], "the paragraph is not a control");
	let button = toggle(LONG.id);
	assert.equal(button.hidden, true, "the control stays hidden until measured");
	assert.equal(button.type, "button");
	assert.equal(button._attrs["aria-controls"], p.id, "the control names its paragraph");
	assert.equal(button._parent.className, "acts", "the reading action shares the card action row");
	assert.ok(button._parent.children[0] === button, "reading comes before actions that respond to the card");
	setSize(p, 80, 60);
	setSize(body(FIT.id), 60, 60);
	dom.resize();
	assert.equal(button.hidden, false, "the clipped preview gets a reading action");
	assert.equal(button._text, "Read more");
	assert.equal(button._attrs["aria-expanded"], "false");
	assert.equal(toggle(FIT.id).hidden, true, "a long body that fits has no visible action");
	assert.equal(toggle(NEWS_CARD.id), undefined, "short text has no control");
	for (const id of [LONG_DECISION.id, QUESTION.id]) {
		const card = latestCard(id);
		assert.ok(!allOf(card).some((e: any) => e.className === "news-read" || /\bclamp\b/.test(e.className)), `${id}: decisions and questions remain whole and have no reading action`);
	}

	button._on.click();
	assert.deepEqual([p.className, button._text, button._attrs["aria-expanded"], button.hidden], ["ib clamp open", "Show less", "true", false], "opening exposes the full text and announces the state");
	button.focus();
	const oldButton = button;
	await g.document.getElementById("project").onchange();
	await settled();
	p = body(LONG.id);
	button = toggle(LONG.id);
	setSize(p, 80, 60);
	assert.ok(button !== oldButton, "the card was redrawn");
	assert.deepEqual([p.className, button._text, button._attrs["aria-expanded"]], ["ib clamp open", "Show less", "true"], "the open state and label survive redraw");
	assert.ok(g.document.activeElement === button, "focus follows the native control");
	assert.deepEqual(button._focusedWith, { preventScroll: true }, "focus does not move the reading position");
	button._on.click();
	assert.deepEqual([p.className, button._text, button._attrs["aria-expanded"]], ["ib clamp", "Read more", "false"], "the reader can collapse it");

	button.focus();
	setSize(p, 60, 60);
	dom.resize();
	assert.equal(button.hidden, true, "a resize hides a now-fitting preview control");
	assert.ok(g.document.activeElement === latestCard(LONG.id), "focus moves to the card when its focused control disappears");
	assert.deepEqual(latestCard(LONG.id)._focusedWith, { preventScroll: true });
	setSize(p, 80, 60);
	dom.resize();
	assert.equal(button.hidden, false, "a later resize restores the control");
	assert.equal(button._attrs["aria-expanded"], "false");
	assert.match(PAGE, /\.icard \.ib\.clamp:not\(\.open\)\{display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden\}/);
	assert.match(PAGE, /\.icard\{[^}]*overflow-wrap:anywhere/);
	dom.dispose();
});

test("/new starts with an empty, focused composer; the draft stays with the conversation it was typed in", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const tab = new Map<string, string>();
	const state: any = { ...STATE, epoch: "e1", seq: 0 };
	const history: any = { messages: [], epoch: "e1", seq: 0 };
	const dom = stubDom(state, history, tab, { "/session/new": { success: true, data: { cancelled: false }, sessionId: "new-id" } });
	await new Function(pageScript() + "\n; globalThis.__pageCommand = pageCommand;")();
	await dom.started();
	const input = g.document.getElementById("input");
	assert.equal(g.document.activeElement, input, "the composer has the focus on load");
	input.value = "half a thought";
	input.oninput();
	g.document.activeElement = undefined;
	g.__pageCommand("/new");
	await settled();
	assert.equal(input.value, "", "the new conversation's box is empty: Enter cannot send the old draft into it");
	assert.equal(g.document.activeElement, input, "and has the focus");
	assert.equal(tab.get(`pi-web-draft:${SESSION_UNDER_TEST}`), "half a thought", "the draft is kept for the conversation it was typed in");
	dom.dispose();
	// Going back to that conversation brings the draft back.
	const back = stubDom(STATE, { messages: [] }, tab);
	await new Function(pageScript())();
	await back.started();
	assert.equal(g.document.getElementById("input").value, "half a thought");
	back.dispose();
});

test("the first message names the conversation at once, and the list is asked again at once", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const dom = stubDom({ ...STATE, sessionName: undefined, messageCount: 0 }, { messages: [] }, new Map(), { "/conversations": listAnswer([]) });
	await new Function(pageScript())();
	await dom.started();
	const title = g.document.getElementById("title");
	assert.equal(title._text, "New conversation");
	const lists = () => dom.calls.filter((c) => c.url.startsWith("/conversations?")).length;
	const before = lists();
	g.document.getElementById("input").value = "fix the flaky\n  cache test";
	await g.document.getElementById("composer").onsubmit({ preventDefault() {} });
	assert.equal(title._text, "fix the flaky cache test", "the header says what was said, not the id");
	await settled();
	assert.ok(lists() > before, "the list is asked for now, not at the next poll");
	const atSend = lists();
	dom.source().onmessage({ data: JSON.stringify({ type: "agent_end" }) });
	await settled();
	assert.ok(lists() > atSend, "and again when the turn ends, once pi has written the conversation");
	dom.dispose();
});

test("an empty conversation offers no undo, compact or resume, and stop takes send's place while a turn runs", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const dom = stubDom({ ...STATE, messageCount: 0 }, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const shown = (id: string) => !g.document.getElementById(id).hidden;
	assert.deepEqual(["undo", "compact", "resume", "send", "stop"].map(shown), [false, false, false, true, false], "nothing said yet: send alone");
	dom.source().onmessage({ data: JSON.stringify({ type: "agent_start" }) });
	assert.deepEqual(["undo", "compact", "resume", "send", "stop"].map(shown), [true, true, true, false, true], "a turn runs: stop in send's slot");
	dom.dispose();
	const said = stubDom({ ...STATE, messageCount: 4 }, { messages: [] });
	await new Function(pageScript())();
	await said.started();
	assert.deepEqual(["undo", "compact", "resume", "send", "stop"].map(shown), [true, true, true, true, false]);
	said.dispose();
});

test("the header is opaque, and on a phone it is one row", () => {
	const { css } = pageStyle();
	assert.match(/(?:^|\n)header\{([^}]*)\}/.exec(css)?.[1] ?? "", /background:var\(--bg\)/, "the feed's top edge is the header's edge");
	const phone = /@media \(max-width:760px\)\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
	assert.match(phone, /header\{[^}]*flex-wrap:nowrap/, "title, pickers and buttons share one row");
	const narrow = /@media \(max-width:760px\)\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
	assert.match(narrow, /header>#model,header>#thinking\{display:none\}/, "on a phone the title has the row: the pickers are in the sheet");
	assert.doesNotMatch(phone, /header>b\{[^}]*flex:1 1 100%/, "the title has no row of its own");
});

test("[no-loops] a project with no loop has no Loops rail, rail button or phone tab, and the list's + Watch for… is the one way to add one (#434)", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const dom = stubDom({ ...STATE, automation: { ...STATE.automation, jobs: [], rules: [] } }, { messages: [] }, new Map(), { "/conversations": listAnswer(ROWS) });
	g.location.hash = "#loops";
	await new Function(pageScript())();
	await dom.started();
	await settled();
	assert.equal(g.document.body.dataset.loops, "none");
	assert.equal(g.document.body.dataset.pane, "inbox", "an address that named the Loops pane goes to Inbox");
	assert.equal(textOf(g.document.getElementById("auto")), "", "no empty pane with a second + Watch for…");
	assert.equal(g.document.getElementById("runtimeBox").hidden, true, "hooks, tools and mcp counts are not what an empty pane is for");
	g.location.hash = "";
	dom.dispose();
	const one = await startPage(STATE, { "/conversations": listAnswer(ROWS) });
	assert.equal(g.document.body.dataset.loops, "some", "a project with a loop shows its rail");
	assert.equal(g.document.getElementById("runtimeBox").hidden, false);
	one.dispose();
	const css = fs.readFileSync(path.join(process.cwd(), "src", "web", "page.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
	assert.match(css, /body\[data-loops=none\] #loops,body\[data-loops=none\] #drawer,body\[data-loops=none\] #tabLoops\{display:none\}/);
	assert.match(css, /body\[data-loops=none\]\{grid-template-columns:56px 300px minmax\(0,1fr\)\}/, "the conversation takes the rail's room");
	// #438: a body selector that sets the columns outside any @media outranks a plain `body` in the
	// phone's rule, so the phone's one column has to name each of them, or a phone gets 56 px panes.
	const all = pageStyle().css.replace(/\/\*[\s\S]*?\*\//g, "");
	let depth = 0, top = "";
	for (const ch of all) {
		if (ch === "{") depth++;
		if (depth <= 1) top += ch; // the declarations of a top-level rule are depth 1
		if (ch === "}") depth--;
	}
	const desk = [...top.matchAll(/(?:^|\})\s*([^{}@]*body[^{}]*)\{[^}]*grid-template-columns/g)].flatMap((m) => m[1].split(",").map((x) => x.trim()));
	assert.ok(desk.length >= 2, "the top-level body column rules are found");
	const phoneBlock = /@media \(max-width:760px\)\{([\s\S]*?)\n\}/.exec(all)?.[1] ?? "";
	const phoneSel = /\n\s*([^{}\n]*)\{grid-template-columns:minmax\(0,1fr\)/.exec(phoneBlock)?.[1].split(",").map((x) => x.trim()) ?? [];
	for (const sel of desk) assert.ok(phoneSel.includes(sel), `the phone's one column also names ${sel}`);
});

test("[no-loops] an active goal keeps the Loops rail in a project with no loop, for the goal box lives in it", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const goal = { condition: "tests pass", status: "pursuing", iterations: 2, lastReason: "" };
	const dom = stubDom({ ...STATE, goal, automation: { ...STATE.automation, jobs: [], rules: [] } }, { messages: [] }, new Map(), { "/conversations": listAnswer(ROWS) });
	g.location.hash = "#loops";
	await new Function(pageScript())();
	await dom.started();
	await settled();
	assert.equal(g.document.body.dataset.loops, "some", "a goal is something the rail is for, loop or no loop");
	assert.equal(g.document.body.dataset.pane, "loops", "an address that named the Loops pane stays there");
	assert.equal(g.document.getElementById("goalBox").hidden, false, "the goal's detail is where it can be read");
	dom.dispose();
});

test("the page's text comes in four sizes, each named once on the root", () => {
	// This reads the style sheet as text, against the usual rule here: the stub DOM computes no
	// styles, so the sheet is the only place a size can be read. It checks values, not formatting.
	const css = fs.readFileSync(path.join(process.cwd(), "src", "web", "page.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
	const tokens = [...css.matchAll(/--fs-([a-z]+):([^;}]+)/g)].map((m) => [m[1], m[2].trim()]);
	assert.deepEqual(tokens, [["xs", "11px"], ["sm", "13px"], ["md", "15px"], ["lg", "18px"]]);
	const token = /^var\(--fs-(xs|sm|md|lg)\)$/;
	const sizes = [...css.matchAll(/font-size:([^;}]+)/g)].map((m) => m[1].trim());
	// A shorthand's size is the word before the family, with its line height after a slash.
	const shorthands = [...css.matchAll(/[{;]font:([^;}]+)/g)]
		.map((m) => m[1].trim())
		.filter((v) => v !== "inherit")
		.map((v) => v.split(/\s+(?=var\(--font-)/)[0].split(/\s+/).pop()!.split("/")[0]);
	assert.ok(sizes.length > 40 && shorthands.length >= 2, "the sheet was read");
	// The pairing code is read off one screen to type into another: twice the large size.
	const off = [...sizes, ...shorthands].filter((v) => !token.test(v) && v !== "calc(var(--fs-lg) * 2)");
	assert.deepEqual(off, [], "every font size is one of the four tokens");
});

test("a paused loop and the slash row the keys are on read at 4.5:1 or more in both themes, and the selected row is not the hover row", () => {
	// Read from the style sheet, as the placeholder's contrast is: the stub computes no styles.
	const { tokens, rest } = pageStyle();
	const scheme = (start: string) => Object.fromEntries([...tokens.slice(tokens.indexOf(start)).split("}")[0].matchAll(/--([a-z0-9-]+):([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
	const rule = (sel: string) => rest.split("}").map((r) => r.replace(/\/\*[\s\S]*?\*\//g, "").trim()).find((r) => r.startsWith(sel + "{"))?.slice(sel.length + 1) ?? "";
	const prop = (decl: string, name: string, t: Record<string, string>) => (new RegExp(`(?:^|;)${name}:([^;]+)`).exec(decl)?.[1].trim() ?? "").replace(/var\(--([a-z0-9-]+)\)/g, (_, k) => t[k]);
	/** An `rgb(r g b / a)` laid over a #rrggbb paper, as #rrggbb. */
	const over = (c: string, paper: string) => {
		if (c.startsWith("#")) return c;
		const [r, g, b, a] = c.replace(/[^\d. ]/g, " ").trim().split(/\s+/).map(Number);
		return "#" + [r, g, b].map((v, i) => Math.round(v * a + parseInt(paper.slice(1 + 2 * i, 3 + 2 * i), 16) * (1 - a)).toString(16).padStart(2, "0")).join("");
	};
	const paused = rule(".card.off,.card.off b,.card.off pre");
	assert.ok(paused, "a paused card has a rule of its own");
	assert.doesNotMatch(paused, /opacity/, "and no opacity on its words");
	const sel = rule("#pop div.sel");
	const hover = rule("#pop div:hover");
	const light = scheme(":root{");
	const dark = { ...light, ...scheme("html[data-theme=dark]{") };
	for (const [name, t] of [["light", light], ["dark", dark]] as const) {
		const ratio = contrast(prop(paused, "color", t), t.panel2);
		assert.ok(ratio >= 4.5, `${name}: a paused card's text is ${ratio.toFixed(2)}:1`);
		const selBg = over(prop(sel, "background", t), t.panel);
		assert.ok(contrast(t.fg, selBg) >= 4.5, `${name}: text on the selected row`);
		assert.notEqual(selBg, over(prop(hover, "background", t), t.panel), `${name}: the selected row is not the hover row`);
	}
});


const FAILED_REPLY = { role: "assistant", content: [], stopReason: "error", errorMessage: "Connection error." };
/** The error rows in the conversation now, as a person reads them. */
const errorRows = (dom: { made: any[] }) => dom.made.filter((m: any) => m.className === "row err" && m._parent === (globalThis as any).document.getElementById("feed")).map(textOf);

test("a reply the model call failed on is one error row with the reason, live and from the transcript, and its retries count on that row", { timeout: 20_000 }, async () => {
	const said = { role: "user", content: [{ type: "text", text: "hello" }] };
	const live = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await live.started();
	const end = (message: unknown) => {
		live.source().onmessage({ data: JSON.stringify({ type: "message_start" }) });
		live.source().onmessage({ data: JSON.stringify({ type: "message_end", message }) });
	};
	end(FAILED_REPLY);
	assert.deepEqual(errorRows(live), ["Error Connection error."], "the reason, the first time it fails");
	end(FAILED_REPLY);
	end(FAILED_REPLY);
	assert.deepEqual(errorRows(live), ["Error Connection error. (tried 3 times)"], "pi's retries count on the one row");
	end({ ...FAILED_REPLY, errorMessage: "401 Unauthorized" });
	end(said);
	end(FAILED_REPLY);
	assert.deepEqual(errorRows(live), ["Error Connection error. (tried 3 times)", "Error 401 Unauthorized", "Error Connection error."], "another reason, or a failure after another message, is a row of its own");
	live.dispose();

	const reloaded = stubDom(STATE, { messages: [said, FAILED_REPLY, FAILED_REPLY, FAILED_REPLY, FAILED_REPLY] });
	await new Function(pageScript())();
	await reloaded.started();
	assert.deepEqual(errorRows(reloaded), ["Error Connection error. (tried 4 times)"], "the same row after a reload");
	reloaded.dispose();
});

test("while pi-loops does not answer the page says so once, keeps what it had and turns off what posts to it; it comes back without a reload", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const { dom, cards, button } = await inboxPage({ "/inbox?": { ...INBOX, cards: [DECISION_CARD] }, "/conversations": listAnswer(ROWS) });
	const at = (id: string) => g.document.getElementById(id);
	await until(() => cards().length > 0 && at("auto").innerHTML.includes("nightly") && textOf(at("convs")) !== "", "the page drew its cards, its loops and its list");
	assert.equal(button(cards().at(-1), "Yes, do it").disabled, false);
	const rail = textOf(at("convs"));

	// pi-loops stops: it tells the page that it stopped this pi itself, and then nothing answers.
	dom.source().onmessage({ data: JSON.stringify({ type: "pi_exit", code: 143, signal: null, stderr: "", asked: true }) });
	const answering = g.fetch;
	g.fetch = async () => { throw new TypeError("Failed to fetch"); };
	await dom.poll();
	await until(() => at("held").hidden === false, "the line above the composer");
	assert.equal(textOf(at("held")), "pi-loops stopped or cannot be reached. Reconnecting…");
	assert.deepEqual(errorRows(dom), [], "a pi that pi-loops stopped itself is no error in the conversation");
	assert.match(at("auto").innerHTML, /nightly/, "the loops it knew stay listed");
	assert.doesNotMatch(at("auto").innerHTML, /not found/);
	assert.match(at("auto").innerHTML, /<button data-run="cron-a" disabled>/, "run is off");
	// The end of a turn asks for the list again, and gets no answer either.
	dom.source().onmessage({ data: JSON.stringify({ type: "agent_end" }) });
	await settled();
	assert.equal(textOf(at("convs")), rail, "the list stays, with nothing said about it");
	assert.equal(textOf(at("sbHost")).trim(), "reconnecting…", "the status bar does not say pi-loops runs");
	assert.equal(at("status")._text, "", "the header's chip says nothing: the line and the status bar have said it");
	assert.equal(at("send").disabled, true, "send is off");
	assert.equal(button(cards().at(-1), "Yes, do it").disabled, true, "and so is a card's Yes");
	assert.equal(at("pausedNote").hidden, false, "the inbox, where Yes is off, says why: a phone and home hide the composer's line (#455)");
	assert.equal(textOf(at("pausedNote")), "pi-loops stopped or cannot be reached. Reconnecting… Actions are off until it answers.");
	at("input").value = "typed while it was away";
	await at("composer").requestSubmit();
	assert.equal(at("input").value, "typed while it was away", "Enter sends nothing and keeps the text");

	// It answers again: the next poll puts everything back.
	g.fetch = answering;
	await dom.poll();
	await until(() => at("held").hidden === true, "the line goes");
	assert.equal(at("pausedNote").hidden, true, "and so does the inbox's");
	assert.equal(at("send").disabled, false);
	assert.equal(button(cards().at(-1), "Yes, do it").disabled, false);
	assert.match(at("auto").innerHTML, /<button data-run="cron-a">/);
	assert.match(textOf(at("sbHost")), /pi-loops/);
	dom.dispose();
});

test("a pi that stopped by itself says so without naming a terminal", { timeout: 20_000 }, async () => {
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	dom.source().onmessage({ data: JSON.stringify({ type: "pi_exit", code: 1, signal: null, stderr: "" }) });
	assert.deepEqual(errorRows(dom), ["pi exited (code 1) it stopped without saying why"]);
	dom.dispose();
});

test("a failing loop stays visible in job status and is not listed under Needs you", { timeout: 20_000 }, async () => {
	const automation = { ...STATE.automation, jobs: [{ ...STATE.automation.jobs[0], failing: 5, lastError: "401 Unauthorized" }, { ...STATE.automation.jobs[0], id: "cron-b", name: "weekly", lastError: "skipped: previous run still active" }] };
	const reason = "<b>synthetic</b> & plain text";
	const failing = [{ id: "cron-a", label: "nightly", streak: 5, lastError: reason }, { id: "cron-c", label: "hourly", streak: 3 }];
	const dom = stubDom({ ...STATE, automation }, { messages: [] }, new Map(), { "/inbox?": { ...INBOX, cards: [], failing } });
	await new Function(pageScript())();
	await dom.started();
	const doc = (globalThis as any).document;
	const needs = doc.getElementById("needsSlot");
	assert.equal(needs.children.length, 0, "without pending decisions, Needs you stays empty");
	assert.match(doc.getElementById("auto").innerHTML, /<span class="bad">failing ×5<\/span>/, "the streak remains visible on its job status");
	assert.ok(!doc.getElementById("auto").innerHTML.includes(reason), "the inbox-only failure preview is gone");
	const cardsHtml = String(doc.getElementById("auto").innerHTML).split("<details");
	assert.match(cardsHtml.find((c) => c.includes('data-key="job:cron-a"'))!, /<span class="bad">failing ×5<\/span>/);
	assert.doesNotMatch(cardsHtml.find((c) => c.includes('data-key="job:cron-b"'))!, /failing ×/, "a last error alone is not a failing loop: the server decides");
	dom.dispose();
});

test("[failing-note] a loop that keeps failing is said at the inbox's top with its last error, lights the dot and the title, and goes when it works again", { timeout: 20_000 }, async () => {
	// #464: an inbox with no card read as all clear while a loop failed run after run.
	const jobs = [
		{ ...STATE.automation.jobs[0], failing: 4, lastError: "provider 500: upstream unavailable" },
		{ ...STATE.automation.jobs[0], id: "cron-b", name: "weekly", lastError: "one failed run" },
		{ ...STATE.automation.jobs[0], id: "cron-c", name: "paused-one", enabled: false, failing: 6, lastError: "off" },
	];
	const state = { ...STATE, automation: { ...STATE.automation, jobs } };
	const quiet = { ...activityAnswer(), attention: { decisions: 0, news: 0, newDecisions: [], failing: [] } };
	const dom = stubDom(state, { messages: [] }, new Map(), { "/inbox?": { ...INBOX, cards: [] }, "/activity?": quiet });
	await new Function(pageScript())();
	await dom.started();
	const doc = (globalThis as any).document;
	const at = (id: string) => doc.getElementById(id);
	try {
		await dom.poll();
		assert.equal(at("failingNote").hidden, false, "the inbox is not all clear");
		assert.equal(textOf(at("failingNote")).replace(/\s+/g, " ").trim(), "nightly has failed 4 times in a row: provider 500: upstream unavailable Open the loop");
		assert.doesNotMatch(textOf(at("failingNote")), /weekly/, "one failed run is not a failing loop: the server decides");
		assert.doesNotMatch(textOf(at("failingNote")), /paused-one/, "a loop a person turned off runs no more, so it fails no more");
		assert.equal(at("railDot").hidden, false, "the Inbox dot is lit");
		assert.equal(doc.title, "• pi-loops", "the tab title has its dot, and no number");
		// The loop works again: the next list has no streak, and the line goes with no click.
		jobs[0] = { ...jobs[0], failing: undefined, lastError: undefined };
		await dom.poll();
		assert.equal(at("failingNote").hidden, true, "a run that works clears it");
		assert.equal(at("railDot").hidden, true);
		assert.equal(doc.title, "pi-loops");
	} finally {
		dom.dispose();
	}
});

test("[all-clear] an empty inbox says what watches and its next run, and goes when anything needs you", { timeout: 20_000 }, async () => {
	// #484: an empty inbox was a blank home, the same as nothing set up or the wrong project.
	const tomorrow = new Date();
	tomorrow.setDate(tomorrow.getDate() + 1);
	tomorrow.setHours(9, 0, 0, 0);
	const later = new Date(tomorrow.getTime() + 2 * 3600_000);
	const jobs: any[] = [{ ...STATE.automation.jobs[0], name: "daily-digest", next: later.toISOString() }];
	const rules: any[] = [];
	const state = { ...STATE, automation: { ...STATE.automation, jobs, rules } };
	const answers: Record<string, unknown> = { "/inbox?": { ...INBOX, cards: [] } };
	const dom = stubDom(state, { messages: [] }, new Map(), answers);
	await new Function(pageScript())();
	await dom.started();
	const doc = (globalThis as any).document;
	const line = () => {
		const el = doc.getElementById("allClear");
		return el.hidden ? "" : textOf(el);
	};
	// A turn's end reads the list and the inbox again, as the poll reads the Loops answer.
	const reread = async () => {
		dom.source().onmessage({ data: JSON.stringify({ type: "agent_end" }) });
		await dom.poll();
	};
	try {
		await reread();
		const at = later.toTimeString().slice(0, 5);
		assert.equal(line(), `Nothing needs you. daily-digest is watching · next tomorrow ${at}.`, "one loop is named");
		assert.equal(doc.getElementById("railDot").hidden, true, "an all-clear lights no dot");
		jobs.push({ ...jobs[0], id: "cron-b", name: "weekly", next: tomorrow.toISOString() });
		jobs.push({ ...jobs[0], id: "cron-c", name: "off-one", enabled: false, next: undefined });
		rules.push({ id: "r1", condition: "a file changes", action: "say so", enabled: true, fireOnce: false });
		await reread();
		assert.equal(line(), "Nothing needs you. 2 loops and 1 rule are watching · next tomorrow 09:00.",
			"several are counted, with the soonest run; a loop turned off does not watch");
		answers["/inbox?"] = { ...INBOX, cards: [NEWS_CARD] };
		await reread();
		assert.equal(line(), "", "news replaces it");
		answers["/inbox?"] = { ...INBOX, cards: [DECISION_CARD] };
		await reread();
		assert.equal(line(), "", "a decision replaces it");
		answers["/inbox?"] = { ...INBOX, cards: [] };
		jobs[0] = { ...jobs[0], failing: 3, lastError: "provider 500" };
		await reread();
		assert.equal(doc.getElementById("failingNote").hidden, false);
		assert.equal(line(), "", "a failing loop is not all clear");
		jobs[0] = { ...jobs[0], failing: undefined, lastError: undefined };
		(state.automation as any).paused = "upgrading";
		await reread();
		assert.equal(doc.getElementById("pausedNote").hidden, false);
		assert.equal(line(), "", "paused loops are not watching");
		delete (state.automation as any).paused;
		jobs[0] = { ...jobs[0], enabled: false };
		jobs[1] = { ...jobs[1], enabled: false };
		rules[0] = { ...rules[0], enabled: false };
		await reread();
		assert.equal(line(), "Nothing needs you, and no loop here is on.", "loops all off are not a project with none");
		jobs.length = 0;
		rules.length = 0;
		await reread();
		assert.equal(line(), "Nothing is watching yet. Use + Watch for… to start a loop.", "no loop is not all clear");
		answers["/inbox?"] = { ...INBOX, cards: [], starters: [{ name: "daily-digest", line: "A digest each morning." }] };
		await reread();
		assert.equal(line(), "", "the starters already say how to begin");
	} finally {
		dom.dispose();
	}
});

test("[all-clear] this conversation's own waiting proposal replaces the line, though its card waits in the transcript (#484)", { timeout: 20_000 }, async () => {
	// #484 says a proposal replaces the all-clear: one proposed here waits in the transcript, not in
	// the inbox, and an escaped box leaves it there — the line must not call that nothing-needed.
	const mine = proposedRule(1);
	const automation = { installed: true, dir: "/loops", inboxNew: 0, jobs: [{ ...STATE.automation.jobs[0], name: "daily-digest" }], rules: [] };
	const { dom, doc, send, all } = await watchPage({ "/watch": { proposals: [] }, "/inbox?": { ...INBOX, cards: [] } }, { automation });
	const el = doc.getElementById("allClear");
	const said = () => (el.hidden ? "" : textOf(el));
	try {
		assert.match(said(), /^Nothing needs you\./, "nothing waiting: the line says what watches");
		all["/watch"] = listed(mine);
		send({ type: "agent_end" });
		await settled();
		assert.equal(said(), "", "a proposal in this conversation needs you as one in the inbox does");
		all["/watch"] = listed();
		send({ type: "agent_end" });
		await settled();
		assert.match(said(), /^Nothing needs you\./, "answered, it needs no one: the line is back");
		// Another conversation's, without one here: the needsSlot count alone replaces it.
		const away = proposedJob(3, {}, "other-session");
		all["/watch"] = { proposals: [{ ...proposalCard(away, { now: Date.now(), pollSecs: 600, home: "/home/me" })!, here: true }] };
		send({ type: "agent_end" });
		await settled();
		assert.equal(said(), "", "another conversation's proposal needs you with none of your own");
	} finally {
		dom.dispose();
	}
});

test(
	"[chat-attention] Chat names what needs you, risky first, no count; a tap opens Inbox (#479)",
	{ timeout: 20_000 },
	async () => {
	const g = globalThis as any;
	const question = { tool: "bash", command: "git push --force origin main", reason: "git push --force on main/master" };
	const headline = "nightly asks to run a command";
	const approval = { ...DECISION_CARD, id: "inb-" + "a".repeat(32), headline, question };
	const actionAsk = { tool: "cron_remove", reason: "changes what pi-loops runs" };
	const action = { ...approval, id: "inb-" + "c".repeat(32), question: actionAsk };
	const decision = { ...DECISION_CARD, id: "inb-" + "b".repeat(32) };
	const failingJob = { ...STATE.automation.jobs[0], name: "release-watch", failing: 4, lastError: "500" };
	const failing = { ...STATE, automation: { ...STATE.automation, jobs: [failingJob] } };
	const lineIn = async (state: unknown, inbox: unknown, more: Record<string, unknown> = {}) => {
		const dom = stubDom(state, { messages: [] }, new Map(), { "/inbox?": inbox, ...more });
		g.location.hash = "";
		await new Function(pageScript())();
		await dom.started();
		await settled();
		const line = g.document.getElementById("chatAttention");
		return { dom, line, said: line.hidden ? "" : line.textContent };
	};
	const cases: Array<[string, unknown, unknown, string]> = [
		["a risky command first, before a newer decision and a failing loop", failing,
			{ ...INBOX, cards: [decision, approval, NEWS_CARD] }, "A risky command waits in Inbox ›"],
		["an approval with no command is a risky action", STATE, { ...INBOX, cards: [decision, action] },
			"A risky action waits in Inbox ›"],
		["a decision before a failing loop", failing, { ...INBOX, cards: [decision] }, "A decision waits in Inbox ›"],
		["a failing loop by its name", failing, { ...INBOX, cards: [NEWS_CARD] }, "release-watch is failing — Inbox ›"],
		["news alone: no line", STATE, { ...INBOX, cards: [NEWS_CARD], away: null }, ""],
		["nothing: no line", STATE, { ...INBOX, cards: [] }, ""],
	];
	for (const [why, state, inbox, words] of cases) {
		const { dom, said } = await lineIn(state, inbox);
		assert.equal(said, words, why);
		assert.doesNotMatch(said, /\d/, "no count (PRODUCT.md principle 6)");
		dom.dispose();
	}
	const away = proposedJob(1, {}, "other-session");
	const proposals = [{ ...listed(away).proposals[0], here: true }];
	const proposal = await lineIn(STATE, { ...INBOX, cards: [] }, { "/watch": { proposals } });
	await until(() => proposal.line.textContent, "the proposal is listed");
	assert.equal(proposal.line.textContent, "A proposal waits in Inbox ›",
		"a proposal of another conversation waits in Needs you");
	proposal.dom.dispose();
	const { dom, line } = await lineIn(failing, { ...INBOX, cards: [approval] });
	try {
		assert.equal(g.document.body.dataset.pane, "chat", "the page stays where it opened (#452)");
		const pushed: string[] = [];
		g.history.pushState = (_s: unknown, _t: string, url: string) => void pushed.push(url);
		line.onclick();
		assert.equal(g.document.body.dataset.pane, "inbox", "a tap goes to the Inbox");
		assert.deepEqual(pushed, ["#inbox"], "as the Inbox tab does: Back returns to the conversation");
	} finally {
		dom.dispose();
	}
	assert.match(PAGE, /<\/header>\s*<button type="button" id="chatAttention" hidden><\/button>/);
	const shared = PAGE.split("@media (max-width:760px){")[0];
	assert.ok(shared.includes("#chatAttention[hidden]{display:none}"));
	assert.ok(shared.includes("#chatAttention:not([hidden]){display:block;"));
	assert.ok(shared.includes("body:not([data-pane=inbox]) #failingNote{display:none}"));
});

test("[chat-attention] the line goes when nothing needs you any more, with no click (#479)", { timeout: 20_000 },
	async () => {
	const jobs = [{ ...STATE.automation.jobs[0], name: "release-watch", failing: 4, lastError: "500" }];
	const state = { ...STATE, automation: { ...STATE.automation, jobs } };
	const dom = stubDom(state, { messages: [] }, new Map(), { "/inbox?": { ...INBOX, cards: [] } });
	await new Function(pageScript())();
	await dom.started();
	const line = (globalThis as any).document.getElementById("chatAttention");
	try {
		await dom.poll();
		assert.equal(line.hidden, false);
		assert.equal(line.textContent, "release-watch is failing — Inbox ›");
		jobs[0] = { ...jobs[0], failing: undefined, lastError: undefined };
		await dom.poll();
		assert.equal(line.hidden, true, "a run that works clears it");
	} finally {
		dom.dispose();
	}
});

test("a send takes the conversation to its end, wherever it was scrolled to", { timeout: 20_000 }, async () => {
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const doc = (globalThis as any).document;
	const feed = doc.getElementById("feed");
	feed.scrollHeight = 2000;
	feed.clientHeight = 600;
	feed.scrollTop = 100;
	feed._on.scroll();
	doc.getElementById("input").value = "sent while reading back";
	await doc.getElementById("composer").requestSubmit();
	assert.equal(feed.scrollTop, 2000, "what was sent is in view");
	assert.equal(doc.getElementById("newer").hidden, true);
	dom.dispose();
});

test("[gate-held-count] a gated loop's row says no model call while its command says the same, with the command whole and when its output last changed; a failing gate says why", { timeout: 20_000 }, async () => {
	const since = new Date(Date.now() - 2 * 3_600_000);
	const hhmm = String(since.getHours()).padStart(2, "0") + ":" + String(since.getMinutes()).padStart(2, "0");
	const state: any = loopState({ gate: { command: "gh pr list --json number,updatedAt", looks: 37, since: since.toISOString() } });
	const dom = await startPage(state, {});
	try {
		assert.match(textOf(loopSlot()), new RegExp("No model call while `gh pr list --json number,updatedAt` says the same · last changed (yesterday )?" + hhmm), "whole: a cut would hide what follows it");
		const yesterdayNoon = new Date();
		yesterdayNoon.setDate(yesterdayNoon.getDate() - 1);
		yesterdayNoon.setHours(12, 0, 0, 0);
		state.automation.jobs[0] = { ...state.automation.jobs[0], gate: { command: "gh pr list", looks: 3, since: yesterdayNoon.toISOString() } };
		await dom.poll();
		assert.match(textOf(loopSlot()), /says the same · last changed yesterday 12:00/, "a change on another day says which day, in the page's one format");
		state.automation.jobs[0] = { ...state.automation.jobs[0], gate: { command: "gh pr list", looks: 0, failing: "timed out after 5s" } };
		await dom.poll();
		assert.match(textOf(loopSlot()), /Gate failing: timed out after 5s; it runs without the gate until it works/);
		assert.doesNotMatch(textOf(loopSlot()), /No model call/);
		state.automation.jobs[0] = { ...state.automation.jobs[0], gate: undefined };
		await dom.poll();
		assert.doesNotMatch(textOf(loopSlot()), /No model call|Gate failing/, "a loop with no gate says nothing of one");
	} finally {
		dom.dispose();
	}
});

test("[upgrade-hold] while the upgrade's pause holds, the page says so above the conversation with a Resume pi-loops button that posts /resume", { timeout: 20_000 }, async () => {
	const hold = "pi-loops is paused after the upgrade, so that a pi that still runs an older pi-loops does not run your loops and rules a second time. An older pi-loops still runs here (pid 4242): close that pi, or end it (kill 4242). The pause ends by itself once no older pi-loops is seen here.";
	const state = { ...STATE, automation: { ...(STATE as any).automation, upgradeHold: hold } };
	const dom = await startPage(state, { "/conversations": listAnswer(ROWS), "/resume": { ok: true, held: true } });
	const doc = (globalThis as any).document;
	await until(() => !doc.getElementById("held").hidden, "the held line is shown");
	const line = doc.getElementById("held");
	assert.match(textOf(line), /paused after the upgrade/);
	assert.match(textOf(line), /\(pid 4242\)/, "the line names the older pi-loops' pid");
	const button = (line.children as any[]).find((c) => c && c.tag === "button");
	assert.ok(button, "a Resume pi-loops button");
	assert.equal(button._text ?? button.textContent, "Resume pi-loops");
	await button.onclick();
	await until(() => dom.calls.some((c) => c.url === "/resume"), "it posts /resume");
	const call = dom.calls.find((c) => c.url === "/resume")!;
	assert.equal(call.headers?.["x-pi-web-token"], "test-token", "behind the token");
});

test("/sessions lists each session with the page's own time words and its first words cut in characters", async () => {
	const g = globalThis as any;
	const dom = stubDom(STATE, { messages: [] });
	const realFetch = g.fetch;
	const startedAt = new Date(Date.now() - 3 * 3_600_000).toISOString();
	const first = "😀".repeat(90);
	g.fetch = async (url: unknown, opts: any) => (String(url).includes("/sessions") ? { json: async () => ({ sessions: [{ id: "abcdef0123456789-rest", startedAt, first, current: true }] }) } : realFetch(url, opts));
	await new Function(pageScript())();
	await dom.started();
	const doc = g.document;
	const input = doc.getElementById("input");
	input.value = "/sessions";
	input.onkeydown({ key: "Enter", shiftKey: false, preventDefault() {} });
	await settled();
	const text = textOf(doc.getElementById("feed"));
	assert.match(text, /abcdef0123456789  (?!\d{4}-\d\d-\d\dT)\S[^[]*  \[this one\]  /, `the page's time words, not pi's UTC stamp: ${text}`);
	assert.ok(text.includes(`  ${"😀".repeat(80)}…`), "cut at 80 characters, never half an emoji");
	assert.ok(!text.includes(startedAt.slice(0, 16)), "the stored stamp is not shown");
	g.fetch = realFetch;
	dom.dispose();
});

test("[find-results] a new search replaces the last one's results, the count says what is shown, and Escape closes the bar (#431)", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const dom = stubDom(STATE, { messages: [] });
	const realFetch = g.fetch;
	const hits = (n: number, word: string) => Array.from({ length: n }, (_, i) => ({ role: "user", when: Date.now(), excerpt: `${word} ${i}` }));
	g.fetch = async (url: unknown, opts: any) => {
		if (String(url).includes("/find")) {
			const q = JSON.parse(opts.body).q;
			return { json: async () => ({ hits: q === "many" ? hits(50, "many") : hits(2, "few") }) };
		}
		return realFetch(url, opts);
	};
	await new Function(pageScript())();
	await dom.started();
	const doc = g.document;
	const feedRows = (cls: string) => doc.getElementById("feed").children.filter((c: any) => String(c.className).split(" ").includes(cls));
	const search = async (q: string) => {
		doc.getElementById("findq").value = q;
		doc.getElementById("findq").oninput();
		await new Promise((r) => setTimeout(r, 300));
		await settled();
	};
	doc.getElementById("find").onclick();
	await search("many");
	assert.equal(feedRows("hit").length, 20);
	assert.equal(doc.getElementById("findn").textContent, "50+ hits, first 20 shown", "the server stops at 50 and the page shows 20");
	await search("few");
	assert.equal(feedRows("hit").length, 2, "the last search's rows are gone");
	assert.equal(feedRows("notice").length, 1, "one search, one heading");
	assert.equal(doc.getElementById("findn").textContent, "2 hits");
	doc.getElementById("findq").onkeydown({ key: "Escape", preventDefault() {} });
	assert.equal(doc.getElementById("findbar").hidden, true, "Escape closes the bar");
	assert.equal(feedRows("hit").length + feedRows("notice").length, 0, "closing the bar takes its results away");
	assert.equal(doc.getElementById("findn").textContent, "", "and its count");
	g.fetch = realFetch;
	dom.dispose();
});

test("[home] a wider window opens on the conversation and stays there when the inbox has something new; the rail's Inbox goes home and a row comes back (#434, #452)", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	{
		const { dom } = await inboxPage();
		await settled();
		assert.equal(g.document.body.dataset.pane, "chat", "something new: the page does not move by itself");
		assert.equal(g.document.getElementById("railDot").hidden, false, "the rail's Inbox dot says it");
		dom.dispose();
	}
	{
		const { dom } = await inboxPage({ "/inbox?": { ...INBOX, cards: [] } });
		await settled();
		assert.equal(g.document.body.dataset.pane, "chat", "nothing new: the page stays in the conversation");
		const pushed: string[] = [];
		g.history.pushState = (_s: unknown, _t: string, url: string) => void pushed.push(url);
		g.document.getElementById("railList").onclick();
		assert.equal(g.document.body.dataset.pane, "inbox", "the rail's Inbox goes home");
		assert.deepEqual(pushed, ["#inbox"], "Back returns to the conversation");
		dom.dispose();
	}
	{
		const dom = stubDom(STATE, { messages: [] }, new Map(), { "/inbox?": INBOX });
		g.location.hash = "#chat";
		await new Function(pageScript())();
		await dom.started();
		await settled();
		assert.equal(g.document.body.dataset.pane, "chat", "a page opened at #chat, from a row, stays in the conversation");
		g.location.hash = "";
		dom.dispose();
	}
	// At home the inbox is the reading column and the conversation is put away; in a conversation the
	// list column holds no cards.
	const css = fs.readFileSync(path.join(process.cwd(), "src", "web", "page.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
	assert.match(css, /body\[data-pane=inbox\] main\{display:none\}/);
	assert.match(css, /body\[data-pane=inbox\] #list\{grid-column:2 \/ 4;/);
	assert.match(css, /body:not\(\[data-pane=inbox\]\) #needsSlot,body:not\(\[data-pane=inbox\]\) #cardsSlot\{display:none\}/);
});

test("[recipe-brief] a recipe's hand-over is folded to its first sentence and opens on a click; another pi-loops turn is shown whole (#434)", { timeout: 20_000 }, async () => {
	const brief = "[Trigger recipe-abc] `/recipe add daily-digest` stopped before installing anything: the playbooks read a file.\n\n1. **Explore.** Run `git remote -v`.\n4. **Stop there.** The wizard is waiting.";
	const dom = stubDom(STATE, {
		messages: [
			{ role: "custom", customType: "pi-loops:turn", display: true, content: brief, details: { piLoopsRow: { lane: "s", id: "recipe-abc", at: "2026-12-09T00:00:00Z" } } },
			{ role: "custom", customType: "pi-loops:turn", display: true, content: "[Trigger cron-1] check the build", details: { piLoopsRow: { lane: "s", id: "cron-1", at: "2026-12-09T00:00:00Z" } } },
		],
	});
	await new Function(pageScript())();
	await dom.started();
	const folded = dom.made.filter((el: any) => el.tag === "details" && el.className === "brief");
	assert.equal(folded.length, 1, "only the recipe's turn is folded");
	const [summary, whole] = folded[0].children;
	assert.equal(summary.tag, "summary");
	assert.equal(summary._text, "`/recipe add daily-digest` stopped before installing anything:", "the summary is the first sentence, without the trigger id");
	assert.match(whole._text, /Stop there/, "the whole brief is inside");
	assert.equal(folded[0].open, undefined, "it starts folded");
	assert.equal(folded[0]._parent.raw, brief, "copy takes the whole brief");
	assert.match(dom.rendered(), /check the build/, "a loop's turn is shown whole");
	dom.dispose();
});

test("[goal-brief] a goal's continuation is folded to its first sentence, as a recipe's hand-over is; the evaluator's reason stays in the goalbar", { timeout: 20_000 }, async () => {
	// The continuation is machine-written instructions for the agent (goalcron audit: transparency
	// yes, dignity no), and the part a person reads — what is missing — is already held in the
	// goalbar while the goal is pursued. The fold is the recipe hand-over's own answer (#434).
	const continuation = "[Trigger goal-6c0f119442df1949baf055a4776066cb] The current /goal is not satisfied yet.\n\nGoal condition:\nthe release checklist is initialled\n\nGoal evaluator says what is missing or blocking completion:\nthe checklist still misses initials\n\nContinue working toward the goal. Do not claim completion until the transcript contains explicit evidence.";
	const dom = stubDom(STATE, {
		messages: [
			{ role: "custom", customType: "pi-loops:turn", display: true, content: continuation, details: { piLoopsRow: { lane: "s", id: "goal-6c0f119442df1949baf055a4776066cb", at: "2026-12-09T00:00:00Z" } } },
		],
	});
	await new Function(pageScript())();
	await dom.started();
	const folded = dom.made.filter((el: any) => el.tag === "details" && el.className === "brief");
	assert.equal(folded.length, 1, "the continuation is folded");
	const [summary, whole] = folded[0].children;
	assert.equal(summary._text, "The current /goal is not satisfied yet.", "the first sentence, without the trigger id");
	assert.match(whole._text, /the checklist still misses initials/, "the evaluator's reason is inside, a click away");
	assert.match(whole._text, /Do not claim completion/, "the whole instruction is inside");
	assert.equal(folded[0].open, undefined, "it starts folded");
	assert.equal(folded[0]._parent.raw, continuation, "copy takes the whole prompt");
	dom.dispose();
});

test("[paused-note] loops that cannot run are said at the top of the inbox and light its dot, on a phone too; nothing is said with no loop on or with pi-loops running (#437)", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const phoneMedia = (q: string) => ({ matches: /max-width:(760|900|1100)px/.test(q), addEventListener() {} });
	const paused = stubDom({ ...STATE, automation: { ...STATE.automation, hostPid: undefined, paused: "pi-loops is not running" } }, { messages: [] }, new Map(), { "/conversations": listAnswer(ROWS), "/inbox?": { ...INBOX, cards: [] } });
	g.matchMedia = phoneMedia;
	g.location.hash = "";
	await new Function(pageScript())();
	await paused.started();
	await settled();
	const note = g.document.getElementById("pausedNote");
	assert.equal(note.hidden, false);
	assert.equal(textOf(note), "Loops and checks are paused: pi-loops is not running. Start it with pi-loops start in a terminal.");
	assert.equal(g.document.getElementById("tabDot").hidden, false, "the Inbox tab's dot says so from Chat");
	assert.equal(g.document.getElementById("tabInbox")._attrs["aria-label"], "Inbox, needs attention");
	assert.equal(g.document.body.dataset.pane, "chat", "a page opened with no pane named stays where it opened (#452)");
	paused.dispose();
	const stopped = stubDom({ ...STATE, automation: { ...STATE.automation, hostPid: undefined, paused: "pi-loops is stopped — /pi-loops start" } }, { messages: [] }, new Map(), { "/conversations": listAnswer(ROWS), "/inbox?": { ...INBOX, cards: [] } });
	await new Function(pageScript())();
	await stopped.started();
	await settled();
	assert.equal(textOf(g.document.getElementById("pausedNote")), "Loops and checks are paused: pi-loops is stopped — /pi-loops start", "a reason that names its way back is said as it is");
	stopped.dispose();
	const held = stubDom({ ...STATE, automation: { ...STATE.automation, hostPid: 77, upgradeHold: "pi-loops is paused after the upgrade, so that a pi that still runs an older pi-loops does not run your loops and rules a second time." } }, { messages: [] }, new Map(), { "/conversations": listAnswer(ROWS), "/inbox?": { ...INBOX, cards: [] } });
	await new Function(pageScript())();
	await held.started();
	await settled();
	const heldNote = g.document.getElementById("pausedNote");
	assert.equal(heldNote.hidden, false, "the upgrade's pause, with pi-loops running, is said too");
	assert.match(textOf(heldNote), /^pi-loops is paused after the upgrade, .*Resume pi-loops$/);
	assert.ok(buttonIn(heldNote, "Resume pi-loops"), "with its way back");
	assert.equal(g.document.getElementById("tabDot").hidden, false);
	held.dispose();
	const running = stubDom({ ...STATE, automation: { ...STATE.automation, hostPid: 77, paused: undefined } }, { messages: [] }, new Map(), { "/conversations": listAnswer(ROWS), "/inbox?": { ...INBOX, cards: [] } });
	await new Function(pageScript())();
	await running.started();
	await settled();
	assert.equal(g.document.getElementById("pausedNote").hidden, true, "running: nothing to say");
	assert.equal(g.document.getElementById("tabDot").hidden, true);
	running.dispose();
});

test("[thinking-label] the thinking picker names what it sets in each option and in a fixed accessible name, as the model picker does (#441)", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const dom = await startPage({ ...STATE, thinkingLevels: ["off", "low", "high"], thinkingLevel: "off" }, { "/conversations": listAnswer(ROWS) });
	const picker = g.document.getElementById("thinking");
	assert.deepEqual(picker.children.map((o: any) => [o.textContent, o.value]), [["Thinking: off", "off"], ["Thinking: low", "low"], ["Thinking: high", "high"]], "the shown text names the setting; the value pi is sent stays the level");
	assert.equal(picker.value, "off");
	dom.dispose();
	assert.match(PAGE, /<select id="thinking" aria-label="Thinking level"/, "a screen reader hears the setting, whatever its value");
	assert.match(PAGE, /<select id="model" aria-label="Model"/);
});

test("[loop-verbs] a loop row's verb follows its state: run when it is on, Resume first with Run once in its body when a person turned it off, and Answer for a proposal nobody said yes to (#443, #465)", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const summaryVerb = (html: string, id: string) => new RegExp(`data-key="job:${id}"><summary>[\\s\\S]*?</summary>`).exec(html)?.[0].match(/<button [^>]*>([^<]*)<\/button>/)?.[1];
	const bodyOf = (html: string, id: string) => new RegExp(`data-key="job:${id}">[\\s\\S]*?<div class="body">([\\s\\S]*?)</div></details>`).exec(html)?.[1] ?? "";
	const state = { ...STATE, automation: { ...STATE.automation, jobs: [
		{ id: "cron-on", name: "on", schedule: "every 1h", stateful: true, enabled: true, prompt: "a" },
		{ id: "cron-off", name: "off", schedule: "every 1h", stateful: true, enabled: false, prompt: "b" },
		{ id: "cron-new", name: "new", schedule: "every 1h", stateful: true, enabled: false, proposed: true, prompt: "c" },
	], rules: [] } };
	const dom = await startPage(state, {});
	try {
		const html = String(g.document.getElementById("auto").innerHTML);
		assert.equal(summaryVerb(html, "cron-on"), "Run");
		assert.match(bodyOf(html, "cron-on"), />Pause</);
		assert.equal(summaryVerb(html, "cron-off"), "Resume", "a loop a person turned off offers to turn it back on");
		assert.match(bodyOf(html, "cron-off"), /<button data-run="cron-off">Run once<\/button>/, "running it once is still there, second");
		assert.doesNotMatch(bodyOf(html, "cron-off"), />Resume</, "Resume once, in the summary");
		assert.equal(summaryVerb(html, "cron-new"), "Answer", "a proposal is answered on its card, which its row leads to (#465), not run from the list");
		assert.doesNotMatch(bodyOf(html, "cron-new"), /data-run|data-state/);
		const resume = [...g.document.getElementById("auto").querySelectorAll("[data-state]")].find((b: any) => b.dataset.state === "cron-off");
		resume.onclick({ preventDefault() {}, stopPropagation() {} });
		await settled();
		assert.deepEqual(dom.calls.filter((c: any) => c.url === "/loops/state").map((c: any) => c.body), [{ jobId: "cron-off", enabled: true }]);
	} finally {
		dom.dispose();
	}
});

test("[loop-findings] a loop row's findings count leads home to that loop's findings in the inbox, and Show all puts the rest back (#442)", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const mine = { ...NEWS_CARD, id: "inb-" + "1".repeat(32), headline: "PR #8 has a conflict", body: undefined, loop: { id: "cron-aaaaaaaa", name: "pr-watch", label: "pr-watch" } };
	const other = { ...NEWS_CARD, id: "inb-" + "2".repeat(32), headline: "The digest is ready", body: undefined, loop: { id: "cron-bbbbbbbb", name: "daily-digest", label: "daily-digest" } };
	const state = loopState({ signal: { findings30d: 3, claimed30d: 1, dismissed30d: 0, quietStreak: 0 } });
	const dom = await startPage(state, { "/conversations": listAnswer(ROWS), "/inbox?": { ...INBOX, cards: [mine, other] } });
	try {
		g.location.hash = "#chat";
		const link = allUnder(loopSlot()).find((e: any) => e.tag === "button" && e.className === "signal count");
		assert.equal(link?._text, "3 findings in 30 days · 1 claimed", "the line that counts findings is the link");
		link.onclick({ preventDefault() {}, stopPropagation() {} });
		await settled();
		assert.equal(g.document.body.dataset.pane, "inbox", "it goes home");
		const shown = () => textOf(g.document.getElementById("cardsSlot"));
		assert.match(shown(), /PR #8 has a conflict/);
		assert.doesNotMatch(shown(), /The digest is ready/, "another loop's finding is put aside");
		const note = g.document.getElementById("loopFilter");
		assert.equal(note.hidden, false);
		assert.match(textOf(note), /^pr-watch's findings in this inbox\s*Show all$/, "it says what is shown: the inbox's, not the 30 days'");
		press(buttonIn(note, "Show all"));
		await settled();
		assert.match(shown(), /The digest is ready/);
		assert.equal(g.document.getElementById("loopFilter").hidden, true);
	} finally {
		dom.dispose();
	}
	const css = fs.readFileSync(path.join(process.cwd(), "src", "web", "page.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
	const home = /@media \(min-width:761px\)\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
	assert.match(home, /body\[data-pane=inbox\] \.icard \.ib\.clamp:not\(\.open\)\{display:block;-webkit-line-clamp:unset;overflow:visible\}/, "at home on a wider window a finding is read whole");
});

test("[home-rail] at home the Loops rail starts put away behind one line that counts the loops and the failing ones; the line or the rail button opens it, remembered apart from the conversation's (#467)", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const state = { ...STATE, automation: { ...STATE.automation, jobs: [...STATE.automation.jobs, { ...STATE.automation.jobs[0], id: "cron-b", name: "pr-watch", failing: 3, lastError: "exit 1" }], rules: [{ id: "r1", name: "on build", enabled: true }] } };
	const dom = stubDom(state, { messages: [] }, new Map(), { "/inbox?": INBOX });
	g.location.hash = "#inbox";
	await new Function(pageScript())();
	await dom.started();
	await settled();
	const doc = g.document;
	const summary = doc.getElementById("loopsSummary");
	const expanded = () => doc.getElementById("drawer")._attrs["aria-expanded"];
	try {
		assert.equal(doc.body.dataset.pane, "inbox");
		assert.equal(expanded(), "false", "the rail is put away at home");
		assert.equal(summary.hidden, false, "and said in one line");
		assert.equal(treeText(summary).replace(/\s+/g, " "), "2 loops · 1 rule · 1 failing ▸");
		summary.onclick();
		assert.equal(expanded(), "true", "the line opens the rail");
		assert.equal(summary.hidden, true, "and goes while the rail shows");
		assert.equal(g.localStorage.getItem("homePanel"), "shown", "remembered");
		doc.getElementById("drawer").onclick({ stopPropagation() {} });
		assert.equal(expanded(), "false", "the rail button puts it away again at home");
		assert.equal(g.localStorage.getItem("homePanel"), "hidden");
		g.history.pushState = () => {};
		doc.getElementById("railChat").onclick();
		assert.equal(expanded(), "true", "a conversation keeps its own choice: the rail beside it");
		assert.equal(summary.hidden, true, "no line in a conversation");
		assert.equal(g.localStorage.getItem("panel"), null, "home's choice did not touch the conversation's");
	} finally {
		g.location.hash = "";
		dom.dispose();
	}
});

test("[narrow-open-loop] between 761 and 1100 px Open the loop opens the drawer, and the rail button says the drawer is open only while it is (#474)", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const state = { ...STATE, automation: { ...STATE.automation, jobs: [{ ...STATE.automation.jobs[0], failing: 3, lastError: "exit 1" }] } };
	const dom = stubDom(state, { messages: [] }, new Map(), { "/inbox?": INBOX });
	g.matchMedia = (q: string) => ({ matches: /max-width:1100px/.test(q), addEventListener() {} });
	g.localStorage.setItem("homePanel", "shown");
	g.location.hash = "#inbox";
	await new Function(pageScript())();
	await dom.started();
	await settled();
	const doc = g.document;
	const expanded = () => doc.getElementById("drawer")._attrs["aria-expanded"];
	try {
		assert.equal(expanded(), "false", "the drawer is shut, whatever the wide column's remembered choice");
		const note = doc.getElementById("failingNote");
		const open = note.children[0].children.find((c: any) => c.tag === "button");
		open.onclick();
		assert.equal(expanded(), "true", "Open the loop opens the drawer");
		assert.equal(doc.getElementById("scrim").hidden, false, "with its scrim");
		doc.getElementById("scrim").onclick();
		assert.equal(expanded(), "false");
	} finally {
		g.location.hash = "";
		dom.dispose();
	}
});

test("[narrow-drawer-dismiss] past 1100 px a drawer left open shuts, and Escape stays with the page", {
	timeout: 20_000,
}, async () => {
	const g = globalThis as any;
	const dom = stubDom(STATE, { messages: [] }, new Map(), { "/inbox?": INBOX });
	let narrow = true;
	const changes: Array<() => void> = [];
	g.matchMedia = (q: string) => ({
		get matches() { return /max-width:1100px/.test(q) && narrow; },
		addEventListener: (_: string, f: () => void) => { if (/max-width:1100px/.test(q)) changes.push(f); },
	});
	g.location.hash = "#inbox";
	const doc = g.document;
	const drawer = doc.getElementById("loops");
	const classes = new Set<string>();
	drawer.classList = {
		add: (c: string) => classes.add(c),
		remove: (c: string) => classes.delete(c),
		toggle: (c: string, on: boolean) => (on ? classes.add(c) : classes.delete(c)),
		contains: (c: string) => classes.has(c),
	};
	drawer.contains = (x: unknown) => x === drawer;
	await new Function(pageScript())();
	await dom.started();
	await settled();
	const escape = () => {
		const e = { key: "Escape", target: doc.getElementById("input"), defaultPrevented: false,
			preventDefault() { e.defaultPrevented = true; } };
		doc._on.keydown(e);
		return e;
	};
	try {
		doc.getElementById("loopsSummary").onclick();
		assert.ok(classes.has("open"), "the drawer is open in the narrow range");
		narrow = false;
		for (const f of changes) f();
		assert.ok(!classes.has("open"), "a window made wider shuts the drawer it no longer shows");
		assert.equal(doc.getElementById("scrim").hidden, true);
		classes.add("open");
		assert.equal(escape().defaultPrevented, false, "a wide window's Escape belongs to what has the focus");
	} finally {
		g.location.hash = "";
		dom.dispose();
	}
});

test("[narrow-drawer-dismiss] in the drawer range the Loops line is a toggle and Escape gives the focus back (#485)", {
	timeout: 20_000,
}, async () => {
	const g = globalThis as any;
	const failing = { ...STATE.automation.jobs[0], failing: 3, lastError: "exit 1" };
	const state = { ...STATE, automation: { ...STATE.automation, jobs: [failing] } };
	const dom = stubDom(state, { messages: [] }, new Map(), { "/inbox?": INBOX });
	g.matchMedia = (q: string) => ({ matches: /max-width:1100px/.test(q), addEventListener() {} });
	g.location.hash = "#inbox";
	const doc = g.document;
	const drawer = doc.getElementById("loops");
	// The stub's classList answers "no" to everything; the drawer's open state is what this test reads.
	const classes = new Set<string>();
	drawer.classList = {
		add: (c: string) => classes.add(c),
		remove: (c: string) => classes.delete(c),
		toggle: (c: string, on: boolean) => (on ? classes.add(c) : classes.delete(c)),
		contains: (c: string) => classes.has(c),
	};
	drawer.contains = (x: unknown) => x === drawer;
	await new Function(pageScript())();
	await dom.started();
	await settled();
	const summary = doc.getElementById("loopsSummary");
	const expanded = () => summary._attrs?.["aria-expanded"];
	const escape = (target: unknown = drawer) => {
		const e = { key: "Escape", target, defaultPrevented: false, preventDefault() { e.defaultPrevented = true; } };
		doc._on.keydown(e);
		return e;
	};
	try {
		assert.equal(summary.hidden, false, "the line shows in the narrow range");
		assert.match(PAGE, /id="loopsSummary"[^>]*aria-controls="loops" aria-expanded="false"/, "the line starts shut");
		summary.focus();
		summary.onclick();
		assert.ok(classes.has("open"), "the line opens the drawer");
		assert.equal(expanded(), "true", "and says it is open");
		assert.equal(doc.activeElement, drawer, "the focus goes into the drawer");
		assert.equal(drawer._attrs?.tabindex ?? String(drawer.tabIndex), "-1", "which takes the focus without a Tab stop");
		const e = escape();
		assert.ok(!classes.has("open"), "Escape shuts the drawer");
		assert.ok(e.defaultPrevented, "and the key goes no further");
		assert.equal(expanded(), "false", "the line says it is shut");
		assert.equal(doc.getElementById("scrim").hidden, true, "the scrim goes with it");
		assert.equal(doc.activeElement, summary, "the focus is back on the line that opened it");
		summary.onclick();
		assert.equal(expanded(), "true");
		summary.focus();
		summary.onclick();
		assert.ok(!classes.has("open"), "a second press of the line shuts the drawer: a keyboard path that needs no scrim");
		assert.equal(expanded(), "false");
		assert.equal(doc.activeElement, summary);
		escape();
		assert.equal(doc.activeElement, summary, "Escape with the drawer shut does nothing");
		summary.onclick();
		const again = doc.getElementById("failingNote").children[0].children.find((c: any) => c.tag === "button");
		again.onclick();
		assert.ok(classes.has("open"), "Open the loop inside an open drawer keeps it open");
		escape();
		assert.equal(doc.activeElement, summary, "and the focus still goes back to the line that opened the drawer");
		summary.onclick();
		const dialog = { closest: (s: string) => (s === "dialog" ? {} : null) };
		escape(dialog);
		assert.ok(classes.has("open"), "a dialog over the drawer takes its own Escape");
		doc.getElementById("scrim").onclick();
		assert.equal(expanded(), "false", "the scrim shuts it as before, and the line says so");
	} finally {
		g.location.hash = "";
		dom.dispose();
	}
});

test("[desk-chat] the rail's Conversation goes back to this conversation from home, and the page never moves by itself (#452)", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	assert.match(PAGE, /<button type="button" id="railList"[\s\S]*?<\/button>\s*<button type="button" id="railChat" title="Conversation" aria-label="Conversation">/, "Inbox, then the conversation, then Loops");
	{
		const { dom } = await inboxPage();
		await settled();
		assert.equal(g.document.body.dataset.pane, "chat", "something new: the page stays where it opened");
		const pushed: string[] = [];
		g.history.pushState = (_s: unknown, _t: string, url: string) => void pushed.push(url);
		g.document.getElementById("railList").onclick();
		assert.equal(g.document.body.dataset.pane, "inbox", "the person goes home");
		g.document.getElementById("railChat").onclick();
		assert.equal(g.document.body.dataset.pane, "chat", "one click back to the conversation");
		assert.deepEqual(pushed, ["#inbox", "#chat"], "Back returns home");
		dom.source().onmessage({ data: JSON.stringify({ type: "agent_end" }) });
		await settled();
		assert.equal(g.document.body.dataset.pane, "chat", "a later draw of the inbox does not move the page either");
		dom.dispose();
	}
});

test("[project-name] the project picker names a project by its last folder on Windows and POSIX, and by its parent too when two share it (#456)", { timeout: 20_000 }, async () => {
	const projects = [
		{ cwd: "C:\\Users\\me\\code\\pi-loops", label: "x", conversations: 1 },
		{ cwd: "/work/api", label: "x", conversations: 1 },
		{ cwd: "/work/a/web", label: "x", conversations: 1 },
		{ cwd: "D:\\b\\web\\", label: "x", conversations: 1 },
	];
	const dom = await startPage(STATE, { "/conversations": listAnswer(ROWS, { projects }) });
	try {
		const picker = (globalThis as any).document.getElementById("project");
		assert.deepEqual(picker.children.map((o: any) => o.textContent), ["pi-loops", "api", "web (a)", "web (b)"]);
		assert.deepEqual(picker.children.map((o: any) => o.title), projects.map((p) => p.cwd), "the whole path stays the option's title");
	} finally {
		dom.dispose();
	}
});

test("a failed assertion on a drawn node prints that node, not the page, so its diff stays small", { timeout: 20_000 }, async () => {
	const dom = stubDom(STATE, { messages: [] });
	await new Function(pageScript())();
	await dom.started();
	const d = globalThis.document as any;
	try {
		// Each node of the stub reached the whole page through its parent, and the diff of two drawn
		// nodes took more than 20 GB of memory before the test could fail.
		const err = (() => {
			try {
				assert.equal(d.getElementById("auto"), d.getElementById("convs"));
			} catch (e) {
				return e as Error;
			}
		})();
		assert.ok(err, "two different nodes are not equal");
		assert.ok(err.message.length < 100_000, `the message is ${err.message.length} characters`);
	} finally {
		dom.dispose();
	}
});

// #473: the picker scopes the whole page. The rail comes from GET /automation for the project shown.
const WEB_Q = `?session=${SESSION_UNDER_TEST}&cwd=%2Fwork%2Fweb`;
const WEB_JOB = { id: "cron-w", name: "web-check", schedule: "every 15m", stateful: true, enabled: true, prompt: "look", runs: 5, failing: 3, lastError: "exit 2" };
const webRail = (jobs: unknown[] = [WEB_JOB], extra: Record<string, unknown> = {}) => ({ cwd: "/work/web", own: false, automation: { installed: true, dir: "/loops", jobs, rules: [], elsewhere: { jobs: 1, rules: 0 }, ...extra } });
const railHtml = () => String((globalThis as any).document.getElementById("auto")._html ?? "");
/** A page opened at `hash`, which the stub's location takes only once it is made. */
async function startAt(hash: string, state: unknown, answers: Record<string, unknown>) {
	const dom = stubDom(state, { messages: [] }, new Map(), answers);
	(globalThis as any).location.hash = hash;
	await new Function(pageScript())();
	await dom.started();
	await settled();
	return dom;
}
async function pickProject(cwd: string) {
	const picker = (globalThis as any).document.getElementById("project");
	picker.value = cwd;
	picker.onchange();
	await settled();
	return picker;
}

test("choosing another project asks /automation and /activity for it and draws only its loops, its failing note and its scope line [one-scope]", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const answers: Record<string, unknown> = { ["/automation" + WEB_Q]: webRail(), "/conversations": listAnswer(ROWS), "/inbox?": INBOX };
	const dom = await startPage(STATE, answers);
	try {
		assert.match(railHtml(), /nightly/, "the conversation's project first");
		assert.ok(dom.calls.some((c) => c.url === `/automation?session=${SESSION_UNDER_TEST}`), "asked with no cwd while nothing is picked");
		answers["/conversations"] = listAnswer(ROWS, { cwd: "/work/web" });
		answers["/inbox?"] = { ...INBOX, cwd: "/work/web", cards: [] };
		await pickProject("/work/web");
		assert.ok(dom.calls.some((c) => c.url === "/automation" + WEB_Q), "the rail asks for the project picked");
		assert.ok(dom.calls.some((c) => c.url === "/activity" + WEB_Q), "and so does Today");
		assert.match(railHtml(), /web-check/);
		assert.doesNotMatch(railHtml(), /nightly/, "no row of the conversation's project");
		assert.match(railHtml(), /web · not this conversation's project/, "the rail names the project it shows");
		assert.match(treeText(g.document.getElementById("failingNote")), /web-check/, "the failing note is the shown project's");
	} finally {
		dom.dispose();
	}
});

test("choosing another project drops the proposals of the project left, and a /watch answer asked before the pick is not drawn [one-scope]", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const away = proposedJob(3, {}, "other-session");
	const listed = { proposals: [{ ...proposalCard(away, { now: Date.now(), pollSecs: 600, home: "/home/me" })!, here: true }] };
	const answers: Record<string, unknown> = { ["/automation" + WEB_Q]: webRail(), "/conversations": listAnswer(ROWS), "/inbox?": { ...INBOX, cards: [] }, "/watch?": listed };
	const dom = await startPage(STATE, answers);
	const proposals = () => g.document.getElementById("needsSlot").children.filter((c: any) => /\bproposal\b/.test(c.className ?? ""));
	try {
		assert.equal(proposals().length, 1, "the conversation's project has another conversation's proposal");
		// A /watch asked for the conversation's project is still on its way when the person picks another.
		let late: (v: unknown) => void = () => {};
		answers["/watch?"] = new Promise((r) => (late = r));
		dom.source().onmessage({ data: JSON.stringify({ type: "agent_end" }) });
		await settled();
		answers["/conversations"] = listAnswer(ROWS, { cwd: "/work/web" });
		answers["/inbox?"] = { ...INBOX, cwd: "/work/web", cards: [] };
		const pending = answers["/watch?"];
		delete answers["/watch?"];
		const picked = `/watch?session=${encodeURIComponent(SESSION_UNDER_TEST)}&cwd=`;
		let answer: (v: unknown) => void = () => {};
		answers[picked] = new Promise((r) => (answer = r));
		answers["/watch?"] = pending;
		await pickProject("/work/web");
		await settled();
		assert.equal(proposals().length, 0, "the one of the project left is gone at the pick, before the next answer");
		answers[picked] = { proposals: [] };
		answer({ proposals: [] });
		await settled();
		assert.equal(proposals().length, 0, "the project picked has none");
		assert.ok(dom.calls.some((c: any) => c.url.startsWith("/watch?") && c.url.includes("cwd=")), "the proposals are asked for the project picked");
		answers["/watch?"] = listed;
		late(listed);
		await settled();
		assert.equal(proposals().length, 0, "the late answer for the project left is not drawn");
	} finally {
		dom.dispose();
	}
});

test("the rail draws from /automation, not from the conversation's state, on every poll and redraw [one-scope]", { timeout: 20_000 }, async () => {
	const api = { cwd: "/work/api", own: true, automation: { ...STATE.automation, jobs: [{ ...STATE.automation.jobs[0], id: "cron-api", name: "api-loop" }] } };
	const dom = await startPage(STATE, { ["/automation" + WEB_Q]: webRail(), "/automation?": api, "/conversations": listAnswer(ROWS), "/inbox?": INBOX });
	try {
		assert.match(railHtml(), /api-loop/);
		assert.doesNotMatch(railHtml(), /nightly/, "the state's own automation is not drawn");
		await dom.poll();
		assert.match(railHtml(), /api-loop/, "after a poll");
		assert.doesNotMatch(railHtml(), /nightly/);
		await pickProject("/work/web");
		await pickProject("/work/api");
		assert.match(railHtml(), /api-loop/, "after the picker comes back");
		assert.doesNotMatch(railHtml(), /nightly/);
	} finally {
		dom.dispose();
	}
});

test("switching projects empties the rail, the failing note and Today at once and ignores delayed answers for the earlier project [one-scope]", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	let release: (v: unknown) => void = () => {};
	const state = { ...STATE, automation: { ...STATE.automation, jobs: [{ ...STATE.automation.jobs[0], failing: 3, lastError: "exit 1" }] } };
	const answers: Record<string, unknown> = { ["/automation" + WEB_Q]: new Promise((r) => { release = r; }), "/conversations": listAnswer(ROWS), "/inbox?": INBOX, "/activity": activityAnswer() };
	const dom = await startPage(state, answers);
	try {
		assert.match(railHtml(), /nightly/);
		assert.equal(g.document.getElementById("failingNote").hidden, false, "the conversation's project has a failing loop");
		answers["/conversations"] = listAnswer(ROWS, { cwd: "/work/web" });
		answers["/inbox?"] = { ...INBOX, cwd: "/work/web", cards: [] };
		answers["/activity"] = new Promise(() => {});
		await pickProject("/work/web");
		assert.equal(railHtml(), "", "no row from the project left");
		assert.equal(g.document.getElementById("auto")._attrs["aria-busy"], "true", "the rail says it is waiting");
		assert.equal(g.document.getElementById("failingNote").hidden, true, "nor its failing note");
		assert.equal(treeText(g.document.getElementById("activitySlot")), "", "nor its Today");
		answers["/conversations"] = listAnswer(ROWS);
		answers["/inbox?"] = INBOX;
		await pickProject("/work/api");
		assert.match(railHtml(), /nightly/, "back on the conversation's project");
		assert.equal(g.document.getElementById("auto")._attrs["aria-busy"], undefined, "and no longer says it is waiting");
		release(webRail());
		await settled();
		assert.doesNotMatch(railHtml(), /web-check/, "the late answer for web does not draw");
		assert.match(railHtml(), /nightly/);
	} finally {
		dom.dispose();
	}
});

test("an in-place move to another conversation returns the picker, the rail and Today to its project, and drops a late answer for the project picked earlier [one-scope]", { timeout: 20_000 }, async () => {
	let release: (v: unknown) => void = () => {};
	const answers: Record<string, unknown> = { ["/automation" + WEB_Q]: new Promise((r) => { release = r; }), "/conversations": listAnswer(ROWS), "/inbox?": INBOX };
	const dom = await startPage(STATE, answers);
	try {
		answers["/conversations"] = listAnswer(ROWS, { cwd: "/work/web" });
		answers["/inbox?"] = { ...INBOX, cwd: "/work/web", cards: [] };
		await pickProject("/work/web");
		answers["/conversations"] = listAnswer(ROWS);
		answers["/inbox?"] = INBOX;
		const before = dom.calls.length;
		dom.source().onmessage({ data: JSON.stringify({ type: "page_moved", sessionId: "01b0-moved", seq: 1, epoch: "e1" }) });
		await settled();
		const after = dom.calls.slice(before).map((c) => c.url);
		for (const route of ["/conversations?", "/inbox?", "/automation?", "/activity?"]) {
			const asked = after.filter((u) => u.startsWith(route));
			assert.ok(asked.length > 0, `${route} is asked again`);
			assert.ok(asked.every((u) => u === `${route}session=01b0-moved`), `${route} with no cwd; got ${asked.join(", ")}`);
		}
		assert.match(railHtml(), /nightly/, "the moved-to conversation's project");
		release(webRail());
		await settled();
		assert.doesNotMatch(railHtml(), /web-check/, "the answer for the project picked earlier does not draw");
	} finally {
		dom.dispose();
	}
});

test("an older Loops answer does not overwrite a newer one for the same selection [one-scope]", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const dom = await startPage(STATE, { "/conversations": listAnswer(ROWS), "/inbox?": INBOX });
	try {
		const originalFetch = g.fetch;
		let release: (v: unknown) => void = () => {};
		let blocked = false;
		g.fetch = (url: unknown, opts?: unknown) => {
			if (!blocked && String(url).startsWith("/automation?")) {
				blocked = true;
				return new Promise((resolve) => { release = resolve; });
			}
			return originalFetch(url, opts);
		};
		const older = { cwd: "/work/api", own: true, automation: { ...STATE.automation, jobs: [{ ...STATE.automation.jobs[0], name: "older" }] } };
		await dom.poll();
		await dom.poll();
		assert.match(railHtml(), /nightly/, "the newer answer is drawn");
		release({ json: async () => older });
		await settled();
		assert.doesNotMatch(railHtml(), /older/, "the older answer lands after it and is dropped");
	} finally {
		dom.dispose();
	}
});

test("a project that disappears returns the picker to the conversation's project and the conversation keeps polling [one-scope]", { timeout: 20_000 }, async () => {
	const answers: Record<string, unknown> = { ["/automation" + WEB_Q]: { __status: 404, __body: { error: "no such project" } }, "/conversations": listAnswer(ROWS), "/inbox?": INBOX };
	const dom = await startPage(STATE, answers);
	try {
		const picker = await pickProject("/work/web");
		await settled();
		assert.equal(picker.value, "/work/api", "the picker is back on the conversation's project");
		assert.match(railHtml(), /nightly/);
		const before = dom.calls.length;
		await dom.poll();
		assert.ok(dom.calls.slice(before).some((c) => c.url === `/c/${SESSION_UNDER_TEST}/state`), "the conversation still polls its state");
		assert.ok(dom.calls.slice(before).some((c) => c.url === `/automation?session=${SESSION_UNDER_TEST}`), "and its own project's loops");
	} finally {
		dom.dispose();
	}
});

test("another project's rail hides this conversation's runtime box and last check [one-scope]", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const state = { ...STATE, lastPoll: { state: "ok", at: new Date().toISOString() } };
	const answers: Record<string, unknown> = { ["/automation" + WEB_Q]: webRail(), "/conversations": listAnswer(ROWS), "/inbox?": INBOX };
	const dom = await startPage(state, answers);
	try {
		assert.equal(g.document.getElementById("runtimeBox").hidden, false);
		assert.match(railHtml(), /last check: ok/, "the conversation's last check");
		answers["/conversations"] = listAnswer(ROWS, { cwd: "/work/web" });
		await pickProject("/work/web");
		assert.equal(g.document.getElementById("runtimeBox").hidden, true, "the runtime is this conversation's pi, not web's");
		assert.doesNotMatch(railHtml(), /last check/);
	} finally {
		dom.dispose();
	}
});

test("the paused note follows the shown project, while the upgrade hold and the background status stay [one-scope][paused-note]", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const answers: Record<string, unknown> = { ["/automation" + WEB_Q]: webRail(), "/conversations": listAnswer(ROWS), "/inbox?": { ...INBOX, cards: [] } };
	const dom = await startPage({ ...STATE, automation: { ...STATE.automation, hostPid: undefined, paused: "pi-loops is not running" } }, answers);
	try {
		assert.match(treeText(g.document.getElementById("pausedNote")), /Loops and checks are paused/);
		answers["/conversations"] = listAnswer(ROWS, { cwd: "/work/web" });
		await pickProject("/work/web");
		assert.equal(g.document.getElementById("pausedNote").hidden, true, "web has nothing paused to say");
		assert.match(treeText(g.document.getElementById("sbHost")), /pi-loops is not running/);
	} finally {
		dom.dispose();
	}
	let release: (v: unknown) => void = () => {};
	const later: Record<string, unknown> = { ["/automation" + WEB_Q]: new Promise((r) => { release = r; }), "/conversations": listAnswer(ROWS), "/inbox?": INBOX };
	const up = await startPage({ ...STATE, automation: { ...STATE.automation, hostPid: 77 } }, later);
	try {
		await pickProject("/work/web");
		assert.match(treeText(g.document.getElementById("sbHost")), /pi-loops running in the background/, "the machine's fact does not wait for the rail");
		release(webRail());
		await settled();
		assert.match(treeText(g.document.getElementById("sbHost")), /pi-loops running in the background/);
	} finally {
		up.dispose();
	}
});

test("a project with no loops hides the rail only once its own answer arrives, and a phone on Loops stays there meanwhile [one-scope][no-loops]", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	let release: (v: unknown) => void = () => {};
	const answers: Record<string, unknown> = { ["/automation" + WEB_Q]: new Promise((r) => { release = r; }), "/conversations": listAnswer(ROWS), "/inbox?": INBOX };
	const dom = await startAt("#loops", STATE, answers);
	try {
		assert.equal(g.document.body.dataset.pane, "loops");
		await pickProject("/work/web");
		assert.equal(g.document.body.dataset.loops, "some", "nothing is decided while the answer is on its way");
		assert.equal(g.document.body.dataset.pane, "loops");
		release(webRail([]));
		await settled();
		assert.equal(g.document.body.dataset.loops, "none", "web has none");
		assert.equal(g.document.body.dataset.pane, "inbox");
	} finally {
		g.location.hash = "";
		dom.dispose();
	}
});

test("run, Pause and Stop this run on another project's row act on that project's loop [one-scope]", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const running = { ...WEB_JOB, failing: undefined, lastError: undefined, running: true, run: { runId: LOOP_RUN, since: new Date(Date.now() - 60_000).toISOString() } };
	const answers: Record<string, unknown> = { ["/automation" + WEB_Q]: webRail([running]), "/loops/state": { ok: true, enabled: false, line: "paused" }, "/loops/stop": { ok: true }, "/conversations": listAnswer(ROWS), "/inbox?": INBOX };
	const dom = await startPage(STATE, answers);
	try {
		answers["/conversations"] = listAnswer(ROWS, { cwd: "/work/web" });
		await pickProject("/work/web");
		const auto = g.document.getElementById("auto");
		press(auto.querySelectorAll("[data-run]")[0]);
		press(auto.querySelectorAll("[data-state]")[0]);
		await settled();
		press(buttonIn(loopSlot(), "Stop this run"));
		press(buttonIn(loopSlot(), "Stop it"));
		await settled();
		assert.deepEqual(dom.calls.filter((c) => c.url === `/c/${SESSION_UNDER_TEST}/trigger/immediate`).map((c) => c.body), [{ id: "cron-w" }], "run asks this conversation to run web's loop: its card comes here");
		assert.deepEqual(dom.calls.filter((c) => c.url === "/loops/state").map((c) => c.body), [{ jobId: "cron-w", enabled: false }]);
		assert.deepEqual(dom.calls.filter((c) => c.url === "/loops/stop").map((c) => c.body), [{ runId: LOOP_RUN }]);
	} finally {
		dom.dispose();
	}
});

test("a Run click is acknowledged in its row, as a pause is — the words the terminal has for the same ask", { timeout: 20_000 }, async () => {
	const answers: Record<string, unknown> = { [`/c/${SESSION_UNDER_TEST}/trigger/immediate`]: { success: true }, "/conversations": listAnswer(ROWS), "/inbox?": INBOX };
	const dom = await startPage(loopState({}), answers);
	try {
		press((globalThis as any).document.getElementById("auto").querySelectorAll("[data-run]")[0]);
		await settled();
		const note = allUnder(loopSlot()).find((e: any) => e.className === "signal note");
		assert.equal(note?._text, "Running…", `the click is answered where it landed (row: ${(globalThis as any).document.getElementById("auto").innerHTML.slice(0, 300)})`);
	} finally {
		dom.dispose();
	}

	const failing: Record<string, unknown> = { [`/c/${SESSION_UNDER_TEST}/trigger/immediate`]: { success: false, error: "pi is busy" }, "/conversations": listAnswer(ROWS), "/inbox?": INBOX };
	const dom2 = await startPage(loopState({}), failing);
	try {
		press((globalThis as any).document.getElementById("auto").querySelectorAll("[data-run]")[0]);
		await settled();
		const note = allUnder(loopSlot()).find((e: any) => e.className === "signal note");
		assert.equal(note?._text, "Could not do that: pi is busy", "a refusal is said the way a pause's is");
	} finally {
		dom2.dispose();
	}
});

test("a Stop this run confirm does not follow the rail into another project [one-scope]", { timeout: 20_000 }, async () => {
	const run = { runId: LOOP_RUN, since: new Date(Date.now() - 60_000).toISOString() };
	const answers: Record<string, unknown> = { ["/automation" + WEB_Q]: webRail([{ ...WEB_JOB, failing: undefined, running: true, run }]), "/conversations": listAnswer(ROWS), "/inbox?": INBOX };
	const dom = await startPage(loopState({ running: true, run }), answers);
	try {
		press(buttonIn(loopSlot(), "Stop this run"));
		assert.ok(buttonIn(loopSlot(), "Stop it"), "the confirm is open on the conversation's loop");
		answers["/conversations"] = listAnswer(ROWS, { cwd: "/work/web" });
		await pickProject("/work/web");
		assert.match(railHtml(), /web-check/);
		assert.equal(buttonIn(loopSlot(), "Stop it"), undefined, "web's row with the same run opens with no confirm");
		assert.ok(buttonIn(loopSlot(), "Stop this run"));
		assert.equal(dom.calls.filter((c) => c.url === "/loops/stop").length, 0);
	} finally {
		dom.dispose();
	}
});

test("Chat brings the picker back to the conversation's project and its loops [one-scope]", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const answers: Record<string, unknown> = { ["/automation" + WEB_Q]: webRail(), "/conversations": listAnswer(ROWS), "/inbox?": INBOX };
	const dom = await startAt("#inbox", STATE, answers);
	try {
		answers["/conversations"] = listAnswer(ROWS, { cwd: "/work/web" });
		const picker = await pickProject("/work/web");
		assert.match(railHtml(), /web-check/);
		answers["/conversations"] = listAnswer(ROWS);
		g.history.pushState = () => {};
		g.document.getElementById("tabChat").onclick({ preventDefault() {} });
		await settled();
		assert.equal(picker.value, "/work/api");
		assert.match(railHtml(), /nightly/, "the rail beside the conversation is its own project's");
		assert.doesNotMatch(railHtml(), /web-check/);
	} finally {
		g.location.hash = "";
		dom.dispose();
	}
});

test("a notification opens its decision's project and the rail follows it [one-scope]", { timeout: 20_000 }, async () => {
	const answer = activityAnswer();
	const finding = { ...DECISION_CARD, id: "inb-notified", headline: "Deploy the site?" };
	const answers: Record<string, unknown> = {
		["/automation" + WEB_Q]: webRail(),
		["/conversations" + WEB_Q]: listAnswer([], { cwd: "/work/web" }),
		["/inbox" + WEB_Q]: { ...INBOX, cwd: "/work/web", cards: [finding] },
		"/conversations?": listAnswer(ROWS),
		"/inbox?": INBOX,
	};
	const { dom, doc, notifications, done } = await activityPage(answer, {}, answers);
	try {
		await doc.getElementById("notifyMe")._on.click();
		doc.visibilityState = "hidden";
		answer.attention = { ...answer.attention, newDecisions: [{ id: finding.id, cwd: "/work/web", headline: finding.headline }] };
		await dom.poll();
		notifications[0].onclick?.();
		await settled();
		assert.equal(doc.getElementById("project").value, "/work/web");
		assert.match(railHtml(), /web-check/, "the rail shows the decision's project");
	} finally {
		done();
	}
});

test("the home Loops line counts the shown project's loops, rules and failing ones [one-scope][home-rail]", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const answers: Record<string, unknown> = { ["/automation" + WEB_Q]: webRail([WEB_JOB, { ...WEB_JOB, id: "cron-w2", name: "web-two", failing: undefined }]), "/conversations": listAnswer(ROWS), "/inbox?": INBOX };
	const dom = await startAt("#inbox", STATE, answers);
	try {
		const summary = g.document.getElementById("loopsSummary");
		assert.equal(treeText(summary).replace(/\s+/g, " "), "1 loop ▸");
		answers["/conversations"] = listAnswer(ROWS, { cwd: "/work/web" });
		await pickProject("/work/web");
		assert.equal(treeText(summary).replace(/\s+/g, " "), "2 loops · 1 failing ▸", "web's loops, not the conversation's");
	} finally {
		g.location.hash = "";
		dom.dispose();
	}
});

test("a late Today answer for the project left is not drawn [one-scope]", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const web = activityAnswer();
	web.cwd = "/work/web";
	web.items = web.items.map((i: any) => ({ ...i, source: { ...i.source, name: "web-check" } }));
	const answers: Record<string, unknown> = { ["/activity" + WEB_Q]: web, "/conversations": listAnswer(ROWS), "/inbox?": INBOX, "/activity": activityAnswer() };
	const dom = await startPage(STATE, answers);
	try {
		const originalFetch = g.fetch;
		let release: (v: unknown) => void = () => {};
		let blocked = false;
		g.fetch = (url: unknown, opts?: unknown) => {
			if (!blocked && String(url) === `/activity?session=${SESSION_UNDER_TEST}`) {
				blocked = true;
				return new Promise((resolve) => { release = resolve; });
			}
			return originalFetch(url, opts);
		};
		void dom.poll();
		await until(() => blocked, "the poll asks for the conversation's Today");
		answers["/conversations"] = listAnswer(ROWS, { cwd: "/work/web" });
		await pickProject("/work/web");
		release({ json: async () => activityAnswer() });
		await settled();
		const slot = g.document.getElementById("activitySlot");
		slot.children[0]._on.click();
		assert.match(treeText(slot), /web-check/, "Today is web's");
		assert.doesNotMatch(treeText(slot), /issue-triage/, "the late answer for the project left is dropped");
	} finally {
		dom.dispose();
	}
});

test("the runtime box goes while the rail waits for the picked project's answer, and says nothing false meanwhile [one-scope]", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	let release: (v: unknown) => void = () => {};
	const answers: Record<string, unknown> = { ["/automation" + WEB_Q]: new Promise((r) => { release = r; }), "/conversations": listAnswer(ROWS), "/inbox?": INBOX };
	const dom = await startPage(STATE, answers);
	try {
		assert.equal(g.document.getElementById("runtimeBox").hidden, false, "the conversation's runtime first");
		answers["/conversations"] = listAnswer(ROWS, { cwd: "/work/web" });
		await pickProject("/work/web");
		assert.equal(g.document.getElementById("runtimeBox").hidden, true, "no runtime while nobody knows whose project is shown");
		assert.notEqual(g.document.getElementById("runtime").textContent, "no snapshot yet", "the conversation has a snapshot");
		release(webRail());
		await settled();
		assert.equal(g.document.getElementById("runtimeBox").hidden, true, "web's rail is not this conversation's");
	} finally {
		dom.dispose();
	}
});

test("the paused note shows once the picked project's answer says its loops are paused [one-scope][paused-note]", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const answers: Record<string, unknown> = { ["/automation" + WEB_Q]: webRail([WEB_JOB], { paused: "pi-loops is not running" }), "/conversations": listAnswer(ROWS), "/inbox?": { ...INBOX, cards: [] } };
	const dom = await startPage({ ...STATE, automation: { ...STATE.automation, hostPid: undefined } }, answers);
	try {
		assert.equal(g.document.getElementById("pausedNote").hidden, true, "the conversation's project has nothing paused");
		answers["/conversations"] = listAnswer(ROWS, { cwd: "/work/web" });
		await pickProject("/work/web");
		assert.equal(g.document.getElementById("pausedNote").hidden, false, "drawn when the answer lands, not at the next poll");
		assert.match(treeText(g.document.getElementById("pausedNote")), /paused/);
	} finally {
		dom.dispose();
	}
});

test("the home Loops line does not count the project left while the picked one's answer is on its way [one-scope][home-rail]", { timeout: 20_000 }, async () => {
	const g = globalThis as any;
	const answers: Record<string, unknown> = { ["/automation" + WEB_Q]: new Promise(() => {}), "/conversations": listAnswer(ROWS), "/inbox?": INBOX };
	const dom = await startAt("#inbox", STATE, answers);
	try {
		const summary = g.document.getElementById("loopsSummary");
		assert.equal(treeText(summary).replace(/\s+/g, " "), "1 loop ▸");
		answers["/conversations"] = listAnswer(ROWS, { cwd: "/work/web" });
		await pickProject("/work/web");
		assert.equal(summary.hidden, true, "no count, the conversation's least of all, for a project not yet answered");
	} finally {
		g.location.hash = "";
		dom.dispose();
	}
});

test("a row's note does not come back with its project after the picker leaves and returns [one-scope]", { timeout: 20_000 }, async () => {
	const run = { runId: LOOP_RUN, since: new Date(Date.now() - 60_000).toISOString() };
	const answers: Record<string, unknown> = { ["/automation" + WEB_Q]: webRail(), "/loops/stop": { __status: 500, __body: { error: "no answer from the run" } }, "/conversations": listAnswer(ROWS), "/inbox?": INBOX };
	const dom = await startPage(loopState({ running: true, run }), answers);
	try {
		press(buttonIn(loopSlot(), "Stop this run"));
		press(buttonIn(loopSlot(), "Stop it"));
		await settled();
		assert.match(treeText(loopSlot()), /Could not stop it: no answer from the run/, "the note is on the conversation's row");
		answers["/conversations"] = listAnswer(ROWS, { cwd: "/work/web" });
		await pickProject("/work/web");
		answers["/conversations"] = listAnswer(ROWS);
		await pickProject("/work/api");
		assert.match(railHtml(), /pr-watch/, "back on the conversation's loop");
		assert.doesNotMatch(treeText(loopSlot()), /Could not stop it/, "the note went with the project left");
	} finally {
		dom.dispose();
	}
});

/**
 * WCAG contrast of the starter's cost chip, from page.css itself: the chip's fill is translucent, so it
 * is laid over the card's paper first, the way a contrast checker measures it (#483).
 */
test("a starter's cost chip reads at 4.5:1 or more in the light and both dark themes [chip-contrast]", () => {
	const css = fs.readFileSync(path.join(process.cwd(), "src", "web", "page.css"), "utf8");
	const block = (opener: string): string => {
		const at = css.indexOf(opener);
		assert.ok(at >= 0, `page.css has ${opener}`);
		const start = css.indexOf("{", at) + 1;
		return css.slice(start, css.indexOf("}", start));
	};
	const decls = (body: string): Map<string, string> =>
		new Map(body.split(";").map((d) => d.split(":")).filter((kv) => kv.length >= 2)
			.map(([k, ...v]) => [k.trim(), v.join(":").trim()]));
	const aliases = decls(block(":root{--side:"));
	const card = decls(block("\n.icard{"));
	const chip = decls(block("\n.icard .chip{"));
	const rgba = (value: string): [number[], number] => {
		const hex = /^#([0-9a-f]{6})$/i.exec(value);
		if (hex) return [[0, 2, 4].map((i) => parseInt(hex[1].slice(i, i + 2), 16)), 1];
		const fn = /^rgb\((\d+) (\d+) (\d+) \/ ([\d.]+)\)$/.exec(value);
		assert.ok(fn, `a colour this test reads: ${value}`);
		return [fn.slice(1, 4).map(Number), Number(fn[4])];
	};
	const luminance = (rgb: number[]): number => {
		const [r, g, b] = rgb.map((c) => (c / 255 <= 0.04045 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4));
		return 0.2126 * r + 0.7152 * g + 0.0722 * b;
	};
	const themes: Array<[string, string]> = [
		["light", ":root{\n  color-scheme:light;"],
		["dark by the system", "html:not([data-theme=light]){\n  color-scheme:dark;"],
		["dark by choice", "html[data-theme=dark]{\n  color-scheme:dark;"],
	];
	for (const [name, opener] of themes) {
		const tokens = decls(block(opener));
		const colour = (value: string): [number[], number] => {
			const ref = /^var\((--[\w-]+)\)$/.exec(value);
			if (!ref) return rgba(value);
			const next = tokens.get(ref[1]) ?? aliases.get(ref[1]);
			assert.ok(next, `${name} defines ${ref[1]}`);
			return colour(next);
		};
		const [paper] = colour(card.get("background") ?? "");
		const [fill, alpha] = colour(chip.get("background") ?? "");
		const under = fill.map((c, i) => c * alpha + paper[i] * (1 - alpha));
		const [ink] = colour(chip.get("color") ?? "");
		const [hi, lo] = [luminance(ink), luminance(under)].sort((a, b) => b - a);
		const ratio = (hi + 0.05) / (lo + 0.05);
		assert.ok(ratio >= 4.5, `${name}: the chip's ${chip.get("color")} measures ${ratio.toFixed(2)}:1`);
	}
});

test("the note under the first-run starters spans the cards' row, not one column of it [starter-note]", () => {
	// The first-run slot is a grid of card columns; a direct child that is not a card would be
	// placed in one of them, and the find-the-rest line read as a ragged narrow strip.
	const css = fs.readFileSync(path.join(process.cwd(), "src", "web", "page.css"), "utf8");
	const at = css.indexOf("#firstRun #startersSlot>.im{");
	assert.ok(at >= 0, "page.css has the note's span rule");
	const body = css.slice(at, css.indexOf("}", at));
	assert.ok(body.includes("grid-column:1/-1"), `the note spans every column: ${body}`);
});

test("automation controls leave chat alone, cancel waiting work and use the existing stop route", async () => {
	const items = [
		{ label: "running loop", runId: "run-active", state: "running", kind: "maker", stoppable: true },
		{ label: "queued loop", runId: "run-next", state: "queued", kind: "cron", jobId: "cron-a",
			position: 1, cancellable: true, collapsedCount: 2 },
	];
	const runQueue = { active: 1, queued: 1, limit: 1, items };
	const rail = { automation: STATE.automation, own: true, runQueue };
	const dom = stubDom({ ...STATE, queue: { steering: [], followUp: ["one", "two"] } }, { messages: [] },
		new Map(), { "/automation?": rail, "/run-queue/cancel": { ok: true }, "/loops/stop": { ok: true } });
	try {
		await new Function(pageScript())();
		await dom.started();
		const doc = (globalThis as any).document;
		const box = doc.getElementById("automationQueue");
		const text = allOf(box).map((e) => e._text).join(" ");
		assert.match(text, /Running 1 · Waiting 1/);
		assert.match(text, /Waiting #1 · cron.*2 ticks collapsed/);
		assert.match(text, /Waiting for another run/);
		assert.equal(doc.getElementById("queue").textContent, "queued 2 ✕");
		const click = async (act: string) => {
			const b = allOf(box).find((e) => e.dataset?.act === act);
			assert.ok(b, act);
			assert.ok(b._attrs["aria-label"]);
			b.onclick({ preventDefault() {}, stopPropagation() {} });
			await settled();
		};
		await click("aq-cancel");
		await click("aq-stop");
		await click("aq-confirm");
		const posts = dom.calls.filter((c) => c.url === "/run-queue/cancel" || c.url === "/loops/stop");
		assert.deepEqual(posts.map((c) => c.body), [{ runId: "run-next" }, { runId: "run-active" }]);
		assert.ok(!dom.calls.some((c) => c.url.endsWith("/queue/clear")));
	} finally { dom.dispose(); }
});

test("an overlapping tick explains the wait and both stop buttons identify what stays queued", async () => {
	const state = loopState({ running: true, run: { runId: LOOP_RUN, since: new Date().toISOString() } });
	const job = { jobId: "cron-aaaaaaaa", label: "pr-watch", kind: "cron" };
	const items = [
		{ ...job, state: "running", runId: LOOP_RUN, stoppable: true },
		{ ...job, state: "queued", runId: "run-next", position: 1, cancellable: true, collapsedCount: 1 },
	];
	const runQueue = { active: 1, queued: 1, limit: 2, items };
	const dom = await startPage(state, { "/automation?": { automation: state.automation, own: true, runQueue } });
	try {
		const box = (globalThis as any).document.getElementById("automationQueue");
		assert.match(textOf(box), /Waiting for the current run of this job to finish/);
		assert.match(textOf(loopSlot()), /queued · position 1 · 1 tick collapsed/);
		press(buttonIn(loopSlot(), "Stop this run"));
		assert.match(textOf(loopSlot()), /The waiting run stays in the queue/);
		press(buttonIn(loopSlot(), "Keep running"));
		press(buttonIn(box, "Stop this run"));
		assert.match(textOf(box), /The waiting run stays in the queue/);
	} finally { dom.dispose(); }
});

test("the waiting line only promises a card for this chat and this request", async () => {
	for (const requestedRunId of [undefined, "older", "waiting"]) {
		const state = loopState({ requestedRunId });
		const item = { jobId: "cron-aaaaaaaa", kind: "cron", state: "queued", runId: "waiting", position: 2 };
		const runQueue = { active: 1, queued: 2, limit: 1, items: [item] };
		const dom = await startPage(state, { "/automation?": { automation: state.automation, own: true, runQueue } });
		try {
			const line = textOf(loopSlot());
			assert.match(line, /queued · position 2/);
			const joined = requestedRunId === "waiting";
			assert.equal(line.includes("Already queued · position 2. One result in Chat."), joined);
			const button = (globalThis as any).document.getElementById("auto").querySelectorAll("[data-run]")[0];
			const polls = () => dom.calls.filter((call) => call.url.startsWith("/automation?")).length;
			const before = polls();
			await Promise.all([press(button), press(button)]);
			await settled();
			assert.ok(polls() > before);
			const runs = dom.calls.filter((call) => call.url.endsWith("/trigger/immediate"));
			assert.equal(runs.length, joined ? 0 : 1);
		} finally { dom.dispose(); }
	}
});

test("the rail hides the queue for old hosts and explains an unavailable queue with no local jobs", async () => {
	for (const unavailable of [false, true]) {
		const automation = { ...STATE.automation, jobs: [], rules: [] };
		const rail = { automation, own: true, runQueueUnavailable: unavailable };
		const dom = stubDom({ ...STATE, automation }, { messages: [] }, new Map(), { "/automation?": rail });
		try {
			await new Function(pageScript())();
			await dom.started();
			const doc = (globalThis as any).document;
			const box = doc.getElementById("automationQueue");
			assert.equal(box.hidden, !unavailable);
			if (unavailable) {
				assert.equal(doc.body.dataset.loops, "some");
				assert.match(allOf(box).map((el) => el._text).join(" "), /automation dispatch is paused/);
			}
		} finally { dom.dispose(); }
	}
});
