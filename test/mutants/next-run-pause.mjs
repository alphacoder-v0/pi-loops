// A backing-off loop's next run is the pause's end. Each mutant undoes one part of that honesty.
const status = {
	argv: [
		process.execPath, "--import", "./src/register-pi.mjs", "--test",
		"--test-name-pattern=\\[next-due\\]", "test/job-status.test.ts",
	],
	files: ["test/job-status.test.ts"],
};
const at = (id, title, file, find, replace) => ({ id, title, file, find, replace, commands: [status] });

export default [
	at("01", "the pause does not hold the next run back",
		"src/job-status.ts",
		"return next !== undefined && pause !== undefined && pause > next ? pause : next;",
		"return next;"),
	at("02", "the pause's end is never written into the status",
		"src/job-status.ts",
		'...(failurePauseEnds(history) === undefined ? {} : { pausedUntil: stamp(failurePauseEnds(history)!) }),',
		""),
];
