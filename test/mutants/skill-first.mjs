function check(file, pattern) {
	return [{
		argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=" + pattern, file],
		files: [file],
	}];
}

const comparisons = check("test/loop-run.test.ts", "file-change");
const proposals = check("test/proposal.test.ts", "skill-proposal");

export default [
	{
		id: "01", title: "other projects leak into the digest", file: "src/automation-list.ts",
		find: "return everywhere ? rows : rows.filter((row) => sameProject(row.cwd, cwd));",
		replace: "return rows;", commands: check("test/skills.test.ts", "automation list"),
	},
	{
		id: "02", title: "a different argument accepts the receipt", file: "src/watch-request.ts",
		find: "part.text?.trim() === draftReceipt(verb, args)", replace: "part.text", commands: proposals,
	},
	{
		id: "03", title: "a background run can submit drafts", file: "src/watch-proposal.ts",
		find: "hop !== 0 || !hasUI || host.scheduledTurn?.()", replace: "!hasUI", commands: proposals,
	},
	{
		id: "04", title: "a comparison skips read permission", file: "src/file-change.ts",
		find: "if (!permitted(job, name, dir))", replace: "if (false)", commands: comparisons,
	},
	{
		id: "05", title: "a retry samples the live file", file: "src/file-change.ts",
		find: "if (saved) return saved.raw;", replace: "", commands: comparisons,
	},
	{
		id: "06", title: "unchanged input files another finding", file: "src/file-change.ts",
		find: "before && value && before !== value", replace: "before && value", commands: comparisons,
	},
	{
		id: "07", title: "a nested skill edit stays invisible", file: "src/sdk-runner.ts",
		find: "before === key && !outdated?.skillsChanged?.()", replace: "before === key",
		commands: check("test/skill-session.test.ts", "new session discovers"),
	},
	{
		id: "08", title: "a stored comparison starts its gate", file: "src/clock.ts",
		find: " || isFileComparison(job)", replace: "",
		commands: check("test/clock.test.ts", "a stored comparison"),
	},
	{
		id: "09", title: "a waiting message replaces the last failure", file: "src/automation-list.ts",
		find: "history.get(j.id)?.failed?.error", replace: "j.status.error",
		commands: check("test/skills.test.ts", "digest health"),
	},
];
