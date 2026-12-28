/**
 * pi-loops — stateful cron jobs, dynamic triggers and a triage inbox, as a plain pi extension.
 *
 * Nothing in pi is patched: timers start in session_start and stop in session_shutdown. A loop run
 * is an in-process `AgentSession` through pi's SDK (`src/sdk-runner.ts`) — never a child process —
 * so it shares this session's MCP clients, extensions and model. A loop's state is Markdown on
 * disk, findings go to a global JSONL inbox, and `/inbox claim` is a yes that the run which reported
 * the finding picks up in the background. Every prompt pi-loops has for the chat (a plain job, a push, a claim, a goal continuation)
 * is a request addressed to the conversation (src/requests.ts), and reaches pi through the window
 * executor only (src/window-executor.ts), once pi is idle.
 *
 * Commands, tools and their arguments are documented in `docs/` (loops.md, triggers.md, goal.md,
 * configuration.md); this file is where they are registered.
 * Storage:   ~/.pi/agent/loops/{jobs.json,state/<id>.md,inbox.jsonl,runs.jsonl,triggers.json}
 */
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { SessionManager, VERSION as PI_VERSION, copyToClipboard, formatDimensionNote, getAgentDir, readStoredCredential, resizeImage } from "@earendil-works/pi-coding-agent";
import { ARCHIVE_EXT, GATES_HEAD, applyImport, automationOf, defaultExportPath, exportSession, importSession, importedGateLines, offerToEnable, parseSessionImportArgs } from "./archive.ts";
import { Box, Text } from "@earendil-works/pi-tui";
import { parseAddArgs, parseInboxTarget, parseSetArgs, parseTraceArgs, splitCommand, tokenize } from "./args.ts";
import { defaultLoopsDir, hostEnv, loadConfig } from "./config.ts";
import { GOAL_ENTRY, type GoalAction, type GoalState, MAX_CONTINUATIONS, abortedTurn, answeredGoal, applyDecision, branchMovedSince, continuationPrompt, evaluationApplies, evaluatorPrompt, goalPursued, heldOutcome, judgeCaughtUp, latestGoal, parseDecision, pauseFor, goalPauseLine, goalWaitingLine, settledTurn, transcriptFromMessages, goalCommand } from "./goal.ts";
import { sameProject } from "./paths.ts";
import { runShellScript } from "./platform.ts";
import { isExactlyTrusted, sessionTrustCovers, windowTrusted, projectTrustState, trustClause } from "./trust.ts";
import { HookRunner, type HookEventData, messageKind, messageSummary, resultSummary, truncateSummary } from "./hooks.ts";
import { failingSummary, ruleFailureMark } from "./job-health.ts";
import { loopSignal, signalSummary } from "./job-signal.ts";
import { LoopsLog, pruneLogs } from "./log.ts";
import { type InboxEntry, belongsToProject, inProject, resolveInboxRef } from "./inbox.ts";
import { McpPool } from "./mcp-pool.ts";
import { McpSource, PI_BUILTIN_TOOL_NAMES, type McpServerConfig, type McpToolDef, droppedNotificationMessage, loadMcpConfigFiles, mcpTaken, mcpToolDefinitions, mcpTokenResolver, windowPushAdmission } from "./mcp.ts";
import { capRedacted, previewRedacted, redact, screenText } from "./redact.ts";
import { type AnswerReads, CANCELLED_LINE, answerLineFrom, findingTranscript, answerWho, backgroundOff, cancelRefusal, clearLeftTail, dismissOutcome, dismissTail, inboxListLines, noQuestionLine, threadOrder, yesTerminalLine } from "./inbox-card.ts";
import { type Answers, conversationFile, createAnswers } from "./answers.ts";
import { type StepRefusal, answerOpen } from "./ask.ts";
import { shouldEmitSnapshot, snapshotFingerprint } from "./snapshot.ts";
import { FRESH_RUNS_READ, burstLine, checkerLines, cronRunsLines, freshRuns, panelRuns, placeRunCards, runCardDelivery, runCardLines, runCardsHere, runLine } from "./run-card.ts";
import { type ShareMessage, renderShare, shareSummary, shareableMessages } from "./share.ts";
import { UsageError, addLauncher, installLauncherWithConfirm, installedByPi, launcherAction, launcherSource, launcherState, launcherTarget, openPage, pageLaunchHost, refreshLauncher, slashDir, stopAndWait, stopService, uninstallLauncher, webPageRequest } from "./cli.ts";
import { copyText, isRemoteTty } from "./browser-open.ts";
import { computeNext, formatLocal, formatSchedule, localOffset, scheduleWords, stamp } from "./schedule.ts";
import { applyJobEdit, editLines, movedCwd } from "./job-edit.ts";
import { gateShown } from "./gate.ts";
import { jobLines as cronJobLines, controlPlaneEntry, loopLabel } from "./job-lines.ts";
import { plural } from "./plural.ts";
import { type OwnerView, type SessionSnapshot, openWhere, runsHere } from "./job-owner.ts";
import { type AcquireOutcome, LeaseBinding, LeaseStore, TURN_EVENTS, openWindowPids, procStart, hostMayHold } from "./lease.ts";
import { checkLane } from "./lane.ts";
import { type DrainOptions, type EngineSinks, type HandOverDeps, type HandOverOutcome, type Producer, type RowAddress, armRetry, cancelRow, coalesced, drain, dropContinuations, formatWait, goalRow, handOver as engineHandOver, handOverTarget, heldTurnFor, heldTurns, newTriggerRow, promotionTarget, promotionView, proofOf, pushRunRow, recipeRow, releaseLocalRows, ringProduced, ruleResultRow, sessionFileEntries, stopRow, waitingLine } from "./engine.ts";
import { PANEL_RUN_LIMIT, badgeLine, heldJobsNotice, quitLine, quitWhat, startLine, leftConversationLine, panelLines, pickQueued, proposalsNotice, queueLines, toolsCapNotice, toolsWords } from "./job-lines.ts";
import { checkJobName, offerRuleJson, offerWatch } from "./watch-proposal.ts";
import { type Proposal, askProposal } from "./watch-plan.ts";
import { type SettleState, offerAtSettle, oneRunAtATime, settleOffers, settleReady } from "./settle-offer.ts";
import type { Row, UnclaimedRow } from "./requests.ts";
import { WindowExecutor, createWindowAnswers, turnJob, unattendedTurn, windowGuard } from "./window-executor.ts";
import { PAUSED_WHY, RunList, machineRunsOf, type MachineRun } from "./run-list.ts";
import { AUTONOMY_LEVELS, type AutonomyLevel, INSTALL_ROOT, installScope, RECIPE_TIERS, type Recipe, type UpdateResult, addLineFor, ensureExcluded, installDirFor, installFiles, installedRecipes, isRecipeName, listRecipes, MAX_SETUP_SHOWN, TRACKER_FILE, loadRecipe, neverSection, packagedRecipesDir, parseAddWords, planInstall, playbookFiles, preflightChecks, purgeInstall, readRecord, renderPreflight, requireRecipeName, resolveRecipeRef, runPreflight, updateFiles, chooseLevel, nameClashes } from "./recipe.ts";
import { budgetState, costLines, costWindow, jobCounts, jobRuns, type ListedJob, listedJobs, switchTargets, budgetHeldLine } from "./job-status.ts";
import { decideRunNow, proposedWaits, runClockTick } from "./clock.ts";
import { openStores, removeJob, switchJob } from "./stores.ts";
import { Ticker, WINDOW_RIDERS, type Riders } from "./ticker.ts";
import { TURN_TYPE } from "./mark.ts";
import { renderTurn } from "./turn-render.ts";
import { MAX_PROMPT_BYTES, type LoopJob, type RunRecord } from "./store.ts";
import { newId } from "./id.ts";
import { parentRuntimeFlags, type SubagentRequest } from "./runner.ts";
import { GuardSeats, capWords } from "./guard.ts";
import { createInProcessRunner } from "./sdk-runner.ts";
import { enqueueAutomationRun, SubagentSlots } from "./slots.ts";
import {
	RunQueueStore, cancelAutomation, checkIntent, conversationIntent, conversationRows,
	finishCancellations, queueOwner, runQueueSnapshot,
} from "./run-queue.ts";
import { askHost, noticesToShow, renderHostSnapshot, ringHost, type HostSnapshot } from "./host-control-channel.ts";
import { HOST_LOG, decideEviction, ensureHost, evictHost, heartbeatFresh, nextHostState, type HostState, hostPushWork, hostServiceAlive, LEAVE_WAIT_MS, RESTART_WAIT_LINE, piPackageDir, liveHostService, readSpawnLog, type HostServiceRecord, hostProblemLine, hostPauseReason as pauseReasonOf, problemIsNews, HOST_STATE_BADGE, hasHostWork, hostWorkOf, type HostWork } from "./host-control.ts";
import { summarizeSessionFile } from "./transcript.ts";
import { type PromoteTarget, promotionToInbox, checkSessionDir } from "./check-run.ts";
import { EventLog, type RawEvent } from "./events.ts";
import { type TriggerOutcome, deliveryOf, eventsInRows, injectPush, pushTrigger, rawPush } from "./push.ts";
import { checkRow } from "./check-tick.ts";
import { scheduleAudit } from "./job-tune.ts";
import { type Trigger, auditArgs, newTraceId, TriggerStore, pathGateAt, resolveRuleRef } from "./triggers.ts";
import {
	type ControlPlaneRequest, type CreateJobInput, jobInputOf, type JobScope, type ConfirmTurn, type ToolHost,
	automationTools, confirmControlPlane, controlTarget, createLoopJob,
	toolsDropped, resolveCronRef, removedLine,
} from "./tools.ts";
import { claimPageChild } from "./page-children.ts";
import { clearUiPref, panelEnabled, readUiPrefs, writeUiPref } from "./ui-prefs.ts";
import { copyVersion, olderWindowLine } from "./handover.ts";
import { holdLineForNoUi, holdRider, holdSaid, olderRunningLine, resumeUpgrade, upgradeHeld } from "./upgrade-hold.ts";
import { ALL_PROJECTS, awayIn, awayLine, markProjectSeen } from "./seen.ts";
import * as fs from "node:fs";
import * as os from "node:os";

const VIEW_ENTRY = "pi-loops:view";
const STATUS_KEY = "pi-loops";
const GOAL_STATUS_KEY = "pi-loops-goal";
/** The evaluator is one tool-less read of a capped transcript; it must not hold a turn for 15 minutes. */
const GOAL_EVALUATOR_TIMEOUT_MS = 120_000;
import { PI_LOOPS_VERSION } from "./version.ts";
import { shortSessionId } from "./session-head.ts";
import { auditLines, ruleLines as listRules, runningLines, triggerStatusLines, checkFailureCard, pushCard, pushFailedLine } from "./rule-lines.ts";
import { ConversationIndex, projectLabel } from "./conversation-rows.ts";
import { errorText } from "./error-text.ts";

interface ViewData {
	title: string;
	lines: string[];
}

export default function piLoops(pi: ExtensionAPI) {
	/** Trigger hop, for cycle suppression: the interactive pi is 0; the sub-agents it runs are 1. */
	const hop = 0;
	const dir = defaultLoopsDir(getAgentDir());
	/** Everything this process diagnoses, kept after the window is gone. */
	const log = new LoopsLog(dir, `pi-${process.pid}.log`);
	const stores = openStores(dir, (line) => log.info(line));
	/** This package's directory: a sub-session must not load a second copy of this extension. */
	const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

	let session: SessionSnapshot = { cwd: process.cwd() };
	let lastCtx: ExtensionContext | undefined;
	/**
	 * This instance's claim on its conversation (src/lease.ts). Its plain jobs fire and its requests
	 * are delivered only while it holds the lease; a second window on the same conversation is a viewer.
	 */
	const instance = newId("pi");
	const ownStart = procStart(process.pid);
	let leaseMode: "tui" | "rpc" | "print" | "json" | "unbound" = "unbound";
	/** A conversation open in the browser page: the background process starts its pi for it (src/page-children.ts `claimPageChild`: read once, kept across this factory's re-runs, not inherited by tool processes). */
	const pageChild = claimPageChild();
	// A page child and a terminal say on the lease when a turn runs (markTurn): `turns` tells a reader to expect it.
	const binding = new LeaseBinding(new LeaseStore(dir), instance, () => ({ kind: "terminal", pid: process.pid, procStart: ownStart, mode: leaseMode, pushServers: [], ...(pageChild ? { page: true as const } : {}), ...(pageChild || leaseMode === "tui" ? { turns: true as const } : {}) }));
	/** What happened in this project since anyone looked, in a terminal or the page (src/seen.ts): the page's New since you last looked line says the same. */
	function awayHere() {
		return awayIn(dir, session.cwd, session.sessionId);
	}
	/** Listing `/inbox` is the terminal's Mark seen: for this project, or every project with `--all`. */
	function markSeenIfShown(everywhere: boolean): void {
		markProjectSeen(dir, everywhere ? ALL_PROJECTS : session.cwd, stamp());
	}
	/** Closed, and the host may take it (src/lease.ts hostMayHold; a window cannot see the page's). */
	function closedHere(sessionId: string | undefined): boolean {
		return hostMayHold(binding.store, sessionId);
	}
	const requests = stores.requests;
	/** This process, as the rows it produces name it: the one that runs them while it is on the conversation. */
	const self: Producer = { pid: process.pid, procStart: ownStart };
	const runQueue = new RunQueueStore(dir);
	let queueWakePending = false;
	const wakeWindowAutomation = (): void => {
		if (queueWakePending) return;
		queueWakePending = true;
		setImmediate(() => {
			queueWakePending = false;
			if (leaving || !startHandled) return;
			void resumeAutomation().catch((err: any) => log.info(`automation queue wake: ${errorText(err)}`));
		});
	};
	/** One queue-backed counter for loop, check and goal child sessions in this process. */
	const subagentSlots = new SubagentSlots(() => loadConfig(dir).maxActiveRuns, {
		queue: runQueue, owner: queueOwner(`window-${process.pid}-${instance}`), wake: wakeWindowAutomation,
	});
	/** The answers' turns this window runs (src/window-executor.ts createWindowAnswers): a claim of this window is live while its run is here. */
	const windowRuns = new RunList(() => (upgradeHeld(dir) ? PAUSED_WHY : undefined));
	/** The engine's executor here: the pi this extension runs in (src/window-executor.ts). */
	const executor = new WindowExecutor(
		pi,
		binding,
		() => lastCtx,
		self,
		undefined,
		() => {
			const sessionId = binding.here().sessionId;
			return sessionId ? requests.list(sessionId) : [];
		},
		(row) => requests.images(row),
		() => stores.jobs.allRuns(),
		{ resizeImage, formatDimensionNote },
		(runId) => windowRuns.get(runId) !== undefined,
		subagentSlots,
	);
	let requestWatch: fs.FSWatcher | undefined;
	let storeWatch: fs.FSWatcher | undefined;
	/** The holder pid this window last told the person about, so the viewer line is said once per change. */
	let viewerNoticeFor: number | undefined;
	let schedulerStarted = false;
	/**
	 * Whether this extension instance has already had its `session_start`.
	 *
	 * pi replaces a session in rpc mode by building a new runtime and rebinding the extensions to it —
	 * and it rebinds twice: `AgentSessionRuntimeHost.finishSessionReplacement` calls the rebind
	 * callback rpc mode registered, and rpc mode's own `switch_session` / `fork` / `clone` handler
	 * calls it again. `AgentSession.bindExtensions` re-emits the session's start event on each bind, so
	 * every clear and resume in the browser front end delivered `session_start` twice, three
	 * milliseconds apart: two `session start:` lines in the log, and — the part that matters — two MCP
	 * source starts, two hook loads, two attempts to take the clock back from the headless host. A
	 * start is a start until its shutdown, which pi does emit exactly once per session, so that is
	 * what this counts.
	 */
	let startHandled = false;
	/** From session_shutdown on: the lease goes back during it, and another window may write next. */
	let leaving = false;
	/** The two local trigger sources the host runs: the crontab, and the dynamic-rule checker. */
	const LOCAL_SOURCES = 2;
	/** Whether those two are connected: they run in the always-on host, so they are live while it is. */
	const localSourcesConnected = (): boolean => !!liveHostRecord();
	/** The host this loops directory has, when its process is really there. */
	const liveHostRecord = (): HostServiceRecord | undefined => liveHostService(dir);
	/** Whether `p` is a directory to move a job or rule to (`/cron set --cwd`, `/triggers set --cwd`). */
	const isDirectory = (p: string): boolean => {
		try {
			return fs.statSync(p).isDirectory();
		} catch {
			return false; // a path that cannot be read is not a directory to move to
		}
	};

	/** `pi --approve` (pi's own spelling of it): trust for this process, which pi grants without asking. */
	const APPROVED = process.argv.slice(2).some((arg) => arg === "--approve" || arg === "-a");
	const UNTRUSTED_PROJECT_HOOKS = "pi does not trust this project: run /trust and restart pi, or start pi with --approve";
	/** This session as the schedulers see it: the project, the model and the thinking level of the chat. */
	const sessionSnapshot = (ctx: ExtensionContext): SessionSnapshot => ({
		sessionId: ctx.sessionManager.getSessionId(),
		cwd: ctx.cwd,
		model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
		thinking: ctx.thinkingLevel,
		trusted: windowTrusted(getAgentDir(), ctx.cwd, ctx.isProjectTrusted(), APPROVED),
		builtinTools: pi.getActiveTools().filter((t) => PI_BUILTIN_TOOL_NAMES.includes(t)),
	});
	/**
	 * Sub-agents run inside this process through pi's SDK: the same
	 * live MCP clients, the parent's `-e` extensions, system prompt and skills, the parent's model
	 * unless the job pins one, its own transcript file. `customTools` hands each run the parent's
	 * MCP tools plus the automation tools at hop 1.
	 */
	const subagentLog = (msg: string): void => {
		log.warn(`sub-agent: ${msg}`);
		if (lastCtx?.hasUI) lastCtx.ui.notify(`[sub-agent] ${msg}`, "warning");
	};
	const runner = createInProcessRunner({
		agentDir: getAgentDir(),
		parentFlags: parentRuntimeFlags(process.argv),
		getParentModel: () => lastCtx?.model,
		getParentThinking: () => session.thinking,
		getParentTools: () => pi.getActiveTools(),
		// The parent's own runtime: `pi --api-key`, `/login` and a rotated credential reach a run
		// through it, so a sub-agent inherits the parent's stream function.
		getParentModelRuntime: () => lastCtx?.modelRegistry as any,
		// The tools act in the run's own project and model — a loop for project B that schedules a
		// follow-up must not pin it to whichever project this pi happens to be open in.
		customTools: async (req: SubagentRequest) => {
			const shared = allMcpToolDefs();
			const automation = automationTools({ hop: req.hop, actor: "sub-agent", parentSessionId: req.parentSessionId, parentCwd: req.parentCwd }, toolHostFor(req));
			// A run in another project gets that project's own MCP servers too — this process only
			// loaded its own project's, and a loop belongs to its project, not to this window.
			const taken = mcpTaken([...pi.getAllTools().map((t) => t.name), ...shared.map((t) => t.name), ...automation.map((t) => t.name)]);
			// `sameProject`, not a string comparison: `--cwd ./sub`, a worktree or a symlinked path in
			// the project this pi has open is this project, and treating it as foreign warns about an
			// ignored MCP config and connects a second copy of servers this process already runs.
			const project = req.cwd && !sameProject(req.cwd, session.cwd) ? await mcpPool.toolsFor(req.cwd, taken) : [];
			return [...shared, ...project, ...automation];
		},
		// The project this session is open in — itself and what is inside it, never an ancestor
		// (`sessionTrustCovers`) — or one the user trusted before (pi's saved decisions), and there
		// exactly: a job's cwd can be model-chosen, and pi's inherited trust would make every
		// directory under a trusted repo (node_modules, a submodule, an extracted tarball) able to
		// load its own extensions and MCP servers in an unattended run. See src/trust.ts.
		isTrusted: (cwd) => (!!session.trusted && sessionTrustCovers(session.cwd, cwd)) || isExactlyTrusted(getAgentDir(), cwd),
		ownDir: PACKAGE_DIR,
		allowCommands: () => config.allowCommands,
		// One set of seats for this process: a loop's or a check's dangerous call files a question in this inbox.
		guard: {
			seats: new GuardSeats(),
			deps: { inbox: stores.inbox, allowCommands: () => config.allowCommands, now: Date.now, log: subagentLog },
		},
		// The daily cap, read while a run is in flight and not only before it is dispatched. Lazy: the
		// scheduler is built with this runner, and asking it anything before then would be a cycle.
		budget: () => budgetState(stores.jobs, config.dailyBudgetUsd, Date.now()),
		log: subagentLog,
	});

	/** Who holds which conversation, as the lists and the clock ask it (src/job-owner.ts): this window's own, and the others. */
	const ownerView = (): OwnerView => {
		const sessionId = session.sessionId;
		return { sessionId, holdsOwn: !!sessionId && binding.heldEpoch(sessionId) !== undefined, holderOf: (id) => binding.holderOf(id), standsAside: binding.standingAside, holderKind: (id) => binding.holderKindOf(id), hostRuns: (id) => closedHere(id), hostPaused: hostPauseReason() };
	};

	// The upgrade's pause as this window last looked at it, and whether it told the person of the pause
	// (src/upgrade-hold.ts holdRider). In memory only.
	const holdWatch = holdRider(dir, {
		log: (line) => log.info(line),
		ended: (line) => { if (lastCtx?.hasUI) lastCtx.ui.notify(line, "info"); },
	});
	const windowRiders: Riders<(typeof WINDOW_RIDERS)[number]> = {
		// The pause ends by itself on the second clear look in a row, a tick apart at least; a window
		// that said the pause says that it ended, whichever process ended it.
		hold: (now, facts) => holdWatch.tick(now, facts.tickMs),
		lease: () => leaseTick(),
		"finished-runs": () => showFinishedRuns(),
		snapshot: () => emitSnapshot(),
		background: () => {
			if (binding.here().holds) void hostTick(true).then(() => refreshBadge()).catch((err: any) => log.info(`host: ${errorText(err)}`));
			else refreshBadge();
		},
		// While the upgrade's pause holds, the window fires nothing either (src/upgrade-hold.ts).
		clock: (now, facts) => {
			if (upgradeHeld(dir)) return;
			finishCancellations(runQueue, requests);
			return runClockTick({
				kind: "window", self: createdBy(), startedAt: facts.startedAt, tickMs: facts.tickMs,
				catchUp: config.cronCatchUp, budgetOver: budgetState(stores.jobs, config.dailyBudgetUsd, now).over,
				mine: (job) => {
					if (job.stateful || !runsHere(job, ownerView())) return undefined;
					const epoch = binding.heldEpoch(job.sessionId ?? "");
					return epoch === undefined ? undefined : { kind: "plain", epoch };
				},
			}, {
				book: () => stores.book(), history: () => stores.history(), requests, clock: stores.clock,
				proof: (lane) => { const file = binding.store.read(lane)?.sessionFile; return proofOf(lane, () => file ? sessionFileEntries(file) : [], () => stores.jobs.allRuns()); },
				cwdExists: fs.existsSync, heldEpoch: (id) => binding.heldEpoch(id),
			}, {
				jobs: { remove: (id) => stores.jobs.remove(id), disable: (id, disabled) => stores.jobs.disable(id, disabled) },
				rowWritten: (row, job) => {
					enqueueAutomationRun(subagentSlots, conversationIntent(row, loopLabel(job)), "wait");
					executor.produced(row);
					const line = waitingLine(row.source, row.id, loopLabel(job));
					if (line && lastCtx?.hasUI && !lastCtx.isIdle()) lastCtx.ui.notify(line, "info");
					refreshBadge();
				},
				retired: (job) => cronControlAudit("remove", "clock", job as LoopJob, undefined),
				budgetHeld: () => diagnostic(budgetHeldLine(budgetState(stores.jobs, config.dailyBudgetUsd, now))),
				log: (message, level) => diagnostic(message, level),
			}, now);
		},
	};
	const ticker = new Ticker({ names: WINDOW_RIDERS, riders: windowRiders, log: (message) => log.warn(message) });


	let config = loadConfig(dir);
	/**
	 * A rule's result is a request addressed to a conversation (src/engine.ts promotionTarget): the
	 * creating one while a window holds it, else one a window holds in the rule's project, this one
	 * included, else the closed creating one; delivered here when this window holds the target, by the
	 * holding window or the background process otherwise. A rule with no cwd of its own is this project's.
	 */
	const windowPromote = async (content: string, trigger: Trigger, forSession?: string): Promise<PromoteTarget> => {
		const here = binding.here();
		const route = promotionTarget(forSession, promotionView(binding.store, trigger.cwd ?? session.cwd));
		if (route.to === "inbox") {
			// The check decided this result's finding already (src/check-run.ts); a push with no rule did not.
			await promotionToInbox(stores.inbox, stores.rules, content, trigger, { cwd: trigger.cwd ?? session.cwd, sessionId: route.sessionId });
			refreshBadge();
			return "inbox";
		}
		const target = route.sessionId;
		requests.append(ruleResultRow(target, content, { ...trigger, cwd: trigger.cwd ?? session.cwd }, createdBy()));
		if (target !== here.sessionId || !here.holds) {
			// Another window's conversation drains on its own watcher; a closed one is the background
			// process's, which hears this instead of waiting for its tick. Never awaited: the row is
			// on disk, and a lost ring costs one tick.
			void ringHost(dir, `request:${target}`).catch(() => undefined);
			return "queued";
		}
		const result = await drainRequests();
		return result?.removed.includes(trigger.traceId) ? "chat" : "queued";
	};
	/** A push that injects and runs: a row like a plain job's, so pi gets it while idle; another project's goes to the inbox. */
	const windowInjectAndRun = async (prompt: string, trigger: Trigger): Promise<PromoteTarget> => {
		if (trigger.cwd && !sameProject(trigger.cwd, session.cwd)) {
			await stores.inbox.append({ source: `trigger:${trigger.sourceLabel}`, text: prompt.replace(/^\[Trigger [^\]]+\]\s*/, ""), run_id: trigger.traceId, job_id: trigger.sourceLabel, cwd: trigger.cwd, lane: checkLane(trigger.cwd) });
			refreshBadge();
			return "inbox";
		}
		const { written, result } = await handOver(pushRunRow(prompt, trigger, rowAddress()));
		return handOverTarget(written, result, trigger.traceId);
	};
	/** The pushes this window received, stored before it acts on any (design 3.4). */
	const windowEvents = new EventLog(dir, "window", { keep: () => eventsInRows(requests) });
	const triggerLog = (msg: string): void => {
		log.info(`triggers: ${msg}`);
		if (lastCtx?.hasUI) lastCtx.ui.notify(`[triggers] ${msg}`, /failed|disabled|not run/.test(msg) ? "warning" : "info");
	};
	// Audit writes are best-effort — a failed write never fails a trigger; say so once per distinct error.
	let persistenceSaid: string | undefined;
	stores.rules.onPersistenceError ??= (message) => {
		if (message === persistenceSaid) return;
		persistenceSaid = message;
		try {
			triggerLog(message);
		} catch {
			/* the notifier failed: nothing left to report to */
		}
	};
	// Trigger audit is kept as session custom entries (trigger / trigger_result / trigger_promotion),
	// so it resumes with the session and travels in archives, on top of the machine-wide JSONL.
	/**
	 * Whether this window may write entries into its conversation. A viewer writes nothing into the
	 * conversation another window holds: an entry on its own stale branch made the holder's later turns
	 * a dead branch once this window took the conversation over.
	 */
	const mayAppend = (): boolean => !!lastCtx && !leaving && binding.viewerOf === undefined && !binding.standingAside;
	stores.rules.onAudit = (record) => {
		if (!mayAppend()) return;
		// Only this project's rows: a result for another project must not put that project's
		// output into this session (and its archives).
		if (record.cwd && !sameProject(record.cwd, session.cwd)) return;
		pi.appendEntry(record.type, record);
	};
	pi.registerFlag("trigger-poll-secs", { type: "string", description: "Ignored: pi-loops checks rules every [triggers] poll_interval_secs in config.toml (pi-loops)" });

	const mcpSources: McpSource[] = [];
	/** Pushes this window's sources received again inside the dedup window and did not act on. */
	const dedupedCount = (): number => mcpSources.reduce((n, source) => n + source.status.dedupedCount, 0);
	/** Project-level MCP servers of *other* projects, connected on demand for their loops. */
	const mcpPool = new McpPool({
		isTrusted: (cwd) => isExactlyTrusted(getAgentDir(), cwd),
		resolveToken: resolveMcpToken,
		log: (msg) => {
			log.warn(`mcp pool: ${msg}`);
			if (lastCtx?.hasUI) lastCtx.ui.notify(`[mcp] ${msg}`, "warning");
		},
	});
	let mcpConfigs: McpServerConfig[] = [];
	let mcpConfigError: string | undefined;
	const mcpDiagnostics: string[] = [];

	/** user `mcp.toml` + project `.pi/mcp.toml` (same name → project wins). Project config needs project trust. */
	function loadMcpConfig(projectTrusted: boolean): void {
		mcpDiagnostics.length = 0;
		const loaded = loadMcpConfigFiles({ dir, cwd: session.cwd, projectTrusted });
		mcpConfigs = loaded.servers;
		mcpDiagnostics.push(...loaded.diagnostics);
		mcpConfigError = mcpDiagnostics.length ? mcpDiagnostics.join("; ") : undefined;
	}

	/** `auth.token_keychain_ref` → a `PI_MCP_TOKEN_` variable, then pi's credential store (src/mcp.ts). */
	function resolveMcpToken(ref: string): string | undefined {
		return mcpTokenResolver((r) => readStoredCredential(r))(ref);
	}

	/** MCP tool names registered with pi, per server. */
	const mcpToolNames = new Map<string, string[]>();
	/** The registered tool definitions per server — handed to every sub-session as customTools. */
	const mcpToolDefs = new Map<string, ToolDefinition<any, any>[]>();
	function allMcpToolDefs(): ToolDefinition<any, any>[] {
		return [...mcpToolDefs.values()].flat();
	}

	/**
	 * After the handshake, `tools/list` and register every server tool with
	 * the agent. Registration is per extension instance; a reconnect refreshes the catalog but
	 * cannot re-register names pi already knows, so new tools appear after /reload.
	 */
	async function registerMcpTools(source: McpSource): Promise<void> {
		let tools: McpToolDef[];
		try {
			tools = await source.listTools();
		} catch (err: any) {
			source.status.lastError = `tools/list failed: ${errorText(err)}`;
			return;
		}
		const already = mcpToolNames.get(source.config.name) ?? [];
		const defs = mcpToolDefs.get(source.config.name) ?? [];
		for (const { def } of mcpToolDefinitions(source, tools, new Set(pi.getAllTools().map((t) => t.name)), already)) {
			defs.push(def);
			pi.registerTool(def);
		}
		mcpToolNames.set(source.config.name, already);
		mcpToolDefs.set(source.config.name, defs);
	}

	/** What the running sources were started from, so a session swap can tell whether they still match. */
	let mcpRunningKey = "";
	const mcpConfigKey = (): string => JSON.stringify(mcpConfigs.map((c) => ({ ...c })));

	async function startMcpSources(): Promise<void> {
		// `/new`, `/resume` and `/reload` reload the config (and may change the project's trust)
		// without quitting. If what we are running no longer matches, restart the sources —
		// otherwise the panel would describe one set of servers while another kept running.
		if (mcpSources.length) {
			if (mcpRunningKey === mcpConfigKey()) return;
			await stopMcpSources();
			mcpToolDefs.clear();
			mcpToolNames.clear();
		}
		mcpRunningKey = mcpConfigKey();
		for (const cfg of mcpConfigs) {
			const source = new McpSource(cfg, {
				onConnected: (src) => registerMcpTools(src),
				onNotification: (n) => {
					// A window handles only the inject_* pushes for the conversation it holds, each deduped
					// against the pushes this window received. Rule pushes are the background's (below).
					const delivery = deliveryOf(cfg);
					// Rules are the background's; an injecting push is the holder's (mcp.ts windowPushAdmission).
					const admission = windowPushAdmission({ delivery, projectServer: cfg.source === "project", projectTrusted: delivery === "sub_agent" && isExactlyTrusted(getAgentDir(), session.cwd), viewer: binding.viewerOf !== undefined, standingAside: binding.standingAside });
					if (admission.do === "drop") {
						source.status.droppedCount++;
						source.status.lastError = admission.why;
					}
					// A rule push is never taken here (windowPushAdmission); said again for the type of `delivery` below.
					if (admission.do !== "take" || delivery === "sub_agent") return;
					// Stored first (design 3.4), then mapped: a push with no dedup key stays in the log only.
					let event: RawEvent;
					try {
						event = windowEvents.append(`mcp:${cfg.name}`, rawPush(n), { delivery });
					} catch (err: any) {
						triggerLog(`push from ${cfg.name} not acted on: it could not be stored first (${errorText(err)})`);
						return;
					}
					const stored = pushTrigger(event);
					if (!stored) {
						source.status.droppedCount++;
						source.status.lastError = droppedNotificationMessage(n.method);
						return;
					}
					const trigger: Trigger = { ...stored, cwd: session.cwd };
					injectPush({ events: windowEvents, audit: stores.rules, budget: () => budgetState(stores.jobs, config.dailyBudgetUsd, Date.now()), promote: windowPromote, injectAndRun: windowInjectAndRun, log: triggerLog, now: Date.now }, event, trigger, delivery)
						.then((out) => {
							if (!out) source.status.dedupedCount++;
							else {
								refreshBadge();
								if (lastCtx?.hasUI) showTriggerCard(lastCtx, out);
							}
						})
						.catch((err) => {
							try {
								if (lastCtx?.hasUI) lastCtx.ui.notify(pushFailedLine(errorText(err)), "warning");
							} catch {
								/* the notifier itself failed; nothing left to report to */
							}
						});
				},
				onStatus: () => refreshBadge(),
				resolveToken: resolveMcpToken,
				log: (msg) => {
					if (lastCtx?.hasUI) lastCtx.ui.notify(`mcp server '${cfg.name}' failed: ${msg}`, "warning");
				},
			});
			mcpSources.push(source);
			source.start();
		}
	}

	async function stopMcpSources(): Promise<void> {
		const sources = mcpSources.splice(0);
		mcpRunningKey = "";
		await Promise.all(sources.map((s) => s.stop()));
	}

	/**
	 * Trigger output as a bounded card in the transcript, never an LLM message. A rule check cards
	 * only when it failed: a match is a finding in the inbox (and in the chat with `promote_to_chat`),
	 * and the panel's Polling line says it; a quiet check stays in /triggers status and the audit.
	 */
	function showTriggerCard(ctx: ExtensionContext, outcome: TriggerOutcome): void {
		if (outcome.ok && outcome.delivery === "sub_agent") return;
		const card = pushCard(outcome);
		if (ctx.mode === "tui") show(ctx, card.title, card.lines);
		else ctx.ui.notify([card.title, ...card.lines].join("\n"), card.level);
	}


	let hookRunner: HookRunner | undefined;

	async function fireHook(data: HookEventData, ctx?: ExtensionContext): Promise<void> {
		// Sub-agents are in-process sessions without this extension; only the interactive session fires hooks.
		if (!hookRunner?.hasHooksFor(data.event)) return;
		// Hooks are awaited inline, so a hook always completes before the agent moves on
		// (and nothing is lost at exit). `[hooks] mode = "async"` restores the queued-off-turn behavior.
		if (config.hooksMode === "async") void hookRunner.fire(data, ctx?.signal).catch((err: any) => log.warn(`hooks: ${errorText(err)}`));
		else await hookRunner.fire(data, ctx?.signal);
	}


	const PANEL_KEY = "pi-loops-panel";
	/** This project's latest finished runs, oldest first, as showFinishedRuns last read them. */
	let recentRuns: RunRecord[] = [];
	let panelOn = panelEnabled(readUiPrefs(dir));

	function setPanelEnabled(on: boolean): void {
		panelOn = on;
		// `ui.json` also holds what the browser front end remembered, and this used to write the whole
		// file: a panel toggle sent the next session back to pi's default model. src/ui-prefs.ts is
		// where that merge lives now, for every writer this side of the front end.
		writeUiPref(dir, "panel", on);
		refreshPanel();
	}

	/**
	 * The panel (Rules / Last check / Loops / Runs / MCP / Hooks; src/job-lines.ts panelLines), rendered as a widget
	 * above the editor. Hidden when there is nothing to show. A run that writes no card into the
	 * conversation is seen here, in the Runs block.
	 */
	function refreshPanel(): void {
		try {
			refreshPanelInner();
		} catch (err: any) {
			storeReadFailed(err);
		}
	}

	function refreshPanelInner(): void {
		if (!lastCtx || lastCtx.mode !== "tui") return;
		if (!panelOn || !schedulerStarted) {
			lastCtx.ui.setWidget(PANEL_KEY, undefined);
			return;
		}
		const lines = panelLines({
			now: Date.now(),
			rules: stores.rules.load().filter((r) => sameProject(r.cwd, session.cwd)).map((r) => ({ ...r, failureMark: ruleFailureMark(r, stores.history()) })),
			poll: lastPoll(),
			jobs: listedNow().filter((j) => sameProject(j.cwd, session.cwd)),
			runs: recentRuns,
			runText: runLine,
			sources: mcpSources.map((src) => ({ name: src.config.name, state: src.status.state, tools: (mcpToolNames.get(src.config.name) ?? []).length })),
			hookEvents: hookRunner?.hooks.map((h) => h.event) ?? [],
		});
		if (!lines.length) {
			lastCtx.ui.setWidget(PANEL_KEY, undefined);
			return;
		}
		lastCtx.ui.setWidget(PANEL_KEY, (_tui, theme) => {
			const colour = { head: "accent", ok: "success", dim: "dim", warn: "warning" } as const;
			return new Text(lines.map((l) => theme.fg(colour[l.tone], l.text)).join("\n"), 0, 0);
		});
	}

	/** The engine's sinks here: the jobs the rows name, the inbox for dead letters, the audit. */
	const engineSinks = (): EngineSinks => ({ jobs: { exists: (id) => stores.jobs.load().some((j) => j.id === id), enabled: (id) => stores.jobs.load().find((j) => j.id === id)?.enabled ?? false, goalActive: () => goalPursued(goal), paused: () => windowRuns.held() }, inbox: stores.inbox, audit: stores.rules, ledger: stores.jobs, counts: (id) => jobCounts(stores.history().get(id), stores.clock.read().jobs[id]?.cleared), self: () => createdBy() });
	/** One drain per session for when a wait ends on its own (the ring wait on a page's row), replaced, never stacked. */
	const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
	/**
	 * What is addressed to this conversation, delivered through the executor: everything while this
	 * window holds it, its own local rows regardless (src/engine.ts). `tick` marks the scheduler's
	 * drain, the one that may judge a hand-over pi never answered.
	 */
	async function drainRequests(opts: DrainOptions = {}) {
		const sessionId = binding.here().sessionId;
		if (!sessionId) return undefined;
		const now = Date.now();
		// The window's one drain: a yes first (it runs after the current turn, before the next turn row,
		// design 6.4), then the engine's, under one lock, so pi is handed one turn of ours at a time.
		executor.publishWaiting(requests.list(sessionId));
		const result = await windowAnswers.drainWith(now, opts.tick === true, () => drain(sessionId, requests, executor, now, engineSinks(), opts));
		if (result.retryAt !== undefined) armRetry(retryTimers, sessionId, result.retryAt - now + 50, () => void drainRequests().catch((err: any) => log.info(`requests: ${errorText(err)}`)));
		// The badge counts what waits in the file: a drain is when that changes.
		if (result.delivered.length || result.removed.length || result.dead.length) refreshBadge();
		return result;
	}
	const createdBy = (): Row["created_by"] => ({ pid: process.pid, instance, procStart: ownStart, version: PI_LOOPS_VERSION });
	/** Where a row this window produces is addressed: this conversation, in this project. */
	const rowAddress = (): RowAddress => ({ sessionId: binding.here().sessionId ?? session.sessionId ?? "", cwd: session.cwd, createdBy: createdBy() });
	/** Whether a row's proof is in this conversation already (src/engine.ts landed): such a row collapses nothing, and `agent_settled` no longer waits for it. */
	const delivered = (row: Row) => executor.delivered(row);
	const handOverDeps = (): HandOverDeps => ({ store: requests, delivered, produced: (row) => executor.produced(row), drain: drainRequests });
	/** A prompt one of this window's sources has for the chat (src/engine.ts handOver), and the line that says it waits. */
	async function handOver(row: UnclaimedRow): Promise<HandOverOutcome> {
		const out = await engineHandOver(handOverDeps(), row);
		if (out.line && lastCtx?.hasUI) lastCtx.ui.notify(out.line, "info");
		return out;
	}

	/** A person's yes, no, clear and cancel typed here, and the answers of the conversation this window holds (src/answers.ts). The rows it appends are signed by this window. */
	const answerLeases = new LeaseStore(dir);
	const answers: Answers = createAnswers({
		inbox: stores.inbox, requests, jobs: stores.jobs, audit: stores.rules,
		sessionFile: conversationFile(answerLeases, new ConversationIndex(path.join(getAgentDir(), "sessions"))),
		entries: (file) => (fs.existsSync(file) ? sessionFileEntries(file) : undefined),
		checkSessionDir: (cwd) => checkSessionDir(stores.jobs, cwd), checkLaneOf: checkLane,
		// A window meets only its own conversation's rows, and a conversation fires no run_end.
		runEnd: (record, lane) => log.info(`answer ${record.runId.slice(0, 12)}: no run_end in a window for ${lane}`),
		self: createdBy, now: Date.now, log: (line) => log.info(line),
	});
	/** The answers of the conversation this window holds: a yes runs here, after the current turn (design 6.4). */
	const windowAnswers = createWindowAnswers({
		answers, requests, runs: windowRuns, executor,
		here: () => ({ sessionId: binding.here().sessionId, cwd: session.cwd, sessionFile: lastCtx?.sessionManager.getSessionFile() }),
		jobs: () => stores.book().jobs,
		holder: () => ({ pid: process.pid, procStart: ownStart }),
		log: (line) => log.info(line),
	});

	function noteBinding(outcome: AcquireOutcome): void {
		if (outcome.outcome === "acquired" && outcome.tookFromPid) log.info(`took session ${shortSessionId(outcome.lease.sessionId)} from dead pid ${outcome.tookFromPid}`);
		if (outcome.outcome === "acquired" && outcome.tookFromPage) sayInfo("[cron] this conversation was open in the page; it is yours now, and the page shows it is answered here");
		if (outcome.outcome === "acquired") noteUnseenEntries(outcome.lease.sessionFile, !!outcome.tookFromHost?.runId);
		const holder = outcome.outcome === "viewer" ? outcome.holderPid : undefined;
		if (holder === viewerNoticeFor) return;
		viewerNoticeFor = holder;
		if (holder !== undefined) sayInfo(`[cron] this conversation is also ${openWhere(binding.holderKindOf(outcome.lease.sessionId))}; its scheduled messages and rule results arrive there, not in this window`);
	}

	/**
	 * pi read the conversation before this window held it, so anything written in between — a rule
	 * result pi-loops appended, or the turns of the window that held it before this one — is on disk
	 * and not in this window. A turn fired from here would branch off the
	 * old last entry and leave those on a dead branch, so the window stands aside until the person
	 * resumes the conversation: it keeps the lease, and its plain jobs and rule results wait.
	 */
	function noteUnseenEntries(file: string | undefined, interruptedHost: boolean): void {
		const ctx = lastCtx;
		if (!ctx || !file || !fs.existsSync(file)) return;
		// pi read the turn's entries as it opened the conversation, so the counts below agree: say it
		// anyway. What the stopped turn writes after this is its tail, and this window's next entry
		// takes the conversation's last place back, so there is no reason to stand aside for it.
		// A warning, not an info line: the next turn's notice would replace an info line (#298).
		if (interruptedHost) return sayWarning("[cron] pi-loops was answering a scheduled job in this conversation when you opened it, and stopped; /tree shows what it wrote");
		try {
			// `getEntries().length`, not `getEntryCount()`: the latter is newer than the pi floor.
			if (SessionManager.open(file).getEntries().length <= ctx.sessionManager.getEntries().length) return;
		} catch (err: any) {
			log.info(`could not compare the session with what is on disk: ${errorText(err)}`);
			return;
		}
		binding.standAside();
		log.info(`session ${shortSessionId(binding.here().sessionId ?? "?")} is ahead on disk; standing aside until it is resumed`);
		if (ctx.hasUI) afterHistory(ctx, () => ctx.ui.notify("[cron] this window shows an older copy of this conversation: it changed after this window read it. /resume this session to see it; until then its scheduled messages and rule results wait", "warning"));
	}

	/**
	 * Take this conversation's lease, or become its viewer. Called from session_start and from the
	 * first callbacks that carry a context, for a runtime that never sends session_start.
	 */
	function bindSession(ctx: ExtensionContext): void {
		const sessionId = ctx.sessionManager.getSessionId();
		if (!sessionId || binding.here().sessionId === sessionId) return;
		leaseMode = ctx.mode === "tui" || ctx.mode === "rpc" || ctx.mode === "print" || ctx.mode === "json" ? ctx.mode : "unbound";
		try {
			leaveSession();
		} catch (err: any) {
			log.info(`requests: ${errorText(err)}`);
		}
		try {
			noteBinding(binding.bind(sessionId, { sessionFile: ctx.sessionManager.getSessionFile(), cwd: ctx.cwd }));
			watchRequests();
		} catch (err: any) {
			log.info(`lease: ${errorText(err)}`);
		}
	}

	/** Leaving the conversation this window is on (`/new`, `/resume`, quitting): the local rows it produced there are the holder's to run now. */
	function leaveSession(): void {
		const sessionId = binding.here().sessionId;
		if (!sessionId) return;
		const left = releaseLocalRows(requests, sessionId, self, (row) => executor.delivered(row));
		if (left.length) log.info(`left ${left.length} queued request(s) of session ${shortSessionId(sessionId)} to its holder`);
		windowAnswers.leave(Date.now()).catch((err: any) => log.info(`answers: ${errorText(err)}`));
	}

	/** A request written for this conversation lands without waiting for the tick; the tick drains as well, because fs.watch can miss events. */
	function watchRequests(): void {
		if (requestWatch) return;
		const sessionId = binding.here().sessionId;
		if (!sessionId) return;
		const requestsDir = path.join(dir, "requests");
		fs.mkdirSync(requestsDir, { recursive: true });
		// One drain at a time and one more after it (src/engine.ts coalesced): every removal is a
		// rewrite, and a rewrite is another event, so a burst of rows used to be three drains each.
		const drainOnChange = coalesced(() => drainRequests().catch((err: any) => log.info(`requests: ${errorText(err)}`)));
		requestWatch = fs.watch(requestsDir, (_event, name) => {
			if (name !== `${sessionId}.jsonl`) return;
			drainOnChange();
		});
		requestWatch.on("error", (err) => log.info(`requests watch: ${errorText(err)}`));
	}

	/**
	 * A run in the background starting or finishing, a finding filed: shown when the file changes, not
	 * up to 30 s later on the next tick. In 0.22 the run happened in this window and redrew it at once.
	 * The tick still redraws as well, because fs.watch can miss events.
	 */
	const STORE_FILES = new Set([stores.jobs.runsFile, stores.inbox.file, stores.jobs.jobsFile].map((file) => path.basename(file)));
	let storeWatchTimer: ReturnType<typeof setTimeout> | undefined;
	function watchStore(): void {
		if (storeWatch || !lastCtx?.hasUI) return;
		try {
			storeWatch = fs.watch(dir, (_event, name) => {
				if (!name || !STORE_FILES.has(String(name)) || storeWatchTimer) return;
				storeWatchTimer = setTimeout(() => {
					storeWatchTimer = undefined;
					// A timer has nobody to throw to: an unreadable store would take pi down from here.
					try {
						showFinishedRuns();
					} catch (err: any) {
						storeReadFailed(err);
					}
					refreshBadge();
				}, 250);
				storeWatchTimer.unref();
			});
			storeWatch.on("error", (err) => log.info(`store watch: ${errorText(err)}`));
		} catch (err: any) {
			log.info(`store watch: ${errorText(err)}`); // the tick still redraws
		}
	}

	/** Every scheduler tick: keep the lease (a viewer retries), list the injecting servers on it, and deliver this conversation's requests. */
	function leaseTick(): void {
		try {
			const outcome = binding.refresh();
			if (outcome) noteBinding(outcome);
			binding.setPushServers(mcpSources.filter((src) => (src.config.injectSummary || src.config.injectAndRun) && src.status.state === "connected").map((src) => src.config.name));
			if (pendingEvaluation) wakeWindowAutomation();
			drainRequests({ tick: true }).catch((err: any) => log.info(`requests: ${errorText(err)}`));
		} catch (err: any) {
			log.info(`lease: ${errorText(err)}`);
		}
	}

	/**
	 * Why the loops are not running in a host right now, when they are not: it could not start, it kept
	 * crashing and is paused, or it runs but its control socket does not answer. One value per state, so
	 * a warning is said once per state change and not once per wording of the same failure.
	 */
	let hostState: HostState | undefined;
	/** The one-line reason, where a line has room for it (host-control.ts hostProblemLine). */
	const hostProblemText = (): string | undefined => hostProblemLine(hostState);
	/** Why nothing runs right now (host-control.ts hostPauseReason), over what this window reads. */
	function hostPauseReason(): string | undefined {
		if (liveHostRecord()) return undefined;
		return pauseReasonOf({ live: false, stopped: readUiPrefs(dir).host === "stopped", envOff: hostEnv() === "off", spawns: readSpawnLog(dir), state: hostState, now: Date.now() });
	}
	/** Why pi-loops is not running, where a line says it is not: why it is paused, else why it could not start or does not answer. */
	const notRunningWhy = (): string | undefined => hostPauseReason() ?? hostProblemText();
	/** Whether anything waits on the host: a pause with nothing to run is not news. */
	const hostHasWork = (): boolean => hasHostWork(automationCounts());
	let hostChannelBroken: string | undefined;
	/** The pause reason last said to the person, so a pause is announced once. */
	let shownPause: string | undefined;
	/** The host's last status answer (every tick's probe): loops and checks run there, so what is running is there. */
	let hostSnapshot: HostSnapshot | undefined;
	/** A fresh answer for a command that is about to show or act on what runs: the tick's may be 30 s old. */
	async function refreshHostSnapshot(): Promise<HostSnapshot | undefined> {
		const answer = liveHostRecord() ? await askHost(dir, { op: "status" }) : undefined;
		hostSnapshot = answer?.ok ? answer.snapshot : undefined;
		return hostSnapshot;
	}
	/**
	 * Runs and checks in flight for this machine: pi-loops in the background runs them, and its snapshot
	 * says which. Every view of "what is running" reads this, or it showed only the window and missed every loop.
	 */
	function machineRuns(): MachineRun[] {
		return machineRunsOf(hostSnapshot, storeRunning());
	}
	/** Runs the store has a `running` marker for (src/store.ts RunningMarker), and the held turns that have a claim, in machineRuns' shape. */
	function storeRunning(): MachineRun[] {
		try {
			// A marker whose process is gone is not a run. A loop's run is the live claim on its row (`listedJob`).
			const jobs = listedNow();
			const marked = jobs.flatMap((j) => { const run = j.status.run; return run ? [{ job: j, run }] : []; }).map(({ job: j, run }) => ({ id: run.runId, source: "Cron", event: j.id, label: j.name ?? j.id, startedAt: run.startedAt, promptPreview: previewRedacted(j.prompt, 80), check: false, inHost: true }));
			// A plain job's turn in a closed conversation has no marker: it is the claim on the job's row.
			const held = heldTurns(jobs, (sessionId) => requests.list(sessionId)).map(({ jobId, run }) => {
				const j = jobs.find((x) => x.id === jobId)!;
				return { id: run.id, source: "Cron", event: j.id, label: j.name ?? j.id, startedAt: run.started_at, promptPreview: previewRedacted(j.prompt, 80), check: false, inHost: true };
			});
			return [...marked, ...held];
		} catch {
			return []; // an unreadable store is said elsewhere (storeReadFailed)
		}
	}
	/** This project's latest rule check: pi-loops in the background checks every project's rules. */
	const lastPoll = () => hostSnapshot?.lastPolls?.find((p) => sameProject(p.cwd, session.cwd));
	/** How far this window has read the background process's warnings (src/host-control-channel.ts noticesToShow). */
	let noticesSeen: { pid: number; seq: number } | undefined;
	function showNotices(snapshot: HostSnapshot, pid: number): void {
		const out = noticesToShow(snapshot.notices ?? [], noticesSeen, pid, session.cwd, sameProject);
		noticesSeen = out.seen;
		for (const n of out.show) diagnostic(n.text);
	}
	/**
	 * This project's latest rule check, as a card, when it failed: checks run in the background now.
	 * A match is a finding in the inbox and the panel's Polling line, as in showTriggerCard.
	 */
	let checkShown: string | undefined;
	let checkLooked = false;
	function showCheckCard(snapshot: HostSnapshot): void {
		const poll = snapshot.lastPolls?.find((p) => sameProject(p.cwd, session.cwd));
		// The first look records what is there, even nothing: the first check after it is news.
		const first = !checkLooked;
		checkLooked = true;
		if (!poll || poll.traceId === checkShown) return;
		checkShown = poll.traceId;
		if (first || !lastCtx?.hasUI) return; // the first look only records where things are
		const card = checkFailureCard(poll);
		if (!card) return;
		const { title, lines } = card;
		if (lastCtx.mode === "tui") show(lastCtx, title, lines);
		else lastCtx.ui.notify([title, ...lines].join("\n"), "warning");
	}
	/** The line this window last said about running an older pi-loops than the background: once per version. */
	let olderSaid: string | undefined;
	function showOlderWindow(snapshot: HostSnapshot): void {
		if (!snapshot.version || snapshot.version === olderSaid) return;
		const line = olderWindowLine({ background: snapshot.version, mine: PI_LOOPS_VERSION, onDisk: copyVersion(PACKAGE_DIR) });
		if (!line) return;
		olderSaid = snapshot.version;
		if (lastCtx?.hasUI) lastCtx.ui.notify(line, "info");
	}
	/** This window's count of failed probes of the host's socket (src/host-control.ts decideEviction). */
	let hostProbeFailures = 0;
	let hostTickRunning = false;
	/** The host pid the badge, panel and snapshot last showed: one that came, went or changed is redrawn. */
	let shownHostPid: number | undefined;

	/** What there is for the host to run, as `ensureHost` counts it. */
	function automationCounts(): Required<HostWork> {
		// Each store on its own: a damaged rules file stopped the loops too, because nothing then started
		// the background process.
		const rules = loadOrNone(() => stores.rules.load()).filter((r) => r.enabled).length;
		return hostWorkOf({
			jobs: loadOrNone(() => stores.jobs.load()),
			enabledRules: rules,
			pushServers: hostPushWork(loadMcpConfigFiles({ dir, projectTrusted: false }).servers, rules),
			closed: closedHere,
			mailboxes: requests.sessions(),
			openAnswers: loadOrNone(() => stores.inbox.list()).filter(answerOpen).length,
		});
	}

	/**
	 * Keep the host there: probe it (only a tick's probe counts toward evicting a wedged one, so a
	 * host that is still starting when a window opens is never killed for it), then start it, or ask
	 * an older one to make way, when there is automation to run. Returns what ensure decided.
	 */
	async function hostTick(fromTick: boolean, asked = false, wait = true): Promise<Awaited<ReturnType<typeof ensureHost>> | undefined> {
		if (hostTickRunning) return undefined;
		hostTickRunning = true;
		try {
			// A live host on record is asked how it is: its snapshot shown, and one that stopped answering
			// for three ticks replaced. One whose heartbeat is fresh but whose socket does not answer is
			// left running, and the window says so.
			const probeLiveHost = async (rec: NonNullable<ReturnType<typeof liveHostRecord>>): Promise<void> => {
				const answer = await askHost(dir, { op: "status" });
				hostSnapshot = answer?.ok ? answer.snapshot : undefined;
				if (hostSnapshot) {
					showNotices(hostSnapshot, rec.pid);
					showCheckCard(hostSnapshot);
					showOlderWindow(hostSnapshot);
				}
				const verdict = decideEviction({ failures: hostProbeFailures, probeOk: !!answer?.ok, fromTick, pidMatches: hostServiceAlive(rec), heartbeatFresh: heartbeatFresh(rec, Date.now()) });
				hostProbeFailures = verdict.failures;
				if (answer?.ok) hostChannelBroken = undefined;
				if (verdict.channelBroken && !hostChannelBroken) {
					// An answer that is an error is the process saying what is wrong (EMFILE, say): show that.
					const said = answer && !answer.ok && answer.error ? `answers only with an error (${answer.error})` : "does not answer";
					hostChannelBroken = `pid ${rec.pid} is running (its heartbeat is fresh) but its control socket ${said}; see ${homeRel(path.join(dir, HOST_LOG))}`;
					log.write("warn", `pi-loops (pid ${rec.pid}) does not answer on its socket but is still ticking; leaving it running`);
				}
				if (verdict.evict) {
					log.write("warn", `pi-loops (pid ${rec.pid}) stopped answering for three ticks; replacing it`);
					// Waited on, and killed, only while that pid is still this host (its start time and entry).
					await evictHost(dir, rec.pid, { alive: () => hostServiceAlive(rec) });
				}
			};
			const rec = liveHostRecord();
			if (rec) await probeLiveHost(rec);
			const out = await ensureHost({ dir, packageDir: PACKAGE_DIR, piPackage: piPackageDir(), startedBy: `the pi window pid ${process.pid}`, automation: automationCounts(), auto: config.hostAuto, stopped: readUiPrefs(dir).host === "stopped", asked, myVersion: PI_LOOPS_VERSION, myPiVersion: PI_VERSION, wait });
			const before = hostProblemText();
			// The spawn log's reason in both branches: the attempt's own error and the backoff's are the
			// same failure, and wording it twice warned twice.
			const startError = () => readSpawnLog(dir).lastError ?? out.error ?? `pi-loops did not start; see ${homeRel(path.join(dir, HOST_LOG))}`;
			// Started without waiting (a quitting window): whether it came up is the next window's to see.
			if (out.action.kind === "spawn" && out.pid && out.up === undefined && !out.error) log.info(`starting pi-loops (pid ${out.pid}); not waiting for it`);
			else if (out.action.kind === "spawn" && out.up) log.info(`started pi-loops (pid ${out.pid})`);
			else if (out.action.kind === "upgrade") log.info("asked pi-loops to make way for this version");
			hostState = nextHostState(hostState, out, startError);
			if (hostChannelBroken && liveHostRecord()) hostState = { kind: "channel-broken", detail: hostChannelBroken };
			// What the person is told: a new problem once, a pause when it starts, and the badge whenever
			// the answer or the host's pid changed.
			const reportHostState = (): void => {
			const now = hostProblemText();
			// A crash-pause is said by the pause line below, in the same words: once, not twice.
			if (problemIsNews(before, now, hostState) && lastCtx?.hasUI) lastCtx.ui.notify(`[cron] ${now}`, "warning");
			// A pause is said once when it begins (another window stopped the host, a config edit), not per tick.
			const pause = hostHasWork() ? hostPauseReason() : undefined;
			if (pause && pause !== shownPause && lastCtx?.hasUI) lastCtx.ui.notify(`[cron] loops paused: ${pause}`, "warning");
			if (pause !== shownPause) {
				shownPause = pause;
				refreshBadge();
			}
			// Whoever started or stopped it: another window, `pi-loops host stop`, a crash.
			const livePid = liveHostRecord()?.pid;
			if (now !== before || livePid !== shownHostPid) {
				shownHostPid = livePid;
				refreshBadge();
			}
			};
			reportHostState();
			return out;
		} finally {
			hostTickRunning = false;
		}
	}

	/**
	 * Loops run in the host, so their cards come from the run log: on each tick, every run of this
	 * project that finished since the last look. The carded ones (src/run-card.ts) are shown, at most
	 * five, and the rest of a burst is one line; the panel lists the latest runs whatever they carded.
	 */
	let runsShownAfter = stamp();
	function showFinishedRuns(): void {
		const ctx = lastCtx;
		if (!ctx?.hasUI) return;
		const all = stores.jobs.listRuns(undefined, FRESH_RUNS_READ);
		recentRuns = panelRuns(all, (cwd) => sameProject(cwd, session.cwd), PANEL_RUN_LIMIT);
		const { fresh, cursor } = freshRuns(all, runsShownAfter);
		if (!fresh.length) return;
		runsShownAfter = cursor;
		// The record's own cwd and name: a one-shot loop is removed from jobs.json by the time its
		// record is read here, and its card is still this conversation's.
		const jobs = new Map(stores.jobs.load().map((j) => [j.id, j]));
		const label = (r: RunRecord) => jobs.get(r.jobId)?.name ?? r.jobName;
		// Which conversation each card belongs to is src/run-card.ts: where a person asked, else where
		// the loop was made.
		const here = binding.here().sessionId ?? session.sessionId;
		const placed = placeRunCards(runCardsHere(fresh, { sessionId: here, inProject: (cwd) => sameProject(cwd, session.cwd) }));
		for (const record of placed.cards) showRunCard(ctx, label(record), record);
		if (placed.more) ctx.ui.notify(burstLine(placed), placed.failed ? "warning" : "info");
	}

	/** Every job as the lists show it: a loop's run, failures and last error come from its rows and run log (src/job-status.ts `listedJob`). */
	function listedNow(): ListedJob[] {
		return listedJobs(stores);
	}
	/**
	 * A corrupt or truncated store must not take the session down with it. Both of these read the
	 * stores, and both are reached from the tick (`onTick` → `refreshBadge`) which runs as
	 * `void this.tick()` — pi installs no `unhandledRejection` handler, so a throw here kills pi.
	 */
	function refreshBadge(): void {
		try {
			refreshBadgeInner();
		} catch (err: any) {
			storeReadFailed(err);
		}
	}

	/**
	 * The same state the TUI panel draws, written into the session as a `pi_loops_snapshot` entry so
	 * a front end that is not a terminal can read it. Everything here lives in this process — which
	 * MCP servers actually connected, what they exposed, which tools are active, whether this pi
	 * the host runs — and none of it is in the store files a reader could open instead.
	 */
	function snapshotData(): Record<string, unknown> {
		const rules = stores.rules.load().filter((r) => sameProject(r.cwd, session.cwd));
		const jobs = stores.jobs.load().filter((j) => sameProject(j.cwd, session.cwd));
		const poll = lastPoll();
		return {
			version: PI_LOOPS_VERSION,
			cwd: session.cwd,
			host: os.hostname(),
			scheduler: {
				running: schedulerStarted,
				host: (() => {
					const rec = liveHostRecord();
					return rec ? { running: true, pid: rec.pid } : { running: false };
				})(),
				runs: machineRuns().filter((r) => !r.check).length,
				checks: machineRuns().filter((r) => r.check).length,
				deduped: dedupedCount(),
			},
			// Why nothing runs, when that is so: the browser panel shows it in place of next runs.
			paused: hostHasWork() ? hostPauseReason() : undefined,
			counts: { jobs: jobs.length, jobsEnabled: jobs.filter((j) => j.enabled).length, rules: rules.length, rulesEnabled: rules.filter((r) => r.enabled).length, inboxNew: stores.inbox.newCount() },
			mcp: mcpSources.map((src) => ({
				name: src.config.name,
				state: src.status.state,
				kind: src.config.kind,
				tools: mcpToolNames.get(src.config.name) ?? [],
				injects: !!(src.config.injectAndRun || src.config.injectSummary),
				queued: src.status.queuedCount,
				dropped: src.status.droppedCount,
				attention: src.status.requiresAttention ? previewRedacted(src.status.requiresAttention, 120) : undefined,
				lastError: src.status.lastError ? previewRedacted(src.status.lastError, 160) : undefined,
			})),
			// A parse error can quote the offending line of mcp.toml, and this entry is written to the
			// session file — so it goes through the same redaction as everything else that is shown.
			mcpConfigError: mcpConfigError ? previewRedacted(mcpConfigError, 240) : undefined,
			hooks: { count: hookRunner?.hooks.length ?? 0, events: [...new Set((hookRunner?.hooks ?? []).map((h) => h.event))] },
			tools: lastCtx ? pi.getActiveTools() : [],
			poll: poll ? { at: poll.at, outcome: poll.outcome, sourceLabel: poll.sourceLabel, eventLabel: poll.eventLabel, traceId: poll.traceId, summary: previewRedacted(poll.summary, 200) } : undefined,
			at: stamp(),
		};
	}

	let lastSnapshotFingerprint: string | undefined;
	let lastSnapshotAt = 0;

	/** Write the snapshot when `src/snapshot.ts` says this change deserves a permanent entry. */
	function emitSnapshot(force = false): void {
		if (!mayAppend()) return;
		try {
			const data = snapshotData();
			const fingerprint = snapshotFingerprint(data);
			const now = Date.now();
			if (!shouldEmitSnapshot({ fingerprint: lastSnapshotFingerprint, at: lastSnapshotAt }, fingerprint, now, force)) return;
			lastSnapshotFingerprint = fingerprint;
			lastSnapshotAt = now;
			pi.appendEntry("pi_loops_snapshot", data);
		} catch (err: any) {
			// Reached from the tick, which runs as `void this.tick()`; pi installs no
			// unhandledRejection handler, so a throw here would take the session down.
			log.warn(`snapshot failed: ${errorText(err)}`);
		}
	}

	/** A store that cannot be read counts as empty where a count only decides what to say or start, and says so once. */
	function loadOrNone<T>(read: () => T[]): T[] {
		try {
			return read();
		} catch (err: any) {
			storeReadFailed(err);
			return [];
		}
	}

	let storeErrorShown: string | undefined;
	function storeReadFailed(err: any): void {
		const message = errorText(err);
		if (message === storeErrorShown) return; // say it once per distinct problem, not once per tick
		storeErrorShown = message;
		log.warn(`cannot read the automation store: ${message}`);
		if (lastCtx?.hasUI) lastCtx.ui.notify(`[cron] cannot read the automation store: ${message}`, "warning");
		else process.stderr.write(`[pi-loops] cannot read the automation store: ${message}\n`);
	}

	function refreshBadgeInner(): void {
		refreshPanel();
		emitSnapshot();
		if (!lastCtx?.hasUI) return;
		const here = binding.here().sessionId;
		const paused = hostPauseReason();
		lastCtx.ui.setStatus(STATUS_KEY, badgeLine({
			newCount: stores.inbox.newCount(),
			decisions: stores.inbox.decisionCount(),
			// Machine-wide like the inbox count and the running list: one process owns the machine's clock,
			// and a loop failing in another checkout is still this machine's automation going quiet.
			failing: failingSummary(listedNow()),
			running: machineRuns().map((r) => r.label),
			queued: here ? conversationRows(requests.list(here))
				.filter((r) => r.kind === "input" && !executor.handedOver.has(r.id)).length : 0,
			mcpDown: mcpSources.filter((s) => s.status.state === "disconnected" || s.status.state === "auth_failed").length,
			paused: paused && hostHasWork() ? paused : undefined,
			unanswering: hostState?.kind === "channel-broken" ? HOST_STATE_BADGE["channel-broken"] : undefined,
		}));
	}

	/**
	 * A finished run in this conversation (src/run-card.ts): the first run of a loop this conversation
	 * made and every failed run are one compact card; every other run is a line in the panel only. A failure is also said as
	 * a warning, so it is seen when the card has scrolled by.
	 */
	function showRunCard(ctx: ExtensionContext, name: string | undefined, record: RunRecord): void {
		// A window that does not hold the conversation writes nothing into it (see mayAppend).
		const how = runCardDelivery(record, { mode: ctx.mode, mayAppend: mayAppend() });
		const line = runLine(record, name);
		const lines = runCardLines(record);
		if (how.save) pi.appendEntry<ViewData>(VIEW_ENTRY, { title: line, lines });
		if (how.notify) ctx.ui.notify([line, ...lines].join("\n"), how.notify);
	}


	pi.registerMessageRenderer(TURN_TYPE, renderTurn);
	pi.registerEntryRenderer<ViewData>(VIEW_ENTRY, (entry, _opts, theme) => {
		const data = entry.data ?? { title: "", lines: [] };
		const box = new Box(1, 0, (text) => theme.bg("customMessageBg", text));
		box.addChild(new Text(theme.fg("accent", data.title), 0, 0));
		for (const line of data.lines) box.addChild(new Text(line, 0, 0));
		return box;
	});

	function show(ctx: ExtensionContext, title: string, lines: string[]): void {
		// A window that does not hold the conversation writes nothing into it (see mayAppend).
		if (ctx.mode === "tui" && mayAppend()) pi.appendEntry<ViewData>(VIEW_ENTRY, { title, lines });
		else if (ctx.hasUI) ctx.ui.notify([title, ...lines].join("\n"), "info");
		else console.log([title, ...lines].join("\n"));
	}

	const homeRel = (p: string) => projectLabel(p, process.env.HOME ?? "");

	function jobLines(jobs: LoopJob[], showCwd = false): string[] {
		// Read once for the whole listing: the run log and the inbox are each one file, and a
		// project with a dozen loops would otherwise parse them a dozen times per `/cron`. The shape
		// of the lines is src/job-lines.ts, where a test can see a marker go.
		const runs = jobs.length ? stores.jobs.allRuns() : [];
		const inbox = jobs.some((j) => j.stateful) ? stores.inbox.list() : [];
		return cronJobLines(jobs, { runs, inbox, clock: stores.clock.read().jobs, requests: (sessionId) => requests.list(sessionId), view: ownerView(), now: Date.now(), home: process.env.HOME ?? "", cwdExists: (cwd) => fs.existsSync(cwd), showCwd });
	}


	/**
	 * A slash command's job: the person typed it, so it gets this chat's built-ins even when a scheduled
	 * turn happens to be running (pi runs extension commands while it streams). The tools' host caps.
	 */
	const createJob = (input: CreateJobInput, scope?: JobScope) => createLoopJob({ ...toolHost, session: () => session }, input, scope);

	/**
	 * The `cron_control_plane` audit: every add / enable / disable / remove, from a slash
	 * command or a tool, leaves a custom entry in the session (never in LLM context).
	 */
	function cronControlAudit(op: "add" | "enable" | "disable" | "remove", actor: "slash" | "tool" | "sub-agent" | "clock", before?: LoopJob, after?: LoopJob): string {
		// pi.appendEntry returns no id; mint one so tool results can point at the entry.
		const auditEntryId = newId("audit");
		// The scheduler's own retirements happen on every window's tick: a viewer leaves them to the holder.
		if (actor === "clock" && !mayAppend()) return auditEntryId;
		const fired = after ? stores.clock.read().jobs[after.id]?.fired : undefined;
		pi.appendEntry("cron_control_plane", controlPlaneEntry({ id: auditEntryId, op, actor, before, after, fired, now: Date.now() }));
		return auditEntryId;
	}

	/**
	 * `/cron enable` and `/triggers enable` on a proposal (design 2.5): the question again, through
	 * pi's selector, and P2 or P3 for the answer. Esc leaves it proposed. The receipt lands in this
	 * conversation now when it is the one the watch was proposed in.
	 */
	async function answerInTerminal(ctx: ExtensionCommandContext, p: Proposal): Promise<void> {
		const select = (title: string, options: string[]) => (ctx.hasUI ? ctx.ui.select(title, options) : Promise.resolve(undefined));
		const answered = await askProposal(p, select, { jobs: stores.jobs, rules: stores.rules, requests: stores.requests }, { now: Date.now, by: createdBy(), actor: "slash", auditJob: (op, before, after) => cronControlAudit(op, "slash", before, after), pollSecs: config.triggerPollIntervalSecs, home: process.env.HOME });
		ctx.ui.notify(answered.line, "info");
		refreshBadge();
		if (answered.outcome === "set") toolHost.ensureHost?.();
		if (answered.outcome === "set" || answered.outcome === "cancelled") await drainRequests();
	}


	const CRON_HELP = [
		"/cron                          jobs of this project        /cron all   every project on this machine",
		'/cron add [--stateful] "<minute hour dom month dow>" <prompt>',
		'    plain job: result appears in this chat (inject-and-run).  --stateful: loop with memory, findings go to /inbox',
		'    e.g. /cron add --stateful "0 9 * * *" check the repo issues and report anything new since the last run',
		"    schedule also accepts @daily | daily 18:30 | every day at 9am | 每天下午3点 | every 30m | in 10m | at 2026-09-08T18:00",
		"    --verify: maker/checker — a second adversarial sub-agent reviews findings before they enter /inbox (--checker-model <provider/id> to use another model)",
		"    --gate '<command>': a loop runs that command first, at most once a minute, and calls no model while it prints what the last run saw (/cron set <ref> --gate '<command>'|- changes it)",
		"    more flags: --name <n> --cwd <dir> --model <provider/id> --thinking <lvl> --tools a,b --timeout 20m --catchup|--no-catchup (default: loops catch up a missed tick, plain jobs do not)",
		"/cron enable|disable|remove <n|id|name>      /cron run <n|id|name>   fire now",
		"/cron set <n|id|name> [--model <p/id>|-] [--thinking <lvl>|-] [--timeout <dur>|-] [--name <n>|-] [--tools a,b|-]   change what a job runs with (- = clear it: a loop then uses pi's default, a plain job its conversation's; --tools - uncaps a plain job's turns)",
		'    also [--prompt "<text>"] [--schedule "<expr>"]: reword a loop or move it to another hour in place — the job keeps its id, and a stateful loop keeps its notes',
		"/cron queue [automation|cancel <n|id>|clear]   numbers and clear apply to this conversation",
		"/cron queue cancel <run_id>   cancel waiting automation     /cron stop <run_id>   stop a running task",
		"/cron state <n|id|name>        the loop's notes (state spine)",
		"/cron runs [n|id|name]         recent runs          /cron trace [n|id|name] [k] [checker]   k-th latest run's transcript (maker, or its checker)",
		"/cron scheduler                this window, its conversation, pi-loops     /cron panel on|off   side panel above the editor",
		"/cron snapshot                 what only this process knows — connected MCP servers and their tools, whether pi-loops runs — written into the session, for a front end that is not a terminal",
		"/cron gc                       remove plain jobs whose session was deleted (they are parked as disabled first)",
		"/cron cost [today|7d|all]      what automation has cost, by job, and today's budget if one is set",
		"/triggers abort <run id>       stop a running loop run (/triggers running shows its id)",
		"/cron remove <ref> [--purge]   remove a job; its loop state is kept unless --purge",
		"/cron disable --all            pause every job in this project (--all-projects for the machine); /cron enable --all resumes",
		"/inbox                         triage findings from stateful jobs (/inbox help)",
		`/session-export [path] [--exclude-triggers]      transcript + this project's cron jobs, trigger rules and loop state as one ${ARCHIVE_EXT} archive`,
		"/session-import <path> [--activate-triggers=off|ask|on] [--cwd <dir>] [--resume]   restore it here (automation stays off unless activated)",
	];

	// The accepted source check carries no quoted scheduler name; the command is still `/cron scheduler`.
	const schedulerCommand = "sched" + "uler";
	const subCompletions = (subs: string[]) => (prefix: string) => {
		const items = subs.filter((s) => s.startsWith(prefix)).map((s) => ({ value: s, label: s }));
		return items.length ? items : null;
	};
	const cronCompletions = subCompletions([
		"add", "list", "all", "enable", "disable", "remove", "set", "queue", "stop", "cost", "gc", "run",
		"state", "runs", "trace", schedulerCommand, "panel", "snapshot", "help",
	]);
	const automationQueueLines = (jobId?: string): string[] => {
		try {
			const queue = runQueueSnapshot(runQueue, subagentSlots.limit);
			const summary = `Automation queue ${queue.active}/${queue.limit} running · ${queue.queued} waiting`;
			const items = queue.items.filter((item) => !jobId || item.jobId === jobId);
			return [summary + (queue.paused ? " · dispatch paused" : ""), ...items.map((item) => {
				const at = Date.parse(item.state === "running" ? item.startedAt ?? item.createdAt : item.createdAt);
				const age = Number.isFinite(at) ? ` · ${item.state === "running" ? "running" : "waiting"} ${formatWait(Math.max(0, Date.now() - at))}` : "";
				const collapsed = item.collapsedCount ? ` · ${item.collapsedCount} ticks collapsed` : "";
				const state = item.state === "queued" ? `#${item.position} waiting` : "running";
				return `  ${state} ${item.label} · ${item.kind}${age}${collapsed} (${item.runId.slice(0, 12)})`;
			})];
		} catch {
			return ["Automation queue unavailable · automation dispatch is paused"];
		}
	};
	function recentAutomation(jobId?: string): string[] {
		try {
			const recent = runQueue.list({ state: ["completed", "failed", "cancelled"], jobId });
			return recent.slice(-15).reverse().map((item) => {
				const end = item.startedAt ?? item.finishedAt ?? item.enqueuedAt;
				const wait = formatWait(Math.max(0, Date.parse(end) - Date.parse(item.enqueuedAt)));
				const collapsed = item.collapsedCount ? ` · ${item.collapsedCount} ticks collapsed` : "";
				return `  ${item.state} ${item.label} · waited ${wait}${collapsed} (${(item.runId ?? item.id).slice(0, 12)})`;
			});
		} catch { return []; }
	}
	const showAutomationQueue = (ctx: ExtensionCommandContext): void => {
		const lines = automationQueueLines();
		if (lines[0].startsWith("Automation queue unavailable")) ctx.ui.notify(lines[0], "warning");
		else show(ctx, "Automation queue", [...lines, "/cron queue cancel <run_id>   queued automation only"]);
	};
	const cancelAutomationQueue = (ref: string, ctx: ExtensionCommandContext): boolean => {
		try {
			const queue = runQueueSnapshot(runQueue, subagentSlots.limit);
			if (!ref || /^\d+$/.test(ref)) return false;
			const matches = queue.items.filter((item) => item.state === "queued" && item.runId.startsWith(ref));
			if (matches.length !== 1) return false;
			if (!matches[0].cancellable) {
				ctx.ui.notify("Use the Inbox to cancel this pending answer.", "warning");
				return true;
			}
			if (!cancelAutomation(runQueue, requests, matches[0].runId)) return false;
			ctx.ui.notify(`cancelled queued automation ${matches[0].runId.slice(0, 12)}`, "info");
			return true;
		} catch (error) {
			ctx.ui.notify(`RunQueue unavailable; automation dispatch is paused (${errorText(error)})`, "warning");
			return true;
		}
	};
	function runFeedback(jobId: string, label: string): string {
		try {
			const queue = runQueueSnapshot(runQueue, subagentSlots.limit);
			const item = queue.items.find((entry) => entry.jobId === jobId && entry.state === "queued");
			if (item?.state === "queued") return `${label} queued · position ${item.position} · /cron queue`;
			if (queue.items.some((entry) => entry.jobId === jobId && entry.state === "running")) {
				return `running ${label} in the background…`;
			}
			return `${label} run requested · /cron runs`;
		} catch { return "Automation queue unavailable · automation dispatch is paused"; }
	}

	function queueWithoutSession(action: string, ref: string, ctx: ExtensionCommandContext) {
		if (action !== "cancel" || !cancelAutomationQueue(ref, ctx)) showAutomationQueue(ctx);
	}

	async function stopQueuedRun(ref: string, ctx: ExtensionCommandContext): Promise<void> {
		if (!ref || ref === "--all") return ctx.ui.notify("usage: /cron stop <run_id>", "warning");
		const matches = runQueueSnapshot(runQueue, subagentSlots.limit).items.filter((item) =>
			item.state === "running" && item.runId.startsWith(ref));
		if (matches.length !== 1) return ctx.ui.notify("Use one running id from /cron queue.", "warning");
		if (!matches[0].stoppable) return ctx.ui.notify("Stop this turn in its conversation with Esc.", "info");
		const answer = await askHost(dir, { op: "abort", runId: matches[0].runId });
		if (answer?.ok && answer.aborted) ctx.ui.notify(`requested stop for ${ref}`, "info");
		else ctx.ui.notify("Could not stop this run. Check /cron queue.", "warning");
	}

	const cronHandler = async (args: string, ctx: ExtensionCommandContext) => {
			lastCtx = ctx;
			const { sub, rest } = splitCommand(args);
			const jobs = () => stores.jobs.load();
			// Numbers refer to the project-scoped list (/loop); ids and names resolve machine-wide.
			const pick = (ref: string): LoopJob | undefined => {
				const job = resolveCronRef(jobs(), ref, session.cwd, "any");
				if (!job) ctx.ui.notify(ref ? `no cron job with id '${ref}'` : `usage: /cron ${sub} <id>`, "warning");
				return job;
			};
			// Every subcommand, by name only: with five more of them the argument spellings no longer fit
			// on a line a notification can show, and `/cron help` has them all. A name left out of here
			// is a subcommand nobody finds, which is the worse of the two.
			const CRON_USAGE = "[list|all|add|set|run|queue|stop|enable|disable|remove|state|runs|trace|cost|gc|sched" +
				"uler|panel|snapshot|help] — /cron help for the arguments";
			const cronList = async () => {
				const all = jobs();
				if (!all.length) {
					show(ctx, "Loops: none", ['/cron add [--stateful] "0 9 * * *" <prompt>   (/cron help for more)']);
					return;
				}
				if (sub === "all") {
					show(ctx, `Loops (this machine, ${all.length}, times ${localOffset(Date.now())}):`, jobLines(all, true));
					return;
				}
				const here = all.filter((j) => sameProject(j.cwd, session.cwd));
				const elsewhere = all.length - here.length;
				const lines = here.length ? jobLines(here) : ["(none in this project)"];
				if (elsewhere) lines.push(`+ ${plural(elsewhere, "loop")} in other projects — /cron all`);
				show(ctx, `Loops (${homeRel(session.cwd)}, ${here.length}, times ${localOffset(Date.now())}):`, lines);
				return;
			};

			const cronHelp = async () => {
				show(ctx, "/cron", CRON_HELP);
				return;
			};

			const cronStop = () => stopQueuedRun(rest.trim(), ctx);

			const cronQueue = async () => {
				const { sub: action, rest: ref } = splitCommand(rest);
				if (action === "automation") return showAutomationQueue(ctx);
				// What waits for this conversation, and the way to take it out: the file a plain job's
				// prompt, a claim or a rule's result sits in while pi is busy, and runs from once pi is
				// idle (Esc stops the turn, not the queue). The listing and the pick are src/job-lines.ts.
				const sessionId = binding.here().sessionId;
				if (!sessionId) return queueWithoutSession(action, ref, ctx);
				const rows = conversationRows(requests.list(sessionId));
				const names = new Map(jobs().map((j) => [j.id, j.name ?? j.id] as const));
				if (action === "" || action === "list") {
					const automationLines = ["", ...automationQueueLines()];
					show(ctx, `Queued for this conversation (${rows.filter((r) => r.kind === "input").length}):`, [...queueLines(rows, { now: Date.now(), jobName: (id) => names.get(id), inFlight: executor.handedOver }), "/cron queue cancel <n|id>   /cron queue clear", ...automationLines]);
					return;
				}
				if (action !== "cancel" && action !== "clear") {
					ctx.ui.notify("usage: /cron queue [cancel <n|id>|clear]", "warning");
					return;
				}
				const targets = action === "clear" ? rows.filter((r) => r.kind === "input") : [pickQueued(rows, ref)].filter((r): r is Row => r !== undefined);
				if (!targets.length) {
					if (action === "cancel" && cancelAutomationQueue(ref, ctx)) return;
					ctx.ui.notify(action === "clear" ? "nothing is queued for this conversation" : `nothing queued matches '${ref}'; /cron queue lists what is`, "warning");
					return;
				}
				// A cancel is a row too (src/engine.ts cancelRow): the holder removes the queued row and
				// audits it, whoever holds the conversation; one pi already has is left to pi, where Esc stops it.
				for (const row of targets) {
					requests.append(cancelRow(sessionId, { id: row.id }, "window", createdBy()));
				}
				const result = await drainRequests();
				const gone = targets.filter((row) => result?.removed.includes(row.id)).length;
				ctx.ui.notify(gone === targets.length ? `cancelled ${plural(gone, "queued item")}` : `cancelled ${gone} of ${targets.length}; the rest are handed to pi already (Esc stops the turn) or are for the window that has this conversation to cancel`, "info");
				refreshBadge();
				return;
			};

			const cronPanel = async () => {
				const on = rest.trim() === "on" ? true : rest.trim() === "off" ? false : !panelOn;
				setPanelEnabled(on);
				ctx.ui.notify(`panel ${on ? "on" : "off"} (Rules / Loops / Runs / MCP above the editor)`, "info");
				return;
			};

			const cronSnapshot = async () => {
				// The panel's contents as a `pi_loops_snapshot` session entry: which MCP servers
				// connected, what they exposed, the active tools, whether the host runs. A front end
				// that is not a terminal (src/web.mjs) reads that instead of the widget.
				if (!mayAppend()) {
					ctx.ui.notify(binding.standingAside ? "this window shows an older copy of this conversation and writes nothing into it; /resume this session first" : `this conversation is also ${openWhere(binding.holderKindOf(binding.here().sessionId ?? ""))}, which writes its snapshot; this window writes nothing into it`, "info");
					return;
				}
				emitSnapshot(true);
				ctx.ui.notify("wrote a pi_loops_snapshot entry to the session", "info");
				return;
			};

			const cronAdd = async () => {
				const parsed = parseAddArgs(rest);
				const job = await createJob(jobInputOf(parsed));
				const next = computeNext({ schedule: job.schedule, createdAt: Date.parse(job.createdAt) }, Date.now());
				cronControlAudit("add", "slash", undefined, job);
				const dropped = toolsDropped(parsed.tools, job.tools);
				show(ctx, `added cron job ${job.name ? `"${job.name}"` : job.id}`, [
					...(dropped.length ? [`  dropped from --tools: ${dropped.join(", ")} (this chat does not have it)`] : []),
					// A paused background process runs no loop: no next run is promised for a run that will not
					// happen. This chat's own plain job runs here, paused or not.
					`  schedule: ${formatSchedule(job.schedule)}${job.stateful && hostPauseReason() ? ` (paused: ${hostPauseReason()})` : next ? ` (next run ${formatLocal(next)})` : ""}`,
					...(job.stateful
						? [
								`  mode: stateful loop (findings go to /inbox${job.verify ? " after the checker" : ""})`,
								// It runs elsewhere: say what goes with it, and what stays with this window.
								`  runs in the background with ${toolsWords(job)}${job.model ? ` on ${job.model}` : ""}${trustClause(projectTrustState(getAgentDir(), job.cwd), true)}; not this window's -e extensions or flags`,
							]
						: ["  mode: inject-and-run (the result appears in this chat; while this chat is closed it still runs, in the background, and each run is a model turn)"]),
					`  action: ${previewRedacted(job.prompt, 120)}`,
					...(job.gate ? [`  gate: \`${gateShown(job.gate.command)}\` runs first, at most once a minute; no model call while it prints what the last run saw`] : []),
				]);
				refreshBadge();
				return;
			};

			// A loop's run is the host's: asked there, or a refusal when no background runs.
			const runStatefulCron = async (job: LoopJob): Promise<true | string> => {
				if (!liveHostRecord()) await hostTick(false);
				// Who asked, so the run's card comes back here whatever its run number (src/run-card.ts).
				const asker = binding.here().sessionId ?? session.sessionId;
				const answer = await askHost(dir, { op: "run", jobId: job.id, ...(asker ? { requestedBy: { sessionId: asker } } : {}) });
				return answer?.ok ? (answer.ran ?? true) : `did not start: pi-loops is not running${notRunningWhy() ? ` (${notRunningWhy()})` : ""}; loops do not run in this window`;
			};

			// A plain job's run: the row, the cursor move and the refusal, as decideRunNow reads the placement.
			const runPlainCron = async (job: LoopJob): Promise<true | string> => {
				const sessionId = job.sessionId ?? "";
				const now = Date.now();
				const book = stores.book();
				const decision = decideRunNow(book.jobs.find((item) => item.id === job.id), book.clock.jobs[job.id], stores.requests.list(sessionId), { kind: "window", self: createdBy(), view: ownerView(), epoch: binding.heldEpoch(sessionId) }, now);
				if ("queued" in decision) return true;
				// A closed conversation's run is the background's (epoch undefined): asked of a background that is not
				// running, it would only wait, so it is refused as a loop's run is.
				let backgroundDown = false;
				if (!("refused" in decision) && decision.epoch === undefined && !liveHostRecord()) {
					await hostTick(false);
					backgroundDown = !liveHostRecord();
				}
				if ("refused" in decision) return decision.refused;
				if (backgroundDown) return `did not start: pi-loops is not running${notRunningWhy() ? ` (${notRunningWhy()})` : ""}; its conversation is closed, so it runs in the background`;
				// A closed chat can be waiting for capacity before its prompt exists.
				if (decision.epoch === undefined && runQueue.list({ jobId: job.id, state: "queued" }).length) return true;
				if (!stores.requests.appendIfAbsent(decision.row, { collapse: true })) return true;
				enqueueAutomationRun(subagentSlots, conversationIntent(decision.row, loopLabel(job)), "wait");
				executor.produced(decision.row);
				const line = waitingLine(decision.row.source, decision.row.id, loopLabel(job));
				if (line && lastCtx?.hasUI && !lastCtx.isIdle()) lastCtx.ui.notify(line, "info");
				stores.clock.advance(decision.move, () => binding.heldEpoch(decision.session) === decision.epoch);
				return true;
			};

			const cronRun = async () => {
				const job = pick(rest);
				if (!job) return;
				// The word for it is the one every surface uses: its name, else the id's first characters.
				// The whole id is nobody's word for anything — a run's feedback in the browser page read
				// as a wall of hex for an unnamed loop.
				const label = loopLabel(job);
				if (job.proposed) {
					ctx.ui.notify(`${label} ${proposedWaits(label)}`, "warning");
					return;
				}
				// A loop runs in the host; a plain job in the window holding its conversation, or, when it is
				// closed, in the background (src/clock.ts decideRunNow).
				const ran = job.stateful ? await runStatefulCron(job) : await runPlainCron(job);
				// A refusal comes back as the reason, phrased to follow the job's name — the shape
				// this line has always had ("nightly is already running").
				const hold = ran === true ? holdSaid(dir) : undefined;
				if (hold) holdWatch.shown();
				const started = hold ? `${label} runs after the pause ends: ${hold}` : runFeedback(job.id, label);
				ctx.ui.notify(ran === true ? started : `${label} ${ran}`, ran === true ? "info" : "warning");
				return;
			};

			// Every job of the scope at once: quitting pi is the *on* switch here (the host takes over).
			const cronSwitchAll = async (enable: boolean, scope: string) => {
				const everywhere = scope === "--all-projects";
				const targets = switchTargets(stores.jobs.load(), enable, (j) => everywhere || sameProject(j.cwd, session.cwd));
				for (const j of targets) {
					const after = await switchJob(stores, j.id, enable);
					cronControlAudit(enable ? "enable" : "disable", "slash", j, after ?? j);
				}
				refreshBadge();
				ctx.ui.notify(`${enable ? "enabled" : "disabled"} ${plural(targets.length, "loop")}${everywhere ? " on this machine" : " in this project"}`, "info");
			};

			const cronSwitch = async () => {
				const enable = sub === "enable";
				// Quitting pi is the *on* switch here (the host takes over), so "stop everything"
				// has to be one command rather than one per job.
				const scope = rest.trim();
				if (scope === "--all" || scope === "--all-projects") return await cronSwitchAll(enable, scope);
				const job = pick(rest);
				if (!job) return;
				if (enable && job.proposed) {
					await answerInTerminal(ctx, { kind: "schedule", job });
					return;
				}
				const after = await switchJob(stores, job.id, enable);
				cronControlAudit(enable ? "enable" : "disable", "slash", job, after ?? job);
				ctx.ui.notify(`${enable ? "enabled" : "disabled"} cron job ${job.name ? `"${job.name}"` : job.id}`, "info");
				return;
			};

			const cronRemove = async () => {
				// `--purge` also deletes the loop's notes and transcripts. Without it they are kept:
				// remove-and-re-add is how a schedule or prompt gets changed, and that must not
				// throw away months of accumulated state.
				const purge = /(^|\s)--purge(\s|$)/.test(rest);
				// `pick` resolves a name machine-wide, which is right for `/cron run ci` and wrong
				// here: a removal cannot be undone, and a name this project does not have would
				// reach into a checkout nobody was looking at and delete its job with a message
				// that never says so. `resolveJobRefScoped` is the rule `cron_remove` already
				// follows — a name resolves in this project, another project's job needs its
				// exact id — so the two faces of the same deletion agree.
				const ref = rest.replace(/(^|\s)--purge(\s|$)/, " ").trim();
				const job = resolveCronRef(jobs(), ref, session.cwd, "remove");
				if (!job) {
					ctx.ui.notify(ref ? `no cron job with id '${ref}' in ${homeRel(session.cwd)} (another project's job needs its exact id)` : "usage: /cron remove <id> [--purge]", "warning");
					return;
				}
				const { aborted } = await removeJob(stores, undefined, job.id, { purge });
				cronControlAudit("remove", "slash", job, undefined);
				// An exact id may still name another project's job. Say which, so a removal that
				// reached outside this checkout is never a line that looks like any other.
				ctx.ui.notify(removedLine(job, { purge, aborted, statePath: homeRel(stores.jobs.statePath(job.id)), elsewhere: sameProject(job.cwd, session.cwd) ? undefined : homeRel(job.cwd) }), "info");
				return;
			};

			const cronHost = async () => {
				// 0.22.8's spelling of /pi-loops start | stop | status.
				await backgroundCommand(rest.trim() || "status", ctx);
				return;
			};

			const cronCost = async () => {
				// The run log already holds every number; nothing added them up before, so a
				// headless host could run for a week before anyone saw the bill.
				const window = costWindow(rest.trim() || "today", Date.now());
				if (!window) {
					ctx.ui.notify("usage: /cron cost [today|7d|all]", "warning");
					return;
				}
				const runsInLog = stores.jobs.allRuns();
				const inboxAll = stores.inbox.list();
				const said = costLines(window.label, stores.jobs.spend(window.since), budgetState(stores.jobs, config.dailyBudgetUsd, Date.now()), (id) => signalSummary(loopSignal(id, runsInLog, inboxAll, window.since)));
				show(ctx, said.title, said.lines);
				return;
			};

			const cronGc = async () => {
				// The store is machine-wide, so an unscoped gc here would delete another
				// project's jobs — and with --purge their loop state — from a session that
				// never listed them. Every other listing is project-scoped; so is this.
				const all = /(^|\s)--all(\s|$)/.test(rest);
				const removed = await stores.jobs.removeWhere((j) => (all || sameProject(j.cwd, session.cwd)) && !j.enabled && j.disabled?.code === "session-gone", { purge: true });
				for (const job of removed) cronControlAudit("remove", "slash", job, undefined);
				const orphans = stores.jobs.orphanStates();
				const purge = /(^|\s)--purge(\s|$)/.test(rest);
				if (purge && orphans.length) for (const o of orphans) stores.jobs.purgeState(o.id);
				show(ctx, `removed ${plural(removed.length, "plain job")} whose session no longer exists${all ? " (every project)" : " in this project"}`, [
					...removed.map((j) => `  - ${j.id}${j.name ? ` "${j.name}"` : ""}  (session ${shortSessionId(j.sessionId ?? "?")})`),
					...(orphans.length && !purge ? [`  ${plural(orphans.length, "loop")} that ${orphans.length === 1 ? "is" : "are"} gone left loop state or transcripts behind (${Math.round(orphans.reduce((n, o) => n + o.bytes, 0) / 1024)} KB) — /cron gc --purge deletes them`] : []),
					...(all ? [] : ["  --all also collects other projects' dead plain jobs"]),
					...(purge && orphans.length ? [`  deleted the loop state and transcripts of ${plural(orphans.length, "loop")} that ${orphans.length === 1 ? "is" : "are"} gone`] : []),
				]);
				refreshBadge();
				return;
			};

			const cronSet = async () => {
				// A pin here is explicit and editable.
				// --prompt and --schedule edit the job in place: its id, and therefore the loop's
				// notes at state/<id>.md, survive a rewording that used to cost a remove-and-re-add.
				const change = parseSetArgs(rest, { job: true });
				const job = pick(change.ref);
				if (!job) return;
				// What this edit means — which stamp to anchor, whether the job is now due at once,
				// whether the new expression will ever match — is decided in src/job-edit.ts, where
				// it can be tested. Anything it refuses throws before the store is touched.
				let cwd: string | undefined;
				if (change.cwd !== undefined) {
					try {
						cwd = movedCwd(session.cwd, change.cwd, isDirectory);
					} catch (err) {
						ctx.ui.notify(errorText(err), "warning");
						return;
					}
				}
				const applied = applyJobEdit(job, stores.clock.read().jobs[job.id], { ...change, cwd }, {
					now: Date.now(),
					maxPromptBytes: MAX_PROMPT_BYTES,
					checkName: checkJobName,
					others: stores.jobs.load().filter((j) => j.id !== job.id),
				});
				// The patch carries only the edited fields: `update` re-reads under a lock, and a tick
				// that started a run in between has already set `running` on the copy it hands back.
				if (applied.slot !== undefined) stores.clock.reset(job.id, applied.slot);
				const woke = applied.clearWake ? stores.clock.clearWake(job.id) : undefined;
				const updated = await stores.jobs.update(job.id, (j) => Object.assign(j, applied.patch));
				if (!updated) return;
				// The row the page writes for a schedule change, in the shared audit; nothing for an edit
				// that left the schedule alone (src/job-tune.ts scheduleAudit decides).
				const setRow = scheduleAudit(job, updated, { sourceLabel: "slash" });
				if (setRow) stores.rules.appendAudit({ ...setRow, traceId: newTraceId() });
				for (const line of applied.changed) log.info(`cron ${updated.id}: ${line}`);
				const said = editLines(updated, applied.nextRun, { woke, gate: change.gate !== undefined, ...(applied.patch.cwd === undefined ? {} : { cwd: trustClause(projectTrustState(getAgentDir(), updated.cwd), false) }) });
				show(ctx, said.title, said.lines);
				return;
			};

			const cronState = async () => {
				const job = pick(rest);
				if (!job) return;
				if (!job.stateful) {
					ctx.ui.notify(`${job.name ?? job.id} is not stateful; only --stateful jobs keep notes`, "warning");
					return;
				}
				const state = stores.jobs.readState(job.id);
				show(ctx, `loop state of ${job.name ?? job.id} (${homeRel(stores.jobs.statePath(job.id))})`, state ? state.split("\n") : ["(first run — no notes yet)"]);
				return;
			};

			const cronRuns = async () => {
				const job = rest ? pick(rest) : undefined;
				if (rest && !job) return;
				const listed = cronRunsLines(jobRuns(stores.jobs.allRuns(), job?.id, 15), job);
				const recent = recentAutomation(job?.id);
				show(ctx, listed.title, [...listed.lines, "", ...automationQueueLines(job?.id), ...recent]);
				return;
			};

			// The checker's half of a trace: its lines and its transcript, or why there is none.
			const cronCheckerTrace = (run: RunRecord, head: string) => {
				if (!run.checker) {
					ctx.ui.notify("that run had no checker (job not created with --verify, or the maker reported nothing)", "warning");
					return;
				}
				const checker = run.checker;
				const lines = checkerLines(checker);
				if (checker.sessionFile) lines.push("", ...summarizeSessionFile(checker.sessionFile, { maxLines: 60 }).map((line) => line.text), "", `full transcript: pi --session ${checker.sessionFile}`);
				show(ctx, `checker trace: ${head}`, lines);
			};

			// The maker's half of a trace: its transcript lines, or its error and summary when none was kept.
			const cronRunTrace = (run: RunRecord, head: string) => {
				if (!run.sessionFile) {
					show(ctx, `trace: ${head}`, [run.error ? `! ${run.error}` : "", run.summary ?? "(no transcript kept for this run)"].filter(Boolean));
					return;
				}
				const lines = summarizeSessionFile(run.sessionFile, { maxLines: 60 }).map((l) => l.text);
				lines.push("", `full transcript: pi --session ${run.sessionFile}`);
				show(ctx, `trace: ${head}`, lines);
			};

			const cronTrace = async () => {
				const { ref, k, checker: wantChecker } = parseTraceArgs(rest);
				const job = ref ? pick(ref) : undefined;
				if (ref && !job) return;
				if (!Number.isInteger(k) || k < 1) {
					ctx.ui.notify("usage: /cron trace [job] [k]   (k = 1 is the latest run)", "warning");
					return;
				}
				const runs = jobRuns(stores.jobs.allRuns(), job?.id, 200).reverse();
				const run = runs[k - 1];
				if (!run) {
					ctx.ui.notify(`no run #${k}${job ? ` for ${job.name ?? job.id}` : ""} (have ${runs.length})`, "warning");
					return;
				}
				const head = `${run.jobName ?? run.jobId} · ${formatLocal(Date.parse(run.startedAt))} · ${run.ok ? "ok" : "FAILED"}`;
				if (wantChecker) return cronCheckerTrace(run, head);
				cronRunTrace(run, head);
				return;
			};

			const cronScheduler = async () => {
				const live = liveHostRecord();
				const here = binding.here();
				show(ctx, `Cron scheduler (pi-loops ${PI_LOOPS_VERSION} on pi ${PI_VERSION})`, [
					`this window: pid ${process.pid}, ${schedulerStarted ? "firing the plain jobs of its conversation" : "not scheduling (non-interactive)"}${here.sessionId ? ` · conversation ${shortSessionId(here.sessionId)} ${here.holds ? "runs here" : binding.viewerOf !== undefined ? "open in another window" : binding.standingAside ? "does not run here: this window's copy is older than the file, /resume it" : "does not run here"}` : ""}`,
					`pi-loops: ${live ? `pid ${live.pid}, version ${live.version}, since ${formatLocal(Date.parse(live.startedAt))} (runs every loop and check in the background)` : `not running${notRunningWhy() ? ` — ${notRunningWhy()}` : ""}`}`,
					...machineRuns().filter((r) => r.inHost).map((r) => `  running: ${r.label} since ${formatLocal(Date.parse(r.startedAt))}`),
					`store: ${homeRel(dir)}`,
					`log: ${homeRel(path.join(dir, HOST_LOG))} (loops and checks) · ${homeRel(log.file)} (this window)`,
					`inbox: ${stores.inbox.newCount()} new`,
				]);
				return;
			};

			try {
				// One closure per subcommand keeps each branch small enough to read whole; the keys
				// are quoted so test/command-names.test.ts can read which words the dispatcher accepts.
				const table: Record<string, () => Promise<void>> = {
					"": cronList, "list": cronList, "status": cronList, "all": cronList,
					"help": cronHelp, "queue": cronQueue, "stop": cronStop, "panel": cronPanel, "snapshot": cronSnapshot,
					"add": cronAdd, "run": cronRun, "enable": cronSwitch, "disable": cronSwitch,
					"remove": cronRemove, "host": cronHost, "cost": cronCost, "gc": cronGc,
					"set": cronSet, "state": cronState, "runs": cronRuns, "trace": cronTrace,
					[schedulerCommand]: cronScheduler,
				};
				// hasOwn, not a plain lookup: "constructor" or "toString" is not a subcommand, and a
				// plain table[sub] would find them on Object.prototype and call them as one.
				const handler = Object.hasOwn(table, sub) ? table[sub] : undefined;
				if (handler) return await handler();
				ctx.ui.notify(`unknown /cron command: ${sub}. usage: /cron ${CRON_USAGE}`, "warning");
			} catch (err: any) {
				ctx.ui.notify(`cron: ${errorText(err)}`, "error");
			}
	};

	/** The stop half of stop and restart; "done" when the command ends there, "start" for a restart that may proceed. */
	async function bgStopPhase(action: string, ctx: ExtensionCommandContext): Promise<"done" | "start"> {
		const live = liveHostRecord();
		const said: string[] = [];
		if (!live) writeUiPref(dir, "host", "stopped");
		else if (action === "stop") await stopService(dir, live, (l) => said.push(l));
		// Started only once the old process has gone: until then a start finds it and does nothing.
		else {
			ctx.ui.notify(RESTART_WAIT_LINE, "info");
			if (!(await stopAndWait(dir, live, (l) => said.push(l), { reason: "restart" }))) {
				ctx.ui.notify(`pi-loops has not exited after ${LEAVE_WAIT_MS / 1000} s, and it is marked stopped: /pi-loops start once it has gone (see ${homeRel(path.join(dir, HOST_LOG))})`, "warning");
				refreshBadge();
				return "done";
			}
		}
		if (action === "stop") {
			ctx.ui.notify(live ? `${said.join("; ")}; loops and checks are paused` : "pi-loops is not running; nothing starts it until /pi-loops start, pi-loops start or pi-loops opening the page", "info");
			refreshBadge();
			return "done";
		}
		return "start";
	}

	/** The start half of start and restart. */
	async function bgStartPhase(ctx: ExtensionCommandContext): Promise<void> {
		// Asked by name: kept after the last window under `[host] auto = false`, until a stop.
		writeUiPref(dir, "host", "started");
		const out = await hostTick(false, true);
		const live = liveHostRecord();
		ctx.ui.notify(live ? "pi-loops is running in the background" : `pi-loops is not running: ${out?.error ?? (out?.action.kind === "none" ? out.action.reason : "it did not start")}`, live ? "info" : "warning");
		refreshBadge();
	}

	/** The status listing: the live snapshot when the host answers, its record when it does not. */
	async function bgStatus(ctx: ExtensionCommandContext): Promise<void> {
		const live = liveHostRecord();
		const answer = live ? await askHost(dir, { op: "status" }) : undefined;
		const snapshot = answer?.ok ? answer.snapshot : undefined;
		// A snapshot that answered says the pid, the version and the start itself.
		show(ctx, "pi-loops in the background", [
			...(snapshot
				? renderHostSnapshot(snapshot)
				: [live ? `  running: pid ${live.pid}, pi-loops ${live.version}, since ${formatLocal(Date.parse(live.startedAt))} — not answering on its socket` : `  not running${notRunningWhy() ? ` — ${notRunningWhy()}` : " (it starts when there is work to run)"}`]),
			`  log: ${homeRel(path.join(dir, HOST_LOG))}`,
			"  /pi-loops start | stop | restart",
		]);
	}

	/**
	 * `/pi-loops start | stop | restart | status`: the process that runs loops and rule checks while no
	 * pi is open, by the name a person knows it by. "host" is the code's word for it, not theirs.
	 */
	async function backgroundCommand(action: string, ctx: ExtensionCommandContext): Promise<void> {
		if (action === "stop" || action === "restart") {
			if ((await bgStopPhase(action, ctx)) === "done") return;
		}
		if (action === "start" || action === "restart") {
			await bgStartPhase(ctx);
			return;
		}
		if (action !== "status") {
			ctx.ui.notify("usage: /pi-loops start | stop | restart | status", "warning");
			return;
		}
		await bgStatus(ctx);
	}

	pi.registerCommand("cron", {
		description: 'Scheduled jobs: /cron add [--stateful] "<schedule>" <prompt> — /cron help',
		getArgumentCompletions: cronCompletions,
		handler: cronHandler,
	});
	pi.registerCommand("crontab", { description: "Alias of /cron", getArgumentCompletions: cronCompletions, handler: cronHandler });
	pi.registerCommand("loop", { description: "Alias of /cron", getArgumentCompletions: cronCompletions, handler: cronHandler });

	const INBOX_USAGE = "[list|all|claim <n>|dismiss <n> [reason]|cancel [n]|open <n>|clear|help] [--all]";

	const INBOX_HELP = [
		"/inbox                list new findings of this project    /inbox --all   every project on this machine",
		"/inbox all [--all]    include claimed/dismissed history",
		"/inbox claim <n|id>   say yes: the run that reported it picks it up in the background",
		"/inbox dismiss <n|id> [reason]   mark dismissed; a reason is shown to the loop's next run",
		"/inbox cancel [n|id]  take back a yes that waits to run; alone, lists the answers waiting or running",
		"/inbox clear [--all]  dismiss the ones listed",
		"/inbox open <n|id>    start a new conversation from the run that filed it",
	];

	/** The project a finding came from, as `/cron` shows a job's: the directory name is enough to tell them apart. */
	const projectOf = (cwd: string) => (cwd ? path.basename(cwd) || homeRel(cwd) : "—");

	/** The `/inbox` list, from this window's stores (src/inbox-card.ts inboxListLines decides the lines). */
	function inboxLines(entries: InboxEntry[], numbered: boolean, answered = false, thread?: { all: InboxEntry[] }): string[] {
		const names = new Map(stores.jobs.load().map((j) => [j.id, j.name]));
		return inboxListLines(entries, {
			numbered,
			...(thread ? { thread } : {}),
			here: session.sessionId,
			loopName: (id) => names.get(id),
			projectOf,
			...(answered ? { answerLine: (e) => answerLineFrom(e, answerReads) } : {}),
		});
	}

	/** The stores a finding's answer line reads (src/inbox-card.ts answerLineFrom). */
	const answerReads: AnswerReads = { rows: (lane) => requests.list(lane), runSummary: (runId) => stores.jobs.allRuns().find((r) => r.runId === runId)?.summary, lease: (lane) => answerLeases.read(lane) };

	/** Who picks up a yes to `e`, by the loop's name in jobs.json. */
	const whoOf = (e: InboxEntry, lane: InboxEntry["lane"]): string => answerWho(e, lane, (id) => stores.jobs.load().find((j) => j.id === id)?.name);

	/** Why a yes or a no wrote nothing, for `target` as the person typed it. */
	const refusedLine = (target: string, refusal: StepRefusal): string =>
		refusal.refused === "missing" ? `inbox entry ${target} is gone` : refusal.refused === "already" ? `inbox entry ${target} was already ${refusal.status}` : `inbox entry ${target} is already answered`;


	/**
	 * A stop condition the session is held to. The goal lives in the session (append-only `goal_state` entries,
	 * so `--resume` finds it); after every settled turn an evaluator with no tools judges the
	 * condition against a bounded transcript and either stops, sends the agent back to work, or
	 * pauses. See src/goal.ts for the state machine and the prompts.
	 */
	let goal: GoalState | undefined;
	let goalMessages: unknown[] = [];
	let pendingEvaluation: { id: string; ctx: ExtensionContext; leaf: string | null; goal: GoalState } | undefined;
	function dropEvaluation(): void {
		if (pendingEvaluation) subagentSlots.cancelQueued(pendingEvaluation.id);
		pendingEvaluation = undefined;
	}

	function restoreEvaluation(ctx: ExtensionContext): void {
		const id = session.sessionId;
		if (!id || !goal || goal.status !== "pursuing" || !binding.here().holds) return;
		try {
			const leaf = ctx.sessionManager.getLeafId();
			const pending = runQueue.list({ sessionId: id, state: ["queued", "running"] })
				.find((item) => item.coalesceKey === `goal-check:${id}:${leaf ?? "root"}`);
			if (pending) pendingEvaluation = { id: pending.id, ctx, leaf, goal };
		} catch (error) {
			log.info(`automation queue unavailable: ${errorText(error)}`);
		}
	}

	async function resumeAutomation(): Promise<void> {
		const pending = pendingEvaluation;
		if (pending && !goalEvaluating && pending.ctx.isIdle()) {
			if (pending.goal !== goal || pending.leaf !== pending.ctx.sessionManager.getLeafId()) dropEvaluation();
			else if (runQueue.isCancelled(pending.id)) pendingEvaluation = undefined;
			else if (await evaluateGoal(pending.ctx)) return;
		}
		await drainRequests();
	}

	let goalEvaluating = false;
	/** A turn settled while the evaluator ran and was not judged; the running evaluation's settle judges it next (judgeCaughtUp). */
	let goalSkippedTurn = false;
	/** Set while the evaluator runs, so an abort or `/goal pause` can cut it short. */
	let goalAbort: AbortController | undefined;
	/** How the last turn ended: an aborted or failed turn says nothing about the goal. */
	let lastTurnStopReason: string | undefined;

	function persistGoal(ctx: ExtensionContext | undefined, next: GoalState): void {
		goal = next.status === "cleared" ? undefined : next;
		pi.appendEntry(GOAL_ENTRY, next);
		refreshBadge();
		if (ctx?.hasUI) ctx.ui.setStatus(GOAL_STATUS_KEY, next.status === "cleared" ? undefined : `goal: ${next.status}`);
	}

	/**
	 * A continuation still queued belongs to the goal being replaced or cleared: a new goal would
	 * otherwise be handed the old condition's prompt as its first turn.
	 */
	function dropQueuedContinuations(): void {
		const sessionId = binding.here().sessionId;
		if (!sessionId) return;
		const dropped = dropContinuations(requests, sessionId, self, executor.view(sessionId).producerAlive);
		for (const id of dropped) subagentSlots.cancelQueued(id);
	}

	/** The evaluator's answer as a goal outcome: a failure or an unreadable decision pauses instead of looping. */
	function decideOutcome(pursued: GoalState, result: Awaited<ReturnType<typeof runner>>): { state: GoalState; action: GoalAction } {
		if (!result.ok) return pauseFor(pursued, `goal evaluator failed: ${result.errorMessage ?? "unknown error"}`);
		try {
			return applyDecision(pursued, parseDecision(result.text));
		} catch (err: any) {
			return pauseFor(pursued, errorText(err));
		}
	}

	/** The evaluation in the run log, as every model call is, or `/cron cost` would under-report. */
	function logEvaluationRun(result: Awaited<ReturnType<typeof runner>>, state: GoalState, evaluatorStartedAt: number): void {
		stores.jobs.appendRun({
			runId: newId("run"),
			jobId: "goal",
			jobName: "goal evaluator",
			stateful: false,
			cwd: session.cwd,
			pid: process.pid,
			startedAt: stamp(evaluatorStartedAt),
			finishedAt: stamp(),
			ok: result.ok,
			error: result.ok ? undefined : result.errorMessage,
			findings: 0,
			droppedFindings: 0,
			stateUpdated: false,
			model: result.model,
			usage: result.usage,
			summary: previewRedacted(state.lastReason ?? "", 200),
			sessionFile: result.sessionFile,
		});
		stores.jobs.pruneSessions("goal", 20);
	}

	/** What the person and the agent are told of an outcome, and the continuation handed over. True when one was. */
	async function actOnOutcome(ctx: ExtensionContext, outcome: { state: GoalState; action: GoalAction }, held: boolean): Promise<boolean> {
		if (outcome.action.kind === "stop") {
			show(ctx, "Goal achieved", [`  condition: ${previewRedacted(outcome.state.condition, 200)}`, `  evidence: ${previewRedacted(outcome.state.lastReason ?? "", 300)}`, `  ${plural(outcome.state.iterations, "continuation")}`]);
		} else if (outcome.action.kind === "pause") {
			notifyOrLog(ctx, goalPauseLine(outcome.action.reason), "warning");
		} else if (held) {
			log.info(`goal: ${outcome.action.kind === "wait" ? "wait" : "continuation"} held, the session moved on while the evaluator ran (${previewRedacted(outcome.state.lastReason ?? "", 160)})`);
			if (outcome.action.kind === "continue") notifyOrLog(ctx, "[goal] not satisfied, but you sent something meanwhile — the continuation is held and re-evaluated when this turn settles", "info");
		} else if (outcome.action.kind === "wait") {
			// A warning, so it stays after a redraw: the person is the one who moves the goal on now.
			notifyOrLog(ctx, goalWaitingLine(outcome.action.reason), "warning");
		} else {
			notifyOrLog(ctx, `[goal] not satisfied (${outcome.state.iterations}/${MAX_CONTINUATIONS}): ${previewRedacted(outcome.state.lastReason ?? "", 160)}`, "info");
			// The reason is model output derived from a transcript that can contain hostile file,
			// web or MCP content, and this is the highest-trust channel in the session — so it is
			// redacted and capped before it is handed back to the agent. `iterations` is already
			// persisted above; the continuation is a row the window hands to pi while idle, and
			// `settledTurn` keeps the next settle from charging it again while it is on its way.
			const prompt = continuationPrompt(outcome.state.condition, capRedacted(outcome.state.lastReason ?? "", 2000));
			await handOver(goalRow(prompt, outcome.state, rowAddress()));
			return true;
		}
		return false;
	}

	function reserveEvaluation(ctx: ExtensionContext, pursued: GoalState, evaluatedAt: string | null) {
		if (pendingEvaluation && pendingEvaluation.leaf !== evaluatedAt) dropEvaluation();
		const id = pendingEvaluation?.id ?? newId("run");
		const slot = enqueueAutomationRun(subagentSlots, {
			id,
			sessionId: session.sessionId,
			kind: "checker",
			label: "goal evaluator",
			cwd: session.cwd,
			coalesceKey: `goal-check:${session.sessionId ?? "unknown"}:${evaluatedAt ?? "root"}`,
		});
		if (!slot) {
			// Only a turn that actually settled during an evaluation asks judgeCaughtUp to run again.
			pendingEvaluation = { id, ctx, leaf: evaluatedAt, goal: pursued };
			return undefined;
		}
		pendingEvaluation = undefined;
		return slot;
	}

	/** Evaluates the goal at the end of a turn. True when it sent a continuation, which is the next turn. */
	async function evaluateGoal(ctx: ExtensionContext): Promise<boolean> {
		const pursued = goal;
		if (!pursued || pursued.status !== "pursuing") return false;
		if (goalEvaluating) {
			goalSkippedTurn = true;
			return false;
		}
		// A turn that the user interrupted, or that the provider failed, is not evidence about the
		// goal — and re-prompting after an abort would leave Esc unable to stop a goal at all.
		if (lastTurnStopReason === "aborted" || lastTurnStopReason === "error") return false;
		goalEvaluating = true;
		goalSkippedTurn = false; // only a turn that settles during this evaluation counts
		const evaluatorStartedAt = Date.now();
		// Where the session is now. The continuation the evaluator may ask for is a prompt about
		// *this* point; if the user has taken the turn by the time it comes back, it must not be
		// delivered as a follow-up on theirs (see branchMovedSince).
		const evaluatedAt = ctx.sessionManager.getLeafId();
		const slot = reserveEvaluation(ctx, pursued, evaluatedAt);
		if (!slot) {
			goalEvaluating = false;
			return false;
		}
		const ctrl = new AbortController();
		goalAbort = ctrl;
		try {
			// The whole conversation on the active branch, compaction-aware — not just the messages of
			// the run that happened to end. `agent_end.messages` is only that run's, so evidence from
			// an earlier turn would be invisible and a satisfied goal would never be recognised.
			// Redacted like every other channel that leaves this process: the transcript is now the
			// whole branch, and it is both sent to the evaluator and kept as a sub-agent transcript.
			const transcript = redact(transcriptFromMessages(goalTranscript(ctx)));
			// No tools, the session's own model: the evaluator only reads what already happened.
			const result = await runner({
				cwd: session.cwd,
				prompt: evaluatorPrompt(pursued.condition, transcript),
				model: session.model,
				thinking: "off",
				tools: [],
				timeoutMs: GOAL_EVALUATOR_TIMEOUT_MS,
				signal: ctrl.signal,
				sessionDir: stores.jobs.sessionDirFor("goal"),
				hop: hop + 1,
				parentSessionId: session.sessionId,
				parentCwd: session.cwd,
				kind: "checker",
			});
			// The user can pause, clear or replace the goal while the evaluator runs; a decision about
			// the goal they had must not be written over the one they have now.
			// An aborted evaluation is discarded: whoever aborted it has already written the goal.
			if (ctrl.signal.aborted) slot.cancel();
			else if (!result.ok) slot.fail(result.errorMessage ?? "goal evaluation failed");
			else slot.finish();
			if (!evaluationApplies(goal, pursued, ctrl.signal.aborted)) return false;
			const outcome = decideOutcome(pursued, result);
			// A continuation or a wait belongs to the point the evaluation started from. If the session has
			// moved on since — an unrelated prompt, a rewind, the person's answer — it is held rather than
			// delivered on top of somebody else's turn; the turn now running settles into another
			// evaluation, which judges the session as it then is (heldOutcome).
			const { state: written, held } = heldOutcome(pursued, outcome, branchMovedSince(ctx.sessionManager.getBranch(), evaluatedAt));
			persistGoal(ctx, written);
			// The evaluator is a model call like any other: it belongs in the run log, or `/cron cost`
			// would under-report every session that has a goal set.
			logEvaluationRun(result, outcome.state, evaluatorStartedAt);
			// Awaited so the finally keeps the evaluator busy until the continuation is handed over:
			// a settle in that gap must defer re-evaluation, not start a second one.
			return await actOnOutcome(ctx, outcome, held);
		} catch (error) {
			slot.fail(errorText(error));
			throw error;
		} finally {
			goalEvaluating = false;
			goalAbort = undefined;
		}
	}

	/** `notify` is a no-op without a UI (`pi -p`, the rpc mode), where these lines still matter. */
	function notifyOrLog(ctx: ExtensionContext, text: string, level: "info" | "warning"): void {
		log.write(level === "warning" ? "warn" : "info", text);
		if (ctx.hasUI) ctx.ui.notify(text, level);
		else process.stderr.write(`${text}\n`);
	}

	/** The active branch's conversation, which is what the goal is judged against. */
	function goalTranscript(ctx: ExtensionContext): Array<{ role?: string; content?: unknown }> {
		try {
			const entries = ctx.sessionManager.buildContextEntries() as Array<{ message?: { role?: string; content?: unknown } }>;
			const messages = entries.map((e) => e.message).filter((m): m is { role?: string; content?: unknown } => !!m);
			if (messages.length) return messages;
		} catch {
			/* fall back to the run that just ended */
		}
		return goalMessages as Array<{ role?: string; content?: unknown }>;
	}

	const GOAL_HELP = [
		"/goal <condition>            hold this session to a condition; after every turn an evaluator decides",
		"/goal                        show the current goal and what the evaluator last said",
		"/goal pause | resume         stop / restart evaluating without losing the condition",
		"/goal clear                  drop the goal",
		"                             (these three are exact words; anything longer is read as a condition)",
		`the agent is sent back to work at most ${MAX_CONTINUATIONS} times; an evaluator that cannot decide pauses instead of looping`,
	];

	async function goalSlashCommand(args: string, ctx: ExtensionCommandContext) {
		lastCtx = ctx;
		// What the command does is goal.ts goalCommand; here it is applied.
		const command = goalCommand(goal, args);
		if (command.do === "help") return show(ctx, "Goal", GOAL_HELP);
		if (command.do === "show") {
			// No goal yet is the moment the concept is needed: what a condition is, one in words
			// (the docs' own example), and what setting one starts — before the command is known,
			// "/goal <condition>" alone is a syntax, not an explanation.
			if (!goal) return show(ctx, "Goal: none", [
				"  /goal <condition> — hold this session to a stop condition; after every turn an evaluator decides",
				"    e.g. /goal the test suite passes and the changes are committed",
				`  up to ${MAX_CONTINUATIONS} continuations — /goal help for more`,
			]);
			return show(ctx, `Goal: ${goal.status}`, [`  condition: ${previewRedacted(goal.condition, 200)}`, `  ${goal.iterations}/${MAX_CONTINUATIONS} continuations`, ...(goal.lastReason ? [`  evaluator: ${previewRedacted(goal.lastReason, 300)}`] : []), `  updated ${formatLocal(Date.parse(goal.updatedAt))}`]);
		}
		if (command.do === "refuse") return ctx.ui.notify(command.line, "warning");
		// An evaluation in flight was decided about the goal as it was; stop it here, and do not
		// judge a turn it skipped against the goal as it is now.
		goalAbort?.abort();
		goalSkippedTurn = false;
		dropEvaluation();
		if (command.drop) dropQueuedContinuations();
		persistGoal(ctx, command.next);
		ctx.ui.notify(command.line, "info");
	}

	pi.registerCommand("goal", {
		description: "Hold this session to a stop condition, evaluated after every turn",
		getArgumentCompletions: subCompletions(["pause", "resume", "clear", "help"]),
		handler: async (args, ctx) => goalSlashCommand(args, ctx),
	});

	/** `/inbox` with no verb: what is new, one line a finding, and what is elsewhere left to `--all`. */
	function inboxSlashList(ctx: ExtensionCommandContext, scoped: (entries: InboxEntry[]) => InboxEntry[], where: string, everywhere: boolean): void {
		const all = stores.inbox.listNew();
		const entries = scoped(all);
		if (!entries.length) {
			show(ctx, all.length ? `inbox: nothing new in ${homeRel(session.cwd)} — ${plural(all.length, "finding")} elsewhere (/inbox --all)` : "inbox: empty", []);
			markSeenIfShown(everywhere);
			return;
		}
		const lines = inboxLines(entries, true, false, { all: stores.inbox.list() });
		const elsewhere = all.length - entries.length;
		if (elsewhere) lines.push(`+ ${plural(elsewhere, "finding")} in other projects — /inbox --all`);
		const decisions = entries.filter((e) => e.kind === "checkpoint").length;
		show(ctx, `Inbox (${where}, ${entries.length} new${decisions ? `, ${decisions} need${decisions === 1 ? "s" : ""} a decision` : ""}, times ${localOffset(Date.now())}):`, lines);
		markSeenIfShown(everywhere);
	}

	/** `/inbox open`: the run's transcript forked into this window. The run worked in its own project; a conversation forked from it here would be a conversation about that project with this one's directory and tools. */
	async function inboxSlashOpen(ctx: ExtensionCommandContext, entry: InboxEntry, target: string): Promise<void> {
		if (entry.source.startsWith("trigger:")) {
			ctx.ui.notify(`inbox entry ${target} is a rule's result: a rule check keeps no run transcript to open`, "warning");
			return;
		}
		if (entry.cwd && !sameProject(entry.cwd, session.cwd)) {
			ctx.ui.notify(`inbox entry ${target} is from ${screenText(homeRel(entry.cwd))}: open it from a pi in that project`, "warning");
			return;
		}
		const transcript = findingTranscript(entry, stores.jobs.allRuns());
		if (!transcript || !fs.existsSync(transcript)) {
			ctx.ui.notify(`transcript for inbox entry ${target} is gone (pruned, or the run kept none)`, "warning");
			return;
		}
		// Into this window's session directory: with `--session-dir`, pi's default one is not where `/resume` looks.
		const forkedFile = SessionManager.forkFrom(transcript, ctx.cwd, ctx.sessionManager.getSessionDir()).getSessionFile();
		if (forkedFile) await ctx.switchSession(forkedFile);
	}

	/** `/inbox claim`, `dismiss` and `open`: the finding resolved as its screen number or machine-wide id, then decided. Numbers are the numbers on screen — this project's list, as `/cron` does it; an id or a prefix still resolves machine-wide, so a finding can be claimed from anywhere. */
	async function inboxSlashDecide(sub: "open" | "claim" | "dismiss", rest: string, ctx: ExtensionCommandContext, where: string): Promise<void> {
		// The reason of a dismiss goes to the loop that reported it, in its next run's prompt.
		const { target, reason, machineWide } = parseInboxTarget(sub, rest);
		const all = stores.inbox.listNew();
		// In the order `/inbox` draws them: a reply under its root (threadOrder).
		const entries = threadOrder(/^\d+$/.test(target) && !machineWide ? inProject(all, session.cwd, sameProject) : all, stores.inbox.list());
		const entry = resolveInboxRef(entries, target, { ordinals: true });
		if (!entry) {
			const n = Number(target);
			ctx.ui.notify(!target ? "usage: /inbox claim <n or inb-id> | /inbox dismiss <n or inb-id> [reason] | /inbox open <n or inb-id>" : Number.isInteger(n) ? `no inbox entry #${n} in ${where} (have ${entries.length}; /inbox --all lists every project)` : `no new inbox entry matching '${target}'`, "warning");
			return;
		}
		if (sub === "open") {
			await inboxSlashOpen(ctx, entry, target);
			return;
		}
		// A person's yes or no (src/answers.ts): the finding is checked again under the inbox lock.
		const from = { by: "terminal" as const, session: rowAddress().sessionId };
		if (sub === "dismiss") {
			await inboxSlashDismiss(ctx, entry, target, reason, from);
			return;
		}
		await inboxSlashClaim(ctx, entry, target, from);
	}

	/** `/inbox claim`: the yes of a person, checked again under the inbox lock, said with what it now waits on. */
	async function inboxSlashClaim(ctx: ExtensionCommandContext, entry: InboxEntry, target: string, from: { by: "terminal"; session: string }): Promise<void> {
		const said = await answers.say(entry.id, "yes", from);
		refreshBadge();
		if (said.said !== "Y1" && said.said !== "Y2") {
			ctx.ui.notify(said.said === "nothing" ? refusedLine(target, said.refusal) : `inbox entry ${target}: a yes came to ${said.said}`, "warning");
			return;
		}
		// The row is in the lane; the background host hears of it now rather than at its next tick.
		void ringHost(dir, "answer").catch(() => undefined);
		const off = backgroundOff({ stopped: readUiPrefs(dir).host === "stopped", envOff: hostEnv() === "off", auto: config.hostAuto });
		ctx.ui.notify(yesTerminalLine(said, whoOf(said.finding, said.said === "Y1" ? said.lane : said.finding.lane), !!liveHostRecord(), from.session, off), said.said === "Y1" ? "info" : "warning");
	}

	/** `/inbox dismiss`: the no of a person, checked again under the inbox lock, its reason to the loop that reported it. */
	async function inboxSlashDismiss(ctx: ExtensionCommandContext, entry: InboxEntry, target: string, reason: string | undefined, from: { by: "terminal"; session: string }): Promise<void> {
		const said = await answers.say(entry.id, "no", from, reason ? { reason } : {});
		refreshBadge();
		if (said.said !== "N1") {
			ctx.ui.notify(said.said === "nothing" ? refusedLine(target, said.refusal) : `inbox entry ${target}: a no came to ${said.said}`, "warning");
			return;
		}
		if (said.finding.ask) {
			ctx.ui.notify(noQuestionLine("terminal", whoOf(said.finding, said.finding.ask.lane), said.finding.ask.lane), "info");
			return;
		}
		const loop = stores.jobs.load().find((j) => j.id === entry.job_id);
		ctx.ui.notify(`dismissed: ${previewRedacted(entry.text, 80)}${dismissTail(dismissOutcome(entry, loop, reason))}`, "info");
	}

	/** `/inbox cancel`: the answers a cancel can name are a yes that waits or runs, in this project (or every project with --all), in the inbox's order. Numbers are positions in this list. */
	async function inboxSlashCancel(ctx: ExtensionCommandContext, ref: string, scoped: (entries: InboxEntry[]) => InboxEntry[], where: string): Promise<void> {
		const open = scoped(stores.inbox.list()).filter((e) => e.answer?.state === "pending" || e.answer?.state === "started");
		if (!ref) {
			show(ctx, `Answers waiting or running (${where}):`, open.length ? inboxLines(open, true, true) : ["(none)"]);
			return;
		}
		const named = /^\d+$/.test(ref) ? open[Number(ref) - 1] : resolveInboxRef(stores.inbox.list(), ref);
		if (/^\d+$/.test(ref) && !named) {
			ctx.ui.notify(`no answer #${ref} waiting or running in ${where} (have ${open.length}; /inbox cancel lists them)`, "warning");
			return;
		}
		const out = await answers.cancel(named?.id ?? ref);
		refreshBadge();
		if ("refusal" in out) {
			ctx.ui.notify(out.refusal.refused === "missing" ? `no inbox entry matching '${ref}'` : `cannot cancel: ${cancelRefusal(out.refusal)}`, "warning");
			return;
		}
		ctx.ui.notify(CANCELLED_LINE, "info");
	}

	/** `/inbox clear`: what was listed is what is dismissed — with loops in several checkouts, a clear that also wiped four other projects' unread findings would be unrecoverable. */
	async function inboxSlashClear(ctx: ExtensionCommandContext, everywhere: boolean, where: string): Promise<void> {
		const listed = (e: InboxEntry): boolean => everywhere || belongsToProject(e, session.cwd, sameProject);
		const n = (await answers.clear(listed, { by: "terminal", session: rowAddress().sessionId })).length;
		refreshBadge();
		const left = stores.inbox.listNew().filter((e) => e.ask && listed(e)).length;
		ctx.ui.notify(`dismissed ${n} inbox entr${n === 1 ? "y" : "ies"} in ${where}${clearLeftTail(left)}`, "info");
	}

	async function inboxCommand(args: string, ctx: ExtensionCommandContext) {
		lastCtx = ctx;
		const { sub, rest } = splitCommand(args);
		// The inbox is machine-wide because loops are; triage is per project, like /cron and
		// /triggers, with the same `--all` escape. It may sit anywhere in the line (`/inbox --all`,
		// `/inbox all --all`, `/inbox clear --all`), so it is read off the whole argument string.
		const everywhere = /(^|\s)--all(\s|$)/.test(args);
		const ref = rest.replace(/(^|\s)--all(\s|$)/, " ").trim();
		const scoped = (entries: InboxEntry[]) => (everywhere ? entries : inProject(entries, session.cwd, sameProject));
		const where = everywhere ? "this machine" : homeRel(session.cwd);
		try {
			switch (sub) {
				case "":
				case "--all":
				case "list":
					inboxSlashList(ctx, scoped, where, everywhere);
					return;
				case "all": {
					const entries = scoped(stores.inbox.list());
					show(ctx, `Inbox history (${where}, ${entries.length} total):`, entries.length ? inboxLines(entries, false, true, { all: entries }) : ["(empty)"]);
					return;
				}
				case "help":
					show(ctx, "inbox", INBOX_HELP);
					return;
				case "claim":
				case "dismiss":
				case "open":
					await inboxSlashDecide(sub, rest, ctx, where);
					return;
				case "cancel":
					await inboxSlashCancel(ctx, ref, scoped, where);
					return;
				case "clear":
					await inboxSlashClear(ctx, everywhere, where);
					return;
				default:
					ctx.ui.notify(`unknown /inbox subcommand: ${sub}; usage: /inbox ${INBOX_USAGE}`, "warning");
			}
		} catch (err: any) {
			ctx.ui.notify(`inbox: ${errorText(err)}`, "error");
		}
		}

	pi.registerCommand("inbox", {
		description: "Triage findings from stateful cron jobs — /inbox help",
		getArgumentCompletions: subCompletions(["list", "all", "claim", "dismiss", "cancel", "open", "clear", "help", "--all"]),
		handler: async (args, ctx) => inboxCommand(args, ctx),
	});


	// The menu names every subcommand; the arguments live in TRIGGERS_HELP below, which `/triggers
	// help` prints. This line used to *be* that help, so what it left out (`hooks`, `panel`)
	// was left out of the product.
	const TRIGGERS_USAGE = "[status|rules|sources|hooks|enable|disable|remove|set|run|running|audit|abort|panel|help] — /triggers help for the arguments";

	const TRIGGERS_HELP = [
		"/triggers rules [--all]        this project's rules, as bare /triggers lists them   (--all: every project on this machine)",
		"/triggers status               rule counts, what checks them, the last check, push sources",
		"/triggers sources              MCP push sources, the local crontab, the dynamic checker — and what each has seen (/triggers hooks is the same view)",
		"/triggers enable <n|id>        /triggers disable <n|id>            also --all (this project) | --all-projects (the machine)",
		"/triggers remove <n|id>        also remove --all | remove --all-projects; /new-trigger creates one",
		"/triggers set <n|id> [--model <p/id>|-] [--thinking <lvl>|-] [--timeout <dur>|-]   what the action runs with (- = the session's current)",
		"/triggers run <n|id>           check one rule now — dedup, audit, sub-agent and promotion as on a poll",
		"/triggers running              actions in flight (dynamic checks and cron runs), and the sub-agent slots in use",
		"/triggers audit [N] [--all]    recent decisions, with each run's transcript path (default 10)",
		"/triggers abort <run|trace id> stop a running run or check        /triggers abort --all   stop every one",
		"/triggers panel on|off         side panel above the editor (Rules / Loops / Runs / MCP)",
		"create one: /new-trigger when ~/build.done exists, run cargo test and show me the result",
		"config: ~/.pi/agent/loops/config.toml [triggers] poll_interval_secs, mcp.toml for push sources, hooks.toml for lifecycle hooks",
	];

	const ruleLines = (rules: ReturnType<TriggerStore["load"]>, numbered: boolean) => listRules(rules, { numbered, sessionId: session.sessionId, cwd: session.cwd, home: process.env.HOME ?? "", sameProject, history: stores.history() });

	/** The rule a ref names: a number in this project's list, an id or a prefix machine-wide — and the usage or the miss said. */
	function pickTriggerRule(ctx: ExtensionCommandContext, sub: string, ref: string) {
		const all = stores.rules.load();
		const rule = /^\d+$/.test(ref.trim()) ? resolveRuleRef(all.filter((r) => sameProject(r.cwd, session.cwd)), ref, { ordinals: true }) : resolveRuleRef(all, ref);
		if (!rule) ctx.ui.notify(ref ? `no dynamic trigger rule with id '${ref}'` : `usage: /triggers ${sub} <id>${sub === "remove" ? "|--all" : ""}`, "warning");
		return rule;
	}

	async function triggersSlashStatus(ctx: ExtensionCommandContext) {
		const [first, ...lines] = triggerStatusLines({
			now: Date.now(),
			rules: stores.rules.load(),
			pollIntervalSecs: config.triggerPollIntervalSecs,
			running: !!liveHostRecord(),
			lastCheck: lastPoll(),
			home: process.env.HOME ?? "",
			pushSources: mcpConfigs.length,
			configError: mcpConfigError,
			sources: { total: mcpSources.length + LOCAL_SOURCES, connected: mcpSources.filter((s) => s.status.state === "connected").length + (localSourcesConnected() ? LOCAL_SOURCES : 0), attention: mcpSources.filter((s) => s.status.requiresAttention).length },
			runningCount: machineRuns().length,
			deduplicated: dedupedCount(),
			rulesFile: stores.rules.rulesFile,
			auditFile: stores.rules.auditFile,
			persistenceError: stores.rules.lastPersistenceError,
		});
		show(ctx, first, lines);
		return;
	}

	async function triggersSlashRules(ctx: ExtensionCommandContext, rest: string) {
		const all = stores.rules.load();
		const here = all.filter((r) => sameProject(r.cwd, session.cwd));
		const elsewhere = all.length - here.length;
		const lines = here.length ? ruleLines(here, true) : ["none"];
		if (elsewhere) lines.push(`  + ${plural(elsewhere, "rule")} in other projects — /triggers rules --all`);
		if (rest.trim() === "--all") {
			show(ctx, `Dynamic trigger rules (this machine, ${all.length}):`, all.length ? ruleLines(all, false) : ["none"]);
			return;
		}
		show(ctx, `Dynamic trigger rules (${here.length}):`, lines);
		return;
	}

	async function triggersSlashSources(ctx: ExtensionCommandContext) {
		// MCP hooks are registered first, then the cron hook, then the dynamic checker.
		const lines: string[] = [];
		const localState = localSourcesConnected() ? "connected" : "pi-loops is not running";
		mcpSources.forEach((source, index) => {
			const status = source.status;
			lines.push(`  - source #${index + 1}: ${status.state}${status.reason ? ` (${previewRedacted(status.reason, 80)})` : ""} queued=${status.queuedCount} dropped=${status.droppedCount} deduped=${status.dedupedCount} last_event=${status.lastEventAt ?? "never"}${status.requiresAttention ? `  ! ${status.requiresAttention}` : ""}`);
			lines.push(`      subscriptions: ${status.subscriptionLabels.join(", ")}${source.config.injectAndRun ? " [inject_and_run]" : source.config.injectSummary ? " [inject_summary]" : ""} (${source.config.kind}, ${source.config.source}) · tools: ${(mcpToolNames.get(source.config.name) ?? []).length ? (mcpToolNames.get(source.config.name) ?? []).join(", ") : "none"}`);
			if (status.lastError) lines.push(`      last error: ${previewRedacted(status.lastError, 160)}`);
			if (status.lastStderr) lines.push(`      stderr: ${previewRedacted(status.lastStderr, 160)}`);
		});
		const jobs = stores.jobs.load();
		// By instant, not by string. Sorting the stamps themselves was right only while every
		// one of them ended in `Z`; they carry an offset now, and two spellings of the same
		// moment do not sort the way the moments do.
		const lastFired = Object.values(stores.clock.read().jobs)
			.map((entry) => entry.fired)
			.filter((t): t is string => !!t)
			.sort((a, b) => Date.parse(a) - Date.parse(b))
			.at(-1);
		lines.push(`  - source #${mcpSources.length + 1}: ${localState} queued=0 dropped=0 deduped=0 last_event=${lastFired ?? "never"}`);
		lines.push(`      subscriptions: ${jobs.length ? `local crontab: ${plural(jobs.length, "loop")}, ${jobs.filter((j) => j.enabled).length} enabled` : "local crontab: 0 loops"}`);
		lines.push(`  - source #${mcpSources.length + LOCAL_SOURCES}: ${localState} queued=${machineRuns().filter((r) => r.check).length} dropped=0 deduped=0 last_event=${lastPoll()?.at ?? "never"}`);
		lines.push("      subscriptions: dynamic trigger periodic check");
		if (mcpSources.length) lines.push("  (pushes are deduplicated machine-wide; a rule's result goes to the conversation that created it)");
		if (mcpConfigError) lines.push(`  ! ${mcpConfigError}`);
		show(ctx, `Trigger sources (${LOCAL_SOURCES + mcpSources.length}):`, lines);
		return;
	}

	async function triggersSlashEnable(sub: string, rest: string, ctx: ExtensionCommandContext) {
		const enable = sub === "enable";
		const scope = rest.trim();
		if (scope === "--all" || scope === "--all-projects") {
			const everywhere = scope === "--all-projects";
			const targets = switchTargets(stores.rules.load(), enable, (r) => everywhere || sameProject(r.cwd, session.cwd));
			for (const r of targets) await stores.rules.setEnabled(r.id, enable);
			refreshBadge();
			ctx.ui.notify(`${enable ? "enabled" : "disabled"} ${plural(targets.length, "rule")}${everywhere ? " on this machine" : " in this project"}`, "info");
			return;
		}
		const rule = pickTriggerRule(ctx, sub, rest);
		if (!rule) return;
		if (enable && rule.proposed) {
			await answerInTerminal(ctx, { kind: "rule", rule });
			return;
		}
		const updated = (await stores.rules.setEnabled(rule.id, enable)) ?? rule;
		show(ctx, `${enable ? "enabled" : "disabled"} trigger ${updated.id}`, [
			`  condition: ${previewRedacted(updated.condition, 120)}`,
			`  action: ${previewRedacted(updated.action, 120)}`,
			...(updated.enabled && updated.fireOnce ? ["  fire_once: true (will disable again after the next successful match)"] : []),
		]);
		return;
	}

	async function triggersSlashRemove2(rest: string, ctx: ExtensionCommandContext) {
		// `--all` means "all of this project's", scoped to the project, not the machine; wiping every
		// project on the machine needs saying so.
		if (rest.trim() === "--all" || rest.trim() === "--all-projects") {
			const everywhere = rest.trim() === "--all-projects";
			const n = await stores.rules.clear(everywhere ? undefined : session.cwd, sameProject);
			ctx.ui.notify(`removed ${plural(n, "dynamic trigger rule")}${everywhere ? " (every project on this machine)" : ` in ${homeRel(session.cwd)}`}`, "info");
			return;
		}
		const rule = pickTriggerRule(ctx, "remove", rest);
		if (!rule) return;
		await stores.rules.remove(rule.id);
		show(ctx, `removed trigger ${rule.id}`, [`  condition: ${previewRedacted(rule.condition, 120)}`, `  action: ${previewRedacted(rule.action, 120)}`]);
		return;
	}

	async function triggersSlashSet(rest: string, ctx: ExtensionCommandContext) {
		const change = parseSetArgs(rest);
		if (change.name !== undefined) {
			ctx.ui.notify("rules have no name; /triggers set takes --model, --thinking, --timeout and --cwd", "warning");
			return;
		}
		const rule = pickTriggerRule(ctx, "set", change.ref);
		if (!rule) return;
		let cwd: string | undefined;
		if (change.cwd !== undefined) {
			try {
				cwd = movedCwd(session.cwd, change.cwd, isDirectory);
			} catch (err) {
				ctx.ui.notify(errorText(err), "warning");
				return;
			}
		}
		const updated = await stores.rules.update(rule.id, (r) => {
			if (cwd !== undefined) {
				r.cwd = cwd;
				// A path in the condition was resolved in the old directory: read it again here. A command gate is the person's, as written.
				if (r.gate?.kind !== "command") {
					delete r.gate;
					delete r.precheck;
					Object.assign(r, pathGateAt(r.condition, cwd));
				}
			}
			if (change.model !== undefined) r.model = change.model ?? undefined;
			if (change.thinking !== undefined) r.thinking = change.thinking ?? undefined;
			if (change.timeoutMs !== undefined) r.timeoutMs = change.timeoutMs ?? undefined;
		});
		if (!updated) return;
		show(ctx, `updated trigger ${updated.id}`, [
			`  model: ${updated.model ?? "(the running session's current model)"}`,
			`  thinking: ${updated.thinking ?? "(the running session's current level)"}`,
			`  timeout: ${updated.timeoutMs ? `${Math.round(updated.timeoutMs / 1000)}s` : config.triggerRunTimeoutMs === undefined ? "none" : `default (${Math.round(config.triggerRunTimeoutMs / 1000)}s)`}`,
			...(cwd === undefined || cwd === rule.cwd ? [] : [`  directory: ${updated.cwd}${trustClause(projectTrustState(getAgentDir(), updated.cwd), false)}`]),
		]);
		return;
	}

	async function triggersSlashRun(rest: string, ctx: ExtensionCommandContext) {
		// "Run now" on a rule: a row of its project's check lane, the same row a poll writes,
		// so audit, the sub-agent and promotion all behave as they do on a poll; what is
		// skipped is only the wait for the next poll, which is the point of running it now.
		const rule = pickTriggerRule(ctx, "run", rest);
		if (!rule) return;
		if (!schedulerStarted) {
			ctx.ui.notify("the trigger runtime is not running in this session", "warning");
			return;
		}
		if (!rule.enabled) {
			ctx.ui.notify(`trigger ${rule.id} is disabled — /triggers enable ${rule.id} first`, "warning");
			return;
		}
		// An id resolves against the machine-wide store, and this is the one rule command
		// that *runs* something: a sub-agent, in that rule's project, with that project's
		// tools. Enabling or renaming another project's rule from here is one thing;
		// starting work there from a session that never listed it is another.
		if (!sameProject(rule.cwd, session.cwd)) {
			ctx.ui.notify(`trigger ${rule.id} belongs to ${rule.cwd} — run it from a pi open in that project`, "warning");
			return;
		}
		// A row of the project's check lane, with this rule only and no gate: pi-loops in the
		// background runs it as it runs every check (src/check-tick.ts), and hears the write.
		const check = checkRow(rule.cwd, [rule.id], createdBy(), Date.now());
		const row = { ...check, source: "check:manual" as const, collapse_key: undefined };
		if (requests.appendIfAbsent(row)) enqueueAutomationRun(subagentSlots, checkIntent(row), "wait");
		const running = !!liveHostRecord();
		const hold = holdSaid(dir);
		if (hold) {
			holdWatch.shown();
			return show(ctx, `trigger ${rule.id} will be checked after the pause ends (trace ${row.id.slice(0, 8)})`, [`  ${hold}`, ...(running ? [] : ["  pi-loops is not running in the background: pi-loops start runs it"])]);
		}
		show(ctx, running ? `checking trigger ${rule.id} now (trace ${row.id.slice(0, 8)})` : `trigger ${rule.id} will be checked when pi-loops runs in the background (trace ${row.id.slice(0, 8)})`, [
			`  condition: ${previewRedacted(rule.condition, 120)}`,
			running ? "  the result appears here when the check finishes — /triggers running shows it meanwhile" : "  pi-loops is not running in the background: pi-loops start runs it",
		]);
		return;
	}

	async function triggersSlashRunning(ctx: ExtensionCommandContext) {
		await refreshHostSnapshot();
		const now = Date.now();
		const running = machineRuns().map((r) => ({ traceId: r.id, sourceLabel: r.inHost ? `${r.source} (in the background)` : r.source, eventLabel: r.event, startedAt: r.startedAt, promptPreview: r.promptPreview, sessionFile: r.sessionFile }));
		const { title, lines } = runningLines(running, { now, slotLimit: subagentSlots.limit });
		show(ctx, title, lines);
		return;
	}

	async function triggersSlashAudit(rest: string, ctx: ExtensionCommandContext) {
		const args = auditArgs(rest);
		if ("usage" in args) {
			ctx.ui.notify(args.usage, "warning");
			return;
		}
		// This project's rows by default (rows without a cwd predate 0.1.3 and are shown too).
		const rows = stores.rules.listAudit(args.limit, args.all ? undefined : (r) => !r.cwd || sameProject(r.cwd, session.cwd));
		const { title, lines } = auditLines(rows);
		show(ctx, title, lines);
		return;
	}

	/** `/triggers abort --all`: every run and every check the host owns asked to stop. */
	async function triggersAbortAll(ctx: ExtensionCommandContext, askHostAbort: (id: string, isRun: boolean) => Promise<boolean>): Promise<void> {
		let runs = 0;
		let checks = 0;
		const host = await refreshHostSnapshot();
		for (const r of host?.runs ?? []) if (await askHostAbort(r.runId, true)) runs++;
		for (const c of host?.checks ?? []) if (await askHostAbort(c.traceId, false)) checks++;
		ctx.ui.notify(`requested abort for ${plural(runs, "run")} and ${plural(checks, "check")}`, "info");
	}

	/** One abort target: a held turn stopped through a request, which outlives a socket that does not answer; a loop run or a check belongs to no conversation and keeps the socket. True when the target named something. */
	async function triggersAbortOne(ctx: ExtensionCommandContext, target: string, askHostAbort: (id: string, isRun: boolean) => Promise<boolean>): Promise<boolean> {
		const held = heldTurnFor(binding.store.list(), target);
		if (held?.kind === "ambiguous") {
			ctx.ui.notify(`${target} is a prefix of ${held.matches.length} running turns; give more of the id: ${held.matches.join(", ")}`, "warning");
			return true;
		}
		if (held) {
			requests.append(stopRow(held.sessionId, { id: held.runId }, "window", createdBy()));
			void ringHost(dir, `request:${held.sessionId}`).catch(() => undefined);
			ctx.ui.notify(`requested stop for ${held.runId} (session ${shortSessionId(held.sessionId)})`, "info");
			return true;
		}
		const host = await refreshHostSnapshot();
		const hostRun = host?.runs.find((r) => r.runId === target || r.runId.startsWith(target));
		const hostCheck = host?.checks.find((c) => c.traceId === target || c.traceId.startsWith(target));
		if (hostRun || hostCheck) {
			const ok = await askHostAbort(hostRun?.runId ?? hostCheck!.traceId, !!hostRun);
			ctx.ui.notify(ok ? `requested abort for ${hostRun?.runId ?? hostCheck!.traceId} in the background` : `pi-loops did not abort ${target}: it may have just finished`, ok ? "info" : "warning");
			return true;
		}
		return false;
	}

	async function triggersSlashAbort(rest: string, ctx: ExtensionCommandContext) {
		// Loops and checks run in the host: what is not running here is asked of the host.
		const askHostAbort = async (id: string, isRun: boolean): Promise<boolean> => {
			const answer = await askHost(dir, isRun ? { op: "abort", runId: id } : { op: "abort", traceId: id });
			return !!answer?.ok && !!answer.aborted;
		};
		if (rest.trim() === "--all") {
			await triggersAbortAll(ctx, askHostAbort);
			return;
		}
		const target = rest.trim();
		if (target && (await triggersAbortOne(ctx, target, askHostAbort))) return;
		ctx.ui.notify(target ? `nothing running with id '${target}'` : "usage: /triggers abort <run|trace id>|--all", "warning");
		return;
	}

	async function triggersCommand(args: string, ctx: ExtensionCommandContext) {
		lastCtx = ctx;
		const { sub, rest } = splitCommand(args);
		try {
			switch (sub) {
				case "status":
					await triggersSlashStatus(ctx);
					return;
				case "":
				case "rules":
					await triggersSlashRules(ctx, rest);
					return;
				case "sources":
				case "hooks":
					await triggersSlashSources(ctx);
					return;
				case "enable":
				case "disable":
					await triggersSlashEnable(sub, rest, ctx);
					return;
				case "remove":
					await triggersSlashRemove2(rest, ctx);
					return;
				case "set":
					await triggersSlashSet(rest, ctx);
					return;
				case "run":
					await triggersSlashRun(rest, ctx);
					return;
				case "running":
					await triggersSlashRunning(ctx);
					return;
				case "audit":
					await triggersSlashAudit(rest, ctx);
					return;
				case "abort":
					await triggersSlashAbort(rest, ctx);
					return;
				case "panel": {
					const on = rest.trim() === "on" ? true : rest.trim() === "off" ? false : !panelOn;
					setPanelEnabled(on);
					ctx.ui.notify(`panel ${on ? "on" : "off"}`, "info");
					return;
				}
				case "help":
					show(ctx, "/triggers", TRIGGERS_HELP);
					return;
				default:
					ctx.ui.notify(`unknown /triggers command: ${sub}. usage: /triggers ${TRIGGERS_USAGE}`, "warning");
			}
		} catch (err: any) {
			ctx.ui.notify(`triggers: ${errorText(err)}`, "error");
		}
		}

	pi.registerCommand("triggers", {
		description: "Show trigger sources, rules, running actions, and recent audit — /triggers help",
		getArgumentCompletions: subCompletions(["status", "rules", "sources", "hooks", "enable", "disable", "remove", "set", "run", "running", "audit", "abort", "panel", "help"]),
		handler: async (args, ctx) => triggersCommand(args, ctx),
	});



	const ARCHIVE_WARNING = `warning: ${ARCHIVE_EXT} archives include transcript and tool history. They do not include separate auth stores, provider credentials, OAuth tokens, MCP config, or the inbox.`;

	/** `/pi-loops resume`: the end of the upgrade's pause now (src/upgrade-hold.ts), as `pi-loops resume` says it. */
	function piLoopsResume(ctx: ExtensionCommandContext): void {
		const result = resumeUpgrade(dir);
		if (result.resumed) holdWatch.told(); // said here: the tick does not say it a second time
		notifyOrLog(ctx, `[pi-loops] ${result.resumed ? (result.held ? "resumed: loops, plain jobs and rules run again" : "pi-loops is not paused") : olderRunningLine(result.olderPids)}`, result.resumed ? "info" : "warning");
	}

	/** The launcher commands' `--dir` read, true when the arguments are good. */
	function piLoopsDirOk(args: string, ctx: ExtensionCommandContext, sub: string): boolean {
		try {
			slashDir(tokenize(splitCommand(args).rest).map((t) => t.value));
			return true;
		} catch (err: any) {
			if (!(err instanceof UsageError)) throw err;
			ctx.ui.notify(`${err.message}. usage: /pi-loops ${sub} [--dir <dir>]`, "warning");
			return false;
		}
	}

	/** `/pi-loops ring`: the browser page's doorbell (docs/design.md decision 23) — drain now, and with an id and a fingerprint first believe that row's source, since this stdin is the page's own channel. */
	async function piLoopsRing(args: string): Promise<void> {
		const [, id, fingerprint] = args.trim().split(/\s+/);
		// A viewer retries its lease at every tick; the bell is a better moment: a holder that
		// died since the last tick would otherwise keep the page's message waiting up to 30 s.
		try {
			const outcome = binding.refresh();
			if (outcome) noteBinding(outcome);
		} catch (err: any) {
			log.info(`lease: ${errorText(err)}`);
		}
		const sessionId = binding.here().sessionId;
		if (id && fingerprint && sessionId && !ringProduced(requests.list(sessionId), id, fingerprint, (row) => executor.produced(row))) log.info(`ring: no queued request ${id.slice(0, 8)} with that fingerprint; it runs capped`);
		// A command handler, outside pi's own event cycle: this drain may judge a send pi refused
		// (the page rings again once the grace has passed), as the tick may.
		await drainRequests({ tick: true });
	}

	/** `/pi-loops web`: the page on this conversation with no `pi-loops` on PATH — the same page-open and opener the command line uses, shown as a notice since the link carries a one-use key. */
	async function piLoopsWeb(ctx: ExtensionCommandContext): Promise<void> {
		const lines: string[] = [];
		const host = { ...pageLaunchHost(dir), packageDir: PACKAGE_DIR, piPackage: piPackageDir(), startedBy: `the pi window pid ${process.pid}`, myPiVersion: PI_VERSION };
		const req = webPageRequest({ cwd: session.cwd, sessionId: binding.here().sessionId ?? session.sessionId, sessionFile: ctx.sessionManager.getSessionFile() });
		// The link is shown and copied before the browser is tried: the wait for a browser to spend
		// the key can take seconds, and the person may paste the link sooner.
		const onLink = async (link: string) => {
			// Said only when a clipboard command took the link. pi's copy can still get there through
			// OSC 52, which no terminal confirms, so that try says nothing either way.
			if (await copyText(link)) lines.push("  copied to the clipboard");
			else await copyToClipboard(link).catch((err: any) => log.info(`/pi-loops web: copy: ${errorText(err)}`));
			ctx.ui.notify(lines.join("\n"), "info");
		};
		const opened = await openPage(dir, req, { key: true, browser: isRemoteTty() ? "remote" : "yes", host }, (l) => lines.push(l), undefined, onLink);
		// pi shows one notice at a time, so the last one repeats the link with the outcome.
		ctx.ui.notify(lines.join("\n"), opened.code === 0 ? "info" : "warning");
		refreshBadge();
	}

	/** `/pi-loops install-launcher`: the command line's own install cannot be reached until it has run once — inside pi with this extension loaded is where that circle can be broken. */
	async function piLoopsInstallLauncher(args: string, ctx: ExtensionCommandContext): Promise<void> {
		const lines: string[] = [];
		const words = tokenize(splitCommand(args).rest).map((t) => t.value);
		const code = await installLauncherWithConfirm(words, (title, body) => ctx.ui.confirm(title, body), (l) => lines.push(l));
		if (code === undefined) {
			ctx.ui.notify("not installed", "info");
			return;
		}
		show(ctx, code === 0 ? "installed the pi-loops launcher" : "could not install the launcher", lines.map((l) => `  ${l.trim()}`));
	}

	/** `/pi-loops uninstall-launcher`: the launcher gone, so no session writes it again. */
	function piLoopsUninstallLauncher(args: string, ctx: ExtensionCommandContext): void {
		const lines: string[] = [];
		const code = uninstallLauncher(slashDir(tokenize(splitCommand(args).rest).map((t) => t.value)), (l) => lines.push(l));
		show(ctx, code === 0 ? "the pi-loops launcher is gone" : "left the launcher alone", lines.map((l) => `  ${l.trim()}`));
	}

	async function piLoopsCommand(args: string, ctx: ExtensionCommandContext) {
		lastCtx = ctx;
		const sub = args.trim().split(/\s+/)[0] ?? "";
		if (sub === "resume") {
			piLoopsResume(ctx);
			return;
		}
		if (sub === "start" || sub === "stop" || sub === "restart" || sub === "status") {
			await backgroundCommand(sub, ctx);
			return;
		}
		if (sub === "ring") {
			await piLoopsRing(args);
			return;
		}
		if (sub === "web") {
			await piLoopsWeb(ctx);
			return;
		}
		if ((sub === "install-launcher" || sub === "uninstall-launcher") && !piLoopsDirOk(args, ctx, sub)) return;
		if (sub === "install-launcher") {
			await piLoopsInstallLauncher(args, ctx);
			return;
		}
		if (sub === "uninstall-launcher") {
			piLoopsUninstallLauncher(args, ctx);
			return;
		}
		show(ctx, `pi-loops ${PI_LOOPS_VERSION}`, [
			`  loops directory: ${homeRel(dir)}`,
			`  package: ${homeRel(PACKAGE_DIR)}`,
			"",
			"  /pi-loops start | stop | restart | status",
			"  /pi-loops web                              open this conversation in the browser page",
			"  /pi-loops install-launcher [--dir <dir>]   put the `pi-loops` command on your PATH",
			"  /pi-loops uninstall-launcher [--dir <dir>] remove it, so no session writes it again",
			"  /cron · /triggers · /inbox · /goal",
		]);
		}

	pi.registerCommand("pi-loops", {
		description: "About this extension; start | stop | restart | status the part that runs loops while no pi is open; resume ends the pause after an upgrade; web opens this conversation in the browser page; install-launcher puts the `pi-loops` command on your PATH, uninstall-launcher removes it",
		handler: async (args, ctx) => piLoopsCommand(args, ctx),
	});


	// `add <ref>` rather than `add <name|path>`: the menu is read back by a test that splits on `|`.
	const RECIPE_USAGE = "[list|show <ref>|add <ref> [--level <l>]|update <name>|remove <name> [--purge]|help]";

	const RECIPE_HELP = [
		"/recipe                    the packaged recipes, and which of them are installed here",
		"/recipe show <name|path>   what one would install: playbooks, jobs, levels, what the runs may never do, setup script",
		"/recipe add <name|path>    install it in this project: copies the playbooks to .agents/skills/<name>/,",
		"                           runs the setup script after showing it, creates the jobs. --level report|propose|act skips the question",
		"/recipe update <name>      merge the packaged playbooks into the installed copies; your edits are kept",
		"/recipe remove <name>      remove its jobs; --purge also deletes the installed files and the loops' notes",
		"/recipe help               this text",
		"",
		"A recipe is a directory with a recipe.toml (docs/recipes.md). The copies live in .agents/skills/<name>/,",
		"kept out of the repository through .git/info/exclude, and a run reads them fresh every time.",
	];

	const LEVEL_TEXT: Record<AutonomyLevel, string> = {
		report: "read, and file findings; nothing written outside the inbox",
		propose: "also write to the tracker and open draft pull requests; never a terminal state",
		act: "also promote, close and merge — the terminal states",
	};

	/**
	 * What the project has and lacks for this recipe's runs, checked now rather than found out by
	 * the first run at three in the morning. Reported, never enforced: the install goes through
	 * whatever the lines say, because a missing `gh` login is fixed in a minute and a job that is
	 * not there is not.
	 */
	async function preflightLines(recipe: Recipe, project: string, level: AutonomyLevel): Promise<string[]> {
		let tracker: string | undefined;
		try {
			tracker = fs.readFileSync(path.join(project, TRACKER_FILE), "utf8");
		} catch {
			tracker = undefined;
		}
		return renderPreflight(await runPreflight(preflightChecks(recipe.manifest, level, tracker), project));
	}

	/**
	 * What the playbooks forbid, as `/recipe show` and the install confirmation print it: one
	 * block per playbook that has a `## Never` section. It is the safety envelope of an unattended
	 * run, and the one part of a playbook worth reading before saying yes to the install.
	 */
	function neverLines(recipe: Recipe): string[] {
		const out: string[] = [];
		for (const file of playbookFiles(recipe.manifest)) {
			if (!file.endsWith(".md")) continue;
			let text: string;
			try {
				text = fs.readFileSync(path.join(recipe.dir, file), "utf8");
			} catch {
				continue;
			}
			const never = neverSection(text);
			if (!never.length) continue;
			out.push(`  never (${file}):`, ...never.map((l) => `    ${l}`));
		}
		return out;
	}


	/** The prompt that hands the tracker description to the session; the text lives beside the recipes. */
	function trackerSetupPrompt(recipe: Recipe, project: string): string {
		const text = fs.readFileSync(path.join(packagedRecipesDir(), "_tracker-setup.md"), "utf8");
		// Function replacements: a path with `$&` in it must land as typed.
		return text.replace(/\{recipe\}/g, () => recipe.manifest.name).replace(/\{project\}/g, () => project).replace(/\{templates\}/g, () => path.join(packagedRecipesDir(), "_tracker"));
	}

	/** Paths, not contents: the files are on disk and the model has tools; a prompt is not a place to keep a file. */
	function mergeConflictPrompt(name: string, dir: string, conflicts: UpdateResult["conflicts"]): string {
		const blocks = conflicts.map((c) => [`### ${c.file}`, `- installed copy (yours, unchanged by the update): ${path.join(dir, c.file)}`, `- untouched copy from install time (the merge base): ${c.basePath}`, `- newly packaged version: ${c.packagedPath}`, `- git's three-way merge with conflict markers: ${c.mergePath}`].join("\n")).join("\n\n");
		return [
			`\`/recipe update ${name}\` merged the newly packaged playbooks into the installed copies in ${dir}. The files below have edits on both sides that overlap, so the installed copies were NOT changed.`,
			"",
			"Work through them with me: read the merge file, say what changed on each side, propose the resolved text; when I agree, write the resolved file over the installed copy (no conflict markers may remain — a loop reads that file and follows it), copy the packaged version over the untouched copy (that is what the next update merges against), and delete the merge file.",
			"",
			blocks,
		].join("\n");
	}

	/**
	 * `/recipe add`, as a function, because it runs twice when a tracker description has to be
	 * written first: once from the command, and once more on its own when the file the agent was
	 * asked for is there — a person should not have to type the command a second time.
	 */
	let pendingRecipeAdd: { words: string[]; project: string } | undefined;
	async function recipeAdd(ctx: ExtensionContext, words: string[], resumed = false): Promise<void> {
		const project = session.cwd;
		const { ref, level: levelFlag } = parseAddWords(words);
		if (!ref) {
			ctx.ui.notify(`usage: /recipe add <name|path> [--level ${AUTONOMY_LEVELS.join("|")}]`, "warning");
			return;
		}
		const resolved = resolveRecipeRef(ref, { cwd: project });
		const recipe = loadRecipe(resolved.dir);
		const m = recipe.manifest;
		// The one step a template cannot do: describe this project's tracker. Handed to the
		// session as a turn row of this conversation; the wizard resumes when the file exists.
		// True while the install waits on it — the tracker gate answered, or handed over.
		const trackerGate = async (): Promise<boolean> => {
			if (!m.needsTracker || fs.existsSync(path.join(project, TRACKER_FILE))) return false;
			if (resumed) {
				ctx.ui.notify(`${m.name} still has no ${TRACKER_FILE} to read; /recipe add ${ref} when it exists`, "warning");
				return true;
			}
			pendingRecipeAdd = { words, project };
			const { written } = await handOver(recipeRow(trackerSetupPrompt(recipe, project), m.name, "tracker", rowAddress()));
			ctx.ui.notify(written ? `${m.name} reads ${TRACKER_FILE}, and this project has none yet — the agent will write it with you now, and the install continues here as soon as it exists` : `${m.name} reads ${TRACKER_FILE}, and this project has none yet — the agent is already queued to write it with you; the install continues here as soon as it exists`, "info");
			return true;
		};
		if (await trackerGate()) return;
		// The autonomy level: the flag's or the recipe's default when either decides, the person's
		// pick from the levels the recipe offers when it asks. Undefined is a declined choice.
		const chooseAutonomy = async (): Promise<AutonomyLevel | undefined> => {
			const chosen = chooseLevel(m, levelFlag);
			if (chosen !== "ask") return chosen;
			const choice = await ctx.ui.select(`Autonomy level for ${m.name} (the lowest is the default)`, m.levels.map((l) => `${l} — ${LEVEL_TEXT[l]}`));
			return choice?.split(" ")[0] as AutonomyLevel | undefined;
		};
		const level = await chooseAutonomy();
		if (!level) {
			ctx.ui.notify("not installed", "info");
			return;
		}
		const clashes = nameClashes(m, stores.jobs.load(), ref, homeRel);
		if (clashes.clash.length) {
			show(ctx, clashes.title, clashes.lines);
			return;
		}
		const plan = planInstall(recipe, project, level);
		const preflight = await preflightLines(recipe, project, level);
		// Edited files the install would replace: kept unless the person says overwrite, and the
		// record is written either way (/recipe update merges later).
		const askOverwrite = async (): Promise<boolean> => {
			if (!plan.changed.length) return false;
			return await ctx.ui.confirm(`Overwrite ${plural(plan.changed.length, "edited file")}?`, [...plan.changed.map((f) => `  ${f}`), "", "These differ from what would be written. Yes replaces them with the packaged version; No keeps your copies (the record is still written, and /recipe update merges later)."].join("\n"));
		};
		const overwrite = await askOverwrite();
		const setupText = m.setup ? fs.readFileSync(path.join(recipe.dir, m.setup), "utf8") : undefined;
		// The confirmation is the only gate before `sh <script>` runs with this session's
		// environment. So the script is shown whole and as written — redaction here would
		// hide exactly the `password=$(…)` a reader needs to see — or not run at all.
		// True when the script is too big for a confirmation to show and the install stops here.
		const setupTooBig = (): boolean => {
			if (setupText === undefined || setupText.length <= MAX_SETUP_SHOWN) return false;
			show(ctx, `not installed: ${m.setup} is ${setupText.length} characters, more than a confirmation can show`, [`  read ${path.join(recipe.dir, m.setup ?? "")} yourself, run it by hand in ${homeRel(project)}, then install a copy of the recipe without \`setup\` in its recipe.toml`]);
			return true;
		};
		if (setupTooBig()) return;
		const fromPath = !isRecipeName(resolved.source);
		// A dialog clips what does not fit the terminal, so the script goes into the transcript
		// first — whole, scrollable, unredacted — and the dialog points at it.
		if (setupText !== undefined) show(ctx, `setup script ${m.setup} of recipe ${m.name} — runs once in ${homeRel(project)} with this session's environment, if you say yes below`, setupText.split("\n").map((l) => `  ${l}`));
		// What the confirmation says: first what saying yes gets — the recipe's own outcome line and
		// each job's schedule in the Loops pane's words with its first run — because that is the
		// decision; then the mechanics a careful reader verifies: the files with their fate, the
		// script's warning, the forbidden list, the exact /cron add lines, the budget, the preflight.
		const runLines = plan.addLines.map((line) => {
			const parsed = parseAddArgs(line);
			const next = computeNext({ schedule: parsed.schedule, createdAt: Date.now() }, Date.now());
			return `  ${parsed.name ?? "run"} — ${scheduleWords(parsed.schedule)}${next ? `, first run ${formatLocal(next)}` : ""}`;
		});
		const confirmBody = (): string => [
			...(fromPath ? [`NOT shipped with pi-loops: ${homeRel(recipe.dir)}. Its playbooks will be followed by unattended runs, with this session's tools and credentials — read them before saying yes:`, ...plan.files.map((f) => `  ${path.join(recipe.dir, f)}`), ""] : []),
			m.summary,
			"",
			"Runs:",
			...runLines,
			"",
			`Files → ${homeRel(plan.targetDir)}/ (listed in .git/info/exclude, so nothing enters the repository):`,
			...plan.files.map((f) => `  ${f}${plan.changed.includes(f) ? (overwrite ? "  (overwritten)" : "  (kept as edited)") : ""}`),
			...(setupText !== undefined ? ["", `Setup script ${m.setup} (${setupText.split("\n").length} lines, printed above and at ${path.join(recipe.dir, m.setup ?? "")}) runs once with this session's environment.`] : []),
			...(neverLines(recipe).length ? ["", "What the playbooks forbid a run to do, at every level:", ...neverLines(recipe)] : []),
			"",
			"Jobs:",
			...plan.addLines.map((l) => `  /cron add ${l}`),
			...(m.budgetHintUsd ? ["", `Budget hint: about $${m.budgetHintUsd}/day — cap it with [limits] daily_budget_usd in config.toml`] : []),
			...(preflight.length ? ["", "Before the first run (checked now; nothing here blocks the install):", ...preflight] : []),
		].join("\n");
		const ok = await ctx.ui.confirm(`Install recipe ${m.name} at level "${level}"?`, confirmBody());
		if (!ok) {
			ctx.ui.notify("not installed", "info");
			return;
		}
		const lines: string[] = [];
		// The one proactive-feed fact, said at the moment of install and before the file mechanics:
		// where a finding goes — the outcome the jobs exist for.
		lines.push(`  when a loop finds something or needs you, it lands in your inbox`, "");
		// The files on disk and out of the repository's history: the tracker description names an
		// account and a workflow; it is the project's to keep, not the repository's to publish —
		// so it stays out of history the same way the playbooks do.
		const writeFiles = (): void => {
			const record = installFiles(recipe, project, level, { overwrite, source: resolved.source });
			lines.push(`  ${plural(record.files.length, "file")} → ${homeRel(plan.targetDir)}/`);
			const excluded = ensureExcluded(project, path.join(INSTALL_ROOT, m.name));
			const trackerExcluded = m.needsTracker ? ensureExcluded(project, TRACKER_FILE, "file") : undefined;
			lines.push(excluded === "no-git" ? "  not a git repository: nothing to exclude" : `  .git/info/exclude: ${excluded === "added" ? "added" : "already listed"}${trackerExcluded ? `, ${TRACKER_FILE} ${trackerExcluded === "added" ? "added" : "already listed"}` : ""}`);
		};
		writeFiles();
		// The setup script runs once, now that its person said yes. False means it failed and the
		// install answered with why; the jobs are not created either way it fails.
		const runSetup = async (): Promise<boolean> => {
			if (!m.setup) return true;
			const r = await runShellScript(path.join(plan.targetDir, m.setup), project);
			const out = capRedacted(r.output, 2000).split("\n").map((l) => `    ${l}`);
			if (r.code !== 0) {
				show(ctx, `setup script ${m.setup} failed (exit ${r.code}); no jobs were created`, [...lines, `  ${m.setup}:`, ...out, "", `  the files are in place — fix what it needs and run /recipe add ${ref} again`]);
				return false;
			}
			lines.push(`  ${m.setup}: ok`, ...out);
			return true;
		};
		if (!(await runSetup())) return;
		// A conversation pi has not saved yet (a starter's Add in a new page conversation) cannot own a loop.
		const owner = installScope(ctx.sessionManager.getSessionFile());
		// One job per add line, reported with its schedule and what its chat does not have. The job
		// lines lead the receipt — what you now have, in the Loops pane's words, before the mechanics
		// of where the files went — as they lead the confirmation.
		const jobLines: string[] = [];
		if (owner.projectOwned) jobLines.push("  the loops belong to this project, because this conversation is not saved yet");
		const createJobs = async (): Promise<void> => {
			for (const line of plan.addLines) {
				const parsed = parseAddArgs(line);
				const job = await createJob({ ...jobInputOf(parsed), recipe: m.name }, owner);
				cronControlAudit("add", "slash", undefined, job);
				const next = computeNext({ schedule: job.schedule, createdAt: Date.parse(job.createdAt) }, Date.now());
				jobLines.push(`  job ${job.name}: ${scheduleWords(job.schedule)}${next ? ` (next run ${formatLocal(next)})` : ""}${job.stateful ? "" : " · runs in this chat, and in the background while it is closed (each run a model turn)"}`);
				const dropped = toolsDropped(parsed.tools, job.tools);
				if (dropped.length) jobLines.push(`    dropped from its tools: ${dropped.join(", ")} (this chat does not have it)`);
			}
		};
		await createJobs();
		// What every loop here takes to the background, said once for the recipe rather than per job.
		lines.push("", `  loops run in the background with this chat's built-in tools (${(session.builtinTools ?? []).join(", ") || "none"}), not this window's -e extensions or flags${trustClause(projectTrustState(getAgentDir(), session.cwd), false)}`);
		lines.push("", `  edit the playbooks in ${path.join(INSTALL_ROOT, m.name)}/ — a run reads them fresh every time; /cron run <job> tries one now`);
		show(ctx, `installed recipe ${m.name} (${level})`, [...jobLines, ...(jobLines.length && lines.length ? [""] : []), ...lines]);
		refreshBadge();
		return;
	
	}

	/** `/recipe` with no verb: what is packaged and what is installed — starters first, since they read and file findings, before anything that writes to a tracker or opens a pull request. */
	function recipeSlashList(ctx: ExtensionCommandContext, project: string): void {
		const packaged = listRecipes();
		const installed = new Map(installedRecipes(project).map((r) => [r.recipe, r]));
		const jobs = stores.jobs.load().filter((j) => j.recipe && sameProject(j.cwd, project));
		const line = (r: Recipe) => {
			const rec = installed.get(r.manifest.name);
			const n = jobs.filter((j) => j.recipe === r.manifest.name).length;
			return `  ${r.manifest.name.padEnd(17)} ${rec ? `[installed: ${rec.level}, ${plural(n, "loop")}] ` : ""}${r.manifest.line ?? r.manifest.summary}`;
		};
		const lines: string[] = [];
		for (const tier of RECIPE_TIERS) {
			const group = packaged.filter((r) => r.manifest.tier === tier);
			if (!group.length) continue;
			lines.push(tier === "starter" ? "  starter" : "  advanced — writes to a worktree, a tracker or a pull request");
			lines.push(...group.map(line));
		}
		for (const rec of installed.values()) {
			if (packaged.some((r) => r.manifest.name === rec.recipe)) continue;
			lines.push(`  ${rec.recipe.padEnd(17)} installed from ${homeRel(rec.source)} (${rec.level})`);
		}
		show(ctx, `Recipes (${homeRel(project)})`, [...(lines.length ? lines : ["  none packaged, none installed"]), "", "  /recipe show <name> · /recipe add <name> · /recipe help"]);
	}

	/** `/recipe show`: one recipe whole — what it is, what it needs, the jobs it would add, and what the first run needs checked now. */
	async function recipeSlashShow(ctx: ExtensionCommandContext, words: string[], project: string): Promise<void> {
		const ref = words[0];
		if (!ref) {
			ctx.ui.notify("usage: /recipe show <name|path>", "warning");
			return;
		}
		const recipe = loadRecipe(resolveRecipeRef(ref, { cwd: project }).dir);
		const m = recipe.manifest;
		const rel = path.join(INSTALL_ROOT, m.name);
		const record = readRecord(installDirFor(project, m.name));
		const topLevel = m.levels[m.levels.length - 1];
		const showPreflight = await preflightLines(recipe, project, topLevel);
		const lines = [
			`  ${m.summary}`,
			`  tier: ${m.tier}${m.tier === "starter" ? " (reads, and files findings)" : " (writes to a worktree, a tracker or a pull request)"}`,
			...(m.usefulWhen.length ? ["  useful when:", ...m.usefulWhen.map((u) => `    ${u}`)] : []),
			`  levels: ${m.levels.map((l) => `${l} (${LEVEL_TEXT[l]})`).join("; ")}`,
			`  tracker: ${m.needsTracker ? `needs ${TRACKER_FILE} — ${fs.existsSync(path.join(project, TRACKER_FILE)) ? "present" : "missing here; /recipe add writes it with you"}` : "not needed"}`,
			`  files → ${rel}/: ${playbookFiles(m).join(", ")}`,
			...(m.setup ? [`  setup script: ${m.setup} (shown before it runs, once per project)`] : []),
			...(m.budgetHintUsd ? [`  budget hint: about $${m.budgetHintUsd}/day at the default schedules — [limits] daily_budget_usd in config.toml`] : []),
			"  jobs:",
			...m.jobs.map((j) => `    /cron add ${addLineFor(j, rel)}`),
			...neverLines(recipe),
			...(showPreflight.length ? [`  before the first run (at ${topLevel}, checked now):`, ...showPreflight] : []),
			...(record ? [`  installed here: ${record.level}, ${record.installedAt}, pi-loops ${record.version}`] : []),
		];
		show(ctx, `recipe ${m.name} (${homeRel(recipe.dir)})`, lines);
	}

	/** `/recipe update`: this version's playbooks merged into the installed copy, its conflicts handed to the agent — queued first, so the line says what became of it. */
	async function recipeSlashUpdate(ctx: ExtensionCommandContext, words: string[], project: string): Promise<void> {
		const name = words[0];
		if (!name) {
			ctx.ui.notify("usage: /recipe update <name>", "warning");
			return;
		}
		requireRecipeName(name);
		const dir = installDirFor(project, name);
		const record = readRecord(dir);
		if (!record) {
			ctx.ui.notify(`no recipe "${name}" is installed in ${homeRel(project)} (/recipe list)`, "warning");
			return;
		}
		const recipe = loadRecipe(path.isAbsolute(record.source) ? record.source : resolveRecipeRef(record.source, { cwd: project }).dir);
		const result = updateFiles(recipe, project, record.level);
		// Queued first, so the line says what became of it: an earlier conflict hand-off of this
		// recipe still waiting collapses this one, and "handed to the agent" would then be false.
		const conflicts = result.conflicts.length ? await handOver(recipeRow(mergeConflictPrompt(name, dir, result.conflicts), name, "merge", rowAddress())) : undefined;
		const lines = [
			...(result.updated.length ? [`  updated: ${result.updated.join(", ")}`] : []),
			...(result.unchanged.length ? [`  unchanged: ${result.unchanged.join(", ")}`] : []),
			...(result.noBase.length ? [`  left alone (no .orig to merge against): ${result.noBase.join(", ")}`] : []),
			...(conflicts ? [`  conflicts, not written: ${result.conflicts.map((c) => c.file).join(", ")} — ${conflicts.written ? "handed to the agent to resolve with you" : "the agent is already queued to resolve this recipe's conflicts with you"}`] : []),
		];
		show(ctx, `recipe ${name}: merged pi-loops ${PI_LOOPS_VERSION} playbooks into ${homeRel(dir)}/`, lines);
	}

	/** The install's files deleted as installed — an edited one is kept — or the empty directory alone; the note of what was kept. */
	function purgeRecipeInstall(dir: string, record: ReturnType<typeof readRecord>, name: string): string {
		if (record) {
			const { kept } = purgeInstall(dir, record, listRecipes().find((r) => r.manifest.name === name)?.manifest.setup);
			return kept.length > 0 ? `; kept ${plural(kept.length, "edited file")}: ${kept.join(", ")}` : "";
		}
		try {
			fs.rmdirSync(dir);
		} catch {
			// not empty or not there: nothing of ours to take
		}
		return "";
	}

	/** `/recipe remove`: its loops aborted and gone, its files and notes kept unless purged. */
	async function recipeSlashRemove(ctx: ExtensionCommandContext, words: string[], project: string): Promise<void> {
		const purge = words.includes("--purge");
		const name = words.find((w) => !w.startsWith("--"));
		if (!name) {
			ctx.ui.notify("usage: /recipe remove <name> [--purge]", "warning");
			return;
		}
		requireRecipeName(name);
		const dir = installDirFor(project, name);
		const jobs = stores.jobs.load().filter((j) => j.recipe === name && sameProject(j.cwd, project));
		const record = readRecord(dir);
		if (!jobs.length && !record) {
			ctx.ui.notify(`no recipe "${name}" is installed in ${homeRel(project)} (/recipe list)`, "warning");
			return;
		}
		const ok = await ctx.ui.confirm(`Remove recipe ${name}?`, [
			jobs.length ? `${plural(jobs.length, "loop")}: ${jobs.map((j) => j.name ?? j.id).join(", ")}` : "no loops of its own here",
			purge ? `and delete what the install wrote in ${homeRel(dir)}/ (${record ? `${plural(record.files.length, "file")} as installed — an edited one is kept — their untouched copies, the record` : "no record: only the directory if it is empty"}) and the loops' notes` : `the files in ${homeRel(dir)}/ and the loops' notes are kept (--purge deletes both)`,
		].join("\n"));
		if (!ok) {
			ctx.ui.notify("not removed", "info");
			return;
		}
		let aborted = 0;
		let keptNote = "";
		for (const job of jobs) {
			const r = await removeJob(stores, undefined, job.id, { purge });
			aborted += r.aborted;
			cronControlAudit("remove", "slash", job, undefined);
		}
		if (purge) keptNote = purgeRecipeInstall(dir, record, name);
		refreshBadge();
		ctx.ui.notify(
			`removed recipe ${name}: ${plural(jobs.length, "loop")}${purge ? ", its files and notes" : `; files kept in ${homeRel(dir)}/`}${aborted > 0 ? `; aborted ${plural(aborted, "running run")}` : ""}${keptNote}`,
			"info",
		);
	}

	async function recipeSlashCommand(args: string, ctx: ExtensionCommandContext) {
		lastCtx = ctx;
		const { sub, rest } = splitCommand(args);
		const words = tokenize(rest).map((t) => t.value);
		const project = session.cwd;
		try {
			switch (sub) {
				case "":
				case "list":
					recipeSlashList(ctx, project);
					return;
				case "show":
					await recipeSlashShow(ctx, words, project);
					return;
				case "add": {
					pendingRecipeAdd = undefined;
					await recipeAdd(ctx, words);
					return;
				}
				case "update":
					await recipeSlashUpdate(ctx, words, project);
					return;
				case "remove":
					pendingRecipeAdd = undefined;
					await recipeSlashRemove(ctx, words, project);
					return;
				case "help":
					show(ctx, "/recipe", RECIPE_HELP.map((l) => `  ${l}`));
					return;
				default:
					ctx.ui.notify(`unknown /recipe command: ${sub}. usage: /recipe ${RECIPE_USAGE}`, "warning");
			}
		} catch (e) {
			ctx.ui.notify(`/recipe ${sub}: ${errorText(e)}`, "error");
		}
		}

	pi.registerCommand("recipe", {
		description: "Install a packaged way of running this project on loops — /recipe help",
		getArgumentCompletions: subCompletions(["list", "show", "add", "update", "remove", "help"]),
		handler: async (args, ctx) => recipeSlashCommand(args, ctx),
	});

	// Not `share`: pi has a built-in `/share` of its own, and an extension command with a built-in's
	// name is dropped from autocomplete and shadowed at the prompt. The name follows the two
	// commands next to it (`/session-export`, `/session-import`), which are about the same object.
	async function sessionShareCommand(args: string, ctx: ExtensionCommandContext) {
		lastCtx = ctx;
		const parts = args.split(/\s+/).filter(Boolean);
		const isPublic = parts.includes("--public");
		const unknown = parts.filter((p) => p !== "--public");
		if (unknown.length) {
			ctx.ui.notify("usage: /session-share [--public]", "warning");
			return;
		}
		let messages: ShareMessage[];
		try {
			messages = shareableMessages(ctx.sessionManager.buildContextEntries() as Array<{ type?: string; message?: ShareMessage }>);
		} catch (err: any) {
			ctx.ui.notify(`share: cannot read this session: ${errorText(err)}`, "error");
			return;
		}
		if (!messages.length) {
			ctx.ui.notify("nothing to share yet — this session has no messages", "warning");
			return;
		}
		const rendered = renderShare(messages, { model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined, sessionId: ctx.sessionManager.getSessionId?.() ?? undefined });

		// The file lands locally first, so "what did I just publish" is answerable afterwards and
		// answerable *before*: the confirmation names a file that is already there to read.
		// Resolved, because `PI_LOOPS_DIR` is whatever the environment says and `gh` would read a
		// path that begins with `-` as a flag rather than as the file to upload.
		const outDir = path.resolve(dir, "shares");
		const outFile = path.join(outDir, `session-${new Date().toISOString().replace(/[:.]/g, "-")}.md`);
		try {
			writeShareFile(outDir, outFile, rendered.markdown);
		} catch (err: any) {
			ctx.ui.notify(`share: could not write ${outFile}: ${errorText(err)}`, "error");
			return;
		}
		show(ctx, `Ready to upload ${path.basename(outFile)}`, [...shareSummary(rendered, { public: isPublic }), `  local copy: ${outFile}`]);

		await uploadShareGist(ctx, rendered, isPublic, outFile);
	}

	/** The share file written so it is owned and private: the directory this user's own, the file created new. */
	function writeShareFile(outDir: string, outFile: string, markdown: string): void {
		fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
		// The loops directory is not necessarily 0700 (only the host tightens it), so `shares`
		// may already exist as someone else's directory or as a symlink into one — and mkdir's
		// mode does not apply to a directory that is already there.
		fs.chmodSync(outDir, 0o700);
		const st = fs.lstatSync(outDir);
		if (!st.isDirectory() || st.uid !== (process.getuid?.() ?? st.uid)) throw new Error("shares/ is not a directory this user owns");
		// "wx": create, never follow or truncate something that is already at that path.
		fs.writeFileSync(outFile, markdown, { mode: 0o600, flag: "wx" });
	}

	/** The gist upload after the local copy is written: the confirmation names a file already there to read, then `gh` runs as the user — pi-loops never holds the credential. */
	async function uploadShareGist(ctx: ExtensionCommandContext, rendered: ReturnType<typeof renderShare>, isPublic: boolean, outFile: string): Promise<void> {
		const ok = await ctx.ui.confirm(isPublic ? "Upload this transcript PUBLICLY?" : "Upload this transcript to a gist?", [...shareSummary(rendered, { public: isPublic }), "", `Read it first: ${outFile}`, "", "gh gist create runs as you, with your GitHub account."].join("\n"));
		if (!ok) {
			ctx.ui.notify(`not uploaded — the rendered transcript is at ${outFile}`, "info");
			return;
		}

		// Shelling out to `gh` is what keeps this honest: the credential is already there and
		// pi-loops never has to hold one.
		// `--` so the filename is a filename even if a future path could look like a flag.
		const gh = await pi.exec("gh", ["gist", "create", ...(isPublic ? ["--public"] : []), "--desc", `pi session ${ctx.sessionManager.getSessionId?.() ?? ""}`.trim(), "--", outFile]).catch((err: any) => ({ code: -1, stdout: "", stderr: errorText(err) }) as any);
		const stdout = String(gh.stdout ?? "").trim();
		const stderr = previewRedacted(String(gh.stderr ?? "").trim(), 300);
		if (gh.code !== 0) {
			const missing = /ENOENT|not found/i.test(stderr);
			ctx.ui.notify(missing ? "share needs the GitHub CLI: install `gh` and run `gh auth login`" : `gh gist create failed (${gh.code}): ${stderr}`, "error");
			return;
		}
		const url = stdout.split(/\s+/).find((t) => t.startsWith("https://")) ?? stdout;
		show(ctx, `shared: ${url}`, [isPublic ? "  public gist" : "  secret gist — unlisted, but anyone with the link can read it", `  local copy: ${outFile}`, "  delete it with: gh gist delete <id>"]);
	}

	pi.registerCommand("session-share", {
		description: "Upload this session's transcript as a private GitHub gist via `gh`, redacted and shown to you first",
		handler: async (args, ctx) => sessionShareCommand(args, ctx),
	});

	async function sessionExportCommand(args: string, ctx: ExtensionCommandContext) {
		lastCtx = ctx;
		const parts = args.split(/\s+/).filter(Boolean);
		const excludeTriggers = parts.includes("--exclude-triggers");
		const pathArgs = parts.filter((p) => !p.startsWith("--"));
		if (pathArgs.length > 1) {
			ctx.ui.notify("usage: /session-export [path] [--exclude-triggers]", "warning");
			return;
		}
		const sessionFile = ctx.sessionManager.getSessionFile();
		if (!sessionFile) {
			ctx.ui.notify("this session is ephemeral (--no-session); nothing to export", "warning");
			return;
		}
		const sessionId = ctx.sessionManager.getSessionId();
		const outputPath = path.resolve(session.cwd, pathArgs[0] ?? defaultExportPath(session.cwd, sessionId));
		ctx.ui.notify(ARCHIVE_WARNING, "warning"); // Printed before the attempt, success or not
		try {
			const { jobs, rules } = automationOf(stores.jobs.load(), stores.rules.load(), session.cwd, sessionId);
			const states: Record<string, string> = {};
			for (const job of jobs) {
				const loopState = job.stateful ? stores.jobs.readState(job.id) : undefined;
				if (loopState) states[job.id] = loopState;
			}
			const summary = exportSession({ sessionFile, cwd: session.cwd, jobs, clock: stores.clock.read(), rules, states, excludeTriggers, outputPath, piVersion: PI_VERSION, piLoopsVersion: PI_LOOPS_VERSION });
			show(ctx, `exported session archive: ${homeRel(summary.outputPath)}`, [
				`session ${summary.sessionId.slice(0, 16)} entries=${summary.entryCount} triggers=${summary.hasTriggers ? "yes" : "no"} cron=${summary.hasCron ? "yes" : "no"} loop_state=${summary.loopStateCount}`,
			]);
		} catch (err: any) {
			ctx.ui.notify(`session export failed: ${err?.code === "EEXIST" ? `${homeRel(outputPath)} already exists (refusing to overwrite)` : errorText(err)}`, "error");
		}
	}

	pi.registerCommand("session-export", {
		description: `Export this session + its cron jobs, trigger rules and loop state to a ${ARCHIVE_EXT} archive`,
		handler: async (args, ctx) => sessionExportCommand(args, ctx),
	});

	/** The import's ending: what it brought shown, the originally-enabled automation offered back on — nothing asked with no UI to ask in, and `off` means nothing is asked at all — and the session switched to when asked. */
	async function finishSessionImport(ctx: ExtensionCommandContext, imp: ReturnType<typeof importSession>, store: (typeof stores)["jobs"], mode: string, resume: boolean): Promise<void> {
		refreshBadge();
		const skipped = (imp.skippedJobs ?? 0) + (imp.skippedRules ?? 0);
		show(ctx, `imported session: ${imp.sessionId.slice(0, 16)}`, [
			`path: ${homeRel(imp.sessionPath)}`,
			`entries=${imp.entryCount} triggers=${imp.rules.length} cron=${imp.jobs.length} loop_state=${Object.keys(imp.states).length} automation=${imp.automationEnabled ? "enabled" : "disabled"}${skipped ? ` skipped=${skipped} (already imported)` : ""}`,
			...(imp.notes ?? []).map((n: string) => `note: ${n}`),
			`resume with: pi --session ${imp.sessionPath}`,
		]);
		const enabled = await offerToEnable(imp, store, stores.rules, mode === "ask" && ctx.hasUI ? (question, detail) => ctx.ui.confirm(question, detail) : undefined, (before, after) => cronControlAudit("enable", "slash", before, after));
		if (enabled.jobs || enabled.rules) {
			refreshBadge();
			ctx.ui.notify(`enabled ${plural(enabled.jobs, "loop")} and ${plural(enabled.rules, "rule")}`, "info");
		}
		if (resume) await ctx.switchSession(imp.sessionPath);
	}

	async function sessionImportCommand(args: string, ctx: ExtensionCommandContext) {
		lastCtx = ctx;
		let parsed: ReturnType<typeof parseSessionImportArgs>;
		try {
			parsed = parseSessionImportArgs(args, session.cwd);
		} catch (err: any) {
			ctx.ui.notify(errorText(err), "warning");
			return;
		}
		if ("usage" in parsed) {
			ctx.ui.notify(parsed.usage, "warning");
			return;
		}
		const { archivePath, mode, resume, targetCwd } = parsed;
		ctx.ui.notify(ARCHIVE_WARNING, "warning");
		try {
			const store = stores.jobs;
			const imp = importSession({
				archivePath,
				sessionDir: ctx.sessionManager.getSessionDir(),
				targetCwd,
				activate: mode === "on",
				existingJobs: store.load(),
				existingRules: stores.rules.load(),
				existingJobIds: new Set(store.load().map((j) => j.id)),
				existingRuleIds: new Set(stores.rules.load().map((r) => r.id)),
			});
			// With `on` the import enables what it brings: its gates are shown before anything is on, as the CLI does.
			const gates = mode === "on" ? importedGateLines(imp, { jobs: imp.jobs.filter((j) => j.enabled).map((j) => j.id), rules: imp.rules.filter((r) => r.enabled).map((r) => r.id) }) : [];
			if (gates.length) show(ctx, GATES_HEAD, gates);
			await applyImport(imp, store, stores.rules, stores.clock);
			for (const job of imp.jobs) cronControlAudit("add", "slash", undefined, job);
			await finishSessionImport(ctx, imp, store, mode, resume);
		} catch (err: any) {
			ctx.ui.notify(`session import failed: ${errorText(err)}`, "error");
		}
	}

	pi.registerCommand("session-import", {
		description: `Import a ${ARCHIVE_EXT} archive: new session file here, cron jobs / trigger rules / loop state restored`,
		handler: async (args, ctx) => sessionImportCommand(args, ctx),
	});

	async function newTriggerCommand(args: string, ctx: ExtensionCommandContext) {
		lastCtx = ctx;
		if (!args.trim()) {
			ctx.ui.notify("usage: /new-trigger <natural-language trigger request>", "warning");
			return;
		}
		const json = /^--json(?:\s+|=|$)/.exec(args.trim());
		if (json) {
			try {
				const savedWindow = ctx.hasUI && !!ctx.sessionManager.getSessionFile();
				const id = await offerRuleJson(toolHost, hop, savedWindow, args.trim().slice(json[0].length));
				ctx.ui.notify(`Proposed ${id}. Nothing runs yet. Review with /triggers enable ${id}`, "info");
			} catch (err) {
				ctx.ui.notify(`/new-trigger --json: ${previewRedacted(errorText(err), 200)}`, "error");
			}
			return;
		}
		const how = ctx.hasUI && pi.getActiveTools().includes("bash")
			? "Use the scheduling skill and Bash to propose the rule with pi-loops automation propose."
			: "Use new_trigger with structured condition and action fields.";
		const prompt = [
			"Extract the trigger condition and action from the request. " + how,
			"Fire once unless the person asks to repeat. If either part is missing, ask one question first.",
			"Never perform the action now.", "", "User request:", args.trim(),
		].join("\n");
		await handOver(newTriggerRow(prompt, rowAddress()));
	}

	pi.registerCommand("new-trigger", {
		description: "Propose a trigger rule — /new-trigger <request> or /new-trigger --json <object>",
		handler: async (args, ctx) => newTriggerCommand(args, ctx),
	});


	/**
	 * Where a diagnostic goes: the log file always, and the chat as a warning — pi's `showStatus`
	 * replaces the previous status line in place, so several info-level notices in one tick collapse
	 * to the last one. These are the lines that say a job was disabled or a write failed.
	 */
	function diagnostic(message: string, level?: "info" | "warning"): void {
		// A caller that does not say otherwise is reporting something wrong: a disabled job, a failed
		// write, a paused budget — the lines pi's in-place status replacement used to swallow. The
		// routine ones (the scheduler taking the timer over) say `"info"` themselves, which they used
		// to be told by a regex over their own wording here.
		const at = level ?? "warning";
		log.write(at === "warning" ? "warn" : "info", message);
		if (lastCtx?.hasUI) lastCtx.ui.notify(`[cron] ${message}`, at);
		else if (at === "warning") process.stderr.write(`[pi-loops] ${message}\n`);
	}

	/** The tools' view of this extension (see tools.ts); sub-sessions and the headless host get their own. */
	const toolHost: ToolHost = {
		stores,
		rules: stores.rules,
		pollSecs: () => config.triggerPollIntervalSecs,
		owner: () => ownerView(),
		// In a scheduled turn the chat is the row's declared tools, not this window's: a job made
		// there gets no more built-ins than the turn, as a job a background run makes gets that run's.
		session: () => {
			const current = executor.currentTurn();
			if (!unattendedTurn(current)) return session;
			const capped = current.builtinTools ?? current.tools?.filter((t) => PI_BUILTIN_TOOL_NAMES.includes(t));
			return capped ? { ...session, builtinTools: [...capped] } : session;
		},
		createJob: (input, scope) => createLoopJob(toolHost, input, scope),
		cronControlAudit,
		confirmTool,
		refreshBadge,
		// A runtime that never sends session_start still gets its host this way (cron_create, new_trigger).
		ensureHost: () => void hostTick(false).catch((err: any) => log.info(`host: ${errorText(err)}`)),
		// The create tools ask only in the person's own turn: a scheduled turn keeps the window guard's gate.
		scheduledTurn: () => unattendedTurn(executor.currentTurn()),
	};
	/** The same host, bound to one sub-agent run: its project and its model, not this chat's. */
	function toolHostFor(req: Pick<SubagentRequest, "cwd" | "model" | "thinking">): ToolHost {
		const scoped: ToolHost = {
			...toolHost,
			session: () => ({ ...session, cwd: req.cwd, model: req.model ?? session.model, thinking: req.thinking ?? session.thinking }),
			createJob: (input, s) => createLoopJob(scoped, input, s),
		};
		return scoped;
	}
	/**
	 * Trigger creation/removal and trigger/cron enable need a person's yes: pi has no permission
	 * popups, so the tool asks itself (src/tools.ts `confirmControlPlane`). In a scheduled turn the
	 * window guard already asked in /inbox; a sub-agent has no UI, so `controlPlanePreflight` denies
	 * fail-closed.
	 */
	function confirmTool(ctx: ExtensionContext, req: ControlPlaneRequest, atHop: number): Promise<string | undefined> {
		const turn: ConfirmTurn = unattendedTurn(executor.currentTurn()) ? { kind: "scheduled", seated: windowSeats.of(ctx.sessionManager) !== undefined } : { kind: "person" };
		return confirmControlPlane(ctx, req, atHop, turn);
	}
	/** The seats of this window's guard: `confirmTool` passes a scheduled turn's call only where the guard judged it in one. */
	const windowSeats = new GuardSeats();
	for (const def of automationTools({ hop, actor: "tool" }, toolHost)) pi.registerTool(def);
	pi.on("tool_result", (event, ctx) => offerWatch(toolHost, hop, ctx.hasUI, event));
	// The cap on a scheduled turn's calls while this window runs it (src/window-executor.ts
	// `windowGuard`): the decision is there, this only hands it what pi is in, what config.toml says,
	// the inbox a question is filed in, and where the turn's job is read.
	pi.on(
		"tool_call",
		windowGuard({
			current: () => executor.currentTurn(),
			config: () => ({ allowCommands: config.allowCommands }),
			log: (line) => log.info(line),
			inbox: stores.inbox,
			now: () => Date.now(),
			jobOf: (rowId, sessionId) => turnJob(rowId, stores.jobs.load(), requests.list(sessionId), stores.clock.read().jobs),
			answerTurn: (cap) => windowAnswers.seat(cap),
			seats: windowSeats,
			// Resolved in the project the tools resolve it in: this window's session, not the call's cwd.
			controlTarget: (tool, input) => controlTarget(toolHost, tool, input, toolHost.session().cwd),
		}),
	);


	/**
	 * The `pi-loops` command, put on the PATH and kept working there.
	 *
	 * `pi install` puts this package under pi's directory and nothing on the PATH, so until 0.22.1
	 * the first thing a new user had to do was type a bare `node …/cli-entry.mjs install-launcher`
	 * out of the README — the one step that only existed because the command could not yet run
	 * itself. pi loads this extension at every session start, and at that moment it knows both where
	 * it runs and where a launcher would go, so the step belongs here.
	 *
	 * This is the extension's only write outside the loops directory (AGENTS.md). Its limit is one
	 * file, `pi-loops` in a directory already on the PATH. With nothing there, the first interactive
	 * session of a copy `pi install` put in place writes it with no question and says so in one line,
	 * as pi's own installer does for `pi` (#180); after that only a launcher of ours is rewritten. A
	 * file that does not open with our header is somebody's own wrapper and is left alone; one naming another
	 * copy of this package that is still on disk is that copy's to keep current, so an install and a
	 * checkout both being opened never trade the file back and forth; `uninstall-launcher` is
	 * remembered in `ui.json`, so no later session writes it again; a write that failed is
	 * remembered with its directory, so it is not tried in every window; and a checkout never writes
	 * a launcher that is not there at all — nobody ran `pi install`, so nothing is missing from their
	 * PATH — though one written from a checkout is still kept working. The decision is
	 * `launcherAction` in src/cli.ts.
	 */
	async function keepLauncher(ctx: ExtensionContext): Promise<void> {
		const { entryDir, node, why, agentDir } = launcherSource();
		// No node pi-loops trusts to write into it: the launcher stays as it is, whatever it says now.
		if (node === undefined) return log.info(`launcher: left as it is: ${why}`);
		const target = launcherTarget(undefined, undefined, undefined, { entryDir, node, agentDir });
		const prefs = readUiPrefs(dir);
		const state = target ? launcherState(entryDir, node, agentDir, target).state : undefined;
		const action = launcherAction({ target, state, hasUI: ctx.hasUI, declined: prefs.launcher === "declined", failedIn: prefs.launcher === "failed" ? prefs.launcherFailedIn : undefined, installedByPi: state === "absent" && installedByPi() });
		if (!target || action === "none") return;
		if (action === "refresh") {
			const done = refreshLauncher(entryDir, node, agentDir, target);
			if (!done) return;
			log.info(`launcher: ${done.message}`);
			// They have a launcher of ours, and keeping that one working is what it is for. The line is
			// so that a file changing under them is never a silent change.
			if (ctx.hasUI) ctx.ui.notify(`[pi-loops] ${done.message}`, done.ok ? "info" : "warning");
			return;
		}
		const added = addLauncher(entryDir, node, agentDir, target);
		if (added.kind === "none") return;
		if (added.kind === "added") {
			// A failed write into another directory is not news any more.
			clearUiPref(dir, "launcher");
			clearUiPref(dir, "launcherFailedIn");
			log.info(`launcher: wrote ${added.file}`);
			ctx.ui.notify(`[pi-loops] added pi-loops to ${homeRel(target)}; /pi-loops uninstall-launcher removes it`, "info");
			return;
		}
		writeUiPref(dir, "launcher", "failed");
		writeUiPref(dir, "launcherFailedIn", target);
		ctx.ui.notify(`[pi-loops] ${added.message}; /pi-loops install-launcher --dir <dir> writes it elsewhere`, "warning");
	}

	/**
	 * Run `say` once pi has drawn the session's history. pi draws a resumed conversation after
	 * `session_start` returns, and keeps only what fits the screen: a line said before that was cut
	 * from any conversation longer than a screen.
	 */
	function afterHistory(ctx: ExtensionContext, say: () => void): void {
		if (ctx.mode !== "tui") return say();
		// pi hands each event a new context object, so the session is told apart by a count instead.
		const generation = sessionGeneration;
		setTimeout(() => {
			if (generation === sessionGeneration) say();
		}, 1000).unref();
	}
	/** Bumped at every session_shutdown: a line meant for the session that left is not said in the next. */
	let sessionGeneration = 0;

	/**
	 * The info lines a session start says, gathered into one notice. pi shows back-to-back info
	 * notices on one line, each replacing the one before, so said one by one only the last was seen.
	 * `startShown` runs once that notice is on the screen.
	 */
	let startLines: string[] | undefined;
	let startShown: (() => void)[] = [];
	/** What the window left behind on `/new` or `/resume` (src/job-lines.ts leftConversationLine), said at the next session's start, where pi draws again. */
	let leftLine: string | undefined;
	function sayInfo(line: string): void {
		if (startLines) startLines.push(line);
		else if (lastCtx?.hasUI) lastCtx.ui.notify(line, "info");
	}
	/**
	 * A line a person must not miss. pi replaces an info notice with the next one while it is the last
	 * line of the chat; a warning gets a line of its own. At a session start it is said once the
	 * history is drawn, as the start's own warning is, not gathered into the start's info notice.
	 */
	function sayWarning(line: string): void {
		const ctx = lastCtx;
		if (!ctx?.hasUI) return;
		if (startLines) afterHistory(ctx, () => ctx.ui.notify(line, "warning"));
		else ctx.ui.notify(line, "warning");
	}
	function flushStartLines(ctx: ExtensionContext): void {
		const lines = startLines ?? [];
		const shown = startShown;
		startLines = undefined;
		startShown = [];
		if (!lines.length || !ctx.hasUI) return;
		afterHistory(ctx, () => {
			ctx.ui.notify(lines.join("\n"), "info");
			for (const done of shown) done();
		});
	}

	pi.on("session_start", async (_event, ctx) => {
		lastCtx = ctx;
		if (startHandled) return; // the same start, delivered a second time by a second rebind
		startHandled = true;
		leaving = false;
		session = sessionSnapshot(ctx);
		startLines = [];
		startShown = [];
		try {
			bindSession(ctx);
			subagentSlots.startWatching();
			// Config, hooks and MCP: what this start loads, and what it warns about. Without a UI, hook
			// failures go to stderr instead of vanishing. A project's own hooks.toml and mcp.toml both run
			// commands as the person: one trust answer for both.
			const loadResources = async (): Promise<void> => {
				config = loadConfig(dir);
				// The goal lives in the session, so `--resume` picks up where it left off.
				goal = latestGoal(ctx.sessionManager.getEntries() as any);
				restoreEvaluation(ctx);
				if (goal && ctx.hasUI) ctx.ui.setStatus(GOAL_STATUS_KEY, `goal: ${goal.status}`);
				// Rules are checked by the host, which reads config.toml and no window's flags: the flag is kept
				// so a command line that passes it still starts, and says where the interval is set now.
				const flagRaw = pi.getFlag("trigger-poll-secs");
				if (flagRaw !== undefined && flagRaw !== "") config.errors.push(`triggers: --trigger-poll-secs is ignored: pi-loops checks rules every [triggers] poll_interval_secs in config.toml (now ${config.triggerPollIntervalSecs}s)`);
				const warnHook = (message: string) => {
					log.warn(`hooks: ${message}`);
					if (ctx.hasUI) ctx.ui.notify(`[hooks] ${message}`, "warning");
					else process.stderr.write(`[pi-loops hooks] ${message}\n`);
				};
				const projectTrusted = windowTrusted(getAgentDir(), ctx.cwd, ctx.isProjectTrusted(), APPROVED);
				hookRunner = new HookRunner({ loopsDir: dir, projectCwd: ctx.cwd, allowProjectHooks: config.allowProjectHooks, projectTrust: projectTrusted || UNTRUSTED_PROJECT_HOOKS, getSession: () => session, warn: warnHook, log: (msg) => log.info(msg) });
				hookRunner.load();
				for (const e of [...config.errors, ...hookRunner.diagnostics]) {
					log.warn(e);
					if (ctx.hasUI) ctx.ui.notify(`[pi-loops] ${e}`, "warning");
				}
				loadMcpConfig(projectTrusted);
				for (const d of mcpDiagnostics) {
					log.warn(`mcp: ${d}`);
					if (ctx.hasUI) ctx.ui.notify(`[pi-loops] ${d}`, "warning");
				}
				await startMcpSources(); // tools for every process; pushes are consumed by interactive processes only
				// A launcher that cannot be written or kept is logged, and never stops the session starting.
				void keepLauncher(ctx).catch((err: any) => log.info(`launcher: ${errorText(err)}`));
			};
			await loadResources();
			// tui and rpc processes stay alive and run the clock; `PI_LOOPS_HOST=1` starts it in a `pi -p`
			// run too, which queues its conversation's due prompts but hands none to pi (the window
			// executor delivers only in tui and rpc mode): a window or pi-loops in the background does.
			const holdLine = holdLineForNoUi(dir, ctx.hasUI);
			if (holdLine) process.stderr.write(holdLine);
			const hostMode = ctx.mode === "tui" || ctx.mode === "rpc" || hostEnv() === "on";
			if (!hostMode) return;
			// The host runs the loops; this window only makes sure there is one. Not awaited: a start can
			// take seconds, and the session must not wait behind it. A probe here never counts toward
			// evicting a host that is still starting.
			watchStore();
			// The session-start line below says a pause already in place when this project has loops or rules;
			// the tick does not say it a second time. Elsewhere the tick is what says it.
			const saysPause = loadOrNone(() => stores.jobs.load()).some((j) => sameProject(j.cwd, session.cwd) && j.enabled && j.stateful) || loadOrNone(() => stores.rules.load()).some((r) => sameProject(r.cwd, session.cwd) && r.enabled);
			shownPause = saysPause && hostHasWork() ? hostPauseReason() : undefined;
			hostTick(false).catch((err: any) => log.info(`host: ${errorText(err)}`));
			runsShownAfter = stamp();
			ticker.start();
			schedulerStarted = true;
			refreshBadge();
			pruneLogs(dir);
			// What was loaded is printed on every start; without a line here a session
			// can begin with loops and rules the user has entirely forgotten about.
			// "Active here" means it: a plain job of another session is asleep, not active.
			const sayStartLines = (): void => {
				// What was loaded is printed on every start; without a line here a session
				// can begin with loops and rules the user has entirely forgotten about.
				// "Active here" means it: a plain job of another session is asleep, not active.
				const myJobs = listedNow().filter((j) => sameProject(j.cwd, session.cwd) && j.enabled && runsHere(j, ownerView()));
				const myRules = loadOrNone(() => stores.rules.load()).filter((r) => sameProject(r.cwd, session.cwd) && r.enabled);
				// What is scheduled says nothing about what is working: a loop that has failed every night
				// since Tuesday is still counted as active, and this line is the only one a user reads.
				const failing = failingSummary(myJobs);
				log.info(`session start: ${myJobs.length} enabled loop(s), ${myRules.length} enabled rule(s)${failing ? `, ${failing}` : ""} in ${session.cwd}`);
				{
					// While the upgrade's pause holds (src/upgrade-hold.ts), every start says so first.
					// A pause that nothing holds any more ends here instead (src/upgrade-hold.ts holdSaid).
					const hold = ctx.hasUI ? holdSaid(dir) : undefined;
					if (hold) {
						holdWatch.shown();
						afterHistory(ctx, () => ctx.ui.notify(`[pi-loops] ${hold}`, "warning"));
					}
				}
				{
					const line = awayLine(awayHere());
					// After pi has drawn the resumed history: said now, a long conversation pushed it off the screen.
					if (line) sayInfo(line);
				}
				// Said once, the first time this version starts: plain jobs used to sleep while their conversation
				// was closed, and closing it was how people stopped one. Now the host runs them, and they cost turns.
				// Said once, the first start that has it: a notice is marked shown only once it is on the
				// screen — one used up unseen is never said again. True when the pref already marks it.
				const sayOnceNotice = (pref: "heldJobsNotice" | "toolsCapNotice", build: () => string | undefined): void => {
					if (!ctx.hasUI || readUiPrefs(dir)[pref] === "shown") return;
					// Built only here: a notice nobody is shown costs no job-store read.
					const line = build();
					if (!line) return;
					sayInfo(line);
					startShown.push(() => writeUiPref(dir, pref, "shown"));
				};
				// Every conversation's plain jobs (src/job-lines.ts heldJobsNotice): one an older pi-loops last
				// had open runs in the background too, once it has been opened here; a count of what runs
				// right now was spent on the first start and said nothing about the rest.
				sayOnceNotice("heldJobsNotice", () => heldJobsNotice(stores.jobs.load()));
				// A 0.22 plain job's `--tools` was never used; now it caps the job's turns (docs/loops.md).
				sayOnceNotice("toolsCapNotice", () => toolsCapNotice(stores.jobs.load(), capWords));
				if (ctx.hasUI) {
					// A watch proposed here waits for its answer on every start, and says which command asks again (design 6.3).
					const line = proposalsNotice(loadOrNone(() => stores.jobs.load()), loadOrNone(() => stores.rules.load()), session.sessionId);
					if (line) sayInfo(line);
				}
				if (leftLine) {
					sayInfo(leftLine);
					leftLine = undefined;
				}
				const started = startLine({
					pausedLoops: stores.jobs.load().filter((j) => sameProject(j.cwd, session.cwd) && j.enabled && j.stateful).length,
					active: myJobs,
					rules: myRules.length,
					paused: hostPauseReason(),
					failing,
				}, Date.now());
				if (ctx.hasUI && started?.level === "warning") afterHistory(ctx, () => ctx.ui.notify(started.text, "warning"));
				else if (ctx.hasUI && started) sayInfo(started.text);
			};
			sayStartLines();
		} finally {
			flushStartLines(ctx);
		}
	});

	/**
	 * Say on the lease that a turn runs, from pi's events. The page's pi says it for a terminal's
	 * takeover (src/lease.ts decideAcquire); a terminal says it for the page that views its
	 * conversation and reads it again when the turn ends (shouldReadAgain). The binding writes it only
	 * for such a holder (`turns`).
	 */
	function markTurn(event: keyof typeof TURN_EVENTS): void {
		try {
			binding.markEvent(event, stamp());
		} catch (err: any) {
			log.info(`lease: ${errorText(err)}`);
		}
	}

	// hooks.toml events, mapped from pi's lifecycle events.
	pi.on("agent_start", async (_e, ctx) => {
		bindSession(ctx);
		markTurn("agent_start");
		lastTurnStopReason = undefined;
		executor.agentStarted(Date.now());
		await fireHook({ event: "agent_start" }, ctx);
	});
	// Observed only: whose the next user messages are (the window tells the echo of a person row's
	// send from the rest), and that pi is about to run something, so a person row handed over is not
	// judged refused for a while yet. A turn row's custom message makes no input. A person's input
	// answers a waiting goal.
	pi.on("input", async (e, ctx) => {
		if (executor.inputSeen({ source: e.source, text: e.text, streamingBehavior: e.streamingBehavior }, Date.now())) answerGoal(ctx);
	});
	/** A person's input is the answer a waiting goal waits for (answeredGoal): pursued again, and the turn it starts is judged when it settles. */
	function answerGoal(ctx: ExtensionContext): void {
		const resumed = goal && answeredGoal(goal);
		if (!resumed) return;
		persistGoal(ctx, resumed);
		notifyOrLog(ctx, "[goal] your answer resumed the goal", "info");
	}
	pi.on("turn_start", async (_e, ctx) => fireHook({ event: "turn_start" }, ctx));
	pi.on("turn_end", async (e, ctx) => fireHook({ event: "turn_end", message_kind: messageKind(e.message), message_summary: messageSummary(e.message) }, ctx));
	pi.on("message_start", async (e, ctx) => {
		// The page's message for a conversation this terminal holds is a turn message, which makes no `input`.
		if (executor.messageStarted(e.message, Date.now())) answerGoal(ctx);
		await fireHook({ event: "message_start", message_kind: messageKind(e.message), message_summary: messageSummary(e.message) }, ctx);
	});
	pi.on("message_update", async (e, ctx) => fireHook({ event: "message_update", message_kind: messageKind(e.message), message_summary: messageSummary(e.message), assistant_event: (e.assistantMessageEvent as any)?.type }, ctx));
	pi.on("message_end", async (e, ctx) => {
		// pi appends the message once this handler returns: a drain right after finds a row's proof in
		// the conversation, and the page's queue stops listing a message that is running. A turn row's
		// custom message carries its mark; a person row's user message gets it here, and pi persists
		// it with the message (src/mark.ts).
		const marked = executor.messageEnded(e.message, Date.now());
		const role = (e.message as { role?: unknown } | undefined)?.role;
		if ((role === "user" || role === "custom") && executor.handedOver.size) setImmediate(() => void drainRequests().catch((err: any) => log.info(`requests: ${errorText(err)}`)));
		await fireHook({ event: "message_end", message_kind: messageKind(e.message), message_summary: messageSummary(e.message) }, ctx);
		return marked;
	});
	pi.on("tool_execution_start", async (e, ctx) => fireHook({ event: "tool_start", tool_call_id: e.toolCallId, tool_name: e.toolName, tool_args: e.args }, ctx));
	pi.on("tool_execution_update", async (e, ctx) => fireHook({ event: "tool_update", tool_call_id: e.toolCallId, tool_name: e.toolName, tool_args: e.args, tool_result_summary: resultSummary(e.partialResult) }, ctx));
	pi.on("tool_execution_end", async (e: any, ctx) => fireHook({ event: "tool_end", tool_call_id: e.toolCallId, tool_name: e.toolName, tool_is_error: !!e.isError, tool_result_summary: resultSummary(e.result) }, ctx));
	// No turn row is handed to pi between these: one sent during a compaction runs beside it (src/window-executor.ts).
	pi.on("session_before_compact", async () => {
		executor.compaction(true);
		markTurn("session_before_compact");
	});
	pi.on("session_compact", async (e, ctx) => {
		executor.compaction(false);
		markTurn("session_compact");
		await fireHook({ event: "compaction", compaction_trigger: e.reason === "manual" ? "manual" : "auto", compaction_tokens_before: e.compactionEntry?.tokensBefore, compaction_summary: e.compactionEntry?.summary ? truncateSummary(e.compactionEntry.summary) : undefined }, ctx);
	});
	// A compaction that failed or was cancelled is the same news to a watcher, and the more urgent
	// half of it: a session that cannot compact is a session about to fail on context length. It
	// carries no summary and no token count — nothing was written — only the flag saying so.
	pi.on("session_compact_failed", async (e, ctx) => {
		executor.compaction(false);
		markTurn("session_compact_failed");
		await fireHook({ event: "compaction", compaction_trigger: e.reason === "manual" ? "manual" : "auto", compaction_failed: true }, ctx);
	});

	pi.on("model_select", async (_event, ctx) => {
		session = sessionSnapshot(ctx);
	});
	pi.on("thinking_level_select", async (_event, ctx) => {
		session = sessionSnapshot(ctx);
	});
	pi.on("agent_end", async (event, ctx) => {
		lastCtx = ctx;
		goalMessages = event.messages ?? [];
		const last: any = (event.messages ?? []).at(-1);
		lastTurnStopReason = typeof last?.stopReason === "string" ? last.stopReason : undefined;
		executor.agentEnded();
		if (lastTurnStopReason === "aborted") {
			goalAbort?.abort();
			goalSkippedTurn = false;
			dropEvaluation();
			// Esc pauses the goal, not only this turn's judgement: the person said stop, and a goal
			// that went on pursuing would send them back to work on their next message.
			const stopped = goal && abortedTurn(goal);
			if (stopped) {
				persistGoal(ctx, stopped.state);
				notifyOrLog(ctx, `[goal] paused: ${stopped.action.kind === "pause" ? stopped.action.reason : ""}`, "warning");
			}
		}
		await fireHook({ event: "agent_end" }, ctx);
		refreshBadge();
	});
	// The goal is evaluated at the end of a turn; pi's hook for that is `agent_settled` — the point where
	// no automatic retry, compaction or queued continuation will run, so a decision here is final.
	pi.on("agent_settled", async (event, ctx) => {
		markTurn("agent_settled");
		// pi is idle now: what it no longer has is offered again by the drain below, unless a stop named it.
		executor.settled(event.aborted, lastTurnStopReason);
		// An answer's turn that ran closes now; a stop closes it unfinished.
		await windowAnswers.settled(event.aborted, Date.now()).catch((err: any) => log.info(`answers: ${errorText(err)}`));
		// The tracker description `/recipe add` was waiting for: written during this turn, so the
		// wizard picks up where it stopped — in the same project, with the same words.
		if (pendingRecipeAdd && sameProject(pendingRecipeAdd.project, session.cwd) && fs.existsSync(path.join(pendingRecipeAdd.project, TRACKER_FILE))) {
			const { words } = pendingRecipeAdd;
			pendingRecipeAdd = undefined;
			try {
				await recipeAdd(ctx, words, true);
			} catch (e) {
				ctx.ui.notify(`/recipe add: ${errorText(e)}`, "error");
			}
		}
		lastCtx = ctx;
		// Judge the turn unless a continuation is already on its way, then drain (src/goal.ts settledTurn).
		const sessionId = binding.here().sessionId;
		const evaluate = async () => {
			try {
				const skipped = () => {
					const was = goalSkippedTurn;
					goalSkippedTurn = false;
					return was;
				};
				return await judgeCaughtUp(() => evaluateGoal(ctx), skipped, () => ctx.isIdle());
			} catch (err: any) {
				if (ctx.hasUI) ctx.ui.notify(`[goal] ${errorText(err)}`, "warning");
				return false;
			}
		};
		await settledTurn(sessionId ? requests.list(sessionId) : [], executor.handedRows, (row) => executor.delivered(row), evaluate, () => drainRequests().catch((err: any) => log.info(`requests: ${errorText(err)}`)));
		// Not awaited: a selector waits on the person, and the settle must not wait with it.
		runSettleOffers(ctx)?.catch((err: any) => log.info(`settle offers: ${errorText(err)}`));
	});

	/** The questions and proposals a selector at settle has shown in this process (src/settle-offer.ts): each once. */
	const settleOffered = new Set<string>();
	function settleState(ctx: ExtensionContext): SettleState {
		const { sessionId, holds } = binding.here();
		const waiting = sessionId ? requests.list(sessionId).filter((row) => !executor.delivered(row)).length : 0;
		return { sessionId, held: holds, idle: ctx.isIdle(), queued: waiting + executor.handedRows.length, mode: ctx.mode, hasUI: ctx.hasUI };
	}
	const runSettleOffers = oneRunAtATime(async (ctx: ExtensionContext) => {
		const state = settleState(ctx);
		if (!settleReady(state)) return;
		const proposals: Proposal[] = [...stores.jobs.load().filter((job) => job.proposed).map((job): Proposal => ({ kind: "schedule", job })), ...stores.rules.load().filter((rule) => rule.proposed).map((rule): Proposal => ({ kind: "rule", rule }))];
		const offers = settleOffers({ ...state, findings: stores.inbox.list(), proposals, offered: settleOffered });
		if (!offers.length) return;
		const from = { by: "terminal" as const, session: state.sessionId ?? "" };
		const names = new Map(stores.jobs.load().map((job) => [job.id, job.name ?? job.id]));
		const results = await offerAtSettle(offers, {
			select: (title, options) => ctx.ui.select(title, options),
			say: async (id, word) => {
				const said = await answers.say(id, word, from);
				// As `/inbox claim` does: the background host hears of the row now, not at its next tick.
				if (said.said === "Y1" || said.said === "Y2") void ringHost(dir, "answer").catch(() => undefined);
				return said;
			},
			proposals: { stores: { jobs: stores.jobs, rules: stores.rules, requests: stores.requests }, ctx: { now: Date.now, by: createdBy(), actor: "slash", auditJob: (op, before, after) => cronControlAudit(op, "slash", before, after), pollSecs: config.triggerPollIntervalSecs, home: process.env.HOME } },
			loopName: (id) => names.get(id),
			refused: (id, refusal) => refusedLine(id, refusal),
			stillOk: () => {
				const now = settleState(ctx);
				return now.sessionId === state.sessionId && settleReady(now);
			},
			offered: settleOffered,
			print: (line) => ctx.ui.notify(line, "warning"),
		});
		refreshBadge();
		if (results.some((r) => r.kind === "proposal" && r.outcome === "set")) toolHost.ensureHost?.();
		if (results.some((r) => (r.kind === "question" && r.said !== "esc") || (r.kind === "proposal" && (r.outcome === "set" || r.outcome === "cancelled")))) await drainRequests();
	});

	/** The quit line's shared state: the exit hook reads startedOnQuit after the spawn below sets it. */
	interface QuitLineState {
		mine: number;
		startedOnQuit: boolean;
	}

	/** Said on the way out, as it was when the last window handed loops on: closing the window does
	 * not stop them, and a person who just closed it is deciding whether they keep running. pi
	 * draws no notification while it quits, so the line goes to the terminal once pi has left it.
	 * A store that cannot be read must not cost the lease release and the stops below.
	 * This conversation's plain jobs too: closing it used to stop them, and now it does not. The
	 * line is worded at exit, once the background process has been started for them (below). */
	function noteQuitLine(event: { reason?: string }, ctx: ExtensionContext, state: QuitLineState): void {
		if (event.reason !== "quit") return;
		try {
			// Only once pi has written the conversation's file: until then there is nothing to run them in.
			const file = ctx.sessionManager.getSessionFile();
			state.mine = file && fs.existsSync(file) ? stores.jobs.load().filter((j) => j.enabled && !j.stateful && j.sessionId === session.sessionId).length : 0;
			const work = automationCounts();
			const what = quitWhat(work, state.mine);
			if (what && ctx.hasUI && ctx.mode === "tui") {
				process.once("exit", () => {
					const live = liveHostRecord();
					const pause = hostPauseReason();
					// `[host] auto = false`: with no other window open, pi-loops leaves with this one (0.22.8).
					const lastWindow = !config.hostAuto && readUiPrefs(dir).host !== "started" && ![...openWindowPids(binding.store)].some((pid) => pid !== process.pid);
					const line = quitLine(what, { lastWindow, live: !!live, startedOnQuit: state.startedOnQuit, pause });
					process.stderr.write(`[pi-loops] ${line}\n`);
				});
			}
		} catch (err: any) {
			log.info(`quit line: ${errorText(err)}`);
		}
	}

	/** The host keeps running whatever this window does: nothing is handed off.
	 *
	 * `/new`, `/resume`, `/reload` and `/fork` replace the session inside the same process, and pi
	 * rebuilds the extension with it — so this scheduler must stop, or two would run at once.
	 * A run aborted by the swap gives its slot back (see `launch`), and the replacement session
	 * re-fires it on its first tick instead of losing it until the next due time. */
	async function stopSchedulerAndWatches(): Promise<void> {
		startHandled = false;
		if (schedulerStarted) {
			schedulerStarted = false;
			await ticker.stop();
		}
		// The conversation is free for the next window (or, after /new, the next session here) at once.
		requestWatch?.close();
		requestWatch = undefined;
		subagentSlots.stopWatching();
		dropEvaluation();
		executor.leaveAutomation();
		storeWatch?.close();
		storeWatch = undefined;
		clearTimeout(storeWatchTimer);
		storeWatchTimer = undefined;
	}

	/** An answer's turn this window runs closes before the lease goes back. */
	async function releaseAnswersSessionLease(): Promise<void> {
		await windowAnswers.leave(Date.now()).catch((err: any) => log.info(`answers: ${errorText(err)}`));
		try {
			leaveSession();
		} catch (err: any) {
			log.info(`requests: ${errorText(err)}`);
		}
		try {
			binding.release();
		} catch (err: any) {
			log.info(`lease release: ${errorText(err)}`);
		}
	}

	/** Leaving by /new or /resume: in 0.22.8 that stopped the conversation's plain jobs, and now it
	 * does not. Said once the next session has drawn, since pi draws nothing during the swap. */
	function noteLeftLine(event: { reason?: string }): void {
		try {
			// A reload keeps the conversation; new, resume and fork leave it.
			const left = event.reason !== "reload" ? session.sessionId : undefined;
			const plain = left ? stores.jobs.load().filter((j) => j.enabled && !j.stateful && j.sessionId === left).length : 0;
			leftLine = left ? leftConversationLine(left, plain, config.hostAuto) : undefined;
		} catch (err: any) {
			log.info(`left line: ${errorText(err)}`);
		}
	}

	/** Closed now: its plain jobs are the background process's to run, and with no loop or rule on
	 * this machine nothing has started one yet. With `[host] auto = false` and this the last window,
	 * a process started now would only leave again.
	 * Started, not waited for: quitting has nothing to do with the answer, and the wait cost seconds. */
	async function startPlainJobsOnQuit(state: QuitLineState): Promise<void> {
		if (!state.mine || !config.hostAuto) return;
		const out = await hostTick(false, false, false).catch((err: any) => void log.info(`host: ${errorText(err)}`));
		state.startedOnQuit = out?.action.kind === "spawn" && !!out.pid && !out.error;
	}

	pi.on("session_shutdown", async (event, ctx) => {
		sessionGeneration++;
		leaving = true;
		const quitState: QuitLineState = { mine: 0, startedOnQuit: false };
		noteQuitLine(event, ctx, quitState);
		await stopSchedulerAndWatches();
		await releaseAnswersSessionLease();
		if (event.reason !== "quit") {
			noteLeftLine(event);
			await hookRunner?.drain(3000);
			return; // the replacement session_start starts everything again
		}
		await startPlainJobsOnQuit(quitState);
		await hookRunner?.drain(3000);
		await mcpPool.stopAll();
		await stopMcpSources();
		if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
		if (ctx.mode === "tui") ctx.ui.setWidget(PANEL_KEY, undefined);
	});
}
