// Resolve both ends to object IDs before asking for subjects. Subjects never become arguments.
import { spawnSync } from "node:child_process";

function git(...args) {
	const label = "git " + args[0];
	const result = spawnSync("git", args, {
		encoding: "utf8", timeout: 15_000, maxBuffer: 1024 * 1024,
		env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
	});
	if (result.error) throw new Error(`${label}: ${result.error.code ?? result.error.message}`);
	if (result.status !== 0) throw new Error(`${label}: exit ${result.status ?? result.signal}`);
	return result.stdout;
}

function commit(ref) {
	return git("rev-parse", "--verify", "--end-of-options", ref + "^{commit}").trim();
}

function inspect(ref) {
	const head = commit(ref);
	const tag = git("describe", "--tags", "--abbrev=0", head).trim();
	const base = commit("refs/tags/" + tag);
	const raw = git("log", "--no-show-signature", "--no-color", "--no-decorate", "-z",
		"--format=%H%x00%s", "--end-of-options", base + ".." + head, "--");
	const fields = raw.split("\0");
	const changes = [];
	for (let i = 0; i < fields.length - 1; i += 2) {
		const subject = fields[i + 1];
		if (!/^(?:chore|docs|ci):/.test(subject)) changes.push({ id: fields[i], subject });
	}
	return { head, tag, base, total: (fields.length - 1) / 2, changes };
}

const [ref = "HEAD", ...extra] = process.argv.slice(2);
if (extra.length || !ref.trim() || ref.startsWith("-")) {
	console.error("Usage: node changes.mjs [revision]");
	process.exitCode = 2;
} else {
	try {
		console.log(JSON.stringify(inspect(ref)));
	} catch (err) {
		console.error(`changelog-draft: ${err.message}`);
		process.exitCode = 1;
	}
}
