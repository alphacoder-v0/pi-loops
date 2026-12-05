const test = "test/web-page.test.ts";
const reading = {
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=the Today disclosure keeps keyboard focus", test],
	files: [test],
};

export default [
	{
		id: "01", title: "opening the header loses its focus", file: "src/web/page.js",
		find: "  let focusTarget = active && (active === oldHead || focusedActivityId !== undefined) ? head : undefined;",
		replace: "  let focusTarget = focusedActivityId !== undefined ? head : undefined;",
		commands: [reading],
	},
	{
		id: "02", title: "the open list loses its scroll position", file: "src/web/page.js",
		find: "  list.scrollTop = oldScrollTop;", replace: "  list.scrollTop = 0;",
		commands: [reading],
	},
	{
		id: "03", title: "the result focus uses the finding ID instead of the activity ID", file: "src/web/page.js",
		find: "      if (li.dataset.activityId === focusedActivityId) focusTarget = li;",
		replace: "      if (li.dataset.inb === focusedActivityId) focusTarget = li;",
		commands: [reading],
	},
];
