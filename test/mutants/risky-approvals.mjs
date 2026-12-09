const page = {
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=\\[risky\\]", "test/web-page.test.ts"],
	files: ["test/web-page.test.ts"],
};

export default [
	{
		id: "01", title: "a tool approval sorts with the other decisions by time", file: "src/web/page.js",
		find: "  const decisions = [...newestFirst(roots.filter(isApproval)), ...newestFirst(roots.filter((c) => !isApproval(c)))];",
		replace: "  const decisions = newestFirst(roots);",
		commands: [page],
	},
	{
		id: "02", title: "a tool approval is not marked", file: "src/web/page.js",
		find: "  if (risky) head.append(textEl(\"span\", \"risk\", \"Risky command\"));",
		replace: "",
		commands: [page],
	},
	{
		id: "03", title: "every decision is marked as a risky command", file: "src/web/page.js",
		find: "  const risky = decision && !!c.question && typeof c.question === \"object\" && c.status === \"new\";",
		replace: "  const risky = decision && c.status === \"new\";",
		commands: [page],
	},
];
