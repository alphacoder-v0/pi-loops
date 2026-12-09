import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export function realpathish(p: string): string {
	if (!p) return "";
	let at = path.resolve(p);
	const tail: string[] = [];
	for (;;) {
		try {
			return path.join(fs.realpathSync.native(at), ...tail);
		} catch {
			const parent = path.dirname(at);
			if (parent === at) return path.resolve(p);
			tail.unshift(path.basename(at));
			at = parent;
		}
	}
}

function tooBroad(dir: string): boolean {
	return dir === "/" || dir === realpathish(os.homedir()) || path.dirname(dir) === dir;
}

export function withinProject(root: string, p: string): boolean {
	const a = realpathish(root);
	const b = realpathish(p);
	if (!a || !b) return false;
	if (a === b) return true;
	if (tooBroad(a)) return false;
	const rel = path.relative(a, b);
	return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function isInsideDir(dir: string, p: string): boolean {
	const rel = path.relative(realpathish(dir), realpathish(p));
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** A worktree, a symlinked path or a subdirectory is the same project as the runtime treats it. */
export function sameProject(a: string, b: string): boolean {
	return withinProject(b, a) || withinProject(a, b);
}

export function canonicalDir(dir: string): string {
	const resolved = path.resolve(dir);
	try {
		return fs.realpathSync(resolved);
	} catch {
		return resolved;
	}
}
