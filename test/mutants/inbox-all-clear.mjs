// #484: an empty inbox says what watches. Each mutant undoes one part of that line.
const page = {
	argv: [
		process.execPath, "--import", "./src/register-pi.mjs", "--test",
		"--test-name-pattern=\\[all-clear\\]|\\[inbox-proposals\\]|reads the inbox as one block", "test/web-page.test.ts",
	],
	files: ["test/web-page.test.ts"],
};
const at = (id, title, find, replace) => ({ id, title, file: "src/web/page.js", find, replace, commands: [page] });

export default [
	at("01", "the line stays under a proposal that needs the person",
		"if ($(\"needsSlot\").children.length || a.cards.length || num(a.more)) return \"\";",
		"if (a.cards.length || num(a.more)) return \"\";"),
	at("02", "the line stays under news",
		"if ($(\"needsSlot\").children.length || a.cards.length || num(a.more)) return \"\";",
		"if ($(\"needsSlot\").children.length || num(a.more)) return \"\";"),
	at("03", "the line stays under a failing note",
		"if (!$(\"pausedNote\").hidden || !$(\"failingNote\").hidden) return \"\";",
		"if (!$(\"pausedNote\").hidden) return \"\";"),
	at("04", "the line stays under a paused note",
		"if (!$(\"pausedNote\").hidden || !$(\"failingNote\").hidden) return \"\";",
		"if (!$(\"failingNote\").hidden) return \"\";"),
	at("05", "a loop that is off counts as watching",
		"const jobs = allJobs.filter((j) => j.enabled);",
		"const jobs = allJobs;"),
	at("06", "loops that are all off read as a project with none",
		"if (allJobs.length || allRules.length) return \"Nothing needs you, and no loop here is on.\";",
		""),
	at("07", "the no-loop line repeats the starters",
		"return offeredStarters().length ? \"\" : \"Nothing is watching yet.",
		"return false ? \"\" : \"Nothing is watching yet."),
	at("08", "the line says no next run",
		"(ahead.length ? \" · next \" + clock(Math.min(...ahead)) : \"\")",
		"\"\""),
	at("09", "the next run is the latest, not the soonest",
		"clock(Math.min(...ahead))",
		"clock(Math.max(...ahead))"),
	at("10", "one loop is counted, not named",
		"const who = jobs.length === 1 && !rules.length",
		"const who = false"),
];
