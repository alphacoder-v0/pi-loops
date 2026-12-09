const page = {
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=\\[inbox-proposals\\]", "test/web-page.test.ts"],
	files: ["test/web-page.test.ts"],
};
const server = {
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=GET /watch lists", "test/page-server.test.ts"],
	files: ["test/page-server.test.ts"],
};

export default [
	{
		id: "01", title: "the inbox lists another project's proposals", file: "src/web/page.js",
		find: "    const elsewhere = valid.filter((p) => p.session !== SESSION && p.here === true);",
		replace: "    const elsewhere = valid.filter((p) => p.session !== SESSION);",
		commands: [page],
	},
	{
		id: "02", title: "the inbox lists this conversation's proposals a second time", file: "src/web/page.js",
		find: "    const elsewhere = valid.filter((p) => p.session !== SESSION && p.here === true);",
		replace: "    const elsewhere = valid.filter((p) => p.here === true);",
		commands: [page],
	},
	{
		id: "03", title: "the server says every watch is in the project asked", file: "src/page-server.ts",
		find: "				return [{ ...card, here: !!cwd && typeof at === \"string\" && at !== \"\" && sameProject(at, cwd) }];",
		replace: "				return [{ ...card, here: true }];",
		commands: [server],
	},
	{
		id: "04", title: "an answered card is dropped at once instead of staying as its receipt", file: "src/web/page.js",
		find: "    if (!rec.line || Date.now() - (rec.settledAt || 0) > PROPOSAL_RECEIPT_MS) inboxProposals.delete(key);",
		replace: "    inboxProposals.delete(key);",
		commands: [page],
	},
	{
		id: "05", title: "a proposed row's Answer goes nowhere", file: "src/web/page.js",
		find: "  const pane = here ? \"chat\" : there ? \"inbox\" : undefined;",
		replace: "  const pane = here ? \"chat\" : undefined;",
		commands: [page],
	},
];
