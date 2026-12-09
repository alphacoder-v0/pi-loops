import { spawnSync } from "node:child_process";

export const JOURNEY_PATHS = [
	"src/pi-loops.ts",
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
	"test/journey/",
	"docs/web-ui-parity.md",
];

export function journeyChanges(files) {
	return files.filter((file) => JOURNEY_PATHS.some((p) => (p.endsWith("/") || p.endsWith("-") ? file.startsWith(p) : file === p)));
}

export function changedSince(ref, cwd = process.cwd()) {
	const diff = spawnSync("git", ["diff", "--name-only", "--no-renames", ref], { cwd, encoding: "utf8" });
	if (diff.status !== 0) return { error: diff.stderr.trim() };
	const untracked = spawnSync("git", ["ls-files", "--others", "--exclude-standard"], { cwd, encoding: "utf8" });
	return { files: [...diff.stdout.split("\n"), ...untracked.stdout.split("\n")].filter(Boolean) };
}
