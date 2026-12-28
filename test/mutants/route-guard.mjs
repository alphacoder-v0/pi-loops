// Mutants for the schedule/trigger routing guard in src/triggers.ts. Each attacks one of the
// schedule words the guard must catch: if the mistyped cron_create slips through, a test must fail.
const triggers = {
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=looksLikeFixedScheduleRequest", "test/triggers.test.ts"],
	files: ["test/triggers.test.ts"],
};

export default [
	{
		id: "08", title: "a compact interval becomes an event", file: "src/triggers.ts",
		find: " || completeSchedule(text)", replace: "", commands: [triggers],
	},
	{
		id: "01", title: "the zh numbered step is not a schedule", file: "src/triggers.ts",
		find: "	if (/每\\s*\\d+\\s*(分钟|分鐘|(个|個)?(小时|小時)|天|日|周|週)/.test(text)) return true;", replace: "",
		commands: [triggers],
	},
	{
		id: "02", title: "the zh numbered step reads hours only", file: "src/triggers.ts",
		find: "(分钟|分鐘|(个|個)?(小时|小時)|天|日|周|週)", replace: "((个|個)?(小时|小時))",
		commands: [triggers],
	},
	{
		id: "03", title: "workdays and weekends are not schedules", file: "src/triggers.ts",
		find: "	if (text.includes(\"工作日\") || text.includes(\"周末\") || text.includes(\"週末\")) return true;", replace: "",
		commands: [triggers],
	},
	{
		id: "04", title: "parts of day and week days are not schedules", file: "src/triggers.ts",
		find: "	if (/\\bevery\\s+(morning|afternoon|evening|night|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\\b/.test(lower)) return true;", replace: "",
		commands: [triggers],
	},
	{
		id: "05", title: "the numbered english step is not a schedule", file: "src/triggers.ts",
		find: "	if (/\\bevery\\s+\\d+\\s+(minutes?|hours?|days?|weeks?)\\b/.test(lower)) return true;", replace: "",
		commands: [triggers],
	},
	{
		id: "06", title: "a one-shot in is not a schedule", file: "src/triggers.ts",
		find: "	if (/\\bin\\s+\\d+\\s+(minutes?|hours?)\\b/.test(lower)) return true;", replace: "",
		commands: [triggers],
	},
	{
		id: "07", title: "the event guard does not run", file: "src/triggers.ts",
		find: "	if (/\\b(when|whenever|if)\\b/.test(lower) || lower.includes(\"如果\") || text.startsWith(\"当\")) return false;", replace: "",
		commands: [triggers],
	},
];
