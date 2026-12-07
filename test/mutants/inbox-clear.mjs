// The page's Clear: the route, project menu and receipt. Run with `node scripts/mutate.mjs inbox-clear`.
const CARD = "test/inbox-card.test.ts";
const PAGE = "test/web-page.test.ts";
const SERVER = "test/page-server.test.ts";
const named = (pattern, file) => ({
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", `--test-name-pattern=${pattern}`, file],
	files: [file],
});
const clearRoute = "POST /inbox/clear dismisses the shown project";
const projectAction = "\\[clear\\] bulk dismissal lives in Project actions";
const receipt = "\\[clear\\] Project actions posts the selected project";
const refusal = "\\[clear\\] refusal stays readable";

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
		id: "06", title: "tool approvals alone do not offer bulk dismissal", file: "src/web/page.js",
		find: '  const canClear = !!project && (num(a.more) > 0 || a.cards.some((card) => card && !card.question));',
		replace: "  const canClear = !!project;",
		commands: [named(projectAction, PAGE)],
	},
	{
		id: "07", title: "pending clear is labelled while it waits", file: "src/web/page.js",
		find: 'const button = inboxButton(state.pending ? "Clearing…" : "Dismiss open findings in this project", "clear");',
		replace: 'const button = inboxButton(state.pending ? "Dismiss open findings in this project" : "Clearing…", "clear");',
		commands: [named(receipt, PAGE)],
	},
	{
		id: "08", title: "the project action explains approvals stay open", file: "src/web/page.js",
		find: 'body.append(textEl("p", "", "Tool approvals stay open."));',
		replace: 'body.append(textEl("p", "", ""));',
		commands: [named(projectAction, PAGE)],
	},
	{
		id: "09", title: "a refused clear remains visible", file: "src/web/page.js",
		find: 'const status = textEl("div", "", state.error || state.receipt || "");',
		replace: 'const status = textEl("div", "", "");',
		commands: [named(refusal, PAGE)],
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
