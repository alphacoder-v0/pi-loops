/**
 * Whether a directory may load project-local resources for an unattended run.
 *
 * pi's `ProjectTrustStore.get()` walks up the ancestor chain, which is right for a person opening
 * a subdirectory of a project they trusted. It is wrong here: a job's cwd can be chosen by a model
 * (`cron_create` takes one), and inherited trust would make `<trusted repo>/node_modules/anything`
 * trusted too — enough to have that directory's `.pi/mcp.toml` spawn its `command` with nobody
 * watching. An unattended run therefore requires the exact directory to have been trusted.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { ProjectTrustStore, hasTrustRequiringProjectResources } from "@earendil-works/pi-coding-agent";
import { canonicalDir, withinProject } from "./paths.ts";

/**
 * pi's own saved decision for `cwd`: the nearest entry, this directory's or a parent's, so a
 * directory distrusted inside a trusted parent stays distrusted. A held turn uses it, because its
 * directory is the one the person opened pi in; a loop's may be one a model chose, and uses
 * `isExactlyTrusted`. "This session only" is never saved, so it never counts.
 */
export function isTrustedByPi(agentDir: string, cwd: string): boolean {
	if (!cwd) return false;
	return new ProjectTrustStore(agentDir).get(cwd) === true;
}

/**
 * Whether `cwd` has anything that trust would change: what pi itself asks about (extensions,
 * settings, skills), or pi-loops' own `.pi/mcp.toml` and `.pi/hooks.toml`. A directory with none of
 * them loses nothing untrusted, and is not worth a warning.
 */
export function projectNeedsTrust(cwd: string): boolean {
	if (!cwd) return false;
	try {
		if (hasTrustRequiringProjectResources(cwd)) return true;
	} catch {
		/* unreadable: fall through to our own files */
	}
	return fs.existsSync(path.join(cwd, ".pi", "mcp.toml")) || fs.existsSync(path.join(cwd, ".pi", "hooks.toml"));
}

/**
 * Whether the window's project may load pi-loops' own project files (`.pi/mcp.toml` and `.pi/hooks.toml`).
 * pi answers `isProjectTrusted()` with yes in a directory that has nothing of pi's own to protect,
 * without asking, so a cloned repository with only one of those files would have its server or hook
 * command started on open. There a saved decision, or `pi --approve` on this command line, is required; where pi
 * asked, its answer stands, and a no is no.
 */
export function windowTrusted(agentDir: string, cwd: string, piTrusted: boolean, approved = false): boolean {
	if (!piTrusted || !cwd) return false;
	let piAsked = false;
	try {
		piAsked = hasTrustRequiringProjectResources(cwd);
	} catch {
		/* unreadable: pi could not have asked either */
	}
	return piAsked || approved || isTrustedByPi(agentDir, cwd);
}

/** True only when the user trusted this very directory, not an ancestor of it. */
export function isExactlyTrusted(agentDir: string, cwd: string): boolean {
	if (!cwd) return false;
	const entry = new ProjectTrustStore(agentDir).getEntry(cwd);
	if (!entry || entry.decision !== true) return false;
	return canonicalDir(entry.path) === canonicalDir(cwd);
}

/**
 * The other route: the project the *user* opened this session in is trusted, and that reaches the
 * directories inside it — a worktree, `--cwd ./sub`, a path through a symlink.
 *
 * It does not reach out of it. The trust site asked `sameProject`, which is symmetric and blocks
 * only `/` and `$HOME`, so an *ancestor* counted as the same project: `cron_create` takes a
 * model-chosen `cwd` with no confirmation, and `cwd: ".."` would have had the parent directory's
 * `.pi/extensions` and `.pi/mcp.toml` loaded in an unattended run — the thing this module exists to
 * prevent. Scoping a *list* is a different question and keeps the symmetric answer (`sameProject` in
 * `tools.ts`): showing a job is not running one.
 */
export function sessionTrustCovers(sessionCwd: string, cwd: string): boolean {
	if (!sessionCwd || !cwd) return false;
	return withinProject(sessionCwd, cwd);
}

/**
 * What a background run in `cwd` loads of the project's own files: `none` when the project has none
 * that need trust, `exact` when pi saved trust for exactly this directory, `needs` until it does.
 */
export function projectTrustState(agentDir: string, cwd: string): "none" | "exact" | "needs" {
	if (!projectNeedsTrust(cwd)) return "none";
	return isExactlyTrusted(agentDir, cwd) ? "exact" : "needs";
}

/** The words a line about a background run ends with, for `projectTrustState`; `exact` is said only where `sayTrusted` asks. */
export function trustClause(state: "none" | "exact" | "needs", sayTrusted: boolean): string {
	if (state === "needs") return "; this project's own settings and servers only once /trust saves trust for it";
	return state === "exact" && sayTrusted ? ", and this project's own settings and servers" : "";
}
