const page = {
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test",
		"--test-name-pattern=Today groups", "test/web-page.test.ts"],
	files: ["test/web-page.test.ts"],
};

export default [
	{
		id: "01", title: "different loops share an error row", file: "src/web/page.js",
		find: "previous.source.id === item.source.id && ", replace: "",
		commands: [page],
	},
	{
		id: "02", title: "one error hides a different error", file: "src/web/page.js",
		find: " && previous.error === item.error", replace: "",
		commands: [page],
	},
	{
		id: "03", title: "a linked run disappears into a group", file: "src/web/page.js",
		find: " && !item.inboxIds?.length", replace: "",
		commands: [page],
	},
	{
		id: "04", title: "a failure group loses the cost and duration", file: "src/web/page.js",
		find: "[clock(run.finishedAt), ...runDetails(run)]", replace: "[clock(run.finishedAt)]",
		commands: [page],
	},
];
