import * as fs from "node:fs";
import * as path from "node:path";

export function pull(number: number, mergeable = "MERGEABLE", isDraft = false) {
	return { number, isDraft, mergeable };
}

export function pagesOf(rows: ReturnType<typeof pull>[]) {
	const pages = [];
	for (let i = 0; i < rows.length || i === 0; i += 100) {
		const more = i + 100 < rows.length;
		const pageInfo = { hasNextPage: more, endCursor: more ? "page-" + i : null };
		pages.push({ data: { repository: { pullRequests: {
			totalCount: rows.length, pageInfo, nodes: rows.slice(i, i + 100),
		} } } });
	}
	return pages;
}

/** The old listing and the paged read see the same local queue. No other command is accepted. */
export function fakePulls(bin: string, pages: unknown[], views: Record<number, unknown> = {}) {
	const log = path.join(bin, "pull-reads.jsonl");
	const executable = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const pages = ${JSON.stringify(pages)};
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
if (args[0] === "pr" && args[1] === "list") {
	const limit = Number(args[args.indexOf("--limit") + 1]);
	console.log(JSON.stringify(pages.flatMap(p => p.data.repository.pullRequests.nodes).slice(0, limit)));
} else if (args[0] === "api" && args[1] === "graphql" && args.includes("--paginate") && args.includes("--slurp")) {
	console.log(JSON.stringify(pages));
} else if (args[0] === "pr" && args[1] === "view") {
	const result = (${JSON.stringify(views)})[args[2]];
	if (!result) {
		console.error("private diagnostic");
		process.exit(4);
	}
	console.log(JSON.stringify(result));
} else process.exit(73);
`;
	fs.writeFileSync(path.join(bin, "gh"), executable, { mode: 0o755 });
	return () => fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
}
