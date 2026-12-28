// Inspect only the current checkout's default branch. Never take a repository or command from a run.
import { spawnSync } from "node:child_process";

function gh(...args) {
	const label = "gh " + args.slice(0, 2).join(" ");
	const run = spawnSync("gh", args, { encoding: "utf8", timeout: 15_000, maxBuffer: 1024 * 1024 });
	if (run.error) throw new Error(`${label}: ${run.error.code ?? run.error.message}`);
	if (run.status !== 0) throw new Error(`${label}: exit ${run.status ?? run.signal}`);
	return run.stdout.trim();
}

function readRuns(branch) {
	const fields = "attempt,conclusion,createdAt,databaseId,event,headBranch,headSha,status";
	const raw = gh("run", "list", "--branch", branch, "--limit", "100", "--json", fields);
	let rows;
	try {
		rows = JSON.parse(raw);
	} catch {
		throw new Error("gh run list: invalid JSON");
	}
	if (!Array.isArray(rows)) throw new Error("gh run list: expected a list");
	return rows;
}

function isBranchRun(row, branch) {
	if (typeof row?.event !== "string" || !row.event) throw new Error("gh run list: missing event");
	if (row.event.startsWith("pull_request") || row.event === "merge_group") return false;
	return row.headBranch === branch;
}

function latest(branch) {
	let newest;
	let time = -Infinity;
	for (const row of readRuns(branch)) {
		if (!isBranchRun(row, branch)) continue;
		const created = typeof row.createdAt === "string" ? Date.parse(row.createdAt) : NaN;
		if (!Number.isFinite(created)) throw new Error("gh run list: invalid creation time");
		if (created > time) {
			newest = row;
			time = created;
		}
	}
	if (!newest) throw new Error("gh run list: no default branch run in the last 100 results");
	return newest;
}

function outcome(status, conclusion) {
	if (["pending", "queued", "in_progress", "requested", "waiting"].includes(status)) return "pending";
	if (status !== "completed" || typeof conclusion !== "string" || !conclusion) {
		throw new Error("gh run list: inconsistent run status");
	}
	if (conclusion === "success") return "passed";
	if (conclusion === "failure") return "failed";
	return "other";
}

function inspect() {
	const branch = gh("repo", "view", "--json", "defaultBranchRef", "--jq", ".defaultBranchRef.name");
	if (!branch || /[\s\0]/.test(branch)) throw new Error("gh repo view: missing or invalid default branch");
	const { databaseId: id, attempt, headSha: sha, createdAt, status, conclusion } = latest(branch);
	if (![id, attempt].every((n) => Number.isSafeInteger(n) && n > 0) ||
		typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) {
		throw new Error("gh run list: invalid run");
	}
	return { branch, id, attempt, sha, createdAt, state: outcome(status, conclusion), conclusion: conclusion || null };
}

if (process.argv.length !== 2) {
	console.error("Usage: node latest.mjs");
	process.exitCode = 2;
} else {
	try {
		console.log(JSON.stringify(inspect()));
	} catch (err) {
		console.error(`ci-sweeper: ${err.message}`);
		process.exitCode = 1;
	}
}
