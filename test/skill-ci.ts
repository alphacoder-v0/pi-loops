import * as fs from "node:fs";
import * as path from "node:path";

export const branch = 'main;touch${IFS}escaped';
export const build = {
	databaseId: 71, attempt: 2, event: "push", headBranch: branch, headSha: "a".repeat(40),
	createdAt: "2026-12-20T01:02:03Z", status: "completed", conclusion: "success",
};

/** Record the exact arguments. A pull request from a fork can have the default branch's name. */
export function fakeBuilds(bin: string, runs: unknown[]) {
	const file = path.join(bin, "gh");
	const calls = path.join(bin, "read.jsonl");
	const source = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n");
if (args[0] === "repo" && args[1] === "view") {
	console.log(${JSON.stringify(branch)});
} else if (args[0] === "run" && args[1] === "list") {
	const limit = Number(args[args.indexOf("--limit") + 1]);
	console.log(JSON.stringify(${JSON.stringify(runs)}.slice(0, limit)));
} else {
	process.exit(73);
}
`;
	fs.writeFileSync(file, source, { mode: 0o755 });
	return () => fs.readFileSync(calls, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
}
