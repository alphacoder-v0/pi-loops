// The drawer respects prefers-reduced-motion: it appears rather than sliding.
const page = {
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=a shut drawer takes no Tab stop", "test/web-page.test.ts"],
	files: ["test/web-page.test.ts"],
};

export default [
	{
		id: "01", title: "the reduced-motion rule is gone", file: "src/web/page.css",
		find: "@media (max-width:1100px) and (prefers-reduced-motion:reduce){#loops,#loops.open{transition:none}}\n", replace: "",
		commands: [page],
	},
];
