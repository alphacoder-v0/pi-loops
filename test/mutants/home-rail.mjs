const page = {
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=\\[home-rail\\]", "test/web-page.test.ts"],
	files: ["test/web-page.test.ts"],
};

export default [
	{
		id: "01", title: "home shows the rail as the conversation does", file: "src/web/page.js",
		find: "  applyPanel(atHome() ? homePanelHidden : panelHidden);",
		replace: "  applyPanel(panelHidden);",
		commands: [page],
	},
	{
		id: "02", title: "home starts with the rail shown", file: "src/web/page.js",
		find: "let homePanelHidden = remembered(\"homePanel\", \"hidden\") === \"hidden\";",
		replace: "let homePanelHidden = remembered(\"homePanel\", \"shown\") === \"hidden\";",
		commands: [page],
	},
	{
		id: "03", title: "the line does not count the failing loops", file: "src/web/page.js",
		find: "  if (failingHere.length) el.append(spanOf(\"bad\", \" · \" + failingHere.length + \" failing\"));",
		replace: "",
		commands: [page],
	},
	{
		id: "04", title: "the rail button at home changes the conversation's choice", file: "src/web/page.js",
		find: "  if (atHome()) {\n    homePanelHidden = !homePanelHidden;",
		replace: "  if (false) {\n    homePanelHidden = !homePanelHidden;",
		commands: [page],
	},
];
