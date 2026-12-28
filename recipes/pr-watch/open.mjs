// Fetch only the fields needed for the queue. Titles and comments belong to a separate review.
import { spawnSync } from "node:child_process";

const query = `query($owner: String!, $name: String!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: [OPEN], first: 100, after: $endCursor, orderBy: {field: CREATED_AT, direction: ASC}) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes { number isDraft mergeable }
    }
  }
}`;

const deadline = performance.now() + 30_000;

function read(label, args) {
	const timeout = Math.ceil(deadline - performance.now());
	if (timeout <= 0) throw new Error(`${label}: deadline exceeded`);
	const run = spawnSync("gh", args, { encoding: "utf8", timeout, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024 });
	if (run.error) throw new Error(`${label}: ${run.error.code ?? run.error.message}`);
	if (run.status !== 0) throw new Error(`${label}: exit ${run.status ?? run.signal}`);
	try {
		return JSON.parse(run.stdout);
	} catch {
		throw new Error(`${label}: invalid JSON`);
	}
}

function readPages() {
	return read("gh api", [
		"api", "graphql", "--paginate", "--slurp", "-F", "owner={owner}", "-F", "name={repo}", "-f", "query=" + query,
	]);
}

function queue(pages) {
	if (!Array.isArray(pages) || !pages.length) throw new Error("missing queue");
	const count = pages[0]?.data?.repository?.pullRequests?.totalCount;
	if (!Number.isSafeInteger(count) || count < 0) throw new Error("invalid queue size");
	const rows = [];
	for (const [index, page] of pages.entries()) {
		const list = page?.data?.repository?.pullRequests;
		if (page?.errors?.length || list?.totalCount !== count || !Array.isArray(list.nodes) ||
			list.pageInfo?.hasNextPage !== (index + 1 < pages.length)) {
			throw new Error(`incomplete queue at page ${index + 1}`);
		}
		rows.push(...list.nodes);
	}
	if (rows.length !== count) throw new Error("incomplete queue");
	return rows;
}

function inspect() {
	const seen = new Set();
	const result = { open: [], drafts: [], conflicts: [], unknown: [] };
	for (const row of queue(readPages())) {
		if (!Number.isSafeInteger(row?.number) || row.number < 1 || typeof row.isDraft !== "boolean" ||
			!["MERGEABLE", "CONFLICTING", "UNKNOWN"].includes(row.mergeable)) throw new Error("invalid pull request");
		const { number } = row;
		if (seen.has(number)) throw new Error(`duplicate pull request #${number}`);
		seen.add(number);
		result.open.push(number);
		if (row.isDraft) result.drafts.push(number);
		else if (row.mergeable === "CONFLICTING") result.conflicts.push(number);
		else if (row.mergeable === "UNKNOWN") result.unknown.push(number);
	}
	for (const ids of Object.values(result)) ids.sort((a, b) => a - b);
	return result;
}

function reconcile(previous) {
	const result = inspect();
	if (previous.length === 0) return result;
	const open = new Set(result.open);
	const closed = [];
	const merged = [];
	for (const id of previous) {
		if (open.has(id)) continue;
		const row = read(`gh pr view #${id}`, ["pr", "view", String(id), "--json", "number,state"]);
		if (row?.number !== id || !["CLOSED", "MERGED"].includes(row.state)) {
			throw new Error(`unconfirmed state for #${id}`);
		}
		if (row.state === "CLOSED") closed.push(id);
		else merged.push(id);
	}
	return { ...result, closed, merged };
}

function previousIds(args) {
	if (args.length === 0) return [];
	if (args[0] !== "--previous" || args.length < 2) return;
	const ids = new Set();
	for (const token of args.slice(1)) {
		if (!/^[1-9]\d*$/.test(token) || !Number.isSafeInteger(Number(token))) return;
		ids.add(Number(token));
	}
	return [...ids].sort((a, b) => a - b);
}

const previous = previousIds(process.argv.slice(2));
if (!previous) {
	console.error("Usage: node .agents/skills/pr-watch/open.mjs [--previous number ...]");
	process.exitCode = 2;
} else {
	try {
		console.log(JSON.stringify(reconcile(previous)));
	} catch (err) {
		console.error(`pr-watch: ${err.message}`);
		process.exitCode = 1;
	}
}
