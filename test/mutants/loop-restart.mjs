const files = ["test/loop-run.test.ts"];
const commands = [{
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=loop-restart", ...files],
	files,
}];
const change = (id, title, find, replace) => ({ id, title, file: "src/loop-run.ts", find, replace, commands });

export default [
	change("01", "delay the first handover", "if (count < 2) return;", "if (count < 1) return;"),
	change("02", "lose the delay on restart", "not_before: until", "not_before: undefined"),
	change("03", "repeat the notice", "loop restart | ${row.lane}", "loop restart ${count} | ${row.lane}"),
];
