// The other-project Inbox cue and its place before News. Run with `node scripts/mutate.mjs inbox-other-project-attention`.
const TEST = "test/web-page.test.ts";
const attention = {
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=^\\[other-project attention\\]", TEST],
	files: [TEST],
};

export default [
	{
		id: "01", title: "other-project findings do not announce attention", file: "src/web/page.js",
		find: 'return otherProjects ? "new in other projects" : "";', replace: 'return "";',
		commands: [attention],
	},
	{
		id: "02", title: "the other-project cue appears below the News heading", file: "src/web/page.js",
		find: 'slot.insertBefore(note, first ?? null);',
		replace: 'slot.append(note);',
		commands: [attention],
	},
	{
		id: "03", title: "a raw outside count announces an orphaned project", file: "src/web/page.js",
		find: 'const otherProjects = hasOtherProjectFindings();',
		replace: 'const otherProjects = num(inboxAnswer?.elsewhere) > 0;',
		commands: [attention],
	},
	{
		id: "04", title: "a project list update leaves the old Inbox cue", file: "src/web/page.js",
		find: '  drawTitle();\n  drawInboxAttention();',
		replace: '  drawTitle();',
		commands: [attention],
	},
];
