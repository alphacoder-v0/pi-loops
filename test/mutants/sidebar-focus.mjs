const test = "test/web-page.test.ts";
const named = (pattern) => ({
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", `--test-name-pattern=${pattern}`, test],
	files: [test],
});
const guard = named("the focus on a loop card's button survives the panel's redraw");

export default [
	{
		id: "01", title: "the focus is not captured before the rebuild", file: "src/web/page.js",
		find: "    const focused = (() => {\n      const at = document.activeElement;\n      if (!at) return null;",
		replace: "    const focused = (() => {\n      const at = document.activeElement;\n      if (!at) return null;\n      return null;",
		commands: [guard],
	},
	{
		id: "02", title: "the replacement element is not focused", file: "src/web/page.js",
		find: "      el?.focus?.({ preventScroll: true });\n    }\n    drawAutomationQueue",
		replace: "    }\n    drawAutomationQueue",
		commands: [guard],
	},
];
