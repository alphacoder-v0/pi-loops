// The Background view lists every project's rules. Each mutant undoes one part of that answer.
const page = {
	argv: [
		process.execPath, "--import", "./src/register-pi.mjs", "--test",
		"--test-name-pattern=Background view", "test/page-server.test.ts",
	],
	files: ["test/page-server.test.ts"],
};
const at = (id, title, find, replace) => ({ id, title, file: "src/page-server.ts", find, replace, commands: [page] });

export default [
	at("01", "no rule reaches the view at all",
		"${rules}<section><h2>Conversations</h2>${table}</section>",
		"<section><h2>Conversations</h2>${table}</section>"),
	at("02", "a proposed rule reads as a disabled one",
		'`<td>${rule.proposed ? "proposed" : rule.enabled ? "on" : "disabled"}</td>`',
		'`<td>${rule.enabled ? "on" : "disabled"}</td>`'),
	at("03", "once and repeat are not told apart",
		'`<td>${rule.fireOnce ? "once" : "repeat"}</td>`',
		'`<td>once</td>`'),
];
