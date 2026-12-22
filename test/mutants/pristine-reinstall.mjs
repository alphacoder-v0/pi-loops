// re-add lands the source's edit on a copy the person never touched.
const pin = {
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=reinstalling", "test/recipe.test.ts"],
	files: ["test/recipe.test.ts"],
};

export default [
	{
		id: "01", title: "a pristine copy is kept as edited", file: "src/recipe.ts",
		find: "\tif (untouchedCopy(targetDir, f, existing, level, isPlaybook(recipe, f))) return false;\n",
		replace: "",
		commands: [pin],
	},
	{
		id: "02", title: "a pristine copy is planned as changed", file: "src/recipe.ts",
		find: " && !untouchedCopy(targetDir, f, fs.readFileSync(dest, \"utf8\"), level, isPlaybook(recipe, f))) changed.push(f);",
		replace: ") changed.push(f);",
		commands: [pin],
	},
];
