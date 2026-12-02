// Mutations of the inbox form and immediate card answers. Run them with `node scripts/mutate.mjs inbox-form`.
const TEST = "test/web-page.test.ts";
const named = (pattern) => ({
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", `--test-name-pattern=${pattern}`, TEST],
	files: [TEST],
});

export default [
	{
		id: "01",
		title: "a reason and comment keep their separator",
		file: "src/web/page.js",
		find: "choice && comment ? choice + \": \" + comment : choice || comment",
		replace: "choice && comment ? comment : choice || comment",
		commands: [named("^\\[form\\] a reason and a comment go")],
	},
	{
		id: "02",
		title: "the comment leaves room for its longest reason",
		file: "src/web/page.js",
		find: "field.maxLength = REASON_MAX - Math.max(0, ...reasons.map((r) => r.length + 2));",
		replace: "field.maxLength = REASON_MAX;",
		commands: [named("^\\[form\\] a reason and a comment go")],
	},
	{
		id: "03",
		title: "a selected reason can be cleared",
		file: "src/web/page.js",
		find: "f.choice = f.choice === b.dataset.reason ? undefined : b.dataset.reason;",
		replace: "f.choice = b.dataset.reason;",
		commands: [named("^\\[form\\] one reason at a time")],
	},
	{
		id: "04",
		title: "Enter in the comment submits",
		file: "src/web/page.js",
		find: "if (e.key === \"Enter\" && e.target === parts.field) {",
		replace: "if (false) {",
		commands: [named("^\\[form\\] Enter in the comment box")],
	},
	{
		id: "05",
		title: "Esc returns focus to the opening button",
		file: "src/web/page.js",
		find: "if (e.key === \"Escape\") { e.preventDefault(); closeForm(c, parts, true); return; }",
		replace: "if (e.key === \"Escape\") { e.preventDefault(); closeForm(c, parts, false); return; }",
		commands: [named("^\\[form\\] Enter in the comment box")],
	},
	{
		id: "06",
		title: "IME composition end keeps Enter from submitting",
		file: "src/web/page.js",
		find: "if (!e || midWord(e)) return;",
		replace: "if (!e || e.isComposing || e.keyCode === 229) return;",
		commands: [named("^\\[form\\] Enter in the comment box")],
	},
	{
		id: "07",
		title: "a card redrawn during a post stays disabled",
		file: "src/web/page.js",
		find: "if (sending.has(c.id)) for (const b of parts.buttons) b.disabled = true;",
		replace: "if (false) for (const b of parts.buttons) b.disabled = true;",
		commands: [named("^\\[no countdown\\] Yes, do it")],
	},
	{
		id: "08",
		title: "an answer's line keeps the focus across the next redraw",
		file: "src/web/page.js",
		find: "else if (active === parts.stat) focus = { id, act: \"line\" };",
		replace: "else if (false) focus = { id, act: \"line\" };",
		commands: [named("^\\[form\\] Submit with nothing")],
	},
];
