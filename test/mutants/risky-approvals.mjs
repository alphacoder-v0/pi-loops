const page = {
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=\\[risky(-action)?\\]", "test/web-page.test.ts"],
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
		find: "  if (risky) head.append(textEl(\"span\", \"risk\", shell ? \"Risky command\" : \"Risky action\"));",
		replace: "",
		commands: [page],
	},
	{
		id: "03", title: "every decision is marked as a risky command", file: "src/web/page.js",
		find: "  return c.kind === \"decision\" && !!c.question && typeof c.question === \"object\" && c.status === \"new\";",
		replace: "  return c.kind === \"decision\" && c.status === \"new\";",
		commands: [page],
	},
	{
		id: "04", title: "an action with no command is labelled a risky command", file: "src/web/page.js",
		find: "  if (risky) head.append(textEl(\"span\", \"risk\", shell ? \"Risky command\" : \"Risky action\"));",
		replace: "  if (risky) head.append(textEl(\"span\", \"risk\", \"Risky command\"));",
		commands: [page],
	},
	{
		id: "05", title: "an action with no command says Yes runs a command", file: "src/web/page.js",
		find: "(q.command !== undefined ? \"Yes runs this command once, as written.\" : \"Yes allows this action once, as written.\")",
		replace: "\"Yes runs this command once, as written.\"",
		commands: [page],
	},
	{
		id: "06", title: "an action with no command offers Yes, run it once", file: "src/web/page.js",
		find: "(q.command !== undefined ? \"Yes, run it once\" : \"Yes, allow it once\")",
		replace: "\"Yes, run it once\"",
		commands: [page],
	},
];
