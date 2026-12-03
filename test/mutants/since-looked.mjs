// The Background view's Since you last looked section. Run with `node scripts/mutate.mjs since-looked`.
const SEEN = "test/seen.test.ts";
const PAGE = "test/page-server.test.ts";
const named = (pattern, file) => ({
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", `--test-name-pattern=${pattern}`, file],
	files: [file],
});

export default [
	{
		id: "01", title: "a finding alone keeps the project", file: "src/seen.ts",
		find: "if (s.runs || s.findings) out.push", replace: "if (s.runs) out.push",
		commands: [named("projectsSince keeps a project with only a finding", SEEN)],
	},
	{
		id: "02", title: "a run alone keeps the project", file: "src/seen.ts",
		find: "if (s.runs || s.findings) out.push", replace: "if (s.runs && s.findings) out.push",
		commands: [named("projectsSince keeps each project with activity", SEEN)],
	},
	{
		id: "03", title: "the row carries the summary's counts", file: "src/seen.ts",
		find: "out.push({ cwd, runs: s.runs, failed: s.failedRuns, findings: s.findings });", replace: "out.push({ cwd, runs: 0, failed: 0, findings: 0 });",
		commands: [named("projectsSince keeps each project with activity", SEEN)],
	},
	{
		id: "04", title: "the run count shows for a run", file: "src/page-server.ts",
		find: "if (p.runs) parts.push", replace: "if (p.findings) parts.push",
		commands: [named("the Background view says what ran in each project", PAGE)],
	},
	{
		id: "05", title: "a failure is shown with the run count", file: "src/page-server.ts",
		find: 'p.failed ? ` (${p.failed} failed)` : ""', replace: '""',
		commands: [named("the Background view says what ran in each project", PAGE)],
	},
	{
		id: "06", title: "the findings mark shows for a finding", file: "src/page-server.ts",
		find: 'if (p.findings) parts.push("new findings")', replace: 'if (p.runs) parts.push("new findings")',
		commands: [named("the Background view says what ran in each project", PAGE)],
	},
	{
		id: "07", title: "no activity, no section", file: "src/page-server.ts",
		find: "const since = s.sinceYouLooked.length", replace: "const since = s.sinceYouLooked.length || 1",
		commands: [named("the Background view has no Since you last looked section", PAGE)],
	},
	{
		id: "08", title: "a project is anything with a finding here", file: "src/host.ts",
		find: '...findings.map((f) => (typeof f.cwd === "string" ? f.cwd : "")),', replace: "",
		commands: [named("the Background view counts each project", PAGE)],
	},
];
