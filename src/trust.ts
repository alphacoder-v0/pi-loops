import * as fs from "node:fs";
import * as path from "node:path";
import { ProjectTrustStore, hasTrustRequiringProjectResources } from "@earendil-works/pi-coding-agent";
import { canonicalDir, withinProject } from "./paths.ts";

export function isTrustedByPi(agentDir: string, cwd: string): boolean {
	if (!cwd) return false;
	return new ProjectTrustStore(agentDir).get(cwd) === true;
}

export function projectNeedsTrust(cwd: string): boolean {
	if (!cwd) return false;
	try {
		if (hasTrustRequiringProjectResources(cwd)) return true;
	} catch {
		/* unreadable: fall through to our own files */
	}
	return fs.existsSync(path.join(cwd, ".pi", "mcp.toml")) || fs.existsSync(path.join(cwd, ".pi", "hooks.toml"));
}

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

export function isExactlyTrusted(agentDir: string, cwd: string): boolean {
	if (!cwd) return false;
	const entry = new ProjectTrustStore(agentDir).getEntry(cwd);
	if (!entry || entry.decision !== true) return false;
	return canonicalDir(entry.path) === canonicalDir(cwd);
}

export function sessionTrustCovers(sessionCwd: string, cwd: string): boolean {
	if (!sessionCwd || !cwd) return false;
	return withinProject(sessionCwd, cwd);
}

export function projectTrustState(agentDir: string, cwd: string): "none" | "exact" | "needs" {
	if (!projectNeedsTrust(cwd)) return "none";
	return isExactlyTrusted(agentDir, cwd) ? "exact" : "needs";
}

export function trustClause(state: "none" | "exact" | "needs", sayTrusted: boolean): string {
	if (state === "needs") return "; this project's own settings and servers only once /trust saves trust for it";
	return state === "exact" && sayTrusted ? ", and this project's own settings and servers" : "";
}
