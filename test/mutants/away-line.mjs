// The new inbox line and its Mark seen action. Run with `node scripts/mutate.mjs away-line`.
const TEST = "test/web-page.test.ts";
const named = (pattern) => ({
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", `--test-name-pattern=${pattern}`, TEST],
	files: [TEST],
});
const drawDecisions = `  const d0 = decisions.findIndex(threadNew);
  decisions.forEach((c, i) => { if (i === d0) line(); add(c); });`;
const drawFailures = `  for (const f of failing) {
    const card = textEl("article", "icard", "");
    const head = textEl("div", "ih", "");
    head.append(textEl("b", "", f.label), textEl("span", "bad", "failing ×" + num(f.streak)));
    card.append(head);
    const reason = plain(str(f.lastError)).trim();
    if (reason) card.append(textEl("p", "ib", reason));
    slot.append(card);
  }`;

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
		find: ".some((r) => listedIds.has(r.id) && isNew(r, window))", replace: ".some((r) => isNew(r, window))",
		commands: [named("^\\[new line\\] a listed reply")],
	},
	{
		id: "05", title: "a reply makes its root thread new", file: "src/web/page.js",
		find: "const d0 = decisions.findIndex(threadNew);", replace: "const d0 = decisions.findIndex((c) => isNew(c, w));",
		commands: [named("^\\[new line\\] a listed reply")],
	},
	{
		id: "06", title: "the line stands above the first new thread", file: "src/web/page.js",
		find: "const d0 = decisions.findIndex(threadNew);", replace: "const d0 = decisions.length - 1 - [...decisions].reverse().findIndex(threadNew);",
		commands: [named("^\\[new line\\] a listed reply")],
	},
	{
		id: "07", title: "Needs you marks its new decision", file: "src/web/page.js",
		find: "decisions.forEach((c, i) => { if (i === d0) line(); add(c); });", replace: "decisions.forEach((c) => add(c));",
		commands: [named("^\\[new line\\] a card filed")],
	},
	{
		id: "08", title: "closed News folds no new card", file: "src/web/page.js",
		find: "const folded = newsOpen ? 0 : Math.max(0, news.length - Math.max(NEWS_SHOWN, lastVisible + 1));", replace: "const folded = newsOpen ? 0 : Math.max(0, news.length - NEWS_SHOWN);",
		commands: [named("^\\[new line\\] under a closed News")],
	},
	{
		id: "08b", title: "the server's cap leaves out the oldest news", file: "src/inbox-card.ts",
		find: "const room = max - keptDecisions.length;", replace: "const room = max;",
		commands: [{ argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=^newestCards keeps decisions first", "test/inbox-card.test.ts"], files: ["test/inbox-card.test.ts"] }],
	},
	{
		id: "08c", title: "closed News folds the oldest", file: "src/web/page.js",
		find: "news.slice(0, news.length - folded).forEach((c, i) => { if (i === n0) line(); add(c); });", replace: "news.slice(folded).forEach((c, i) => { if (i + folded === n0) line(); add(c); });",
		commands: [named("^past the news shown")],
	},
	{
		id: "08d", title: "the inbox reads the newest first", file: "src/web/page.js",
		find: ".sort((x, y) => (y[2] - x[2]) || (y[1] - x[1]))", replace: ".sort((x, y) => x[1] - y[1])",
		commands: [named("^past the news shown")],
	},
	{
		id: "08e", title: "a new reply brings its thread up", file: "src/web/page.js",
		find: "const lastAt = (c) => Math.max(at(c), ...(replies.get(c.id) || []).filter((r) => listedIds.has(r.id)).map(at));", replace: "const lastAt = (c) => at(c);",
		commands: [named("^\\[new line\\] a listed reply")],
	},
	{
		id: "09", title: "Mark seen keeps visible News", file: "src/web/page.js",
		find: "threadNew(c) || (markedWindow && threadInWindow(c, markedWindow))", replace: "threadNew(c)",
		commands: [named("^\\[new line\\] Mark seen keeps visible News")],
	},
	{
		id: "10", title: "News lines announce something new", file: "src/web/page.js",
		find: "if (seenLines) return \"something new\";", replace: "return \"\";",
		commands: [named("^the rail's and the tab bar's Inbox")],
	},
	{
		id: "11", title: "a local mark advances the displayed cursor", file: "src/web/page.js",
		find: "if (seen?.at) from = Math.max(from, Date.parse(seen.at));", replace: "if (false) from = 0;",
		commands: [named("^\\[new line\\] Mark seen posts")],
	},
	{
		id: "12", title: "Mark seen posts the answer time", file: "src/web/page.js",
		find: "inboxPost(\"/inbox/seen\", { cwd: w.cwd, at: w.asOf })", replace: "inboxPost(\"/inbox/seen\", { cwd: w.cwd, at: new Date().toISOString() })",
		commands: [named("^\\[new line\\] Mark seen posts")],
	},
	{
		id: "13", title: "a refused mark does not advance the cursor", file: "src/web/page.js",
		find: ": { ...previous, pending: false, error: \"Not marked: \" + plain(str(r.body && r.body.error)) + \". Try again.\" }", replace: ": { ...previous, at: w.asOf, pending: false, error: \"Not marked: \" + plain(str(r.body && r.body.error)) + \". Try again.\" }",
		commands: [named("^\\[new line\\] a refused")],
	},
	{
		id: "14", title: "Mark seen restores focus after redraw", file: "src/web/page.js",
		find: "if (seenFocused) {", replace: "if (false) {",
		commands: [named("^\\[new line\\] Mark seen posts")],
	},
	{
		id: "15", title: "an active Inbox tap leaves the list scrolled", file: "src/web/page.js",
		find: "if (samePane && k === \"inbox\") $(\"lscroll\").scrollTop = 0;", replace: "",
		commands: [named("^on a phone one pane shows at a time")],
	},
	{
		id: "16", title: "only the first line has Mark seen", file: "src/web/page.js",
		find: "const [el, mark, clear] = seenLineEl(seenLines === 0, w?.cwd);", replace: "const [el, mark, clear] = seenLineEl(true, w?.cwd);",
		commands: [named("^\\[new line\\] a card filed")],
	},
	{
		id: "17", title: "the open row waits for inbox attention", file: "src/web/page.js",
		find: "  await inboxReady;", replace: "  void inboxReady;",
		commands: [named("^\\[new line\\] the conversation row waits for inbox attention")],
	},
	{
		id: "18", title: "loop signal sentences use 13 px", file: "src/web/page.css",
		find: ".loopx .signal{display:block;overflow-wrap:anywhere;font-size:var(--fs-sm)}", replace: ".loopx .signal{display:block;overflow-wrap:anywhere}",
		commands: [named("^sentences on a card")],
	},
	{
		id: "19", title: "inbox attention holds the open row's scroll", file: "src/web/page.js",
		find: "if (inboxAttention() || $(\"lscroll\").scrollTop > 0 || convRows.includes(document.activeElement)) return;",
		replace: "if ($(\"lscroll\").scrollTop > 0 || convRows.includes(document.activeElement)) return;",
		commands: [named("^\\[new line\\] the conversation row waits for inbox attention")],
	},
	{
		id: "20", title: "a poll keeps the focus on the new Mark seen", file: "src/web/page.js",
		find: "    if (seenButton) seenButton.focus({ preventScroll: true });", replace: "    if (seenButton) {}",
		commands: [named("^\\[new line\\] Mark seen posts")],
	},
	{
		id: "21", title: "failing loops appear before decisions", file: "src/web/page.js",
		find: `${drawDecisions}\n${drawFailures}`, replace: `${drawFailures}\n${drawDecisions}`,
		commands: [named("^\\[new line\\] a card filed")],
	},
	{
		id: "22", title: "pending marks are isolated by project", file: "src/web/page.js",
		find: "const previous = seenState.get(w.cwd) || {};\n  if (previous.pending) return;", replace: "const previous = seenState.get(w.cwd) || {};\n  if ([...seenState.values()].some((seen) => seen.pending)) return;",
		commands: [named("^\\[new line\\] Mark seen belongs to its project")],
	},
	{
		id: "23", title: "an off-screen mark does not redraw the current Inbox", file: "src/web/page.js",
		find: "if (inboxAnswer?.away?.cwd === w.cwd) {", replace: "if (true) {",
		commands: [named("^\\[new line\\] Mark seen belongs to its project")],
	},
	{
		id: "24", title: "Inbox refresh retains focus on Show older", file: "src/web/page.js",
		find: "if (olderFocused && !nextFocus) {", replace: "if (false) {",
		commands: [named("^\\[new line\\] Show older keeps focus across an Inbox refresh")],
	},
];
