// An Answer click before the card is known stands and still lands (showProposal, inboxProposalRecs).
const page = {
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=answer-nav", "test/web-page.test.ts"],
	files: ["test/web-page.test.ts"],
};

export default [
	{
		id: "01", title: "the click does not stand", file: "src/web/page.js",
		find: "    pendingProposalNav = { key, until: Date.now() + PROPOSAL_NAV_MS };", replace: "",
		commands: [page],
	},
	{
		id: "02", title: "the materialization does not schedule the landing", file: "src/web/page.js",
		find: "  if (pendingProposalNav && (inboxProposals.has(pendingProposalNav.key) || proposalCards.has(pendingProposalNav.key))) setTimeout(fulfillProposalNav, 0);", replace: "",
		commands: [page],
	},
];
