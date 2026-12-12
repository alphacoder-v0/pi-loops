const test = "test/web-page.test.ts";
const named = (pattern) => ({
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", `--test-name-pattern=${pattern}`, test],
	files: [test],
});

export default [
	{
		id: "01", title: "an older finding stays folded", file: "src/web/page.js",
		find: "    newsOpen = true;\n    drawInbox();\n    card = cardParts.get(id)?.card;",
		replace: "    newsOpen = false;\n    drawInbox();\n    card = cardParts.get(id)?.card;",
		commands: [named("the Loops activity row unfolds an older News finding")],
	},
	{
		id: "02", title: "the activity row opens its finding in the conversation's project", file: "src/web/page.js",
		find: "openInboxFinding(li.dataset.inb, a.cwd)", replace: "openInboxFinding(li.dataset.inb, state.cwd)",
		commands: [named("the Loops activity row opens its finding in the project shown")],
	},
	{
		id: "03", title: "delayed activity navigation takes focus from a newer project", file: "src/web/page.js",
		find: "revision === inboxNavigationRevision && selection === listSelection &&",
		replace: "revision === inboxNavigationRevision &&",
		commands: [named("the Loops activity row drops a delayed result")],
	},
	{
		id: "04", title: "a settled finding stays hidden in Handled", file: "src/web/page.js",
		find: "    handledOpen = true;\n    drawInbox();\n    card = cardParts.get(id)?.card;",
		replace: "    handledOpen = false;\n    drawInbox();\n    card = cardParts.get(id)?.card;",
		commands: [named("the Loops activity row reveals its card in closed Handled")],
	},
	{
		id: "05", title: "a new finding stays missing from the loaded Inbox", file: "src/web/page.js",
		find: "  else if (!cardParts.has(id) && !listed()) await refreshInbox();", replace: "",
		commands: [named("the Loops activity row refreshes an Inbox")],
	},
	{
		id: "06", title: "a handled reply under folded News is treated as missing", file: "src/web/page.js",
		find: "function revealInboxCard(id) {\n  const listed = () => [inboxAnswer?.cards, inboxAnswer?.handled].some((cards) => Array.isArray(cards) && cards.some((c) => c?.id === id));",
		replace: "function revealInboxCard(id) {\n  const listed = () => inboxAnswer?.cards?.some((c) => c?.id === id);",
		commands: [named("the Loops activity row reveals a handled reply under folded News")],
	},
	{
		id: "07", title: "a decision notification opens the Inbox on the wrong project", file: "src/web/page.js",
		find: "if (decision) openInboxFinding(decision.id, decision.cwd).catch(() => {});",
		replace: "if (decision) showPane(\"inbox\");",
		commands: [named("a decision notification opens its project's exact Inbox finding")],
	},
];
