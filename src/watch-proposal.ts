/** The window owns the proposal. A slash command, a Bash result and the older tools share its writes. */
import * as path from "node:path";
import { errorText } from "./error-text.ts";
import type { CommandGate } from "./gate.ts";
import type { SessionSnapshot } from "./job-owner.ts";
import { withinProject } from "./paths.ts";
import { formatSchedule, stamp } from "./schedule.ts";
import { MAX_PROMPT_BYTES, type LoopJob } from "./store.ts";
import type { CreateJobInput, ToolHost, ToolScope } from "./tools.ts";
import { auditRule } from "./triggers.ts";
import { WATCH_ASK_HEAD } from "./watch-plan.ts";
import {
	checkWatchName, checkWatchSchedule, draftArguments, watchRequest, type WatchResult,
} from "./watch-request.ts";

type WindowHost = Pick<ToolHost, "stores" | "rules" | "session" | "createJob" | "cronControlAudit" |
	"refreshBadge" | "scheduledTurn">;

export function deny(text: string) {
	return {
		content: [{ type: "text" as const, text }],
		isError: true, details: { id: undefined as string | undefined },
	};
}

/**
 * A job's directory is always explicit: with no project of our own, `path.resolve` would silently
 * mean $HOME. A relative `cwd` is resolved against the session's project when there is one; with no
 * session project there is nothing to resolve against, so it has to be absolute — the headless
 * host's process cwd *is* $HOME, and resolving a sub-agent's `cwd: "code/piz"` against it pinned
 * the job to a real, unrelated project without saying so.
 */
function resolveJobCwd(sessionCwd: string, cwd: string | undefined): string {
	if (!sessionCwd && !cwd) throw new Error("no project directory for this job: pass cwd");
	if (!sessionCwd && !path.isAbsolute(cwd!)) {
		throw new Error(`this job needs an absolute directory: there is no project to resolve "${cwd}" against`);
	}
	return cwd ? path.resolve(sessionCwd || process.cwd(), cwd) : path.resolve(sessionCwd);
}

/**
 * The rule for a job's name, in one place because both `/cron add` and `/cron set --name` have to
 * apply it. A name is how a job is referred to (`/cron run ci`), so two jobs sharing one make every
 * reference ambiguous, and the resolution silently picks whichever the lookup reaches first.
 * `existing` excludes the job being renamed, so keeping a job's own name is not a collision.
 */
export function checkJobName(name: string | undefined, existing: LoopJob[]): void {
	if (!name) return;
	checkWatchName(name);
	if (existing.some((j) => j.name === name)) throw new Error(`a cron job named "${name}" already exists`);
}

/**
 * Everything a job is refused for, with nothing written: the checks `createLoopJob` runs before it
 * builds the job, in one place so a person is never asked about a job their yes cannot make.
 * Returns the directory the job would run in.
 */
export function checkJobInput(input: Pick<CreateJobInput, "schedule" | "prompt" | "stateful" | "name" | "cwd">,
	existing: LoopJob[], session: Pick<SessionSnapshot, "sessionId" | "cwd">): string {
	if (!input.prompt.trim()) throw new Error("cron action cannot be empty");
	if (Buffer.byteLength(input.prompt, "utf8") > MAX_PROMPT_BYTES) {
		throw new Error(`cron action exceeds ${MAX_PROMPT_BYTES} bytes`);
	}
	checkWatchSchedule(input.schedule);
	checkJobName(input.name, existing);
	if (!input.stateful && !session.sessionId) {
		throw new Error("a non-stateful cron job needs a persistent chat session to inject into " +
			"(not --no-session, not a background process); use stateful=true");
	}
	return resolveJobCwd(session.cwd, input.cwd);
}

/** The proposal and receipt need the same saved conversation. */
const NO_CONVERSATION = "a watch is proposed in a saved conversation, and this one is not " +
	"saved (--no-session): /cron add or /new-trigger in a saved one sets it up";

/** The window sends a separate receipt after the person answers. */
function proposedText(what: string): string {
	return `proposed ${what}: the person sees a card ("${WATCH_ASK_HEAD}"). Nothing runs until they say yes. ` +
		"Do not wait for the answer, do not do the action now, and do not call this tool again for it. " +
		"A message here tells you what they chose.";
}

/** P1 (design 2.5): a proposal, which nothing runs until the person says yes. A schedule's Result
 * starts at the inbox (a loop) unless the model said plainly that it belongs in this chat. Checked
 * now as a create would be, so the person is never asked about a job their yes cannot make. */
export async function proposeCronJob(host: WindowHost, scope: ToolScope,
	params: { action: string; stateful?: boolean; verify?: boolean; name?: string; cwd?: string; catch_up?: boolean },
	schedule: LoopJob["schedule"], gate?: CommandGate) {
	const s = host.session();
	if (!s.sessionId) return deny(NO_CONVERSATION);
	// A gate is a loop's: a gated watch starts at the inbox, and its card offers no plain job.
	const where = params.stateful === false && !params.verify && !gate ? "chat" : "inbox";
	const draft = {
		schedule, prompt: params.action, verify: params.verify ?? false, name: params.name,
		catchUp: params.catch_up, ...(gate ? { gate } : {}),
	};
	let cwd: string;
	try {
		cwd = checkJobInput({ ...draft, stateful: where === "inbox", cwd: params.cwd }, host.stores.jobs.load(), s);
	} catch (err: any) {
		return deny(errorText(err));
	}
	// The question is the consent, and it does not show a directory: a job it sets up runs in
	// this project, so a `cwd` elsewhere (a prompt-injected one, say) is refused here.
	if (!withinProject(s.cwd, cwd)) {
		return deny(`a watch you are asked about runs in this project (${s.cwd}): cwd ${cwd} is outside it; ` +
			"/cron add --cwd sets one up elsewhere");
	}
	// The person may change the destination to a background loop.
	const job = await host.createJob({
		...draft, cwd, stateful: where === "inbox", model: s.model, thinking: s.thinking,
		proposed: { at: stamp(), session: s.sessionId },
	}, scope);
	const auditEntryId = host.cronControlAudit("add", scope.actor, undefined, job);
	host.refreshBadge();
	return {
		content: [{ type: "text" as const, text: proposedText(`cron job ${job.id}${job.name ? ` "${job.name}"` : ""}`) }],
		details: {
			id: job.id, name: job.name, schedule: formatSchedule(job.schedule), action: job.prompt,
			enabled: false, proposed: true, stateful: job.stateful, verify: job.verify ?? false,
			audit_entry_id: auditEntryId,
		},
	};
}

export async function proposeCondition(host: WindowHost, actor: ToolScope["actor"] | "slash",
	condition: string, action: string, fireOnce: boolean, promoteToChat: boolean, gate?: CommandGate) {
	const s = host.session();
	if (!s.sessionId) return deny(NO_CONVERSATION);
	const rule = await host.rules.add({
		condition, action, cwd: s.cwd, sessionId: s.sessionId, model: s.model, thinking: s.thinking, fireOnce,
		promoteToChat, proposed: { at: stamp(), session: s.sessionId }, ...(gate ? { gate } : {}),
	});
	auditRule(host.rules, "add", actor, rule);
	host.refreshBadge();
	return {
		content: [{ type: "text" as const, text: proposedText(`dynamic trigger ${rule.id}`) }],
		details: {
			id: rule.id, condition: rule.condition, action: rule.action, enabled: rule.enabled,
			proposed: true, fire_once: rule.fireOnce, fired_at: rule.firedAt, promote_to_chat: rule.promoteToChat,
		},
	};
}

function unavailable(host: WindowHost, hop: number, hasUI: boolean) {
	return hop !== 0 || !hasUI || host.scheduledTurn?.();
}

/** An explicit condition never falls back to a model turn, including on failure. */
export async function offerRuleJson(host: WindowHost, hop: number, savedWindow: boolean, raw: string) {
	if (unavailable(host, hop, savedWindow)) throw new Error("use a saved interactive conversation");
	const fixed = "use /cron add for a fixed time";
	const request = watchRequest(raw, host.stores.dir, { usage: "give a condition and action", fixed });
	if (request.kind !== "rule") throw new Error(fixed);
	const result = await proposeCondition(host, "slash", request.condition, request.action, request.fireOnce,
		true, request.gate);
	if (!result.details.id) throw new Error(result.content[0].text);
	return result.details.id;
}

/** Only the live window can supply the owner, tool cap, confirmation card and audit. */
export async function offerWatch(host: WindowHost, hop: number, hasUI: boolean, event: WatchResult) {
	if (unavailable(host, hop, hasUI)) return undefined;
	const args = draftArguments(event, "propose");
	if (args?.length !== 1) return undefined;
	const [raw] = args;
	try {
		const scope = { hop, actor: "tool" as const };
		const request = watchRequest(raw, host.stores.dir);
		if (request.kind === "schedule") {
			return await proposeCronJob(host, scope, request.job, request.schedule, request.gate);
		}
		return await proposeCondition(host, scope.actor, request.condition, request.action,
			request.fireOnce, true, request.gate);
	} catch (err) {
		return deny(errorText(err));
	}
}
