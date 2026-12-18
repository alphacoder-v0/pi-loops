const change = (id, title, file, find, replace, suite = "guard") => {
	const files = [`test/${suite}.test.ts`];
	const argv = [process.execPath, "--import", "./src/register-pi.mjs", "--test",
		"--test-name-pattern=approval-", ...files];
	return { id, title, file: `src/${file}.ts`, find, replace, commands: [{ argv, files }] };
};

export default [
	change("01", "use the hidden timeout for a no", "guard",
		"callKey(call.toolName, hash, command)", "callKey(call.toolName, hash)"),
	change("02", "allow duplicate questions", "inbox", "sameQuestion(entry, tx.list(), check)", "undefined"),
	change("03", "withdraw a question about a dangerous second action", "inbox",
		"check(f.job_id) === undefined", "true"),
	change("04", "omit the refusal from the next run", "notes",
		'f.ask.lane === `@${jobId}`', "false", "loop-run"),
	change("05", "approve a different timeout", "guard", "turn.granted.call.input_sha256 === hash", "true"),
];
