// #473: the picker scopes the whole page. Each mutant undoes one part of that scope.
const named = (file) => ({
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=\\[one-scope\\]", file],
	files: [file],
});
const page = named("test/web-page.test.ts");
const server = named("test/page-server.test.ts");
const activity = named("test/activity.test.ts");
const rowNotes = {
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=wake-me|a suggestion that changed under the page|right after Apply", "test/web-page.test.ts"],
	files: ["test/web-page.test.ts"],
};

export default [
	{
		id: "01", title: "a Loops answer for an earlier project draws over the project shown", file: "src/web/page.js",
		find: "  if (seq !== railSeq) return;\n  if (body && body.error", replace: "  if (body && body.error",
		commands: [page],
	},
	{
		id: "02", title: "the rail asks for the conversation's project whatever is picked", file: "src/web/page.js",
		find: "const q = \"?session=\" + encodeURIComponent(SESSION) + (selection.cwd !== undefined ? \"&cwd=\" + encodeURIComponent(selection.cwd) : \"\");\n  let body;\n  try {\n    body = await fetch(\"/automation\" + q",
		replace: "const q = \"?session=\" + encodeURIComponent(SESSION) + (false ? \"&cwd=\" + encodeURIComponent(selection.cwd) : \"\");\n  let body;\n  try {\n    body = await fetch(\"/automation\" + q",
		commands: [page],
	},
	{
		id: "03", title: "the rail keeps the project left until the next answer", file: "src/web/page.js",
		find: "  railAnswer = undefined;\n  activityAnswer = undefined;", replace: "  activityAnswer = undefined;",
		commands: [page],
	},
	{
		id: "04", title: "an in-place move keeps the project picked before it", file: "src/web/page.js",
		find: "  listSelection = { cwd: undefined };\n  forgetProjectViews();\n", replace: "",
		commands: [page],
	},
	{
		id: "05", title: "Chat keeps another project's loops beside the conversation", file: "src/web/page.js",
		find: "if (p === \"chat\" && listSelection.cwd !== undefined) dropListProject();", replace: "if (false && p === \"chat\" && listSelection.cwd !== undefined) dropListProject();",
		commands: [page],
	},
	{
		id: "06", title: "the paused note is the conversation's project's", file: "src/web/page.js",
		find: "const paused = railState()?.automation?.paused;", replace: "const paused = a.paused;",
		commands: [page],
	},
	{
		id: "07", title: "another project's rail shows this conversation's runtime", file: "src/web/page.js",
		find: "$(\"runtimeBox\").hidden = none || !r.own;", replace: "$(\"runtimeBox\").hidden = none;",
		commands: [page],
	},
	{
		id: "08", title: "Today draws an answer for an earlier project", file: "src/web/page.js",
		find: "if (selection !== listSelection || !body || !Array.isArray(body.items)) return;", replace: "if (!body || !Array.isArray(body.items)) return;",
		commands: [page],
	},
	{
		id: "09", title: "a Stop this run confirm follows the rail into another project", file: "src/web/page.js",
		find: "  confirming.clear();\n  stopping.clear();", replace: "  stopping.clear();",
		commands: [page],
	},
	{
		id: "10", title: "another project's rail says it is the conversation's", file: "src/page-server.ts",
		find: "const own = !cwdAsked || (home !== undefined && sameProject(cwd, home));", replace: "const own = true;",
		commands: [server],
	},
	{
		id: "11", title: "the window's own plain job reads as another process's", file: "src/page-server.ts",
		find: "const child = here ? pool.get(here) : undefined;", replace: "const child = undefined as PageChild | undefined;",
		commands: [server],
	},
	{
		id: "12", title: "the open window does not hold its own conversation", file: "src/page-server.ts",
		find: "holdsOwn: !own || own.pid === pid,", replace: "holdsOwn: !own || own.pid === undefined,",
		commands: [server],
	},
	{
		id: "13", title: "another project's runs count as in this conversation's chat", file: "src/activity.ts",
		find: "inProject: chatHere", replace: "inProject: here",
		commands: [activity],
	},
	{
		id: "14", title: "the rail answers for a project nobody listed", file: "src/page-server.ts",
		find: "if (cwdAsked && !knownProject(cwdAsked)) return { status: 404, body: { error: \"no such project\" } };\n\t\tconst here = sessionAsked ? idFrom(sessionAsked) : undefined;\n\t\tif (!cwdAsked && !here)",
		replace: "const here = sessionAsked ? idFrom(sessionAsked) : undefined;\n\t\tif (!cwdAsked && !here)",
		commands: [server],
	},
	{
		id: "15", title: "a project gone leaves the picker on it", file: "src/web/page.js",
		find: "  if (rebuild || picker.value !== selectedCwd) picker.value = selectedCwd;", replace: "  if (rebuild) picker.value = selectedCwd;",
		commands: [page],
	},
	{
		id: "16", title: "a row's note goes before the loop is drawn as it is now", file: "src/web/page.js",
		find: "  for (const [m, said] of notesShown) for (const [k, v] of said) if (m.get(k) === v) m.delete(k);\n  notesShown = notes;",
		replace: "  for (const [m, said] of notes) for (const [k, v] of said) if (m.get(k) === v) m.delete(k);",
		commands: [rowNotes],
	},
	{
		id: "17", title: "a rule promotion counts as in chat in any project", file: "src/activity.ts",
		find: "inChat: index.inChat.has(a.traceId) && scope.chatHere(a.cwd),", replace: "inChat: index.inChat.has(a.traceId),",
		commands: [activity],
	},
	{
		id: "18", title: "another project's Today counts its own cards as in this conversation's chat", file: "src/page-server.ts",
		find: "\t\t\tchatCwd: projectOf(here),\n", replace: "",
		commands: [server],
	},
	{
		id: "19", title: "a row's stop note comes back when the picker returns to its project", file: "src/web/page.js",
		find: "  stopNote.clear();\n  tuneNote.clear();", replace: "  tuneNote.clear();",
		commands: [page],
	},
	{
		id: "20", title: "the runtime box stays while the rail waits for the picked project", file: "src/web/page.js",
		find: "    $(\"runtimeBox\").hidden = true;\n    hasLoopsHere = false;", replace: "    hasLoopsHere = false;",
		commands: [page],
	},
	{
		id: "21", title: "the rail still says it is waiting after its answer is drawn", file: "src/web/page.js",
		find: "    box.removeAttribute(\"aria-busy\");\n    renderRuntime(r.runtime);", replace: "    renderRuntime(r.runtime);",
		commands: [page],
	},
	{
		id: "22", title: "the paused note waits for the next poll after the picked project's answer", file: "src/web/page.js",
		find: "  railAnswer = body;\n  renderSidebar();\n  if (state.automation) drawFrame(state);", replace: "  railAnswer = body;\n  renderSidebar();",
		commands: [page],
	},
	{
		id: "23", title: "the home Loops line counts the project left while the picked one's answer is on its way", file: "src/web/page.js",
		find: "  loopCounts = { loops: 0, rules: 0 };\n  drawLoopsSummary();\n  renderSidebar();", replace: "  renderSidebar();",
		commands: [page],
	},
];
