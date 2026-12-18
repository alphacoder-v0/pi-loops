// The run feedback's word for a loop is the label every surface uses. The mutants go back to the raw id.
export default [{
	id: "01",
	title: "the feedback names the raw machine id again",
	file: "src/pi-loops.ts",
	find: "\t\t\t\tconst label = loopLabel(job);",
	replace: "\t\t\t\tconst label = job.name ?? job.id;",
	commands: [{
		argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=run-label", "test/extension.test.ts"],
		files: ["test/extension.test.ts"],
	}],
}, {
	id: "02",
	title: "the running line drops the label",
	file: "src/pi-loops.ts",
	find: "`running ${label} in the background…`",
	replace: "`running in the background…`",
	commands: [{
		argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=run-label", "test/extension.test.ts"],
		files: ["test/extension.test.ts"],
	}],
}];
