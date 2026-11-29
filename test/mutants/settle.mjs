// The mutants of src/settle.ts, the table of how a turn ends: what becomes of its row and of its
// job. Each one is killed by the test of test/settle.test.ts that its command names. Run them with
// `node scripts/mutate.mjs settle`; the format is in scripts/mutate.mjs.
const SRC = "src/settle.ts";
const TEST = "test/settle.test.ts";
/** One test of test/settle.test.ts, picked by a regular expression on its name. */
const named = (pattern) => ({
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", `--test-name-pattern=${pattern}`, TEST],
	files: [TEST],
});

export default [
	{
		id: "01",
		title: "a run a person did not stop is read as stopped",
		file: SRC,
		find: 'if (record.aborted && record.stoppedBy === "person") return { how: "stopped", at };',
		replace: 'if (record.aborted) return { how: "stopped", at };',
		commands: [named("^runEnd follows the record flags")],
	},
	{
		id: "02",
		title: "a stop after the prompt was written leaves the row as stopped",
		file: SRC,
		find: 'written: { row: "delivered", job: "stop", successor: "never" },',
		replace: 'written: { row: "stopped", job: "stop" },',
		commands: [named("^The stopped written cell")],
	},
	{
		id: "03",
		title: "a hand-back after the prompt was written asks nobody again",
		file: SRC,
		find: 'written: { row: "delivered", job: "none", successor: "always" },',
		replace: 'written: { row: "delivered", job: "none", successor: "never" },',
		commands: [named("\\[settle-successor\\]")],
	},
	{
		id: "04",
		title: "a one-shot is not asked again after its first failure",
		file: SRC,
		find: "counts.streak < 2",
		replace: "counts.streak < 1",
		commands: [named("\\[settle-one-shot\\]")],
	},
	{
		id: "05",
		title: "a job is parked one interruption late",
		file: SRC,
		find: "counts.interrupted >= INTERRUPTIONS_BEFORE_PARKING",
		replace: "counts.interrupted > INTERRUPTIONS_BEFORE_PARKING",
		commands: [named("\\[settle-parked\\]")],
	},
	{
		id: "06",
		title: "a job that is off is parked again",
		file: SRC,
		find: 'job && job.enabled && cell.job === "interruption"',
		replace: 'job && cell.job === "interruption"',
		commands: [named("\\[settle-parked\\]")],
	},
	{
		id: "07",
		title: "a loop interrupted beside another run counts an attempt",
		file: SRC,
		find: 'if (cell.row === "owed" || !alone) return { row: { do: "owed" } };',
		replace: 'if (cell.row === "owed") return { row: { do: "owed" } };',
		commands: [named("\\[settle-alone\\]")],
	},
	{
		id: "08",
		title: "a loop is parked one interruption late",
		file: SRC,
		find: "if (attempts < DEAD_AFTER_ATTEMPTS)",
		replace: "if (attempts <= DEAD_AFTER_ATTEMPTS)",
		commands: [named("\\[settle-interrupted\\]")],
	},
];
