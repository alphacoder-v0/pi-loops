// #490: + Watch for… follows the project the picker shows, as + New does. Each mutant undoes one part of that.
const page = {
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=\\[watch-scope\\]", "test/web-page.test.ts"],
	files: ["test/web-page.test.ts"],
};

export default [
	{
		id: "01", title: "+ Watch for… opens the box here whatever project is picked", file: "src/web/page.js",
		find: "  if (!project || !cwd || project === cwd || railAnswer?.own === true) return openWatch();", replace: "  return openWatch();",
		commands: [page],
	},
	{
		id: "02", title: "+ Watch for… starts a new conversation in the open conversation's project too", file: "src/web/page.js",
		find: "  if (!project || !cwd || project === cwd || railAnswer?.own === true) return openWatch();",
		replace: "  if (!project || !cwd || railAnswer?.own === true) return openWatch();",
		commands: [page],
	},
	{
		id: "03", title: "Describe your own… keeps to the open conversation", file: "src/web/page.js",
		find: "$(\"firstRunWatch\").onclick = watchFor;", replace: "$(\"firstRunWatch\").onclick = () => openWatch();",
		commands: [page],
	},
	{
		id: "04", title: "the new conversation opens on Chat without the box", file: "src/web/page.js",
		find: "  goToNewConversation(project, \"#watch\");", replace: "  goToNewConversation(project, \"#chat\");",
		commands: [page],
	},
	{
		id: "05", title: "a page opened at #watch does not open the box", file: "src/web/page.js",
		find: "  if (watchOnArrival) openWatch();\n", replace: "",
		commands: [page],
	},
	{
		id: "06", title: "a page opened at #watch keeps #watch in its address", file: "src/web/page.js",
		find: "if (watchOnArrival) history.replaceState(null, \"\", \"/c/\" + SESSION + \"/#chat\");\n", replace: "",
		commands: [page],
	},
	{
		id: "07", title: "the box does not name the project", file: "src/web/page.js",
		find: "  const where = cwd ? \", in \" + projectName(cwd) + \",\" : \"\";", replace: "  const where = \"\";",
		commands: [page],
	},
	{
		id: "08", title: "a refused start says nothing", file: "src/web/page.js",
		find: "      else note.textContent = \"No new conversation in \" + name + \": \" + r.error;\n", replace: "",
		commands: [page],
	},
	{
		id: "09", title: "+ Watch for… in another project says nothing while it starts", file: "src/web/page.js",
		find: "  const note = row(\"notice\", \"\", \"starting a new conversation in \" + name + \"…\");",
		replace: "  const note = { textContent: \"\" };",
		commands: [page],
	},
	{
		id: "10", title: "a picked path spelled apart from the conversation's starts a new conversation in the same project", file: "src/web/page.js",
		find: "  if (!project || !cwd || project === cwd || railAnswer?.own === true) return openWatch();",
		replace: "  if (!project || !cwd || project === cwd) return openWatch();",
		commands: [page],
	},
];
