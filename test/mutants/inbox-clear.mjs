// The page's Clear: the route and its scope, the bare line, the receipt, the rail. Run with `node scripts/mutate.mjs inbox-clear`.
const CARD = "test/inbox-card.test.ts";
const PAGE = "test/web-page.test.ts";
const SERVER = "test/page-server.test.ts";
const named = (pattern, file) => ({
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", `--test-name-pattern=${pattern}`, file],
	files: [file],
});
const clearRoute = "POST /inbox/clear dismisses the shown project";
const bareLine = "a bare line offers Clear";
const receipt = "a Clear posts the shown project";

export default [
	{
		id: "01", title: "a clear is a cwd, nothing else", file: "src/page-server.ts",
		find: 'if (keys.length !== 1 || keys[0] !== "cwd") return { status: 400, body: { error: "a clear is a cwd, nothing else" } };',
		replace: "if (false) return { status: 400, body: { error: \"a clear is a cwd, nothing else\" } };",
		commands: [named(clearRoute, SERVER)],
	},
	{
		id: "02", title: "cwd is text", file: "src/page-server.ts",
		find: 'if (typeof b.cwd !== "string" || !b.cwd) return { status: 400, body: { error: "cwd is text" } };',
		replace: "if (false) return { status: 400, body: { error: \"cwd is text\" } };",
		commands: [named(clearRoute, SERVER)],
	},
	{
		id: "03", title: "no finding of another project is touched", file: "src/page-server.ts",
		find: "const inClearedProject = (e: InboxEntry) => belongsToProject(e, cwd, sameProject);",
		replace: "const inClearedProject = (_e: InboxEntry) => true;",
		commands: [named(clearRoute, SERVER)],
	},
	{
		id: "04", title: "the left count is the project's open questions", file: "src/page-server.ts",
		find: "const left = inbox.listNew().filter((e) => e.ask && inClearedProject(e)).length;",
		replace: "const left = inbox.listNew().filter((e) => !e.ask && inClearedProject(e)).length;",
		commands: [named(clearRoute, SERVER)],
	},
	{
		id: "05", title: "the answer says what it dismissed and what still waits", file: "src/page-server.ts",
		find: "return { status: 200, body: { ok: true, dismissed: dismissed.length, left, line: clearPageLine(dismissed.length, left) } };",
		replace: "return { status: 200, body: { ok: true, dismissed: dismissed.length, left, line: \"Cleared.\" } };",
		commands: [named(clearRoute, SERVER)],
	},
	{
		id: "06", title: "the bare line stands in only while no card is new", file: "src/web/page.js",
		find: "if (a.cwd && !decisions.some(threadNew) && !news.some(threadNew) && (cards.length || num(a.more) || clearedRecently(a.cwd))) slot.append(clearOnlyLine(a.cwd));",
		replace: "if (a.cwd && (cards.length || num(a.more) || clearedRecently(a.cwd))) slot.append(clearOnlyLine(a.cwd));",
		commands: [named(bareLine, PAGE)],
	},
	{
		id: "07", title: "a just-said receipt keeps the line for a minute", file: "src/web/page.js",
		find: "return !!st?.receipt && Date.now() - (st.at ?? 0) <= 60000;",
		replace: "return !!st?.receipt && Date.now() - (st.at ?? 0) >= 60000;",
		commands: [named(receipt, PAGE)],
	},
	{
		id: "08", title: "a bare line is an action, not a card, for the rail", file: "src/web/page.js",
		find: 'if ([...$("needsSlot").children].some((c) => c.className !== "seenline")) return "needs attention";',
		replace: "if ([...$(\"needsSlot\").children].some((c) => true)) return \"needs attention\";",
		commands: [named(bareLine, PAGE)],
	},
	{
		id: "09", title: "the button says its scope and its one question", file: "src/web/page.js",
		find: 'b.title = "Dismiss every new finding of this project; a question still waits for its answer";',
		replace: 'b.title = "";',
		commands: [named(bareLine, PAGE)],
	},
	{
		id: "10", title: "it says Clearing… while it is out", file: "src/web/page.js",
		find: 'const b = inboxButton(st.pending ? "Clearing…" : "Clear", "clear");',
		replace: 'const b = inboxButton(st.pending ? "Clear" : "Clearing…", "clear");',
		commands: [named(receipt, PAGE)],
	},
	{
		id: "11", title: "nothing to clear says so, with what still waits", file: "src/inbox-card.ts",
		find: "if (!dismissed) return left ? `Nothing to clear${q}.` : \"Nothing new to clear.\";",
		replace: "if (!dismissed) return \"Cleared\";",
		commands: [named("the page's Clear says what it dismissed", CARD)],
	},
	{
		id: "12", title: "what it cleared says the count and the questions", file: "src/inbox-card.ts",
		find: "return `Cleared ${dismissed}${q}.`;",
		replace: "return `Cleared ${dismissed}${q}`;",
		commands: [named("the page's Clear says what it dismissed", CARD)],
	},
];
