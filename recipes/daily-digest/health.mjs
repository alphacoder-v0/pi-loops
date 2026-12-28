// Run in the project. The two reads have no session or model dependency.
import { spawnSync } from "node:child_process";

function list(group, field) {
	const label = `pi-loops ${group} list`;
	const response = spawnSync("pi-loops", [group, "list", "--json"], {
		encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024,
	});
	if (response.error) throw new Error(`${label}: ${response.error.message}`);
	if (response.status !== 0) throw new Error(`${label}: exit ${response.status ?? response.signal}`);
	let rows;
	try {
		rows = JSON.parse(response.stdout)?.[field];
	} catch {
		throw new Error(`${label}: invalid JSON`);
	}
	if (!Array.isArray(rows)) throw new Error(`${label}: missing ${field}`);
	return rows;
}

function digest() {
	const failures = [];
	const waiting = [];
	const cutoff = Date.now() - 3 * 86_400_000;
	for (const job of list("automation", "jobs")) {
		const count = job?.consecutive_failures;
		if (!job?.id || !Number.isSafeInteger(count) || count < 0) throw new Error("automation: invalid job");
		if (count < 2) continue;
		const error = job.last_error?.split(/(?<=[.!?])\s|\n/u, 1)[0];
		failures.push({ id: job.id, name: job.name, count, error });
	}
	for (const item of list("inbox", "findings")) {
		const at = Date.parse(item?.created_at);
		if (!item?.id || !Number.isFinite(at)) throw new Error("inbox: invalid finding");
		if (at < cutoff) waiting.push({ id: item.id, created_at: item.created_at });
	}
	return { failures, waiting };
}

if (process.argv.length !== 2) {
	console.error("Usage: node health.mjs");
	process.exitCode = 2;
} else {
	try {
		console.log(JSON.stringify(digest()));
	} catch (err) {
		console.error(`daily-digest: ${err.message}`);
		process.exitCode = 1;
	}
}
