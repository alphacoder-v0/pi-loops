// Save's feedback says where and links the artifact. The mutants bring the bare filename back.
export default [{
	id: "01",
	title: "the server stops resolving where the file went",
	file: "src/page-server.ts",
	find: "\t\t\t\t\t\t\t\t(r.data as { display?: string }).display = abs.startsWith(home + path.sep) ? `~${abs.slice(home.length)}` : abs;",
	replace: "",
	commands: [{
		argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=save's answer carries", "test/web.test.ts"],
		files: ["test/web.test.ts"],
	}],
}, {
	id: "02",
	title: "the row is the bare machine filename again",
	file: "src/web/page.js",
	find: "  b.append(a);",
	replace: "  b.textContent = \"saved \" + str(r.data?.path || \"\");",
	commands: [{
		argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=save's row says where", "test/web-page.test.ts"],
		files: ["test/web-page.test.ts"],
	}],
}];
