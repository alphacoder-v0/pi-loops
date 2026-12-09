import * as fs from "node:fs";

export const HELD_READ_MAX_BYTES = 32 * 1024 * 1024;

export function entriesReadable(file: string | undefined, everOnDisk = true): boolean {
	if (!file) return false;
	try {
		return fs.statSync(file).size <= HELD_READ_MAX_BYTES;
	} catch (err: any) {
		return err?.code === "ENOENT" && !everOnDisk;
	}
}
