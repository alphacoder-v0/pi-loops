const named = (pattern, file) => ({
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", `--test-name-pattern=${pattern}`, file],
	files: [file],
});

const server = named("identifies projects with open Inbox findings", "test/page-server.test.ts");
const page = named("project picker marks open Inbox findings", "test/web-page.test.ts");

export default [
	{
		id: "01", title: "the project misses findings from a subdirectory", file: "src/page-server.ts",
		find: " || findingPaths.some((cwd) => sameProject(cwd, project.cwd))", replace: "",
		commands: [server],
	},
	{
		id: "02", title: "a handled item keeps its project marked", file: "src/page-server.ts",
		find: "signalSources().inbox.filter(isListed).flatMap", replace: "signalSources().inbox.flatMap",
		commands: [server],
	},
	{
		id: "03", title: "the selected project repeats the Inbox marker", file: "src/web/page.js",
		find: " && projectCwd !== selectedCwd", replace: "",
		commands: [page],
	},
	{
		id: "04", title: "a poll leaves old text on the project options", file: "src/web/page.js",
		find: "if (option.textContent !== label) option.textContent = label;", replace: "if (false) option.textContent = label;",
		commands: [page],
	},
];
