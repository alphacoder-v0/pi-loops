import { createHash } from "node:crypto";
import * as path from "node:path";
import { realpathish } from "./paths.ts";

export type LaneId = string;

declare const conversation: unique symbol;
export type ConversationId = string & { readonly [conversation]: true };

export type Lane =
	| { readonly kind: "conversation"; readonly id: ConversationId }
	| { readonly kind: "loop"; readonly id: `@cron-${string}` }
	| { readonly kind: "check"; readonly id: `@check-${string}` };

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function parseLane(id: string): Lane | undefined {
	if (typeof id !== "string" || id.includes("..")) return undefined;
	if (!id.startsWith("@")) return SESSION_ID.test(id) ? { kind: "conversation", id: id as ConversationId } : undefined;
	if (!SESSION_ID.test(id.slice(1))) return undefined;
	if (/^@cron-./.test(id)) return { kind: "loop", id: id as `@cron-${string}` };
	if (/^@check-./.test(id)) return { kind: "check", id: id as `@check-${string}` };
	return undefined;
}

export function laneFileName(lane: LaneId): string {
	if (!parseLane(lane)) throw new Error(`invalid lane id: ${lane}`);
	return lane;
}

export function loopLane(jobId: string): LaneId | undefined {
	const lane = parseLane(`@${jobId}`);
	return lane?.kind === "loop" ? lane.id : undefined;
}

export function checkLane(cwd: string): LaneId | undefined {
	if (!cwd) return undefined;
	const name = (path.basename(realpathish(cwd)).replace(/[^A-Za-z0-9._-]/g, "_").replace(/\.{2,}/g, "_") || "unknown").slice(0, 100);
	const digest = createHash("sha256").update(realpathish(cwd)).digest("hex").slice(0, 8);
	const lane = parseLane(`@check-${name}-${digest}`);
	return lane?.kind === "check" ? lane.id : undefined;
}
