import type { TestContext } from "node:test";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { track } from "../tmp.ts";

export function simDisk(t: TestContext, prefix: string, keep: boolean): string {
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

export async function inWorld<T extends { violation?: unknown }>(root: string, name: string, play: (dir: string) => Promise<T>): Promise<T> {
	const dir = path.join(root, name);
	fs.mkdirSync(dir);
	const out = await play(dir);
	if (!out.violation) fs.rmSync(dir, { recursive: true, force: true });
	return out;
}
