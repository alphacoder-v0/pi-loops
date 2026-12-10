// #485: the narrow Loops drawer shuts from the keyboard and says its state. Each mutant undoes one part.
const page = {
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=\\[narrow-drawer-dismiss\\]",
		"test/web-page.test.ts"],
	files: ["test/web-page.test.ts"],
};

export default [
	{
		id: "01", title: "the Loops line only opens the drawer", file: "src/web/page.js",
		find: "(narrowDesk() && side.classList.contains(\"open\") ? shutDrawer() : showLoopsRail())",
		replace: "(showLoopsRail())",
		commands: [page],
	},
	{
		id: "02", title: "the Loops line does not say whether the drawer is open", file: "src/web/page.js",
		find: "  $(\"loopsSummary\").setAttribute(\"aria-expanded\", String(open));\n", replace: "",
		commands: [page],
	},
	{
		id: "03", title: "the focus stays outside the open drawer", file: "src/web/page.js",
		find: "  side.focus?.({ preventScroll: true });\n", replace: "",
		commands: [page],
	},
	{
		id: "04", title: "the drawer can be focused only with a Tab stop", file: "src/web/page.js",
		find: "  side.tabIndex = -1;\n", replace: "",
		commands: [page],
	},
	{
		id: "05", title: "a shut drawer leaves the focus where it was", file: "src/web/page.js",
		find: "  drawerOpener?.focus?.({ preventScroll: true });\n", replace: "",
		commands: [page],
	},
	{
		id: "06", title: "Escape does nothing to the drawer", file: "src/web/page.js",
		find: "  e.preventDefault();\n  shutDrawer();\n});", replace: "  e.preventDefault();\n});",
		commands: [page],
	},
	{
		id: "07", title: "Escape shuts the drawer under a dialog too", file: "src/web/page.js",
		find: "  if (e.target?.closest?.(\"dialog\")) return;\n", replace: "",
		commands: [page],
	},
	{
		id: "08", title: "reopening an open drawer forgets who opened it", file: "src/web/page.js",
		find: "  if (!open || was) return;", replace: "  if (!open) return;",
		commands: [page],
	},
	{
		id: "09", title: "Escape lets the key go on to the page", file: "src/web/page.js",
		find: "  e.preventDefault();\n  shutDrawer();\n});", replace: "  shutDrawer();\n});",
		commands: [page],
	},
];
