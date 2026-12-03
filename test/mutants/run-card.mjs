// Mutations of which runs card in a conversation. Run them with `node scripts/mutate.mjs run-card`.
const TEST = "test/run-card.test.ts";
const named = (pattern) => ({
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", `--test-name-pattern=${pattern}`, TEST],
	files: [TEST],
});

export default [
	{
		id: "01",
		title: "a loop no conversation made cards no first run",
		file: "src/run-card.ts",
		find: "return r.forSession && r.ordinal !== undefined && r.ordinal <= CARDED_FIRST_RUNS ? \"card\" : \"quiet\";",
		replace: "return r.ordinal !== undefined && r.ordinal <= CARDED_FIRST_RUNS ? \"card\" : \"quiet\";",
		commands: [named("^a loop's first run cards")],
	},
	{
		id: "02",
		title: "only the first run cards",
		file: "src/run-card.ts",
		find: "export const CARDED_FIRST_RUNS = 1;",
		replace: "export const CARDED_FIRST_RUNS = 3;",
		commands: [named("^a loop's first run cards")],
	},
];
