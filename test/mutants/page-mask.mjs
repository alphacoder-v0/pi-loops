const TEST = "test/web.test.ts";
const named = (pattern) => ({
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", `--test-name-pattern=${pattern}`, TEST],
	files: [TEST],
});

export default [
	{
		id: "01",
		title: "the page masks only the shapes of its own shorter list",
		file: "src/page-children.ts",
		find: "\treturn redact(String(text));",
		replace: '\treturn String(text).replace(/sk-[A-Za-z0-9_-]{20,}/g, "[REDACTED:openai_anthropic_key]");',
		commands: [named("^a key in a job's prompt does not reach the page")],
	},
	{
		id: "02",
		title: "a job's prompt reaches the page unmasked",
		file: "src/page-server.ts",
		find: "\t\t\tprompt: maskSecrets(j.prompt),",
		replace: "\t\t\tprompt: j.prompt,",
		commands: [named("^a key in a job's prompt does not reach the page")],
	},
	{
		id: "03",
		title: "a goal's condition and reason reach the page unmasked",
		file: "src/page-children.ts",
		find: "goal: this.live.goal && { ...this.live.goal, condition: maskSecrets(this.live.goal.condition), lastReason: maskSecrets(this.live.goal.lastReason) },",
		replace: "goal: this.live.goal,",
		commands: [named("^a key in a job's prompt does not reach the page")],
	},
	{
		id: "04",
		title: "a rule's condition and action reach the page unmasked",
		file: "src/page-server.ts",
		find: "condition: maskSecrets(r.condition), action: maskSecrets(r.action),",
		replace: "condition: r.condition, action: r.action,",
		commands: [named("^a key in a job's prompt does not reach the page")],
	},
];
