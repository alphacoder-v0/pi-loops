// The mutants of `writerAlive` (src/lease.ts), the one rule for "the process that wrote this record
// still runs": a lease's holder, a row's producer, the background's service record, an older
// background and a version 2 run marker all ask it. Run them with
// `node scripts/mutate.mjs writer-alive`; the format is in scripts/mutate.mjs.
const run = (...files) => ({
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", ...files],
	files,
});

export default [
	{
		id: "01",
		title: "a record from before this boot, with no start time to compare, still names its writer",
		file: "src/lease.ts",
		find: "\tif (start === undefined && Date.parse(since) < probe.bootedAt() - 60_000) return false;\n",
		replace: "",
		commands: [run("test/upgrade-hold.test.ts"), run("test/lease.test.ts")],
	},
	{
		id: "02",
		title: "a pid whose start time differs from the record's is taken as its writer",
		file: "src/lease.ts",
		find: "\tif (start !== undefined && start !== procStart) return false;\n",
		replace: "",
		commands: [run("test/upgrade-hold.test.ts"), run("test/lease.test.ts")],
	},
	{
		id: "03",
		title: "a producer that left the conversation is taken as still there",
		file: "src/window-executor.ts",
		find: "return by.left === undefined && writerAlive(",
		replace: "return writerAlive(",
		commands: [run("test/engine.test.ts"), run("test/engine-held.test.ts")],
	},
	{
		id: "04",
		title: "the background's record is alive whatever command its pid now runs",
		file: "src/host-control.ts",
		find: "return writerAlive(rec.pid, rec.procStart, rec.startedAt) && commandMatches(rec.pid, rec.entry);",
		replace: "return writerAlive(rec.pid, rec.procStart, rec.startedAt);",
		commands: [run("test/host-control.test.ts")],
	},
	{
		id: "05",
		title: "the background's record is judged by another time than when it started",
		file: "src/host-control.ts",
		find: "return writerAlive(rec.pid, rec.procStart, rec.startedAt) && commandMatches(rec.pid, rec.entry);",
		replace: "return writerAlive(rec.pid, rec.procStart, new Date().toISOString()) && commandMatches(rec.pid, rec.entry);",
		commands: [run("test/host-control.test.ts")],
	},
	{
		id: "06",
		title: "a version 2 run marker is judged by another time than when its run started",
		file: "src/convert-v2.ts",
		find: "writerAlive(marker.pid, undefined, marker.startedAt)",
		replace: "writerAlive(marker.pid, undefined, new Date().toISOString())",
		commands: [run("test/convert-v2.test.ts")],
	},
];
