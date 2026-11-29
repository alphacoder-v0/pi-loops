/**
 * The disk a simulation writes on: a directory in memory where the platform has one, and no fsync
 * while the test runs.
 *
 * A crash in these worlds is a step of the schedule, not a lost write: the simulated disk loses
 * nothing a write finished, so an fsync has nothing to add, and every atomic rewrite makes two. The
 * engine takes a lock directory for every write, and on a real disk those are most of a
 * simulation's time.
 */
import type { TestContext } from "node:test";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { track } from "../tmp.ts";

/**
 * Makes the root directory for one test's worlds and turns fsync off until the test ends. `keep`
 * leaves the root for whoever reads a failure (test/tmp.ts keeps the directory of a failed test);
 * without it the root is removed when the test ends.
 */
export function simDisk(t: TestContext, prefix: string, keep: boolean): string {
	// Assigned, not `t.mock.method`: a mock keeps every call it sees.
	const fsync = fs.fsyncSync;
	fs.fsyncSync = () => undefined;
	syncBuiltinESMExports();
	const root = fs.mkdtempSync(path.join(fs.existsSync("/dev/shm") ? "/dev/shm" : os.tmpdir(), prefix));
	if (keep) track(root);
	t.after(() => {
		fs.fsyncSync = fsync;
		syncBuiltinESMExports();
		if (!keep) fs.rmSync(root, { recursive: true, force: true });
	});
	return root;
}

/** A directory of its own for one world under `root`, removed once the world has passed. */
export async function inWorld<T extends { violation?: unknown }>(root: string, name: string, play: (dir: string) => Promise<T>): Promise<T> {
	const dir = path.join(root, name);
	fs.mkdirSync(dir);
	const out = await play(dir);
	if (!out.violation) fs.rmSync(dir, { recursive: true, force: true });
	return out;
}
