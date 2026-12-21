// A misspelled manifest key is refused, not dropped. Each mutant undoes one side of that refusal.
const recipe = {
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=parseManifest", "test/recipe.test.ts"],
	files: ["test/recipe.test.ts"],
};

export default [
	{
		id: "01", title: "the manifest's extra keys are not refused", file: "src/recipe.ts",
		find: "	unknownKeys(doc, MANIFEST_KEYS, where);", replace: "",
		commands: [recipe],
	},
	{
		id: "02", title: "a job's extra keys are not refused", file: "src/recipe.ts",
		find: "	unknownKeys(t, JOB_KEYS, jw);", replace: "",
		commands: [recipe],
	},
];
