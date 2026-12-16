// #479 and #769: at every width, one line in Chat names the strongest thing that waits in the Inbox.
const page = {
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=\\[chat-attention\\]", "test/web-page.test.ts"],
	files: ["test/web-page.test.ts"],
};

export default [
	{
		id: "01", title: "a risky approval does not come first", file: "src/web/page.js",
		find: "  if (risky) return (risky.question.command", replace: "  if (false) return (risky.question.command",
		commands: [page],
	},
	{
		id: "02", title: "a risky action is called a risky command", file: "src/web/page.js",
		find: "risky.question.command !== undefined ? \"A risky command\"", replace: "true ? \"A risky command\"",
		commands: [page],
	},
	{
		id: "03", title: "an ordinary decision does not show the line", file: "src/web/page.js",
		find: "  if (waiting.length) return \"A decision waits in Inbox ›\";\n", replace: "",
		commands: [page],
	},
	{
		id: "04", title: "a proposal of another conversation does not show the line", file: "src/web/page.js",
		find: "  if (proposalsElsewhere.length) return \"A proposal waits in Inbox ›\";\n", replace: "",
		commands: [page],
	},
	{
		id: "05", title: "a failing loop does not show the line", file: "src/web/page.js",
		find: "  const loop = failingHere[0];", replace: "  const loop = undefined;",
		commands: [page],
	},
	{
		id: "06", title: "news alone shows the line", file: "src/web/page.js",
		find: "(c) => c && c.kind === \"decision\" && !inboxDone.has(c.id)", replace: "(c) => c && !inboxDone.has(c.id)",
		commands: [page],
	},
	{
		id: "07", title: "the line is not redrawn when the inbox's attention changes", file: "src/web/page.js",
		find: "  $(\"railList\").title = label;\n  drawChatAttention();", replace: "  $(\"railList\").title = label;",
		commands: [page],
	},
	{
		id: "08", title: "a tap stays in Chat", file: "src/web/page.js",
		find: "$(\"chatAttention\").onclick = () => goToPane(\"inbox\");", replace: "$(\"chatAttention\").onclick = () => {};",
		commands: [page],
	},
	{
		id: "09", title: "Chat repeats the full failure note", file: "src/web/page.css",
		find: "body:not([data-pane=inbox]) #failingNote{display:none}\n", replace: "",
		commands: [page],
	},
	{
		id: "10", title: "the line is hidden at every width", file: "src/web/page.css",
		find: "#chatAttention:not([hidden]){display:block;", replace: "#chatAttention:not([hidden]){display:none;",
		commands: [page],
	},
];
