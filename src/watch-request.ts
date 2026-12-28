import { createHash } from "node:crypto";
import { errorText } from "./error-text.ts";
import { gateCommandWhy, type CommandGate } from "./gate.ts";
import { computeNext, formatSchedule, parseSchedule, type Schedule } from "./schedule.ts";
import { MAX_PROMPT_BYTES } from "./store.ts";
import { cleanCondition, looksLikeFixedScheduleRequest, parseTriggerRule } from "./triggers.ts";

interface JobRequest {
	schedule: string;
	action: string;
	name?: string;
	stateful?: boolean;
	verify?: boolean;
	catch_up?: boolean;
}

interface RuleRequest {
	condition: string;
	action: string;
	fire_once?: boolean;
}

function checkFields(data: Record<string, unknown>, keys: string[]) {
	for (const key of Object.keys(data)) {
		if (!keys.includes(key)) throw new Error(`unknown watch field: ${key}`);
		const value = data[key];
		if (["stateful", "verify", "catch_up", "fire_once"].includes(key)) {
			if (typeof value !== "boolean") throw new Error(`${key} must be true or false`);
		} else if (typeof value !== "string" || !value.trim()) throw new Error(`${key} needs text`);
	}
}

function requestObject(raw: string, usage?: string): Record<string, unknown> {
	if (Buffer.byteLength(raw) > MAX_PROMPT_BYTES) throw new Error(`watch exceeds ${MAX_PROMPT_BYTES} bytes`);
	const data = JSON.parse(raw);
	if (!data || typeof data !== "object" || Array.isArray(data) || !Object.hasOwn(data, "action")) {
		throw new Error(usage ?? "give an action and either schedule or condition");
	}
	return data;
}

export function checkWatchName(name: string): void {
	if (!/^[\p{L}\p{N}._-]{1,40}$/u.test(name)) throw new Error("name must be 1-40 chars of letters, digits, . _ -");
}

/** A cron expression can parse and still never match. A past one-shot is due immediately. */
export function checkWatchSchedule(schedule: Schedule): void {
	const now = Date.now();
	if (schedule.kind === "cron" && computeNext({ schedule, createdAt: now }, now) === undefined) {
		throw new Error(`${formatSchedule(schedule)} has no next run`);
	}
}

export function watchRequest(raw: string, loopsDir: string, ruleErrors?: { usage: string; fixed: string }) {
	const data = requestObject(raw, ruleErrors?.usage);
	const schedule = Object.hasOwn(data, "schedule");
	const fields = schedule ? ["schedule", "stateful", "verify", "catch_up", "name"] : ["condition", "fire_once"];
	checkFields(data, ["action", "gate", ...fields]);
	const gate = data.gate === undefined ? undefined : requestedGate(String(data.gate), loopsDir);
	if (typeof gate === "string") throw new Error(gate);
	if (schedule) {
		const job = data as unknown as JobRequest;
		if (job.name) checkWatchName(job.name);
		const timing = parseSchedule(job.schedule);
		checkWatchSchedule(timing);
		return { kind: "schedule" as const, gate, job, schedule: timing };
	}
	const rule = data as unknown as RuleRequest;
	const parsed = triggerConditionAction(rule, ruleErrors?.fixed);
	if ("error" in parsed) throw new Error(parsed.error);
	return { kind: "rule" as const, gate, ...parsed, fireOnce: rule.fire_once ?? true };
}

/** A successful shell run alone has no session authority. Bind its receipt to the exact argument. */
export function draftReceipt(verb: "propose" | "wake", args: string[]): string {
	const raw = verb === "wake" ? JSON.stringify(args) : args[0];
	const digest = createHash("sha256").update(raw).digest("hex");
	if (verb === "wake") return JSON.stringify({ set: false, draft: digest, needs: "a running loop" });
	return JSON.stringify({ proposed: false, draft: digest, needs: "a saved interactive conversation" });
}

export interface WatchResult {
	toolName: string;
	parentToolCallId?: string;
	input: Record<string, unknown>;
	isError: boolean;
	content: readonly { type: string; text?: string }[];
}

/** Take the request only from a direct, literal Bash call. Tool output can never supply any of its fields. */
export function draftArguments(event: WatchResult, verb: "propose" | "wake"): string[] | undefined {
	if (event.toolName !== "bash" || event.isError || event.parentToolCallId !== undefined) return undefined;
	const command = event.input.command;
	if (typeof command !== "string") return undefined;
	const match = /^pi-loops automation (\w+)((?: '[^'\r\n]+')+)$/.exec(command);
	if (!match || match[1] !== verb || event.content.length !== 1) return undefined;
	const args = match[2].slice(2, -1).split("' '");
	const [part] = event.content;
	if (part.type === "text" && part.text?.trim() === draftReceipt(verb, args)) return args;
}

/** The trigger's condition and action: as given, or parsed out of the spec. `error` is the refusal,
 * and the condition alone is where a schedule request lives — an action that names a routine
 * ("post the daily report") is never one. */
export function triggerConditionAction(
	params: { condition?: string; action?: string; spec?: string },
	fixedMessage = "for a fixed time give schedule instead of condition",
): { condition: string; action: string; fromSpec: boolean } | { error: string } {
	const fixed = { error: fixedMessage };
	const condition = cleanCondition(params.condition ?? "");
	const action = params.action?.trim() ?? "";
	const fromSpec = !condition || !action;
	if (!fromSpec) {
		if (looksLikeFixedScheduleRequest(params.condition ?? "")) return fixed;
		return { condition, action, fromSpec };
	}
	if (!params.spec) return { error: "missing required args: provide condition and action" };
	// Check an unsplittable schedule before the parser reports a missing condition.
	if (looksLikeFixedScheduleRequest(params.spec)) return fixed;
	try {
		return { ...parseTriggerRule(params.spec), fromSpec };
	} catch (err: any) {
		return { error: errorText(err) };
	}
}

/** Check the command against this loops directory before showing the card. */
export function requestedGate(command: string, loopsDir: string): CommandGate | string {
	const why = gateCommandWhy(command, { loopsDir });
	return why ?? { kind: "command", command };
}
