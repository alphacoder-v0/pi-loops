/**
 * One answer to "what path is this, really", for every place that compares two of them.
 *
 * Two answers agree about a path that exists and disagree about one that does not — and a path that
 * does not exist yet is the normal case here (a job's cwd created by the run itself, a project
 * directory deleted and recreated, a macOS temp directory whose /var is a link to /private/var). One
 * would then say "the same project" and the other "a different project" about the same two
 * directories.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * `p` with every symlink above it resolved, whether or not `p` itself exists: the deepest ancestor
 * that does exist is resolved and the rest re-attached. The native realpath gives the case the file
 * system stores on one that ignores case (macOS, Windows), so two spellings of a path agree. `fs.realpathSync` refuses a path that is
 * not there, and resolving nothing at all reports "outside the project" for a directory that is
 * plainly inside it.
 */
export function realpathish(p: string): string {
	if (!p) return "";
	let at = path.resolve(p);
	const tail: string[] = [];
	for (;;) {
		try {
			return path.join(fs.realpathSync.native(at), ...tail);
		} catch {
			const parent = path.dirname(at);
			if (parent === at) return path.resolve(p); // reached the root and nothing resolved
			tail.unshift(path.basename(at));
			at = parent;
		}
	}
}

/**
 * A root so broad that containment would mean "everything": never treated as one project. `dir` is
 * resolved, so `$HOME` is too: a HOME reached through a symlink is still HOME.
 */
function tooBroad(dir: string): boolean {
	return dir === "/" || dir === realpathish(os.homedir()) || path.dirname(dir) === dir;
}

/** True when `p` is the project rooted at `root` or a directory inside it, symlinks resolved. */
export function withinProject(root: string, p: string): boolean {
	const a = realpathish(root);
	const b = realpathish(p);
	if (!a || !b) return false;
	if (a === b) return true;
	// Containment is what makes a worktree or a subdirectory the same project. `/` and `$HOME`
	// contain everything, so a rule created with one of those as its cwd governs only itself.
	if (tooBroad(a)) return false;
	const rel = path.relative(a, b);
	return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * True when `p` lives under `dir` (both resolved through symlinks); never matches a sibling like
 * `dir2/`: a `startsWith` on the paths is not this test, since with `dir` `/home/u/proj`,
 * `/home/u/proj-secrets/.env` passes it. A link planted under `dir` cannot point out of it either,
 * and a file that is not there yet still answers. Both sides go through `realpathish` because a symlink anywhere above either one makes a
 * textual comparison answer the wrong question, and on macOS that is *every* path under a temporary
 * directory, since /var is a link to /private/var. Here it means our own extension is not
 * recognised as ours, and the sub-session loads a second copy of pi-loops — which pi refuses to
 * start with.
 */
export function isInsideDir(dir: string, p: string): boolean {
	const rel = path.relative(realpathish(dir), realpathish(p));
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** A worktree, a symlinked path or a subdirectory is the same project, as the runtime treats it. */
export function sameProject(a: string, b: string): boolean {
	return withinProject(b, a) || withinProject(a, b);
}

/** pi's own normalisation: resolved, then through symlinks where the path exists. */
export function canonicalDir(dir: string): string {
	const resolved = path.resolve(dir);
	try {
		return fs.realpathSync(resolved);
	} catch {
		return resolved;
	}
}
