// A clock-aligned minute step reads in words. The mutant drops them back to raw cron.
export default [{
	id: "01",
	title: "the minute step is raw cron again",
	file: "src/schedule.ts",
	find: "\t\tconst step = minuteStepWords(m);\n\t\tif (step) return step;",
	replace: "",
	commands: [{
		argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=scheduleWords", "test/schedule.test.ts"],
		files: ["test/schedule.test.ts"],
	}],
}];
