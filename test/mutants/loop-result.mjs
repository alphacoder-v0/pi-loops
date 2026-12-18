const files = ["test/loop-run.test.ts"];
const commands = [{
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=loop-result", ...files],
	files,
}];
const change = (id, title, find, replace, unit = "loop-run") => ({
	id, title, find, replace, file: `src/${unit}.ts`, commands,
});

export default [
	change("01", "forget previous notes", "previousState = deps.stores.jobs.readState(job.id);", ""),
	change("02", "ignore a stop while checking", "if (abort?.aborted && result.ok)", "if (false)"),
	change("03", "run the model again", "saved ?? await prepareResult", "await prepareResult"),
	change("04", "do not keep the result", "if (first) saveResult(jobs, row, result);", ""),
	change("05", "count the model twice", "record.usage = undefined;", "", "loop-result"),
	change("06", "forget part of the batch", "reviewed.shift();", "reviewed.splice(0);", "loop-result"),
	change("07", "report a pending run as successful", "ok: false, aborted: true", "ok: true, aborted: true"),
];
