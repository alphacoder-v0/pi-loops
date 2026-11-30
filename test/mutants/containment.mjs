// The mutants of the one path-containment check (src/paths.ts `isInsideDir`) and the one reader of a
// session file's header id (src/session-head.ts `headerId`). The page's sites take the directory
// first and the path second; a pair swapped widens what a mention, a completion or a preview reads.
// Run them with `node scripts/mutate.mjs containment`; the format is in scripts/mutate.mjs.
const run = (file, pattern) => ({
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", ...(pattern ? [`--test-name-pattern=${pattern}`] : []), file],
	files: [file],
});

export default [
	{
		id: "01",
		title: "a sibling directory counts as inside",
		file: "src/paths.ts",
		find: 'return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));\n}\n\n/** A worktree',
		replace: 'return !path.isAbsolute(rel);\n}\n\n/** A worktree',
		commands: [run("test/paths.test.ts"), run("test/page-server.test.ts")],
	},
	{
		id: "02",
		title: "a mention's containment takes its pair the wrong way round",
		file: "src/page-server.ts",
		find: "if (!isInsideDir(cwd, file)) continue;",
		replace: "if (!isInsideDir(file, cwd)) continue;",
		commands: [run("test/page-server.test.ts"), run("test/web.test.ts")],
	},
	{
		id: "03",
		title: "completion's containment takes its pair the wrong way round",
		file: "src/page-server.ts",
		find: "if (!isInsideDir(cwd, dir)) return [];",
		replace: "if (!isInsideDir(dir, cwd)) return [];",
		commands: [run("test/web.test.ts", "^a command typed while a turn is running")],
	},
	{
		id: "04",
		title: "the header reader follows a link",
		file: "src/session-head.ts",
		find: "const st = fs.lstatSync(file);\n\t\tif (!st.isFile()) return undefined;\n\t\tconst fd = fs.openSync(file, NO_FOLLOW_NO_WAIT);",
		replace: 'const st = fs.statSync(file);\n\t\tif (!st.isFile()) return undefined;\n\t\tconst fd = fs.openSync(file, "r");',
		commands: [run("test/store.test.ts", "sessionExists scans")],
	},
	{
		id: "05",
		title: "the preview's refusal of the loops directory takes its pair the wrong way round",
		file: "src/page-server.ts",
		find: "|| isInsideDir(LOOPS_DIR, file)) {",
		replace: "|| isInsideDir(file, LOOPS_DIR)) {",
		commands: [run("test/page-server.test.ts", "^a preview inside the session")],
	},
	{
		id: "06",
		title: "the preview's session directory takes its pair the wrong way round",
		file: "src/page-server.ts",
		find: "const inSessionDir = isInsideDir(child.sessionCwd, file);",
		replace: "const inSessionDir = isInsideDir(file, child.sessionCwd);",
		commands: [run("test/page-server.test.ts", "^a preview inside the session")],
	},
	{
		id: "07",
		title: "the header reader reads 16 KB, less than the list",
		file: "src/session-head.ts",
		find: "return headOf(fd, HEAD_BYTES)?.id;",
		replace: "return headOf(fd, 16 * 1024)?.id;",
		commands: [run("test/store.test.ts", "sessionExists scans")],
	},
];
