const test = "test/web-page.test.ts";
const named = (pattern) => ({
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", `--test-name-pattern=${pattern}`, test],
	files: [test],
});

export default [
	{
		id: "01",
		title: "returning to Inbox jumps to the top",
		file: "src/web/page.js",
		find: "    if (samePane && k === \"inbox\") $(\"lscroll\").scrollTop = 0;",
		replace: "    if (k === \"inbox\") $(\"lscroll\").scrollTop = 0;",
		commands: [named("^on a phone one pane")],
	},
	{
		id: "02",
		title: "returning to Inbox keeps only the raw pixel offset",
		file: "src/web/page.js",
		find: "      restoreVisibleInboxCards(list, position.cards);",
		replace: "",
		commands: [named("^phone Inbox keeps")],
	},
];
