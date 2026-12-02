// The new inbox line and its Mark seen action. Run with `node scripts/mutate.mjs away-line`.
const TEST = "test/web-page.test.ts";
const named = (pattern) => ({
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", `--test-name-pattern=${pattern}`, TEST],
	files: [TEST],
});

export default [
	{
		id: "01", title: "the cursor edge is exclusive", file: "src/web/page.js",
		find: "return at > w.from && at <= w.to;", replace: "return at <= w.to;",
		commands: [named("^\\[new line\\] a card filed")],
	},
	{
		id: "02", title: "the answer edge is inclusive", file: "src/web/page.js",
		find: "return at > w.from && at <= w.to;", replace: "return at > w.from;",
		commands: [named("^\\[new line\\] a card filed")],
	},
	{
		id: "03", title: "the first window is one day", file: "src/web/page.js",
		find: ": to - FIRST_WINDOW_MS;", replace: ": to - 2 * FIRST_WINDOW_MS;",
		commands: [named("^\\[new line\\] a card filed")],
	},
	{
		id: "04", title: "handled replies do not make a thread new", file: "src/web/page.js",
		find: ".some((r) => listedIds.has(r.id) && isNew(r, w))", replace: ".some((r) => isNew(r, w))",
		commands: [named("^\\[new line\\] a listed reply")],
	},
	{
		id: "05", title: "a reply makes its root thread new", file: "src/web/page.js",
		find: "while (i > 0 && threadNew(list[i - 1])) i--;", replace: "while (i > 0 && isNew(list[i - 1], w)) i--;",
		commands: [named("^\\[new line\\] a listed reply")],
	},
	{
		id: "06", title: "only the trailing run gets a line", file: "src/web/page.js",
		find: "while (i > 0 && threadNew(list[i - 1])) i--;", replace: "i = list.findIndex(threadNew); if (i < 0) i = list.length;",
		commands: [named("^\\[new line\\] a listed reply")],
	},
	{
		id: "07", title: "Needs you marks its new decision", file: "src/web/page.js",
		find: "decisions.forEach((c, i) => { if (i === d0) line(); add(c); });", replace: "decisions.forEach((c) => add(c));",
		commands: [named("^\\[new line\\] a card filed")],
	},
	{
		id: "08", title: "closed News folds no new card", file: "src/web/page.js",
		find: "const keep = Math.max(NEWS_SHOWN, n0 >= 0 ? news.length - n0 : 0);", replace: "const keep = NEWS_SHOWN;",
		commands: [named("^\\[new line\\] under a closed News")],
	},
	{
		id: "08b", title: "the server's cap leaves out the oldest news", file: "src/inbox-card.ts",
		find: "const room = max - keptDecisions.length;", replace: "const room = max;",
		commands: [{ argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=^newestCards keeps decisions first", "test/inbox-card.test.ts"], files: ["test/inbox-card.test.ts"] }],
	},
	{
		id: "08c", title: "closed News folds the oldest", file: "src/web/page.js",
		find: "news.slice(folded).forEach((c, i) => { if (i + folded === n0) line(); add(c); });", replace: "news.slice(0, news.length - folded).forEach((c, i) => { if (i === n0) line(); add(c); });",
		commands: [named("^past the news shown")],
	},
	{
		id: "10", title: "a News line lights the Inbox dot", file: "src/web/page.js",
		find: "const on = $(\"needsSlot\").children.length > 0 || seenLines > 0;", replace: "const on = $(\"needsSlot\").children.length > 0;",
		commands: [named("^the rail's and the tab bar's Inbox")],
	},
	{
		id: "11", title: "a local mark advances the displayed cursor", file: "src/web/page.js",
		find: "if (seenMarked && seenMarked.cwd === s.cwd) from = Math.max(from, Date.parse(seenMarked.at));", replace: "if (false) from = 0;",
		commands: [named("^\\[new line\\] Mark seen posts")],
	},
	{
		id: "12", title: "Mark seen posts the answer time", file: "src/web/page.js",
		find: "inboxPost(\"/inbox/seen\", { cwd: w.cwd, at: w.asOf })", replace: "inboxPost(\"/inbox/seen\", { cwd: w.cwd, at: new Date().toISOString() })",
		commands: [named("^\\[new line\\] Mark seen posts")],
	},
	{
		id: "13", title: "a refused mark does not advance the cursor", file: "src/web/page.js",
		find: "if (r.status === 200) seenMarked = { cwd: w.cwd, at: w.asOf };", replace: "seenMarked = { cwd: w.cwd, at: w.asOf };",
		commands: [named("^\\[new line\\] a refused")],
	},
	{
		id: "14", title: "Mark seen restores focus after redraw", file: "src/web/page.js",
		find: "if (seenFocused) {", replace: "if (false) {",
		commands: [named("^\\[new line\\] Mark seen posts")],
	},
	{
		id: "15", title: "the first line scrolls to the top", file: "src/web/page.js",
		find: "firstLine.scrollIntoView({ block: \"start\" });", replace: "firstLine.scrollIntoView({ block: \"nearest\" });",
		commands: [named("^\\[new line\\] a card filed")],
	},
	{
		id: "16", title: "only the first line has Mark seen", file: "src/web/page.js",
		find: "const [el, mark] = seenLineEl(seenLines === 0);", replace: "const [el, mark] = seenLineEl(true);",
		commands: [named("^\\[new line\\] a card filed")],
	},
	{
		id: "17", title: "who-acts sentences use 13 px", file: "src/web/page.css",
		find: ".icard .whoacts{margin:0;color:var(--dim);font-size:var(--fs-sm)}", replace: ".icard .whoacts{margin:0;color:var(--dim);font-size:var(--fs-xs)}",
		commands: [named("^sentences on a card")],
	},
	{
		id: "18", title: "loop signal sentences use 13 px", file: "src/web/page.css",
		find: ".loopx .signal{display:block;overflow-wrap:anywhere;font-size:var(--fs-sm)}", replace: ".loopx .signal{display:block;overflow-wrap:anywhere}",
		commands: [named("^sentences on a card")],
	},
	{
		id: "19", title: "a line drawn in view still holds the open row's scroll", file: "src/web/page.js",
		find: "    newLineScrolled = !!firstLine;", replace: "    newLineScrolled = false;",
		commands: [named("^\\[new line\\] a line drawn in view")],
	},
	{
		id: "20", title: "a poll keeps the focus on the new Mark seen", file: "src/web/page.js",
		find: "    if (seenButton) seenButton.focus();", replace: "    if (seenButton) {}",
		commands: [named("^\\[new line\\] Mark seen posts")],
	},
];
