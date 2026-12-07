const test = "test/web-page.test.ts";
const reading = {
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=^a clipped news preview has a measured reading disclosure that keeps its state and focus$", test],
	files: [test],
};

export default [
	{
		id: "01", title: "a fitting long body always shows its reading control", file: "src/web/page.js",
		find: "    const hidden = !openBodies.has(id) && !(paragraph.scrollHeight > paragraph.clientHeight + 1);",
		replace: "    const hidden = false;",
		commands: [reading],
	},
	{
		id: "02", title: "a redraw drops focus from the reading control", file: "src/web/page.js",
		find: '    else if (active && active === parts.newsBody?.button) focus = { id, act: "body" };',
		replace: '    else if (false) focus = { id, act: "body" };',
		commands: [reading],
	},
	{
		id: "03", title: "news actions start collapsed", file: "src/web/page.js",
		find: "      disclosure.open = !!kept?.actionsOpen;",
		replace: "      disclosure.open = true;",
		commands: [{ ...reading, argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=^\\[news actions\\] reading and opening More actions", test] }],
	},
];
