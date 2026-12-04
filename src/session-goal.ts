import { constants, type Stats } from "node:fs";
import { open } from "node:fs/promises";
import { GOAL_ENTRY, readGoalEntry } from "./goal.ts";

const CHUNK_BYTES = 64 * 1024;
const GOAL_MARKER = Buffer.from(`"${GOAL_ENTRY}"`);
const UNICODE_ESCAPE = Buffer.from("\\u");

export function sameSessionFile(a: Stats, b: Stats): boolean {
	return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

function goalStatus(line: Buffer): string | undefined {
	if (!line.includes(GOAL_MARKER) && !line.includes(UNICODE_ESCAPE)) return undefined;
	try {
		const entry: unknown = JSON.parse(line.toString("utf8"));
		if (entry && typeof entry === "object" && "type" in entry && entry.type === "custom" && "customType" in entry && "data" in entry) {
			return readGoalEntry(entry)?.status;
		}
	} catch {
		return undefined;
	}
	return undefined;
}

export async function readWaitingGoal(file: string, listedStat?: Stats): Promise<boolean | undefined> {
	try {
		const flags = constants.O_RDONLY | constants.O_NONBLOCK | (listedStat ? constants.O_NOFOLLOW : 0);
		const fd = await open(file, flags);
		try {
			const stat = await fd.stat();
			if (!stat.isFile() || (listedStat && (stat.dev !== listedStat.dev || stat.ino !== listedStat.ino))) return undefined;
			let offset = stat.size;
			const suffix: Buffer[] = [];
			while (offset > 0) {
				const length = Math.min(offset, CHUNK_BYTES);
				const chunk = Buffer.allocUnsafe(length);
				offset -= length;
				if ((await fd.read(chunk, 0, length, offset)).bytesRead !== length) return undefined;
				let end = length;
				while (end > 0) {
					const newline = chunk.lastIndexOf(10, end - 1);
					if (newline === -1 && offset > 0) break;
					const start = newline + 1;
					const head = chunk.subarray(start, end);
					const line = suffix.length ? Buffer.concat([head, ...suffix.reverse()]) : head;
					const status = goalStatus(line);
					if (status !== undefined) return status === "waiting";
					suffix.length = 0;
					end = Math.max(0, newline);
				}
				if (end > 0) suffix.push(chunk.subarray(0, end));
			}
			return false;
		} finally {
			await fd.close();
		}
	} catch {
		return undefined;
	}
}
