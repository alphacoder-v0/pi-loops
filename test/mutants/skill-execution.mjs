function check(file, pattern) {
	return [{
		argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=" + pattern, file],
		files: [file],
	}];
}

const direct = check("test/extension.test.ts", "direct-rule");
const builds = check("test/skills.test.ts", "build-state");
const release = check("test/skills.test.ts", "release-range");

export default [
	{
		id: "01", title: "send an explicit rule to the model", file: "src/pi-loops.ts",
		find: "if (json) {", replace: "if (false) {", commands: direct,
	},
	{
		id: "02", title: "a slash proposal loses its audit source", file: "src/watch-proposal.ts",
		find: 'proposeCondition(host, "slash",', replace: 'proposeCondition(host, "tool",', commands: direct,
	},
	{
		id: "03", title: "a rule is accepted in a session without a UI", file: "src/watch-proposal.ts",
		find: "hop !== 0 || !hasUI ||", replace: "hop !== 0 ||", commands: direct,
	},
	{
		id: "04", title: "a PR from a fork hides a push", file: "recipes/ci-sweeper/latest.mjs",
		find: 'row.event.startsWith("pull_request") || ', replace: "", commands: builds,
	},
	{
		id: "05", title: "a cancelled build is green", file: "recipes/ci-sweeper/latest.mjs",
		find: 'return "other";', replace: 'return "passed";', commands: builds,
	},
	{
		id: "06", title: "the release ignores the requested revision", file: "recipes/changelog-draft/changes.mjs",
		find: "const head = commit(ref);", replace: 'const head = commit("HEAD");', commands: release,
	},
	{
		id: "07", title: "a docs-only range calls for a draft", file: "recipes/changelog-draft/changes.mjs",
		find: "chore|docs|ci", replace: "chore|ci", commands: release,
	},
	{
		id: "08", title: "a preserved timestamp hides a skill correction", file: "src/sdk-runner.ts",
		find: "stat.mtimeMs, stat.ctimeMs, stat.ino, stat.size", replace: "stat.mtimeMs",
		commands: check("test/skill-session.test.ts", "skill-reload"),
	},
	{
		id: "09", title: "an in-memory session can submit a proposal", file: "src/pi-loops.ts",
		find: "ctx.hasUI && !!ctx.sessionManager.getSessionFile()", replace: "ctx.hasUI", commands: direct,
	},
];
