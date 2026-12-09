import type { LaneId } from "./lane.ts";
import type { Row } from "./requests.ts";
import type { RowCap } from "./window-executor.ts";

declare const made: unique symbol;

export interface RowMark {
	readonly lane: LaneId;
	readonly id: string;
	readonly at: string;
	readonly [made]: true;
}

export type MarkRead = { lane: string; id: string; at: string; aborted?: true };

export function markFor(row: Pick<Row, "lane" | "id" | "created_at">): RowMark {
	return { lane: row.lane, id: row.id, at: row.created_at } as RowMark;
}

export function marksRow(mark: MarkRead, lane: string, row: Pick<Row, "id" | "created_at">): boolean {
	return mark.lane === lane && mark.id === row.id && (mark.aborted !== true || mark.at === row.created_at);
}

export function withMark<M extends { role: string }>(message: M, mark: RowMark, aborted = false): M & { piLoopsRow: MarkRead } {
	return { ...message, piLoopsRow: { lane: mark.lane, id: mark.id, at: mark.at, ...(aborted ? { aborted: true as const } : {}) } };
}

export function markDetails(mark: RowMark): { piLoopsRow: MarkRead } {
	return { piLoopsRow: { lane: mark.lane, id: mark.id, at: mark.at } };
}

export function markOn(entry: unknown): MarkRead | undefined {
	try {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
		const value = entry as Record<string, unknown>;
		let field: unknown;
		if (value.type === "message" && value.message && typeof value.message === "object" && !Array.isArray(value.message) && (value.message as Record<string, unknown>).role === "user") {
			field = (value.message as Record<string, unknown>).piLoopsRow;
		} else if (value.type === "custom_message" && value.details && typeof value.details === "object" && !Array.isArray(value.details)) {
			field = (value.details as Record<string, unknown>).piLoopsRow;
		} else {
			return undefined;
		}
		if (!field || typeof field !== "object" || Array.isArray(field)) return undefined;
		const mark = field as Record<string, unknown>;
		if (typeof mark.lane !== "string" || typeof mark.id !== "string" || typeof mark.at !== "string") return undefined;
		return { lane: mark.lane, id: mark.id, at: mark.at, ...(mark.aborted === true ? { aborted: true as const } : {}) };
	} catch {
		return undefined;
	}
}

export const TURN_TYPE = "pi-loops:turn";

export interface TurnDetails {
	piLoopsRow: MarkRead;
	cap: RowCap;
}

export function turnOn(message: unknown): { mark: MarkRead | undefined } | undefined {
	if (!message || typeof message !== "object") return undefined;
	const value = message as { role?: unknown; customType?: unknown; details?: unknown };
	if (value.role !== "custom" || value.customType !== TURN_TYPE) return undefined;
	return { mark: markOn({ type: "custom_message", details: value.details }) };
}
