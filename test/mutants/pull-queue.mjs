const file = "recipes/pr-watch/open.mjs";

function check(test, pattern) {
	return [{
		argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=" + pattern, test],
		files: [test, "test/skill-pulls.ts"],
	}];
}

const listed = check("test/skills.test.ts", "an installed watch");
const incomplete = check("test/skills.test.ts", "a later page");
const session = check("test/skill-session.test.ts", "a Bash-only session loads the watch");

const prior = check("test/skills.test.ts", "confirm each missing");
const invalid = check("test/skills.test.ts", "a denied read or an uncertain");

export default [
	{
		id: "01", title: "drop the second page", file,
		find: '"--paginate", ', replace: "", commands: listed,
	},
	{
		id: "02", title: "treat a partial total as complete", file,
		find: "rows.length !== count", replace: "false", commands: incomplete,
	},
	{
		id: "03", title: "pass duplicate pull requests to the model", file,
		find: "seen.has(number)", replace: "false", commands: incomplete,
	},
	{
		id: "04", title: "report draft conflicts as stalls", file,
		find: 'else if (row.mergeable === "CONFLICTING")', replace: 'if (row.mergeable === "CONFLICTING")',
		commands: session,
	},
	{
		id: "05", title: "classify a closed request as merged", file,
		find: 'row.state === "CLOSED"', replace: "false", commands: prior,
	},
	{
		id: "06", title: "accept a departure for a different number", file,
		find: "row?.number !== id || ", replace: "", commands: invalid,
	},
	{
		id: "07", title: "recheck open pull requests", file,
		find: "if (open.has(id)) continue;", replace: "", commands: prior,
	},
];
