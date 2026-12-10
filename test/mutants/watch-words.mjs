const node = (pattern, file) => ({ argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", `--test-name-pattern=${pattern}`, file], files: [file] });
const wp = node("\\[watch-words\\]|proposalCard is the page's card|askTitle", "test/watch-plan.test.ts");
const pr = node("\\[watch-words\\]", "test/proposal.test.ts");
const ps = node("\\[watch-words\\]|POST /watch/answer takes the checks|GET /watch lists", "test/page-server.test.ts");
const pg = node("\\[watch-words\\]", "test/web-page.test.ts");

export default [
	{
		id: "01", title: "the page's When row carries the terminal's next run", file: "src/watch-plan.ts",
		find: "cardRows({ ...card, next: undefined })",
		replace: "cardRows(card)",
		commands: [wp],
	},
	{
		id: "02", title: "an every-schedule shows a next run that the answer moves", file: "src/watch-plan.ts",
		find: "schedule.kind === \"every\" ? undefined : ",
		replace: "",
		commands: [wp],
	},
	{
		id: "03", title: "a rule's option has a schedule option's words", file: "src/watch-plan.ts",
		find: "option: \"Set it up in the background, once\"",
		replace: "option: \"Set it up in the background\"",
		commands: [wp, ps],
	},
	{
		id: "04", title: "a card from before the update is refused, against the owner's decision", file: "src/watch-plan.ts",
		find: "return OLD_OPTIONS.get(answer) ?? answer;",
		replace: "return answer;",
		commands: [wp, ps],
	},
	{
		id: "05", title: "a proposed watch takes any option, so a gated card takes this conversation", file: "src/watch-plan.ts",
		find: "const offered = p ? watchOptions(planOf(p)).includes(option) :",
		replace: "const offered = p ? option === WATCH_CANCEL || watchChoice(option).verdict === \"set\" :",
		commands: [wp],
	},
	{
		id: "06", title: "the set up line is the option, not the choice's own words", file: "src/watch-plan.ts",
		find: "const line = `set up: ${label} · ${when} · ${words.line}`;",
		replace: "const line = `set up: ${label} · ${when} · ${words.option}`;",
		commands: [pr],
	},
	{
		id: "07", title: "no consequence line under a choice", file: "src/web/page.js",
		find: "      if (note) {",
		replace: "      if (false) {",
		commands: [pg],
	},
	{
		id: "08", title: "a posting card leaves its wrapped choices clickable", file: "src/web/page.js",
		find: "rec.buttons = made;",
		replace: "rec.buttons = [...acts.children, ...others.children];",
		commands: [pg],
	},
	{
		id: "09", title: "a next run that is past says how long ago", file: "src/web/page.js",
		find: "(at > Date.now() ? \" · next \" + clock(at) : \"\")",
		replace: "(at ? \" · next \" + clock(at) : \"\")",
		commands: [pg],
	},
	{
		id: "10", title: "a drawn card keeps its first next run", file: "src/web/page.js",
		find: "rec.p = { ...rec.p, nextAt: p.nextAt };",
		replace: "",
		commands: [pg],
	},
	{
		id: "11", title: "the page makes the receipt from the option", file: "src/web/page.js",
		find: "plain(str(o.receipt) || str(o.line))",
		replace: "\"Set up \" + value.replace(/^Set it up /, \"\")",
		commands: [pg],
	},
	{
		id: "12", title: "a yes sends no receipt words", file: "src/page-server.ts",
		find: "{ outcome: done.outcome, line: done.line, receipt: done.receipt }",
		replace: "{ outcome: done.outcome, line: done.line }",
		commands: [ps],
	},
	{
		id: "13", title: "a once card keeps its first When words after its time passes", file: "src/web/page.js",
		find: "if (Array.isArray(p.rows) && Array.isArray(p.rows[0])) rec.whenBase = str(p.rows[0][1]);",
		replace: "",
		commands: [pg],
	},
	{
		id: "14", title: "an inbox card of another conversation keeps its first next run", file: "src/web/page.js",
		find: "if (inboxProposals.has(proposalKey(p))) proposalFresh(inboxProposals.get(proposalKey(p)), p);",
		replace: "",
		commands: [pg],
	},
	{
		id: "15", title: "an every-time rule's note says it acts once", file: "src/watch-plan.ts",
		find: "note: \"Acts every time it happens; results go to your inbox.\"",
		replace: "note: \"Acts the first time it happens; results go to your inbox.\"",
		commands: [wp],
	},
];
