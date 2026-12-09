import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { convertStores } from "../src/convert-v2.ts";
import { holdUpgrade, resumeUpgrade } from "../src/upgrade-hold.ts";

export function convertedAndOn(dir: string): void {
	convertStores(dir);
	resumeUpgrade(dir);
}

export function olderRunsIn(dir: string): void {
	fs.mkdirSync(path.join(dir, "presence"), { recursive: true });
	fs.writeFileSync(path.join(dir, "presence", "older.json"), JSON.stringify({ pid: process.pid, host: os.hostname(), instance: "i", cwd: dir, kind: "interactive", heartbeatAt: new Date().toISOString() }));
}

export function holdWithOlder(dir: string): void {
	holdUpgrade(dir);
	olderRunsIn(dir);
}
