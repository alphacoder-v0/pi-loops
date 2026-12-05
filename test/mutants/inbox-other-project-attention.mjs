// The other-project Inbox cue and its place before News. Run with `node scripts/mutate.mjs inbox-other-project-attention`.
const TEST = "test/web-page.test.ts";
const attention = {
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=^\\[other-project attention\\]", TEST],
	files: [TEST],
};

export default [
	{
		id: "01", title: "other-project findings do not announce attention", file: "src/web/page.js",
		find: 'return num(inboxAnswer?.elsewhere) > 0 ? "new in other projects" : "";', replace: 'return "";',
		commands: [attention],
	},
	{
		id: "02", title: "the other-project cue appears below the News heading", file: "src/web/page.js",
		find: 'if (num(a.elsewhere)) slot.append(textEl("div", "lnote", "New in other projects"));\n  if (news.length) group("News");',
		replace: 'if (news.length) group("News");\n  if (num(a.elsewhere)) slot.append(textEl("div", "lnote", "New in other projects"));',
		commands: [attention],
	},
];
