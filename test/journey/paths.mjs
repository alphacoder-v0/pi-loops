import { spawnSync } from "node:child_process";

/**
 * The paths whose change runs the journeys (AGENTS.md, "When each check runs"): what the page and the
 * request engine read, the journeys themselves and the page's parity list. A change that adds a file
 * the page or the request engine reads adds it here. `npm run journey -- --changed <ref>` reads this.
 */
export const JOURNEY_PATHS = [
	"src/pi-loops.ts",
	"src/watch-request.ts",
	"src/watch-proposal.ts",
	"src/web/",
	"src/web.mjs",
	"src/page-",
	"src/conversation-rows.ts",
	"src/session-goal.ts",
	"src/window-",
	"src/turn-render.ts",
	"src/settle-offer.ts",
	"src/engine.ts",
	"src/requests.ts",
	"src/run-queue.ts",
	"src/slots.ts",
	"test/journey/",
	"docs/web-ui-parity.md",
];

/** The changed files (repository-relative) that call for the journeys. */
export function journeyChanges(files) {
	return files.filter((file) => JOURNEY_PATHS.some((p) => (p.endsWith("/") || p.endsWith("-") ? file.startsWith(p) : file === p)));
}

/**
 * The files changed since `ref` in the checkout at `cwd`: committed, staged, in the work tree and
 * untracked. A rename is its old path and its new one, so moving a file out of the list still counts.
 * `{ error }`, with git's words, when git does not know `ref`.
 */
export function changedSince(ref, cwd = process.cwd()) {
	const diff = spawnSync("git", ["diff", "--name-only", "--no-renames", ref], { cwd, encoding: "utf8" });
	if (diff.status !== 0) return { error: diff.stderr.trim() };
	const untracked = spawnSync("git", ["ls-files", "--others", "--exclude-standard"], { cwd, encoding: "utf8" });
	return { files: [...diff.stdout.split("\n"), ...untracked.stdout.split("\n")].filter(Boolean) };
}
