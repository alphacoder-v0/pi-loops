/** Loops directories that 0.24.2 left, for the scenes of an upgrade. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { convertStores } from "../src/convert-v2.ts";
import { holdUpgrade, resumeUpgrade } from "../src/upgrade-hold.ts";

/**
 * A loops directory with a version 2 `jobs.json`, converted as a start converts it, and the upgrade's
 * pause ended, as a person does after the upgrade: for scenes about something other than the upgrade.
 */
export function convertedAndOn(dir: string): void {
	convertStores(dir);
	resumeUpgrade(dir);
}

/** pi-loops 0.22 running in `dir` now, as its `presence/` entry says: this test's own live pid stands for its process. */
export function olderRunsIn(dir: string): void {
	fs.mkdirSync(path.join(dir, "presence"), { recursive: true });
	fs.writeFileSync(path.join(dir, "presence", "older.json"), JSON.stringify({ pid: process.pid, host: os.hostname(), instance: "i", cwd: dir, kind: "interactive", heartbeatAt: new Date().toISOString() }));
}

/** The upgrade's pause, held by an older pi-loops that still runs in `dir` (`olderRunsIn`). */
export function holdWithOlder(dir: string): void {
	holdUpgrade(dir);
	olderRunsIn(dir);
}
