// Three defects the 0.27.0 release review found in page code new in that release. Each mutant puts
// one back.
const page = {
	argv: [
		process.execPath, "--import", "./src/register-pi.mjs", "--test",
		"--test-name-pattern=at home the starters|past 1100 px a drawer|drops the proposals of the project left",
		"test/web-page.test.ts",
	],
	files: ["test/web-page.test.ts"],
};
const at = (id, title, find, replace) => ({ id, title, file: "src/web/page.js", find, replace, commands: [page] });

export default [
	at("01", "the first run takes the starters at home too",
		"conversationEmpty() && !atHome());", "conversationEmpty());"),
	at("02", "a pane change does not move the starters",
		"  drawStarters();\n  applyPanelHere();", "  applyPanelHere();"),
	at("03", "a window made wider keeps the drawer open",
		"if (!narrowDesk() && side.classList.contains(\"open\")) setDrawer(false);", ""),
	at("04", "Escape shuts a drawer that a wide window does not show",
		"e.defaultPrevented || !narrowDesk() || !side.classList.contains(\"open\")",
		"e.defaultPrevented || !side.classList.contains(\"open\")"),
	at("05", "a pick keeps the proposals of the project left",
		"  proposalsElsewhere = [];\n  inboxProposals.clear();\n", ""),
	at("06", "a /watch answer asked before the pick is drawn",
		"  if (selection === listSelection) {", "  if (selection.cwd === undefined || selection.cwd === listSelection.cwd) {"),
];
