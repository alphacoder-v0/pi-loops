const check = {
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test",
		"--test-name-pattern=runtime-upgrade", "test/host-control.test.ts"],
	files: ["test/host-control.test.ts"],
};
const change = (id, title, find, replace) => ({
	id, title, file: "src/host-control.ts", find, replace, commands: [check],
});

export default [
	change("01", "use the embedded runtime version for every upgrade",
		"myPiVersion: upgradeRuntime(opts, rec?.piVersion)", "myPiVersion: opts.myPiVersion"),
	change("02", "skip the version check on disk",
		"if (copyVersion(piPackage) !== myPiVersion) return undefined;", ""),
	change("03", "accept an incomplete installation",
		'fs.statSync(path.join(piPackage, "dist", "index.js")).isFile()', "true"),
	change("04", "ignore a newer installation",
		"myPiVersion: upgradeRuntime(opts, rec?.piVersion)", "myPiVersion: undefined"),
];
