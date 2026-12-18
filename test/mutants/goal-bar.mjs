const page = {
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test",
		"--test-name-pattern=goal", "test/web-page.test.ts"],
	files: ["test/web-page.test.ts"],
};

export default [
	{
		id: "01", title: "a waiting goal's bar asks nothing", file: "src/web/page.js",
		find: "if (status === \"waiting\") return goalWaitingSentence(reason);", replace: "",
		commands: [page],
	},
	{
		id: "02", title: "a reason without a mark gets no stop", file: "src/web/page.js",
		find: "(/[.?!…]$/.test(reason) ? \"\" : \".\")", replace: "\"\"",
		commands: [page],
	},
	{
		id: "03", title: "a paused goal's bar loses the way back", file: "src/web/page.js",
		find: "return \"paused\" + goalTail(reason) + goalResumeHint(reason)", replace: "return \"paused\" + goalTail(reason)",
		commands: [page],
	},
	{
		id: "04", title: "an achieved goal holds the bar on screen", file: "src/web/page.js",
		find: "if (!sentence) {", replace: "if (false) {",
		commands: [page],
	},
	{
		id: "05", title: "the rail's detail collapses back into one run-on line", file: "src/web/page.js",
		find: "...(reason ? [\"evaluator: \" + reason] : [])", replace: "",
		commands: [page],
	},
];
