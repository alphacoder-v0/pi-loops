// The mutants of how the page reads jobs and rules (src/page-server.ts `readFor`, through the stores
// /cron and /triggers use) and the shared run-history cache (src/stores.ts `historyOf`). Run them with
// `node scripts/mutate.mjs page-stores`; the format is in scripts/mutate.mjs.
const web = (pattern) => ({
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", `--test-name-pattern=${pattern}`, "test/web.test.ts"],
	files: ["test/web.test.ts"],
});
const all = (file) => ({ argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", file], files: [file] });

export default [
	{
		id: "01",
		title: "a damaged file is logged on every poll",
		file: "src/page-server.ts",
		find: "if (said.get(kind) !== why) opts.log(`pi-loops web: ${kind}: ${why}`);",
		replace: "opts.log(`pi-loops web: ${kind}: ${why}`);",
		commands: [web("the store cannot read")],
	},
	{
		id: "02",
		title: "the run history is read once and never again",
		file: "src/stores.ts",
		find: "if (current !== stamp) {",
		replace: 'if (stamp === "") {',
		commands: [all("test/page-server.test.ts"), all("test/web.test.ts"), all("test/host-runtime.test.ts")],
	},
];
