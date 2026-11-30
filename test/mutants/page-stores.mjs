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
	{
		id: "03",
		title: "the page reads jobs.json raw again, a newer version's jobs and all",
		file: "src/page-server.ts",
		find: 'const loopsHere = (): LoopJob[] => readFor("jobs", () => jobStore.load());',
		replace: 'const loopsHere = (): LoopJob[] => readFor("jobs", () => JSON.parse(fs.readFileSync(jobStore.jobsFile, "utf8")).jobs ?? []);',
		commands: [web("the store cannot read")],
	},
	{
		id: "05",
		title: "the conversation list counts no proposed watch",
		file: "src/page-server.ts",
		find: "for (const p of [...jobs, ...rulesHere()]) add(p.proposed?.session);",
		replace: "",
		commands: [{ argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=GET /conversations lists a project", "test/page-server.test.ts"], files: ["test/page-server.test.ts"] }],
	},
	{
		id: "06",
		title: "the conversation list counts a decided finding as one that needs you",
		file: "src/page-server.ts",
		find: 'if (e.status === "new" && e.kind === "checkpoint" && e.text !== "") add(e.session_id);',
		replace: 'if (e.kind === "checkpoint" && e.text !== "") add(e.session_id);',
		commands: [{ argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=GET /conversations lists a project", "test/page-server.test.ts"], files: ["test/page-server.test.ts"] }],
	},
	{
		id: "07",
		title: "news counts as a decision that needs you",
		file: "src/page-server.ts",
		find: 'if (e.status === "new" && e.kind === "checkpoint" && e.text !== "") add(e.session_id);',
		replace: 'if (e.status === "new" && e.text !== "") add(e.session_id);',
		commands: [{ argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=GET /conversations lists a project", "test/page-server.test.ts"], files: ["test/page-server.test.ts"] }],
	},
	{
		id: "08",
		title: "an entry with no text counts as one that needs you",
		file: "src/page-server.ts",
		find: 'if (e.status === "new" && e.kind === "checkpoint" && e.text !== "") add(e.session_id);',
		replace: 'if (e.status === "new" && e.kind === "checkpoint") add(e.session_id);',
		commands: [{ argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=GET /conversations lists a project", "test/page-server.test.ts"], files: ["test/page-server.test.ts"] }],
	},
];
