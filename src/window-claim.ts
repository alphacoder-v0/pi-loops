import type { InputSource } from "@earendil-works/pi-coding-agent";
import { type Gone, stripImageNotes } from "./engine.ts";
import type { RowMark } from "./mark.ts";
import type { RowCap } from "./window-executor.ts";

export type Phase =
	| { is: "pending"; since: number }
	| { is: "opening" }
	| { is: "queued" }
	| { is: "writing"; claim: PersonClaim }
	| { is: "written" }
	| { is: "refused" };

export interface PersonSlot {
	whose: "person";
	mark: RowMark;
	text: string;
	phase: Phase;
	stop?: true;
	echoed: boolean;
	left?: true;
}

export interface TurnSlot {
	whose: "turn";
	mark: RowMark;
	at: "unstarted" | "held" | "started";
	cap: RowCap;
	handed: string;
	answer?: true;
	person?: true;
	stop?: true;
	left?: true;
}

export interface AppendSlot {
	whose: "append";
	mark: RowMark;
	stop?: true;
}

export interface OtherSlot {
	whose: "other";
	from: "person" | "extension";
	text: string;
	behind?: "followUp" | "steer";
}

export type Slot = PersonSlot | TurnSlot | AppendSlot | OtherSlot;

declare const byTheRule: unique symbol;

export interface PersonClaim {
	readonly by: "person";
	readonly slot: PersonSlot;
	readonly [byTheRule]: true;
}

export type Claim = PersonClaim | { by: "other"; slot: OtherSlot } | { by: "nobody" };

export type AnswerTurnEnd = "ran" | "waits" | "unwritten";

export function answerTurnEnd(started: boolean, held: boolean): AnswerTurnEnd {
	if (started) return "ran";
	return held ? "waits" : "unwritten";
}

export interface Settled {
	slots: Slot[];
	gone: ReadonlyMap<string, Gone>;
}

export function claimOf(text: string, slots: readonly Slot[]): Claim {
	const msg = stripImageNotes(text);
	const candidates = slots.filter((slot): slot is PersonSlot | OtherSlot => slot.whose === "other" || (slot.whose === "person" && (slot.phase.is === "pending" || slot.phase.is === "opening" || slot.phase.is === "queued" || slot.phase.is === "refused")));
	const claim = (slot: PersonSlot | OtherSlot): Claim => (slot.whose === "other" ? { by: "other", slot } : ({ by: "person", slot } as PersonClaim));
	const exact = candidates.filter((slot) => slot.text === msg);
	const same = exact.find((slot) => slot.whose === "other") ?? exact[0];
	if (same) return claim(same);
	let longest: PersonSlot | OtherSlot | undefined;
	for (const slot of candidates) {
		if (slot.text === "" || !msg.startsWith(slot.text)) continue;
		if (!longest || slot.text.length > longest.text.length || (slot.text.length === longest.text.length && slot.whose === "other" && longest.whose !== "other")) longest = slot;
	}
	return longest ? claim(longest) : { by: "nobody" };
}

export function personInput(source: InputSource, handed: Slot | undefined): boolean {
	if (source !== "extension") return true;
	return handed?.whose === "person" || (handed?.whose === "turn" && handed.person === true);
}

export function settleSlots(slots: readonly Slot[], how: { aborted: boolean; terminal: boolean }, landed: (mark: RowMark) => boolean): Settled {
	const kept: Slot[] = [];
	const goneOf = new Map<string, Gone>();
	const keeps = how.aborted && !how.terminal;
	for (const slot of slots) {
		if (slot.whose === "other") {
			if (keeps) kept.push(slot);
			continue;
		}
		const gone = slot.whose !== "append" && slot.left ? new Map<string, Gone>() : goneOf;
		const unwritten = slot.stop ? "stopped" : how.aborted ? "dropped" : "lost";
		if (slot.whose === "turn") {
			if ((slot.at === "started" || (!slot.left && !slot.answer)) && landed(slot.mark)) continue;
			if (slot.at === "unstarted" || (slot.at === "held" && keeps)) kept.push(slot);
			else gone.set(slot.mark.id, slot.at === "started" && !slot.stop ? "lost" : unwritten);
			continue;
		}
		if (landed(slot.mark)) continue;
		if (slot.whose === "append") {
			if (keeps) kept.push(slot);
			else gone.set(slot.mark.id, unwritten);
			continue;
		}
		const phase = slot.phase.is === "writing" ? "queued" : slot.phase.is;
		if (phase === "refused" && !keeps) continue;
		if (phase === "pending" || phase === "refused") {
			kept.push(slot);
			continue;
		}
		if (phase === "written") {
			gone.set(slot.mark.id, slot.stop ? "stopped" : "lost");
			continue;
		}
		if (keeps) {
			kept.push(slot.phase.is === "writing" ? { ...slot, phase: { is: "queued" } } : slot);
			continue;
		}
		gone.set(slot.mark.id, unwritten);
	}
	return { slots: kept, gone: goneOf };
}
