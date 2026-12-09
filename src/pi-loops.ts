import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { SessionManager, VERSION as PI_VERSION, copyToClipboard, formatDimensionNote, getAgentDir, readStoredCredential, resizeImage } from "@earendil-works/pi-coding-agent";
import { ARCHIVE_EXT, GATES_HEAD, applyImport, automationOf, defaultExportPath, exportSession, importSession, importedGateLines, offerToEnable, parseSessionImportArgs } from "./archive.ts";
import { Box, Text } from "@earendil-works/pi-tui";
import { parseAddArgs, parseInboxTarget, parseSetArgs, parseTraceArgs, splitCommand, tokenize } from "./args.ts";
import { defaultLoopsDir, hostEnv, loadConfig } from "./config.ts";
import { GOAL_ENTRY, type GoalAction, type GoalState, MAX_CONTINUATIONS, abortedTurn, answeredGoal, applyDecision, branchMovedSince, continuationPrompt, evaluationApplies, evaluatorPrompt, goalPursued, heldOutcome, judgeCaughtUp, latestGoal, parseDecision, pauseFor, goalWaitingLine, settledTurn, transcriptFromMessages, goalCommand } from "./goal.ts";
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
import { computeNext, formatLocal, formatSchedule, localOffset, stamp } from "./schedule.ts";
import { applyJobEdit, editLines, movedCwd } from "./job-edit.ts";
import { gateShown } from "./gate.ts";
import { jobLines as cronJobLines, controlPlaneEntry, loopLabel } from "./job-lines.ts";
import { plural } from "./plural.ts";
import { type OwnerView, type SessionSnapshot, openWhere, runsHere } from "./job-owner.ts";
import { type AcquireOutcome, LeaseBinding, LeaseStore, TURN_EVENTS, openWindowPids, procStart, hostMayHold } from "./lease.ts";
import { checkLane } from "./lane.ts";
import { type DrainOptions, type EngineSinks, type HandOverDeps, type HandOverOutcome, type Producer, type RowAddress, armRetry, cancelRow, coalesced, drain, dropContinuations, goalRow, handOver as engineHandOver, handOverTarget, heldTurnFor, heldTurns, newTriggerRow, promotionTarget, promotionView, proofOf, pushRunRow, recipeRow, releaseLocalRows, ringProduced, ruleResultRow, sessionFileEntries, stopRow, waitingLine } from "./engine.ts";
import { PANEL_RUN_LIMIT, badgeLine, heldJobsNotice, quitLine, quitWhat, startLine, leftConversationLine, panelLines, pickQueued, proposalsNotice, queueLines, toolsCapNotice, toolsWords } from "./job-lines.ts";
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
import { SubagentSlots } from "./slots.ts";
import { askHost, noticesToShow, renderHostSnapshot, ringHost, type HostSnapshot } from "./host-control-channel.ts";
import { HOST_LOG, decideEviction, ensureHost, evictHost, heartbeatFresh, nextHostState, type HostState, hostPushWork, hostServiceAlive, LEAVE_WAIT_MS, RESTART_WAIT_LINE, piPackageDir, liveHostService, readSpawnLog, type HostServiceRecord, hostProblemLine, hostPauseReason as pauseReasonOf, problemIsNews, HOST_STATE_BADGE, hasHostWork, hostWorkOf, type HostWork } from "./host-control.ts";
import { summarizeSessionFile } from "./transcript.ts";
import { type PromoteTarget, promotionToInbox, checkSessionDir } from "./check-run.ts";
import { EventLog, type RawEvent } from "./events.ts";
import { type TriggerOutcome, deliveryOf, eventsInRows, injectPush, pushTrigger, rawPush } from "./push.ts";
import { checkRow } from "./check-tick.ts";
import { scheduleAudit } from "./job-tune.ts";
import { type Trigger, auditArgs, newTraceId, TriggerStore, pathGateAt, resolveRuleRef } from "./triggers.ts";
import { type ControlPlaneRequest, type CreateJobInput, jobInputOf, type JobScope, type ConfirmTurn, type ToolHost, automationTools, checkJobName, confirmControlPlane, controlTarget, createLoopJob, toolsDropped, resolveCronRef, removedLine } from "./tools.ts";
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
	const hop = 0;
	const dir = defaultLoopsDir(getAgentDir());
	const log = new LoopsLog(dir, `pi-${process.pid}.log`);
	const stores = openStores(dir, (line) => log.info(line));
	const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

	let session: SessionSnapshot = { cwd: process.cwd() };
	let lastCtx: ExtensionContext | undefined;
	const instance = newId("pi");
	const ownStart = procStart(process.pid);
	let leaseMode: "tui" | "rpc" | "print" | "json" | "unbound" = "unbound";
	const pageChild = claimPageChild();
	const binding = new LeaseBinding(new LeaseStore(dir), instance, () => ({ kind: "terminal", pid: process.pid, procStart: ownStart, mode: leaseMode, pushServers: [], ...(pageChild ? { page: true as const } : {}), ...(pageChild || leaseMode === "tui" ? { turns: true as const } : {}) }));
	function awayHere() {
		return awayIn(dir, session.cwd, session.sessionId);
	}
	function markSeenIfShown(everywhere: boolean): void {
		markProjectSeen(dir, everywhere ? ALL_PROJECTS : session.cwd, stamp());
	}
	function closedHere(sessionId: string | undefined): boolean {
		return hostMayHold(binding.store, sessionId);
	}
	const requests = stores.requests;
	const self: Producer = { pid: process.pid, procStart: ownStart };
	const windowRuns = new RunList(() => (upgradeHeld(dir) ? PAUSED_WHY : undefined));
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
	);
	let requestWatch: fs.FSWatcher | undefined;
	let storeWatch: fs.FSWatcher | undefined;
	let viewerNoticeFor: number | undefined;
	let schedulerStarted = false;
	let startHandled = false;
	let leaving = false;
	const LOCAL_SOURCES = 2;
	const localSourcesConnected = (): boolean => !!liveHostRecord();
	const liveHostRecord = (): HostServiceRecord | undefined => liveHostService(dir);
	const isDirectory = (p: string): boolean => {
		try {
			return fs.statSync(p).isDirectory();
		} catch {
			return false;
		}
	};

	const APPROVED = process.argv.slice(2).some((arg) => arg === "--approve" || arg === "-a");
	const UNTRUSTED_PROJECT_HOOKS = "pi does not trust this project: run /trust and restart pi, or start pi with --approve";
	const sessionSnapshot = (ctx: ExtensionContext): SessionSnapshot => ({
		sessionId: ctx.sessionManager.getSessionId(),
		cwd: ctx.cwd,
		model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
		thinking: ctx.thinkingLevel,
		trusted: windowTrusted(getAgentDir(), ctx.cwd, ctx.isProjectTrusted(), APPROVED),
		builtinTools: pi.getActiveTools().filter((t) => PI_BUILTIN_TOOL_NAMES.includes(t)),
	});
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
		getParentModelRuntime: () => lastCtx?.modelRegistry as any,
		customTools: async (req: SubagentRequest) => {
			const shared = allMcpToolDefs();
			const automation = automationTools({ hop: req.hop, actor: "sub-agent", parentSessionId: req.parentSessionId, parentCwd: req.parentCwd }, toolHostFor(req));
			const taken = mcpTaken([...pi.getAllTools().map((t) => t.name), ...shared.map((t) => t.name), ...automation.map((t) => t.name)]);
			const project = req.cwd && !sameProject(req.cwd, session.cwd) ? await mcpPool.toolsFor(req.cwd, taken) : [];
			return [...shared, ...project, ...automation];
		},
		isTrusted: (cwd) => (!!session.trusted && sessionTrustCovers(session.cwd, cwd)) || isExactlyTrusted(getAgentDir(), cwd),
		ownDir: PACKAGE_DIR,
		allowCommands: () => config.allowCommands,
		guard: {
			seats: new GuardSeats(),
			deps: { inbox: stores.inbox, allowCommands: () => config.allowCommands, now: Date.now, log: subagentLog },
		},
		budget: () => budgetState(stores.jobs, config.dailyBudgetUsd, Date.now()),
		log: subagentLog,
	});

	const subagentSlots = new SubagentSlots(() => config.maxConcurrentRuns);

	const ownerView = (): OwnerView => {
		const sessionId = session.sessionId;
		return { sessionId, holdsOwn: !!sessionId && binding.heldEpoch(sessionId) !== undefined, holderOf: (id) => binding.holderOf(id), standsAside: binding.standingAside, holderKind: (id) => binding.holderKindOf(id), hostRuns: (id) => closedHere(id), hostPaused: hostPauseReason() };
	};

	const holdWatch = holdRider(dir, {
		log: (line) => log.info(line),
		ended: (line) => { if (lastCtx?.hasUI) lastCtx.ui.notify(line, "info"); },
	});
	const windowRiders: Riders<(typeof WINDOW_RIDERS)[number]> = {
		hold: (now, facts) => holdWatch.tick(now, facts.tickMs),
		lease: () => leaseTick(),
		"finished-runs": () => showFinishedRuns(),
		snapshot: () => emitSnapshot(),
		background: () => {
			if (binding.here().holds) void hostTick(true).then(() => refreshBadge()).catch((err: any) => log.info(`host: ${errorText(err)}`));
			else refreshBadge();
		},
		clock: (now, facts) => upgradeHeld(dir) ? undefined : runClockTick({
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
				executor.produced(row);
				const line = waitingLine(row.source, row.id, loopLabel(job));
				if (line && lastCtx?.hasUI && !lastCtx.isIdle()) lastCtx.ui.notify(line, "info");
				refreshBadge();
			},
			retired: (job) => cronControlAudit("remove", "clock", job as LoopJob, undefined),
			budgetHeld: () => diagnostic(budgetHeldLine(budgetState(stores.jobs, config.dailyBudgetUsd, now))),
			log: (message, level) => diagnostic(message, level),
		}, now),
	};
	const ticker = new Ticker({ names: WINDOW_RIDERS, riders: windowRiders, log: (message) => log.warn(message) });


	let config = loadConfig(dir);
	const windowPromote = async (content: string, trigger: Trigger, forSession?: string): Promise<PromoteTarget> => {
		const here = binding.here();
		const route = promotionTarget(forSession, promotionView(binding.store, trigger.cwd ?? session.cwd));
		if (route.to === "inbox") {
			await promotionToInbox(stores.inbox, stores.rules, content, trigger, { cwd: trigger.cwd ?? session.cwd, sessionId: route.sessionId });
			refreshBadge();
			return "inbox";
		}
		const target = route.sessionId;
		requests.append(ruleResultRow(target, content, { ...trigger, cwd: trigger.cwd ?? session.cwd }, createdBy()));
		if (target !== here.sessionId || !here.holds) {
			void ringHost(dir, `request:${target}`).catch(() => undefined);
			return "queued";
		}
		const result = await drainRequests();
		return result?.removed.includes(trigger.traceId) ? "chat" : "queued";
	};
	const windowInjectAndRun = async (prompt: string, trigger: Trigger): Promise<PromoteTarget> => {
		if (trigger.cwd && !sameProject(trigger.cwd, session.cwd)) {
			await stores.inbox.append({ source: `trigger:${trigger.sourceLabel}`, text: prompt.replace(/^\[Trigger [^\]]+\]\s*/, ""), run_id: trigger.traceId, job_id: trigger.sourceLabel, cwd: trigger.cwd, lane: checkLane(trigger.cwd) });
			refreshBadge();
			return "inbox";
		}
		const { written, result } = await handOver(pushRunRow(prompt, trigger, rowAddress()));
		return handOverTarget(written, result, trigger.traceId);
	};
	const windowEvents = new EventLog(dir, "window", { keep: () => eventsInRows(requests) });
	const triggerLog = (msg: string): void => {
		log.info(`triggers: ${msg}`);
		if (lastCtx?.hasUI) lastCtx.ui.notify(`[triggers] ${msg}`, /failed|disabled|not run/.test(msg) ? "warning" : "info");
	};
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
	const mayAppend = (): boolean => !!lastCtx && !leaving && binding.viewerOf === undefined && !binding.standingAside;
	stores.rules.onAudit = (record) => {
		if (!mayAppend()) return;
		if (record.cwd && !sameProject(record.cwd, session.cwd)) return;
		pi.appendEntry(record.type, record);
	};
	pi.registerFlag("trigger-poll-secs", { type: "string", description: "Ignored: pi-loops checks rules every [triggers] poll_interval_secs in config.toml (pi-loops)" });

	const mcpSources: McpSource[] = [];
	const dedupedCount = (): number => mcpSources.reduce((n, source) => n + source.status.dedupedCount, 0);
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

	function loadMcpConfig(projectTrusted: boolean): void {
		mcpDiagnostics.length = 0;
		const loaded = loadMcpConfigFiles({ dir, cwd: session.cwd, projectTrusted });
		mcpConfigs = loaded.servers;
		mcpDiagnostics.push(...loaded.diagnostics);
		mcpConfigError = mcpDiagnostics.length ? mcpDiagnostics.join("; ") : undefined;
	}

	function resolveMcpToken(ref: string): string | undefined {
		return mcpTokenResolver((r) => readStoredCredential(r))(ref);
	}

	const mcpToolNames = new Map<string, string[]>();
	const mcpToolDefs = new Map<string, ToolDefinition<any, any>[]>();
	function allMcpToolDefs(): ToolDefinition<any, any>[] {
		return [...mcpToolDefs.values()].flat();
	}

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

	let mcpRunningKey = "";
	const mcpConfigKey = (): string => JSON.stringify(mcpConfigs.map((c) => ({ ...c })));

	async function startMcpSources(): Promise<void> {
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
					const delivery = deliveryOf(cfg);
					const admission = windowPushAdmission({ delivery, projectServer: cfg.source === "project", projectTrusted: delivery === "sub_agent" && isExactlyTrusted(getAgentDir(), session.cwd), viewer: binding.viewerOf !== undefined, standingAside: binding.standingAside });
					if (admission.do === "drop") {
						source.status.droppedCount++;
						source.status.lastError = admission.why;
					}
					if (admission.do !== "take" || delivery === "sub_agent") return;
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

	function showTriggerCard(ctx: ExtensionContext, outcome: TriggerOutcome): void {
		if (outcome.ok && outcome.delivery === "sub_agent") return;
		const card = pushCard(outcome);
		if (ctx.mode === "tui") show(ctx, card.title, card.lines);
		else ctx.ui.notify([card.title, ...card.lines].join("\n"), card.level);
	}


	let hookRunner: HookRunner | undefined;

	async function fireHook(data: HookEventData, ctx?: ExtensionContext): Promise<void> {
		if (!hookRunner?.hasHooksFor(data.event)) return;
		if (config.hooksMode === "async") void hookRunner.fire(data, ctx?.signal).catch((err: any) => log.warn(`hooks: ${errorText(err)}`));
		else await hookRunner.fire(data, ctx?.signal);
	}


	const PANEL_KEY = "pi-loops-panel";
	let recentRuns: RunRecord[] = [];
	let panelOn = panelEnabled(readUiPrefs(dir));

	function setPanelEnabled(on: boolean): void {
		panelOn = on;
		writeUiPref(dir, "panel", on);
		refreshPanel();
	}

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

	const engineSinks = (): EngineSinks => ({ jobs: { exists: (id) => stores.jobs.load().some((j) => j.id === id), enabled: (id) => stores.jobs.load().find((j) => j.id === id)?.enabled ?? false, goalActive: () => goalPursued(goal), paused: () => windowRuns.held() }, inbox: stores.inbox, audit: stores.rules, ledger: stores.jobs, counts: (id) => jobCounts(stores.history().get(id), stores.clock.read().jobs[id]?.cleared), self: () => createdBy() });
	const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
	async function drainRequests(opts: DrainOptions = {}) {
		const sessionId = binding.here().sessionId;
		if (!sessionId) return undefined;
		const now = Date.now();
		const result = await windowAnswers.drainWith(now, opts.tick === true, () => drain(sessionId, requests, executor, now, engineSinks(), opts));
		if (result.retryAt !== undefined) armRetry(retryTimers, sessionId, result.retryAt - now + 50, () => void drainRequests().catch((err: any) => log.info(`requests: ${errorText(err)}`)));
		if (result.delivered.length || result.removed.length || result.dead.length) refreshBadge();
		return result;
	}
	const createdBy = (): Row["created_by"] => ({ pid: process.pid, instance, procStart: ownStart, version: PI_LOOPS_VERSION });
	const rowAddress = (): RowAddress => ({ sessionId: binding.here().sessionId ?? session.sessionId ?? "", cwd: session.cwd, createdBy: createdBy() });
	const delivered = (row: Row) => executor.delivered(row);
	const handOverDeps = (): HandOverDeps => ({ store: requests, delivered, produced: (row) => executor.produced(row), drain: drainRequests });
	async function handOver(row: UnclaimedRow): Promise<HandOverOutcome> {
		const out = await engineHandOver(handOverDeps(), row);
		if (out.line && lastCtx?.hasUI) lastCtx.ui.notify(out.line, "info");
		return out;
	}

	const answerLeases = new LeaseStore(dir);
	const answers: Answers = createAnswers({
		inbox: stores.inbox, requests, jobs: stores.jobs, audit: stores.rules,
		sessionFile: conversationFile(answerLeases, new ConversationIndex(path.join(getAgentDir(), "sessions"))),
		entries: (file) => (fs.existsSync(file) ? sessionFileEntries(file) : undefined),
		checkSessionDir: (cwd) => checkSessionDir(stores.jobs, cwd), checkLaneOf: checkLane,
		runEnd: (record, lane) => log.info(`answer ${record.runId.slice(0, 12)}: no run_end in a window for ${lane}`),
		self: createdBy, now: Date.now, log: (line) => log.info(line),
	});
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

	function noteUnseenEntries(file: string | undefined, interruptedHost: boolean): void {
		const ctx = lastCtx;
		if (!ctx || !file || !fs.existsSync(file)) return;
		if (interruptedHost) return sayWarning("[cron] pi-loops was answering a scheduled job in this conversation when you opened it, and stopped; /tree shows what it wrote");
		try {
			if (SessionManager.open(file).getEntries().length <= ctx.sessionManager.getEntries().length) return;
		} catch (err: any) {
			log.info(`could not compare the session with what is on disk: ${errorText(err)}`);
			return;
		}
		binding.standAside();
		log.info(`session ${shortSessionId(binding.here().sessionId ?? "?")} is ahead on disk; standing aside until it is resumed`);
		if (ctx.hasUI) afterHistory(ctx, () => ctx.ui.notify("[cron] this window shows an older copy of this conversation: it changed after this window read it. /resume this session to see it; until then its scheduled messages and rule results wait", "warning"));
	}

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
		const drainOnChange = coalesced(() => drainRequests().catch((err: any) => log.info(`requests: ${errorText(err)}`)));
		requestWatch = fs.watch(requestsDir, (_event, name) => {
			if (name !== `${sessionId}.jsonl`) return;
			drainOnChange();
		});
		requestWatch.on("error", (err) => log.info(`requests watch: ${errorText(err)}`));
	}

	/** fs.watch can miss events, so the tick remains the fallback redraw. */
	const STORE_FILES = new Set([stores.jobs.runsFile, stores.inbox.file, stores.jobs.jobsFile].map((file) => path.basename(file)));
	let storeWatchTimer: ReturnType<typeof setTimeout> | undefined;
	function watchStore(): void {
		if (storeWatch || !lastCtx?.hasUI) return;
		try {
			storeWatch = fs.watch(dir, (_event, name) => {
				if (!name || !STORE_FILES.has(String(name)) || storeWatchTimer) return;
				storeWatchTimer = setTimeout(() => {
					storeWatchTimer = undefined;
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
			log.info(`store watch: ${errorText(err)}`);
		}
	}

	function leaseTick(): void {
		try {
			const outcome = binding.refresh();
			if (outcome) noteBinding(outcome);
			binding.setPushServers(mcpSources.filter((src) => (src.config.injectSummary || src.config.injectAndRun) && src.status.state === "connected").map((src) => src.config.name));
			drainRequests({ tick: true }).catch((err: any) => log.info(`requests: ${errorText(err)}`));
		} catch (err: any) {
			log.info(`lease: ${errorText(err)}`);
		}
	}

	let hostState: HostState | undefined;
	const hostProblemText = (): string | undefined => hostProblemLine(hostState);
	function hostPauseReason(): string | undefined {
		if (liveHostRecord()) return undefined;
		return pauseReasonOf({ live: false, stopped: readUiPrefs(dir).host === "stopped", envOff: hostEnv() === "off", spawns: readSpawnLog(dir), state: hostState, now: Date.now() });
	}
	const notRunningWhy = (): string | undefined => hostPauseReason() ?? hostProblemText();
	const hostHasWork = (): boolean => hasHostWork(automationCounts());
	let hostChannelBroken: string | undefined;
	let shownPause: string | undefined;
	let hostSnapshot: HostSnapshot | undefined;
	async function refreshHostSnapshot(): Promise<HostSnapshot | undefined> {
		const answer = liveHostRecord() ? await askHost(dir, { op: "status" }) : undefined;
		hostSnapshot = answer?.ok ? answer.snapshot : undefined;
		return hostSnapshot;
	}
	function machineRuns(): MachineRun[] {
		return machineRunsOf(hostSnapshot, storeRunning());
	}
	function storeRunning(): MachineRun[] {
		try {
			const jobs = listedNow();
			const marked = jobs.flatMap((j) => { const run = j.status.run; return run ? [{ job: j, run }] : []; }).map(({ job: j, run }) => ({ id: run.runId, source: "Cron", event: j.id, label: j.name ?? j.id, startedAt: run.startedAt, promptPreview: previewRedacted(j.prompt, 80), check: false, inHost: true }));
			const held = heldTurns(jobs, (sessionId) => requests.list(sessionId)).map(({ jobId, run }) => {
				const j = jobs.find((x) => x.id === jobId)!;
				return { id: run.id, source: "Cron", event: j.id, label: j.name ?? j.id, startedAt: run.started_at, promptPreview: previewRedacted(j.prompt, 80), check: false, inHost: true };
			});
			return [...marked, ...held];
		} catch {
			return [];
		}
	}
	const lastPoll = () => hostSnapshot?.lastPolls?.find((p) => sameProject(p.cwd, session.cwd));
	let noticesSeen: { pid: number; seq: number } | undefined;
	function showNotices(snapshot: HostSnapshot, pid: number): void {
		const out = noticesToShow(snapshot.notices ?? [], noticesSeen, pid, session.cwd, sameProject);
		noticesSeen = out.seen;
		for (const n of out.show) diagnostic(n.text);
	}
	let checkShown: string | undefined;
	let checkLooked = false;
	function showCheckCard(snapshot: HostSnapshot): void {
		const poll = snapshot.lastPolls?.find((p) => sameProject(p.cwd, session.cwd));
		const first = !checkLooked;
		checkLooked = true;
		if (!poll || poll.traceId === checkShown) return;
		checkShown = poll.traceId;
		if (first || !lastCtx?.hasUI) return;
		const card = checkFailureCard(poll);
		if (!card) return;
		const { title, lines } = card;
		if (lastCtx.mode === "tui") show(lastCtx, title, lines);
		else lastCtx.ui.notify([title, ...lines].join("\n"), "warning");
	}
	let olderSaid: string | undefined;
	function showOlderWindow(snapshot: HostSnapshot): void {
		if (!snapshot.version || snapshot.version === olderSaid) return;
		const line = olderWindowLine({ background: snapshot.version, mine: PI_LOOPS_VERSION, onDisk: copyVersion(PACKAGE_DIR) });
		if (!line) return;
		olderSaid = snapshot.version;
		if (lastCtx?.hasUI) lastCtx.ui.notify(line, "info");
	}
	let hostProbeFailures = 0;
	let hostTickRunning = false;
	let shownHostPid: number | undefined;

	function automationCounts(): Required<HostWork> {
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

	async function hostTick(fromTick: boolean, asked = false, wait = true): Promise<Awaited<ReturnType<typeof ensureHost>> | undefined> {
		if (hostTickRunning) return undefined;
		hostTickRunning = true;
		try {
			const rec = liveHostRecord();
			if (rec) {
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
					const said = answer && !answer.ok && answer.error ? `answers only with an error (${answer.error})` : "does not answer";
					hostChannelBroken = `pid ${rec.pid} is running (its heartbeat is fresh) but its control socket ${said}; see ${homeRel(path.join(dir, HOST_LOG))}`;
					log.write("warn", `pi-loops (pid ${rec.pid}) does not answer on its socket but is still ticking; leaving it running`);
				}
				if (verdict.evict) {
					log.write("warn", `pi-loops (pid ${rec.pid}) stopped answering for three ticks; replacing it`);
					await evictHost(dir, rec.pid, { alive: () => hostServiceAlive(rec) });
				}
			}
			const out = await ensureHost({ dir, packageDir: PACKAGE_DIR, piPackage: piPackageDir(), startedBy: `the pi window pid ${process.pid}`, automation: automationCounts(), auto: config.hostAuto, stopped: readUiPrefs(dir).host === "stopped", asked, myVersion: PI_LOOPS_VERSION, myPiVersion: PI_VERSION, wait });
			const before = hostProblemText();
			const startError = () => readSpawnLog(dir).lastError ?? out.error ?? `pi-loops did not start; see ${homeRel(path.join(dir, HOST_LOG))}`;
			if (out.action.kind === "spawn" && out.pid && out.up === undefined && !out.error) log.info(`starting pi-loops (pid ${out.pid}); not waiting for it`);
			else if (out.action.kind === "spawn" && out.up) log.info(`started pi-loops (pid ${out.pid})`);
			else if (out.action.kind === "upgrade") log.info("asked pi-loops to make way for this version");
			hostState = nextHostState(hostState, out, startError);
			if (hostChannelBroken && liveHostRecord()) hostState = { kind: "channel-broken", detail: hostChannelBroken };
			const now = hostProblemText();
			if (problemIsNews(before, now, hostState) && lastCtx?.hasUI) lastCtx.ui.notify(`[cron] ${now}`, "warning");
			const pause = hostHasWork() ? hostPauseReason() : undefined;
			if (pause && pause !== shownPause && lastCtx?.hasUI) lastCtx.ui.notify(`[cron] loops paused: ${pause}`, "warning");
			if (pause !== shownPause) {
				shownPause = pause;
				refreshBadge();
			}
			const livePid = liveHostRecord()?.pid;
			if (now !== before || livePid !== shownHostPid) {
				shownHostPid = livePid;
				refreshBadge();
			}
			return out;
		} finally {
			hostTickRunning = false;
		}
	}

	let runsShownAfter = stamp();
	function showFinishedRuns(): void {
		const ctx = lastCtx;
		if (!ctx?.hasUI) return;
		const all = stores.jobs.listRuns(undefined, FRESH_RUNS_READ);
		recentRuns = panelRuns(all, (cwd) => sameProject(cwd, session.cwd), PANEL_RUN_LIMIT);
		const { fresh, cursor } = freshRuns(all, runsShownAfter);
		if (!fresh.length) return;
		runsShownAfter = cursor;
		const jobs = new Map(stores.jobs.load().map((j) => [j.id, j]));
		const label = (r: RunRecord) => jobs.get(r.jobId)?.name ?? r.jobName;
		const here = binding.here().sessionId ?? session.sessionId;
		const placed = placeRunCards(runCardsHere(fresh, { sessionId: here, inProject: (cwd) => sameProject(cwd, session.cwd) }));
		for (const record of placed.cards) showRunCard(ctx, label(record), record);
		if (placed.more) ctx.ui.notify(burstLine(placed), placed.failed ? "warning" : "info");
	}

	function listedNow(): ListedJob[] {
		return listedJobs(stores);
	}
	function refreshBadge(): void {
		try {
			refreshBadgeInner();
		} catch (err: any) {
			storeReadFailed(err);
		}
	}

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
			mcpConfigError: mcpConfigError ? previewRedacted(mcpConfigError, 240) : undefined,
			hooks: { count: hookRunner?.hooks.length ?? 0, events: [...new Set((hookRunner?.hooks ?? []).map((h) => h.event))] },
			tools: lastCtx ? pi.getActiveTools() : [],
			poll: poll ? { at: poll.at, outcome: poll.outcome, sourceLabel: poll.sourceLabel, eventLabel: poll.eventLabel, traceId: poll.traceId, summary: previewRedacted(poll.summary, 200) } : undefined,
			at: stamp(),
		};
	}

	let lastSnapshotFingerprint: string | undefined;
	let lastSnapshotAt = 0;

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
			log.warn(`snapshot failed: ${errorText(err)}`);
		}
	}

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
		if (message === storeErrorShown) return;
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
			failing: failingSummary(listedNow()),
			running: machineRuns().map((r) => r.label),
			queued: here ? requests.list(here).filter((r) => r.kind === "input" && !executor.handedOver.has(r.id)).length : 0,
			mcpDown: mcpSources.filter((s) => s.status.state === "disconnected" || s.status.state === "auth_failed").length,
			paused: paused && hostHasWork() ? paused : undefined,
			unanswering: hostState?.kind === "channel-broken" ? HOST_STATE_BADGE["channel-broken"] : undefined,
		}));
	}

	function showRunCard(ctx: ExtensionContext, name: string | undefined, record: RunRecord): void {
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
		if (ctx.mode === "tui" && mayAppend()) pi.appendEntry<ViewData>(VIEW_ENTRY, { title, lines });
		else if (ctx.hasUI) ctx.ui.notify([title, ...lines].join("\n"), "info");
		else console.log([title, ...lines].join("\n"));
	}

	const homeRel = (p: string) => projectLabel(p, process.env.HOME ?? "");

	function jobLines(jobs: LoopJob[], showCwd = false): string[] {
		const runs = jobs.length ? stores.jobs.allRuns() : [];
		const inbox = jobs.some((j) => j.stateful) ? stores.inbox.list() : [];
		return cronJobLines(jobs, { runs, inbox, clock: stores.clock.read().jobs, requests: (sessionId) => requests.list(sessionId), view: ownerView(), now: Date.now(), home: process.env.HOME ?? "", cwdExists: (cwd) => fs.existsSync(cwd), showCwd });
	}


	const createJob = (input: CreateJobInput, scope?: JobScope) => createLoopJob({ ...toolHost, session: () => session }, input, scope);

	function cronControlAudit(op: "add" | "enable" | "disable" | "remove", actor: "slash" | "tool" | "sub-agent" | "clock", before?: LoopJob, after?: LoopJob): string {
		const auditEntryId = newId("audit");
		if (actor === "clock" && !mayAppend()) return auditEntryId;
		const fired = after ? stores.clock.read().jobs[after.id]?.fired : undefined;
		pi.appendEntry("cron_control_plane", controlPlaneEntry({ id: auditEntryId, op, actor, before, after, fired, now: Date.now() }));
		return auditEntryId;
	}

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
		"    schedule also accepts @daily | every 30m | in 10m | at 2026-09-08T18:00",
		"    --verify: maker/checker — a second adversarial sub-agent reviews findings before they enter /inbox (--checker-model <provider/id> to use another model)",
		"    --gate '<command>': a loop runs that command first, at most once a minute, and calls no model while it prints what the last run saw (/cron set <ref> --gate '<command>'|- changes it)",
		"    more flags: --name <n> --cwd <dir> --model <provider/id> --thinking <lvl> --tools a,b --timeout 20m --catchup|--no-catchup (default: loops catch up a missed tick, plain jobs do not)",
		"/cron enable|disable|remove <n|id|name>      /cron run <n|id|name>   fire now",
		"/cron set <n|id|name> [--model <p/id>|-] [--thinking <lvl>|-] [--timeout <dur>|-] [--name <n>|-] [--tools a,b|-]   change what a job runs with (- = clear it: a loop then uses pi's default, a plain job its conversation's; --tools - uncaps a plain job's turns)",
		'    also [--prompt "<text>"] [--schedule "<expr>"]: reword a loop or move it to another hour in place — the job keeps its id, and a stateful loop keeps its notes',
		"/cron queue [cancel <n|id>|clear]   what waits to run in this conversation while the agent is busy (a plain job's prompt, a claim, a rule's result), numbered; cancel one by its number or id, or clear them all",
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

	const schedulerCommand = "sched" + "uler";
	const cronCompletions = (prefix: string) => {
		const subs = ["add", "list", "all", "enable", "disable", "remove", "set", "queue", "cost", "gc", "run", "state", "runs", "trace", schedulerCommand, "panel", "snapshot", "help"];
		const items = subs.filter((s) => s.startsWith(prefix)).map((s) => ({ value: s, label: s }));
		return items.length ? items : null;
	};
	const cronHandler = async (args: string, ctx: ExtensionCommandContext) => {
			lastCtx = ctx;
			const { sub, rest } = splitCommand(args);
			const jobs = () => stores.jobs.load();
			const pick = (ref: string): LoopJob | undefined => {
				const job = resolveCronRef(jobs(), ref, session.cwd, "any");
				if (!job) ctx.ui.notify(ref ? `no cron job with id '${ref}'` : `usage: /cron ${sub} <id>`, "warning");
				return job;
			};
			const CRON_USAGE = "[list|all|add|set|run|queue|enable|disable|remove|state|runs|trace|cost|gc|sched" + "uler|panel|snapshot|help] — /cron help for the arguments";
			try {
				switch (sub) {
					case "":
					case "list":
					case "status":
					case "all": {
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
					}
					case "help":
						show(ctx, "/cron", CRON_HELP);
						return;
					case "queue": {
						const sessionId = binding.here().sessionId;
						if (!sessionId) {
							ctx.ui.notify("no conversation here (--no-session): nothing can be queued for it", "warning");
							return;
						}
						const { sub: action, rest: ref } = splitCommand(rest);
						const rows = requests.list(sessionId);
						const names = new Map(jobs().map((j) => [j.id, j.name ?? j.id] as const));
						if (action === "" || action === "list") {
							show(ctx, `Queued for this conversation (${rows.filter((r) => r.kind === "input").length}):`, [...queueLines(rows, { now: Date.now(), jobName: (id) => names.get(id), inFlight: executor.handedOver }), "/cron queue cancel <n|id>   /cron queue clear"]);
							return;
						}
						if (action !== "cancel" && action !== "clear") {
							ctx.ui.notify("usage: /cron queue [cancel <n|id>|clear]", "warning");
							return;
						}
						const targets = action === "clear" ? rows.filter((r) => r.kind === "input") : [pickQueued(rows, ref)].filter((r): r is Row => r !== undefined);
						if (!targets.length) {
							ctx.ui.notify(action === "clear" ? "nothing is queued for this conversation" : `nothing queued matches '${ref}'; /cron queue lists what is`, "warning");
							return;
						}
						for (const row of targets) requests.append(cancelRow(sessionId, { id: row.id }, "window", createdBy()));
						const result = await drainRequests();
						const gone = targets.filter((row) => result?.removed.includes(row.id)).length;
						ctx.ui.notify(gone === targets.length ? `cancelled ${plural(gone, "queued item")}` : `cancelled ${gone} of ${targets.length}; the rest are handed to pi already (Esc stops the turn) or are for the window that has this conversation to cancel`, "info");
						refreshBadge();
						return;
					}
					case "panel": {
						const on = rest.trim() === "on" ? true : rest.trim() === "off" ? false : !panelOn;
						setPanelEnabled(on);
						ctx.ui.notify(`panel ${on ? "on" : "off"} (Rules / Loops / Runs / MCP above the editor)`, "info");
						return;
					}
					case "snapshot": {
						if (!mayAppend()) {
							ctx.ui.notify(binding.standingAside ? "this window shows an older copy of this conversation and writes nothing into it; /resume this session first" : `this conversation is also ${openWhere(binding.holderKindOf(binding.here().sessionId ?? ""))}, which writes its snapshot; this window writes nothing into it`, "info");
							return;
						}
						emitSnapshot(true);
						ctx.ui.notify("wrote a pi_loops_snapshot entry to the session", "info");
						return;
					}
					case "add": {
						const parsed = parseAddArgs(rest);
						const job = await createJob(jobInputOf(parsed));
						const next = computeNext({ schedule: job.schedule, createdAt: Date.parse(job.createdAt) }, Date.now());
						cronControlAudit("add", "slash", undefined, job);
						const dropped = toolsDropped(parsed.tools, job.tools);
						show(ctx, `added cron job ${job.name ? `"${job.name}"` : job.id}`, [
							...(dropped.length ? [`  dropped from --tools: ${dropped.join(", ")} (this chat does not have it)`] : []),
							`  schedule: ${formatSchedule(job.schedule)}${job.stateful && hostPauseReason() ? ` (paused: ${hostPauseReason()})` : next ? ` (next run ${formatLocal(next)})` : ""}`,
							...(job.stateful
								? [
										`  mode: stateful loop (findings go to /inbox${job.verify ? " after the checker" : ""})`,
										`  runs in the background with ${toolsWords(job)}${job.model ? ` on ${job.model}` : ""}${trustClause(projectTrustState(getAgentDir(), job.cwd), true)}; not this window's -e extensions or flags`,
									]
								: ["  mode: inject-and-run (the result appears in this chat; while this chat is closed it still runs, in the background, and each run is a model turn)"]),
							`  action: ${previewRedacted(job.prompt, 120)}`,
							...(job.gate ? [`  gate: \`${gateShown(job.gate.command)}\` runs first, at most once a minute; no model call while it prints what the last run saw`] : []),
						]);
						refreshBadge();
						return;
					}
					case "run": {
						const job = pick(rest);
						if (!job) return;
						if (job.proposed) {
							ctx.ui.notify(`${job.name ?? job.id} ${proposedWaits(job.name ?? job.id)}`, "warning");
							return;
						}
						let ran: true | string;
						if (job.stateful) {
							if (!liveHostRecord()) await hostTick(false);
							const asker = binding.here().sessionId ?? session.sessionId;
							const answer = await askHost(dir, { op: "run", jobId: job.id, ...(asker ? { requestedBy: { sessionId: asker } } : {}) });
							ran = answer?.ok ? (answer.ran ?? true) : `did not start: pi-loops is not running${notRunningWhy() ? ` (${notRunningWhy()})` : ""}; loops do not run in this window`;
						} else {
							const sessionId = job.sessionId ?? "";
							const now = Date.now();
							const book = stores.book();
							const decision = decideRunNow(book.jobs.find((item) => item.id === job.id), book.clock.jobs[job.id], stores.requests.list(sessionId), { kind: "window", self: createdBy(), view: ownerView(), epoch: binding.heldEpoch(sessionId) }, now);
							let backgroundDown = false;
							if (!("refused" in decision) && decision.epoch === undefined && !liveHostRecord()) {
								await hostTick(false);
								backgroundDown = !liveHostRecord();
							}
							if ("refused" in decision) ran = decision.refused;
							else if (backgroundDown) ran = `did not start: pi-loops is not running${notRunningWhy() ? ` (${notRunningWhy()})` : ""}; its conversation is closed, so it runs in the background`;
							else if (!stores.requests.appendIfAbsent(decision.row)) ran = "is already running";
							else {
								executor.produced(decision.row);
								const line = waitingLine(decision.row.source, decision.row.id, loopLabel(job));
								if (line && lastCtx?.hasUI && !lastCtx.isIdle()) lastCtx.ui.notify(line, "info");
								stores.clock.advance(decision.move, () => binding.heldEpoch(decision.session) === decision.epoch);
								ran = true;
							}
						}
						const hold = ran === true ? holdSaid(dir) : undefined;
						if (hold) holdWatch.shown();
						ctx.ui.notify(ran === true ? (hold ? `${job.name ?? job.id} runs after the pause ends: ${hold}` : `running ${job.name ?? job.id} in the background…`) : `${job.name ?? job.id} ${ran}`, ran === true ? "info" : "warning");
						return;
					}
					case "enable":
					case "disable": {
						const enable = sub === "enable";
						const scope = rest.trim();
						if (scope === "--all" || scope === "--all-projects") {
							const everywhere = scope === "--all-projects";
							const targets = switchTargets(stores.jobs.load(), enable, (j) => everywhere || sameProject(j.cwd, session.cwd));
							for (const j of targets) {
								const after = await switchJob(stores, j.id, enable);
								cronControlAudit(enable ? "enable" : "disable", "slash", j, after ?? j);
							}
							refreshBadge();
							ctx.ui.notify(`${enable ? "enabled" : "disabled"} ${plural(targets.length, "loop")}${everywhere ? " on this machine" : " in this project"}`, "info");
							return;
						}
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
					}
					case "remove": {
						const purge = /(^|\s)--purge(\s|$)/.test(rest);
						const ref = rest.replace(/(^|\s)--purge(\s|$)/, " ").trim();
						const job = resolveCronRef(jobs(), ref, session.cwd, "remove");
						if (!job) {
							ctx.ui.notify(ref ? `no cron job with id '${ref}' in ${homeRel(session.cwd)} (another project's job needs its exact id)` : "usage: /cron remove <id> [--purge]", "warning");
							return;
						}
						const { aborted } = await removeJob(stores, undefined, job.id, { purge });
						cronControlAudit("remove", "slash", job, undefined);
						ctx.ui.notify(removedLine(job, { purge, aborted, statePath: homeRel(stores.jobs.statePath(job.id)), elsewhere: sameProject(job.cwd, session.cwd) ? undefined : homeRel(job.cwd) }), "info");
						return;
					}
					case "host": {
						await backgroundCommand(rest.trim() || "status", ctx);
						return;
					}
					case "cost": {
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
					}
					case "gc": {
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
					}
					case "set": {
						const change = parseSetArgs(rest, { job: true });
						const job = pick(change.ref);
						if (!job) return;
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
						if (applied.slot !== undefined) stores.clock.reset(job.id, applied.slot);
						const woke = applied.clearWake ? stores.clock.clearWake(job.id) : undefined;
						const updated = await stores.jobs.update(job.id, (j) => Object.assign(j, applied.patch));
						if (!updated) return;
						const setRow = scheduleAudit(job, updated, { sourceLabel: "slash" });
						if (setRow) stores.rules.appendAudit({ ...setRow, traceId: newTraceId() });
						for (const line of applied.changed) log.info(`cron ${updated.id}: ${line}`);
						const said = editLines(updated, applied.nextRun, { woke, gate: change.gate !== undefined, ...(applied.patch.cwd === undefined ? {} : { cwd: trustClause(projectTrustState(getAgentDir(), updated.cwd), false) }) });
						show(ctx, said.title, said.lines);
						return;
					}
					case "state": {
						const job = pick(rest);
						if (!job) return;
						if (!job.stateful) {
							ctx.ui.notify(`${job.name ?? job.id} is not stateful; only --stateful jobs keep notes`, "warning");
							return;
						}
						const state = stores.jobs.readState(job.id);
						show(ctx, `loop state of ${job.name ?? job.id} (${homeRel(stores.jobs.statePath(job.id))})`, state ? state.split("\n") : ["(first run — no notes yet)"]);
						return;
					}
					case "runs": {
						const job = rest ? pick(rest) : undefined;
						if (rest && !job) return;
						const listed = cronRunsLines(jobRuns(stores.jobs.allRuns(), job?.id, 15), job);
						show(ctx, listed.title, listed.lines);
						return;
					}
					case "trace": {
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
						if (wantChecker) {
							if (!run.checker) {
								ctx.ui.notify("that run had no checker (job not created with --verify, or the maker reported nothing)", "warning");
								return;
							}
							const checker = run.checker;
							const lines = checkerLines(checker);
							if (checker.sessionFile) lines.push("", ...summarizeSessionFile(checker.sessionFile, { maxLines: 60 }).map((line) => line.text), "", `full transcript: pi --session ${checker.sessionFile}`);
							show(ctx, `checker trace: ${head}`, lines);
							return;
						}
						if (!run.sessionFile) {
							show(ctx, `trace: ${head}`, [run.error ? `! ${run.error}` : "", run.summary ?? "(no transcript kept for this run)"].filter(Boolean));
							return;
						}
						const lines = summarizeSessionFile(run.sessionFile, { maxLines: 60 }).map((l) => l.text);
						lines.push("", `full transcript: pi --session ${run.sessionFile}`);
						show(ctx, `trace: ${head}`, lines);
						return;
					}
					case schedulerCommand: {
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
					}

					default:
						ctx.ui.notify(`unknown /cron command: ${sub}. usage: /cron ${CRON_USAGE}`, "warning");
				}
			} catch (err: any) {
				ctx.ui.notify(`cron: ${errorText(err)}`, "error");
			}
	};

	async function backgroundCommand(action: string, ctx: ExtensionCommandContext): Promise<void> {
		if (action === "stop" || action === "restart") {
			const live = liveHostRecord();
			const said: string[] = [];
			if (!live) writeUiPref(dir, "host", "stopped");
			else if (action === "stop") await stopService(dir, live, (l) => said.push(l));
			else {
				ctx.ui.notify(RESTART_WAIT_LINE, "info");
				if (!(await stopAndWait(dir, live, (l) => said.push(l), { reason: "restart" }))) {
					ctx.ui.notify(`pi-loops has not exited after ${LEAVE_WAIT_MS / 1000} s, and it is marked stopped: /pi-loops start once it has gone (see ${homeRel(path.join(dir, HOST_LOG))})`, "warning");
					refreshBadge();
					return;
				}
			}
			if (action === "stop") {
				ctx.ui.notify(live ? `${said.join("; ")}; loops and checks are paused` : "pi-loops is not running; nothing starts it until /pi-loops start, pi-loops start or pi-loops opening the page", "info");
				refreshBadge();
				return;
			}
		}
		if (action === "start" || action === "restart") {
			writeUiPref(dir, "host", "started");
			const out = await hostTick(false, true);
			const live = liveHostRecord();
			ctx.ui.notify(live ? "pi-loops is running in the background" : `pi-loops is not running: ${out?.error ?? (out?.action.kind === "none" ? out.action.reason : "it did not start")}`, live ? "info" : "warning");
			refreshBadge();
			return;
		}
		if (action !== "status") {
			ctx.ui.notify("usage: /pi-loops start | stop | restart | status", "warning");
			return;
		}
		const live = liveHostRecord();
		const answer = live ? await askHost(dir, { op: "status" }) : undefined;
		const snapshot = answer?.ok ? answer.snapshot : undefined;
		show(ctx, "pi-loops in the background", [
			...(snapshot
				? renderHostSnapshot(snapshot)
				: [live ? `  running: pid ${live.pid}, pi-loops ${live.version}, since ${formatLocal(Date.parse(live.startedAt))} — not answering on its socket` : `  not running${notRunningWhy() ? ` — ${notRunningWhy()}` : " (it starts when there is work to run)"}`]),
			`  log: ${homeRel(path.join(dir, HOST_LOG))}`,
			"  /pi-loops start | stop | restart",
		]);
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

	const projectOf = (cwd: string) => (cwd ? path.basename(cwd) || homeRel(cwd) : "—");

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

	const answerReads: AnswerReads = { rows: (lane) => requests.list(lane), runSummary: (runId) => stores.jobs.allRuns().find((r) => r.runId === runId)?.summary, lease: (lane) => answerLeases.read(lane) };

	const whoOf = (e: InboxEntry, lane: InboxEntry["lane"]): string => answerWho(e, lane, (id) => stores.jobs.load().find((j) => j.id === id)?.name);

	const refusedLine = (target: string, refusal: StepRefusal): string =>
		refusal.refused === "missing" ? `inbox entry ${target} is gone` : refusal.refused === "already" ? `inbox entry ${target} was already ${refusal.status}` : `inbox entry ${target} is already answered`;


	let goal: GoalState | undefined;
	let goalMessages: unknown[] = [];
	let goalEvaluating = false;
	let goalSkippedTurn = false;
	let goalAbort: AbortController | undefined;
	let lastTurnStopReason: string | undefined;

	function persistGoal(ctx: ExtensionContext | undefined, next: GoalState): void {
		goal = next.status === "cleared" ? undefined : next;
		pi.appendEntry(GOAL_ENTRY, next);
		refreshBadge();
		if (ctx?.hasUI) ctx.ui.setStatus(GOAL_STATUS_KEY, next.status === "cleared" ? undefined : `goal: ${next.status}`);
	}

	function dropQueuedContinuations(): void {
		const sessionId = binding.here().sessionId;
		if (!sessionId) return;
		dropContinuations(requests, sessionId, self, executor.view(sessionId).producerAlive);
	}

	async function evaluateGoal(ctx: ExtensionContext): Promise<boolean> {
		const pursued = goal;
		if (!pursued || pursued.status !== "pursuing") return false;
		if (goalEvaluating) {
			goalSkippedTurn = true;
			return false;
		}
		if (lastTurnStopReason === "aborted" || lastTurnStopReason === "error") return false;
		goalEvaluating = true;
		goalSkippedTurn = false;
		const evaluatorStartedAt = Date.now();
		const evaluatedAt = ctx.sessionManager.getLeafId();
		const ctrl = new AbortController();
		goalAbort = ctrl;
		const slot = subagentSlots.occupy();
		try {
			const transcript = redact(transcriptFromMessages(goalTranscript(ctx)));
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
			if (!evaluationApplies(goal, pursued, ctrl.signal.aborted)) return false;
			let outcome: { state: GoalState; action: GoalAction };
			if (!result.ok) outcome = pauseFor(pursued, `goal evaluator failed: ${result.errorMessage ?? "unknown error"}`);
			else {
				try {
					outcome = applyDecision(pursued, parseDecision(result.text));
				} catch (err: any) {
					outcome = pauseFor(pursued, errorText(err));
				}
			}
			const { state: written, held } = heldOutcome(pursued, outcome, branchMovedSince(ctx.sessionManager.getBranch(), evaluatedAt));
			persistGoal(ctx, written);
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
				summary: previewRedacted(outcome.state.lastReason ?? "", 200),
				sessionFile: result.sessionFile,
			});
			stores.jobs.pruneSessions("goal", 20);
			if (outcome.action.kind === "stop") {
				show(ctx, "Goal achieved", [`  condition: ${previewRedacted(outcome.state.condition, 200)}`, `  evidence: ${previewRedacted(outcome.state.lastReason ?? "", 300)}`, `  ${plural(outcome.state.iterations, "continuation")}`]);
			} else if (outcome.action.kind === "pause") {
				notifyOrLog(ctx, `[goal] paused: ${previewRedacted(outcome.action.reason, 200)} — /goal resume to continue`, "warning");
			} else if (held) {
				log.info(`goal: ${outcome.action.kind === "wait" ? "wait" : "continuation"} held, the session moved on while the evaluator ran (${previewRedacted(outcome.state.lastReason ?? "", 160)})`);
				if (outcome.action.kind === "continue") notifyOrLog(ctx, "[goal] not satisfied, but you sent something meanwhile — the continuation is held and re-evaluated when this turn settles", "info");
			} else if (outcome.action.kind === "wait") {
				notifyOrLog(ctx, goalWaitingLine(outcome.action.reason), "warning");
			} else {
				notifyOrLog(ctx, `[goal] not satisfied (${outcome.state.iterations}/${MAX_CONTINUATIONS}): ${previewRedacted(outcome.state.lastReason ?? "", 160)}`, "info");
				const prompt = continuationPrompt(outcome.state.condition, capRedacted(outcome.state.lastReason ?? "", 2000));
				await handOver(goalRow(prompt, outcome.state, rowAddress()));
				return true;
			}
			return false;
		} finally {
			slot.release();
			goalEvaluating = false;
			goalAbort = undefined;
		}
	}

	function notifyOrLog(ctx: ExtensionContext, text: string, level: "info" | "warning"): void {
		log.write(level === "warning" ? "warn" : "info", text);
		if (ctx.hasUI) ctx.ui.notify(text, level);
		else process.stderr.write(`${text}\n`);
	}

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

	pi.registerCommand("goal", {
		description: "Hold this session to a stop condition, evaluated after every turn",
		getArgumentCompletions: (prefix) => {
			const subs = ["pause", "resume", "clear", "help"];
			const items = subs.filter((s) => s.startsWith(prefix)).map((s) => ({ value: s, label: s }));
			return items.length ? items : null;
		},
		handler: async (args, ctx: ExtensionCommandContext) => {
			lastCtx = ctx;
			const command = goalCommand(goal, args);
			if (command.do === "help") return show(ctx, "Goal", GOAL_HELP);
			if (command.do === "show") {
				if (!goal) return show(ctx, "Goal: none", ["  /goal <condition>"]);
				return show(ctx, `Goal: ${goal.status}`, [`  condition: ${previewRedacted(goal.condition, 200)}`, `  ${goal.iterations}/${MAX_CONTINUATIONS} continuations`, ...(goal.lastReason ? [`  evaluator: ${previewRedacted(goal.lastReason, 300)}`] : []), `  updated ${formatLocal(Date.parse(goal.updatedAt))}`]);
			}
			if (command.do === "refuse") return ctx.ui.notify(command.line, "warning");
			goalAbort?.abort();
			goalSkippedTurn = false;
			if (command.drop) dropQueuedContinuations();
			persistGoal(ctx, command.next);
			ctx.ui.notify(command.line, "info");
		},
	});

	pi.registerCommand("inbox", {
		description: "Triage findings from stateful cron jobs — /inbox help",
		getArgumentCompletions: (prefix) => {
			const subs = ["list", "all", "claim", "dismiss", "cancel", "open", "clear", "help", "--all"];
			const items = subs.filter((s) => s.startsWith(prefix)).map((s) => ({ value: s, label: s }));
			return items.length ? items : null;
		},
		handler: async (args, ctx: ExtensionCommandContext) => {
			lastCtx = ctx;
			const { sub, rest } = splitCommand(args);
			const everywhere = /(^|\s)--all(\s|$)/.test(args);
			const ref = rest.replace(/(^|\s)--all(\s|$)/, " ").trim();
			const scoped = (entries: InboxEntry[]) => (everywhere ? entries : inProject(entries, session.cwd, sameProject));
			const where = everywhere ? "this machine" : homeRel(session.cwd);
			try {
				switch (sub) {
					case "":
					case "--all":
					case "list": {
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
						return;
					}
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
					case "open": {
						const { target, reason, machineWide } = parseInboxTarget(sub, rest);
						const all = stores.inbox.listNew();
						const entries = threadOrder(/^\d+$/.test(target) && !machineWide ? inProject(all, session.cwd, sameProject) : all, stores.inbox.list());
						const entry = resolveInboxRef(entries, target, { ordinals: true });
						if (!entry) {
							const n = Number(target);
							ctx.ui.notify(!target ? "usage: /inbox claim <n or inb-id> | /inbox dismiss <n or inb-id> [reason] | /inbox open <n or inb-id>" : Number.isInteger(n) ? `no inbox entry #${n} in ${where} (have ${entries.length}; /inbox --all lists every project)` : `no new inbox entry matching '${target}'`, "warning");
							return;
						}
						if (sub === "open") {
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
							const forkedFile = SessionManager.forkFrom(transcript, ctx.cwd, ctx.sessionManager.getSessionDir()).getSessionFile();
							if (forkedFile) await ctx.switchSession(forkedFile);
							return;
						}
						const from = { by: "terminal" as const, session: rowAddress().sessionId };
						if (sub === "dismiss") {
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
							return;
						}
						const said = await answers.say(entry.id, "yes", from);
						refreshBadge();
						if (said.said !== "Y1" && said.said !== "Y2") {
							ctx.ui.notify(said.said === "nothing" ? refusedLine(target, said.refusal) : `inbox entry ${target}: a yes came to ${said.said}`, "warning");
							return;
						}
						const off = backgroundOff({ stopped: readUiPrefs(dir).host === "stopped", envOff: hostEnv() === "off", auto: config.hostAuto });
						ctx.ui.notify(yesTerminalLine(said, whoOf(said.finding, said.said === "Y1" ? said.lane : said.finding.lane), !!liveHostRecord(), from.session, off), said.said === "Y1" ? "info" : "warning");
						return;
					}
					case "cancel": {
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
						return;
					}
					case "clear": {
						const listed = (e: InboxEntry): boolean => everywhere || belongsToProject(e, session.cwd, sameProject);
						const n = (await answers.clear(listed, { by: "terminal", session: rowAddress().sessionId })).length;
						refreshBadge();
						const left = stores.inbox.listNew().filter((e) => e.ask && listed(e)).length;
						ctx.ui.notify(`dismissed ${n} inbox entr${n === 1 ? "y" : "ies"} in ${where}${clearLeftTail(left)}`, "info");
						return;
					}
					default:
						ctx.ui.notify(`unknown /inbox subcommand: ${sub}; usage: /inbox ${INBOX_USAGE}`, "warning");
				}
			} catch (err: any) {
				ctx.ui.notify(`inbox: ${errorText(err)}`, "error");
			}
		},
	});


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

	pi.registerCommand("triggers", {
		description: "Show trigger sources, rules, running actions, and recent audit — /triggers help",
		getArgumentCompletions: (prefix) => {
			const subs = ["status", "rules", "sources", "hooks", "enable", "disable", "remove", "set", "run", "running", "audit", "abort", "panel", "help"];
			const items = subs.filter((s) => s.startsWith(prefix)).map((s) => ({ value: s, label: s }));
			return items.length ? items : null;
		},
		handler: async (args, ctx) => {
			lastCtx = ctx;
			const { sub, rest } = splitCommand(args);
			const store = stores.rules;
			const pickRule = (ref: string) => {
				const all = store.load();
				const rule = /^\d+$/.test(ref.trim()) ? resolveRuleRef(all.filter((r) => sameProject(r.cwd, session.cwd)), ref, { ordinals: true }) : resolveRuleRef(all, ref);
				if (!rule) ctx.ui.notify(ref ? `no dynamic trigger rule with id '${ref}'` : `usage: /triggers ${sub} <id>${sub === "remove" ? "|--all" : ""}`, "warning");
				return rule;
			};
			try {
				switch (sub) {
					case "status": {
						const [first, ...lines] = triggerStatusLines({
							now: Date.now(),
							rules: store.load(),
							pollIntervalSecs: config.triggerPollIntervalSecs,
							running: !!liveHostRecord(),
							lastCheck: lastPoll(),
							home: process.env.HOME ?? "",
							pushSources: mcpConfigs.length,
							configError: mcpConfigError,
							sources: { total: mcpSources.length + LOCAL_SOURCES, connected: mcpSources.filter((s) => s.status.state === "connected").length + (localSourcesConnected() ? LOCAL_SOURCES : 0), attention: mcpSources.filter((s) => s.status.requiresAttention).length },
							runningCount: machineRuns().length,
							deduplicated: dedupedCount(),
							rulesFile: store.rulesFile,
							auditFile: store.auditFile,
							persistenceError: store.lastPersistenceError,
						});
						show(ctx, first, lines);
						return;
					}
					case "":
					case "rules": {
						const all = store.load();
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
					case "sources":
					case "hooks": {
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
					case "enable":
					case "disable": {
						const enable = sub === "enable";
						const scope = rest.trim();
						if (scope === "--all" || scope === "--all-projects") {
							const everywhere = scope === "--all-projects";
							const targets = switchTargets(store.load(), enable, (r) => everywhere || sameProject(r.cwd, session.cwd));
							for (const r of targets) await store.setEnabled(r.id, enable);
							refreshBadge();
							ctx.ui.notify(`${enable ? "enabled" : "disabled"} ${plural(targets.length, "rule")}${everywhere ? " on this machine" : " in this project"}`, "info");
							return;
						}
						const rule = pickRule(rest);
						if (!rule) return;
						if (enable && rule.proposed) {
							await answerInTerminal(ctx, { kind: "rule", rule });
							return;
						}
						const updated = (await store.setEnabled(rule.id, enable)) ?? rule;
						show(ctx, `${enable ? "enabled" : "disabled"} trigger ${updated.id}`, [
							`  condition: ${previewRedacted(updated.condition, 120)}`,
							`  action: ${previewRedacted(updated.action, 120)}`,
							...(updated.enabled && updated.fireOnce ? ["  fire_once: true (will disable again after the next successful match)"] : []),
						]);
						return;
					}
					case "remove": {
						if (rest.trim() === "--all" || rest.trim() === "--all-projects") {
							const everywhere = rest.trim() === "--all-projects";
							const n = await store.clear(everywhere ? undefined : session.cwd, sameProject);
							ctx.ui.notify(`removed ${plural(n, "dynamic trigger rule")}${everywhere ? " (every project on this machine)" : ` in ${homeRel(session.cwd)}`}`, "info");
							return;
						}
						const rule = pickRule(rest);
						if (!rule) return;
						await store.remove(rule.id);
						show(ctx, `removed trigger ${rule.id}`, [`  condition: ${previewRedacted(rule.condition, 120)}`, `  action: ${previewRedacted(rule.action, 120)}`]);
						return;
					}
					case "set": {
						const change = parseSetArgs(rest);
						if (change.name !== undefined) {
							ctx.ui.notify("rules have no name; /triggers set takes --model, --thinking, --timeout and --cwd", "warning");
							return;
						}
						const rule = pickRule(change.ref);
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
						const updated = await store.update(rule.id, (r) => {
							if (cwd !== undefined) {
								r.cwd = cwd;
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
					case "run": {
						const rule = pickRule(rest);
						if (!rule) return;
						if (!schedulerStarted) {
							ctx.ui.notify("the trigger runtime is not running in this session", "warning");
							return;
						}
						if (!rule.enabled) {
							ctx.ui.notify(`trigger ${rule.id} is disabled — /triggers enable ${rule.id} first`, "warning");
							return;
						}
						if (!sameProject(rule.cwd, session.cwd)) {
							ctx.ui.notify(`trigger ${rule.id} belongs to ${rule.cwd} — run it from a pi open in that project`, "warning");
							return;
						}
						const row = checkRow(rule.cwd, [rule.id], createdBy(), Date.now());
						requests.appendIfAbsent(row);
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
					case "running": {
						await refreshHostSnapshot();
						const now = Date.now();
						const running = machineRuns().map((r) => ({ traceId: r.id, sourceLabel: r.inHost ? `${r.source} (in the background)` : r.source, eventLabel: r.event, startedAt: r.startedAt, promptPreview: r.promptPreview, sessionFile: r.sessionFile }));
						const { title, lines } = runningLines(running, { now, slotLimit: subagentSlots.limit });
						show(ctx, title, lines);
						return;
					}
					case "audit": {
						const args = auditArgs(rest);
						if ("usage" in args) {
							ctx.ui.notify(args.usage, "warning");
							return;
						}
						const rows = store.listAudit(args.limit, args.all ? undefined : (r) => !r.cwd || sameProject(r.cwd, session.cwd));
						const { title, lines } = auditLines(rows);
						show(ctx, title, lines);
						return;
					}
					case "abort": {
						const askHostAbort = async (id: string, isRun: boolean): Promise<boolean> => {
							const answer = await askHost(dir, isRun ? { op: "abort", runId: id } : { op: "abort", traceId: id });
							return !!answer?.ok && !!answer.aborted;
						};
						if (rest.trim() === "--all") {
							let runs = 0;
							let checks = 0;
							const host = await refreshHostSnapshot();
							for (const r of host?.runs ?? []) if (await askHostAbort(r.runId, true)) runs++;
							for (const c of host?.checks ?? []) if (await askHostAbort(c.traceId, false)) checks++;
							ctx.ui.notify(`requested abort for ${plural(runs, "run")} and ${plural(checks, "check")}`, "info");
							return;
						}
						const target = rest.trim();
						if (target) {
							const held = heldTurnFor(binding.store.list(), target);
							if (held?.kind === "ambiguous") {
								ctx.ui.notify(`${target} is a prefix of ${held.matches.length} running turns; give more of the id: ${held.matches.join(", ")}`, "warning");
								return;
							}
							if (held) {
								requests.append(stopRow(held.sessionId, { id: held.runId }, "window", createdBy()));
								void ringHost(dir, `request:${held.sessionId}`).catch(() => undefined);
								ctx.ui.notify(`requested stop for ${held.runId} (session ${shortSessionId(held.sessionId)})`, "info");
								return;
							}
							const host = await refreshHostSnapshot();
							const hostRun = host?.runs.find((r) => r.runId === target || r.runId.startsWith(target));
							const hostCheck = host?.checks.find((c) => c.traceId === target || c.traceId.startsWith(target));
							if (hostRun || hostCheck) {
								const ok = await askHostAbort(hostRun?.runId ?? hostCheck!.traceId, !!hostRun);
								ctx.ui.notify(ok ? `requested abort for ${hostRun?.runId ?? hostCheck!.traceId} in the background` : `pi-loops did not abort ${target}: it may have just finished`, ok ? "info" : "warning");
								return;
							}
						}
						ctx.ui.notify(target ? `nothing running with id '${target}'` : "usage: /triggers abort <run|trace id>|--all", "warning");
						return;
					}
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
		},
	});



	const ARCHIVE_WARNING = `warning: ${ARCHIVE_EXT} archives include transcript and tool history. They do not include separate auth stores, provider credentials, OAuth tokens, MCP config, or the inbox.`;

	pi.registerCommand("pi-loops", {
		description: "About this extension; start | stop | restart | status the part that runs loops while no pi is open; resume ends the pause after an upgrade; web opens this conversation in the browser page; install-launcher puts the `pi-loops` command on your PATH, uninstall-launcher removes it",
		handler: async (args, ctx) => {
			lastCtx = ctx;
			const sub = args.trim().split(/\s+/)[0] ?? "";
			if (sub === "resume") {
				const result = resumeUpgrade(dir);
				if (result.resumed) holdWatch.told();
				notifyOrLog(ctx, `[pi-loops] ${result.resumed ? (result.held ? "resumed: loops, plain jobs and rules run again" : "pi-loops is not paused") : olderRunningLine(result.olderPids)}`, result.resumed ? "info" : "warning");
				return;
			}
			if (sub === "start" || sub === "stop" || sub === "restart" || sub === "status") {
				await backgroundCommand(sub, ctx);
				return;
			}
			if (sub === "ring") {
				const [, id, fingerprint] = args.trim().split(/\s+/);
				try {
					const outcome = binding.refresh();
					if (outcome) noteBinding(outcome);
				} catch (err: any) {
					log.info(`lease: ${errorText(err)}`);
				}
				const sessionId = binding.here().sessionId;
				if (id && fingerprint && sessionId && !ringProduced(requests.list(sessionId), id, fingerprint, (row) => executor.produced(row))) log.info(`ring: no queued request ${id.slice(0, 8)} with that fingerprint; it runs capped`);
				await drainRequests({ tick: true });
				return;
			}
			if (sub === "web") {
				const lines: string[] = [];
				const host = { ...pageLaunchHost(dir), packageDir: PACKAGE_DIR, piPackage: piPackageDir(), startedBy: `the pi window pid ${process.pid}`, myPiVersion: PI_VERSION };
				const req = webPageRequest({ cwd: session.cwd, sessionId: binding.here().sessionId ?? session.sessionId, sessionFile: ctx.sessionManager.getSessionFile() });
				const onLink = async (link: string) => {
					if (await copyText(link)) lines.push("  copied to the clipboard");
					else await copyToClipboard(link).catch((err: any) => log.info(`/pi-loops web: copy: ${errorText(err)}`));
					ctx.ui.notify(lines.join("\n"), "info");
				};
				const opened = await openPage(dir, req, { key: true, browser: isRemoteTty() ? "remote" : "yes", host }, (l) => lines.push(l), undefined, onLink);
				ctx.ui.notify(lines.join("\n"), opened.code === 0 ? "info" : "warning");
				refreshBadge();
				return;
			}
			if (sub === "install-launcher" || sub === "uninstall-launcher") {
				try {
					slashDir(tokenize(splitCommand(args).rest).map((t) => t.value));
				} catch (err: any) {
					if (!(err instanceof UsageError)) throw err;
					ctx.ui.notify(`${err.message}. usage: /pi-loops ${sub} [--dir <dir>]`, "warning");
					return;
				}
			}
			if (sub === "install-launcher") {
				const lines: string[] = [];
				const words = tokenize(splitCommand(args).rest).map((t) => t.value);
				const code = await installLauncherWithConfirm(words, (title, body) => ctx.ui.confirm(title, body), (l) => lines.push(l));
				if (code === undefined) {
					ctx.ui.notify("not installed", "info");
					return;
				}
				show(ctx, code === 0 ? "installed the pi-loops launcher" : "could not install the launcher", lines.map((l) => `  ${l.trim()}`));
				return;
			}
			if (sub === "uninstall-launcher") {
				const lines: string[] = [];
				const code = uninstallLauncher(slashDir(tokenize(splitCommand(args).rest).map((t) => t.value)), (l) => lines.push(l));
				show(ctx, code === 0 ? "the pi-loops launcher is gone" : "left the launcher alone", lines.map((l) => `  ${l.trim()}`));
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
		},
	});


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

	async function preflightLines(recipe: Recipe, project: string, level: AutonomyLevel): Promise<string[]> {
		let tracker: string | undefined;
		try {
			tracker = fs.readFileSync(path.join(project, TRACKER_FILE), "utf8");
		} catch {
			tracker = undefined;
		}
		return renderPreflight(await runPreflight(preflightChecks(recipe.manifest, level, tracker), project));
	}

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


	function trackerSetupPrompt(recipe: Recipe, project: string): string {
		const text = fs.readFileSync(path.join(packagedRecipesDir(), "_tracker-setup.md"), "utf8");
		return text.replace(/\{recipe\}/g, () => recipe.manifest.name).replace(/\{project\}/g, () => project).replace(/\{templates\}/g, () => path.join(packagedRecipesDir(), "_tracker"));
	}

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
		if (m.needsTracker && !fs.existsSync(path.join(project, TRACKER_FILE))) {
			if (resumed) {
				ctx.ui.notify(`${m.name} still has no ${TRACKER_FILE} to read; /recipe add ${ref} when it exists`, "warning");
				return;
			}
			pendingRecipeAdd = { words, project };
			const { written } = await handOver(recipeRow(trackerSetupPrompt(recipe, project), m.name, "tracker", rowAddress()));
			ctx.ui.notify(written ? `${m.name} reads ${TRACKER_FILE}, and this project has none yet — the agent will write it with you now, and the install continues here as soon as it exists` : `${m.name} reads ${TRACKER_FILE}, and this project has none yet — the agent is already queued to write it with you; the install continues here as soon as it exists`, "info");
			return;
		}
		const chosen = chooseLevel(m, levelFlag);
		let level: AutonomyLevel | undefined = chosen === "ask" ? undefined : chosen;
		if (chosen === "ask") {
			const choice = await ctx.ui.select(`Autonomy level for ${m.name} (the lowest is the default)`, m.levels.map((l) => `${l} — ${LEVEL_TEXT[l]}`));
			level = choice?.split(" ")[0] as AutonomyLevel | undefined;
		}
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
		let overwrite = false;
		if (plan.changed.length) {
			overwrite = await ctx.ui.confirm(`Overwrite ${plural(plan.changed.length, "edited file")}?`, [...plan.changed.map((f) => `  ${f}`), "", "These differ from what would be written. Yes replaces them with the packaged version; No keeps your copies (the record is still written, and /recipe update merges later)."].join("\n"));
		}
		const setupText = m.setup ? fs.readFileSync(path.join(recipe.dir, m.setup), "utf8") : undefined;
		if (setupText !== undefined && setupText.length > MAX_SETUP_SHOWN) {
			show(ctx, `not installed: ${m.setup} is ${setupText.length} characters, more than a confirmation can show`, [`  read ${path.join(recipe.dir, m.setup ?? "")} yourself, run it by hand in ${homeRel(project)}, then install a copy of the recipe without \`setup\` in its recipe.toml`]);
			return;
		}
		const fromPath = !isRecipeName(resolved.source);
		if (setupText !== undefined) show(ctx, `setup script ${m.setup} of recipe ${m.name} — runs once in ${homeRel(project)} with this session's environment, if you say yes below`, setupText.split("\n").map((l) => `  ${l}`));
		const body = [
			...(fromPath ? [`NOT shipped with pi-loops: ${homeRel(recipe.dir)}. Its playbooks will be followed by unattended runs, with this session's tools and credentials — read them before saying yes:`, ...plan.files.map((f) => `  ${path.join(recipe.dir, f)}`), ""] : []),
			`Files → ${homeRel(plan.targetDir)}/ (listed in .git/info/exclude, so nothing enters the repository):`,
			...plan.files.map((f) => `  ${f}${plan.changed.includes(f) ? (overwrite ? "  (overwritten)" : "  (kept as edited)") : ""}`),
			...(setupText !== undefined ? ["", `Setup script ${m.setup} (${setupText.split("\n").length} lines, printed above and at ${path.join(recipe.dir, m.setup ?? "")}) runs once with this session's environment.`] : []),
			...(neverLines(recipe).length ? ["", "What the playbooks forbid a run to do, at every level:", ...neverLines(recipe)] : []),
			"",
			"Jobs:",
			...plan.addLines.map((l) => `  /cron add ${l}`),
			...(m.budgetHintUsd ? ["", `Budget hint: about $${m.budgetHintUsd}/day — cap it with [limits] daily_budget_usd in config.toml`] : []),
			...(preflight.length ? ["", "Before the first run (checked now; nothing here blocks the install):", ...preflight] : []),
		];
		const ok = await ctx.ui.confirm(`Install recipe ${m.name} at level "${level}"?`, body.join("\n"));
		if (!ok) {
			ctx.ui.notify("not installed", "info");
			return;
		}
		const lines: string[] = [];
		const record = installFiles(recipe, project, level, { overwrite, source: resolved.source });
		lines.push(`  ${plural(record.files.length, "file")} → ${homeRel(plan.targetDir)}/`);
		const excluded = ensureExcluded(project, path.join(INSTALL_ROOT, m.name));
		const trackerExcluded = m.needsTracker ? ensureExcluded(project, TRACKER_FILE, "file") : undefined;
		lines.push(excluded === "no-git" ? "  not a git repository: nothing to exclude" : `  .git/info/exclude: ${excluded === "added" ? "added" : "already listed"}${trackerExcluded ? `, ${TRACKER_FILE} ${trackerExcluded === "added" ? "added" : "already listed"}` : ""}`);
		if (m.setup) {
			const r = await runShellScript(path.join(plan.targetDir, m.setup), project);
			const out = capRedacted(r.output, 2000).split("\n").map((l) => `    ${l}`);
			if (r.code !== 0) {
				show(ctx, `setup script ${m.setup} failed (exit ${r.code}); no jobs were created`, [...lines, `  ${m.setup}:`, ...out, "", `  the files are in place — fix what it needs and run /recipe add ${ref} again`]);
				return;
			}
			lines.push(`  ${m.setup}: ok`, ...out);
		}
		const owner = installScope(ctx.sessionManager.getSessionFile());
		if (owner.projectOwned) lines.push("  the loops belong to this project, because this conversation is not saved yet");
		for (const line of plan.addLines) {
			const parsed = parseAddArgs(line);
			const job = await createJob({ ...jobInputOf(parsed), recipe: m.name }, owner);
			cronControlAudit("add", "slash", undefined, job);
			const next = computeNext({ schedule: job.schedule, createdAt: Date.parse(job.createdAt) }, Date.now());
			lines.push(`  job ${job.name}: ${formatSchedule(job.schedule)}${next ? ` (next run ${formatLocal(next)})` : ""}${job.stateful ? "" : " · runs in this chat, and in the background while it is closed (each run a model turn)"}`);
			const dropped = toolsDropped(parsed.tools, job.tools);
			if (dropped.length) lines.push(`    dropped from its tools: ${dropped.join(", ")} (this chat does not have it)`);
		}
		lines.push("", `  loops run in the background with this chat's built-in tools (${(session.builtinTools ?? []).join(", ") || "none"}), not this window's -e extensions or flags${trustClause(projectTrustState(getAgentDir(), session.cwd), false)}`);
		lines.push("", `  edit the playbooks in ${path.join(INSTALL_ROOT, m.name)}/ — a run reads them fresh every time; /cron run <job> tries one now`);
		show(ctx, `installed recipe ${m.name} (${level})`, lines);
		refreshBadge();
		return;
	
	}

	pi.registerCommand("recipe", {
		description: "Install a packaged way of running this project on loops — /recipe help",
		getArgumentCompletions: (prefix) => {
			const subs = ["list", "show", "add", "update", "remove", "help"];
			const items = subs.filter((s) => s.startsWith(prefix)).map((s) => ({ value: s, label: s }));
			return items.length ? items : null;
		},
		handler: async (args, ctx: ExtensionCommandContext) => {
			lastCtx = ctx;
			const { sub, rest } = splitCommand(args);
			const words = tokenize(rest).map((t) => t.value);
			const project = session.cwd;
			try {
				switch (sub) {
					case "":
					case "list": {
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
						return;
					}
					case "show": {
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
						return;
					}
					case "add": {
						pendingRecipeAdd = undefined;
						await recipeAdd(ctx, words);
						return;
					}
					case "update": {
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
						const conflicts = result.conflicts.length ? await handOver(recipeRow(mergeConflictPrompt(name, dir, result.conflicts), name, "merge", rowAddress())) : undefined;
						const lines = [
							...(result.updated.length ? [`  updated: ${result.updated.join(", ")}`] : []),
							...(result.unchanged.length ? [`  unchanged: ${result.unchanged.join(", ")}`] : []),
							...(result.noBase.length ? [`  left alone (no .orig to merge against): ${result.noBase.join(", ")}`] : []),
							...(conflicts ? [`  conflicts, not written: ${result.conflicts.map((c) => c.file).join(", ")} — ${conflicts.written ? "handed to the agent to resolve with you" : "the agent is already queued to resolve this recipe's conflicts with you"}`] : []),
						];
						show(ctx, `recipe ${name}: merged pi-loops ${PI_LOOPS_VERSION} playbooks into ${homeRel(dir)}/`, lines);
						return;
					}
					case "remove": {
						pendingRecipeAdd = undefined;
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
						if (purge) {
							if (record) {
								const { kept } = purgeInstall(dir, record, listRecipes().find((r) => r.manifest.name === name)?.manifest.setup);
								if (kept.length > 0) keptNote = `; kept ${plural(kept.length, "edited file")}: ${kept.join(", ")}`;
							} else {
								try {
									fs.rmdirSync(dir);
								} catch {
									/* not empty or not there: nothing of ours to take */
								}
							}
						}
						refreshBadge();
						ctx.ui.notify(
							`removed recipe ${name}: ${plural(jobs.length, "loop")}${purge ? ", its files and notes" : `; files kept in ${homeRel(dir)}/`}${aborted > 0 ? `; aborted ${plural(aborted, "running run")}` : ""}${keptNote}`,
							"info",
						);
						return;
					}
					case "help":
						show(ctx, "/recipe", RECIPE_HELP.map((l) => `  ${l}`));
						return;
					default:
						ctx.ui.notify(`unknown /recipe command: ${sub}. usage: /recipe ${RECIPE_USAGE}`, "warning");
				}
			} catch (e) {
				ctx.ui.notify(`/recipe ${sub}: ${errorText(e)}`, "error");
			}
		},
	});

	pi.registerCommand("session-share", {
		description: "Upload this session's transcript as a private GitHub gist via `gh`, redacted and shown to you first",
		handler: async (args, ctx) => {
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

			const outDir = path.resolve(dir, "shares");
			const outFile = path.join(outDir, `session-${new Date().toISOString().replace(/[:.]/g, "-")}.md`);
			try {
				fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
				fs.chmodSync(outDir, 0o700);
				const st = fs.lstatSync(outDir);
				if (!st.isDirectory() || st.uid !== (process.getuid?.() ?? st.uid)) throw new Error("shares/ is not a directory this user owns");
				fs.writeFileSync(outFile, rendered.markdown, { mode: 0o600, flag: "wx" });
			} catch (err: any) {
				ctx.ui.notify(`share: could not write ${outFile}: ${errorText(err)}`, "error");
				return;
			}
			show(ctx, `Ready to upload ${path.basename(outFile)}`, [...shareSummary(rendered, { public: isPublic }), `  local copy: ${outFile}`]);

			const ok = await ctx.ui.confirm(isPublic ? "Upload this transcript PUBLICLY?" : "Upload this transcript to a gist?", [...shareSummary(rendered, { public: isPublic }), "", `Read it first: ${outFile}`, "", "gh gist create runs as you, with your GitHub account."].join("\n"));
			if (!ok) {
				ctx.ui.notify(`not uploaded — the rendered transcript is at ${outFile}`, "info");
				return;
			}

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
		},
	});

	pi.registerCommand("session-export", {
		description: `Export this session + its cron jobs, trigger rules and loop state to a ${ARCHIVE_EXT} archive`,
		handler: async (args, ctx) => {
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
			ctx.ui.notify(ARCHIVE_WARNING, "warning");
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
		},
	});

	pi.registerCommand("session-import", {
		description: `Import a ${ARCHIVE_EXT} archive: new session file here, cron jobs / trigger rules / loop state restored`,
		handler: async (args, ctx) => {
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
				const gates = mode === "on" ? importedGateLines(imp, { jobs: imp.jobs.filter((j) => j.enabled).map((j) => j.id), rules: imp.rules.filter((r) => r.enabled).map((r) => r.id) }) : [];
				if (gates.length) show(ctx, GATES_HEAD, gates);
				await applyImport(imp, store, stores.rules, stores.clock);
				for (const job of imp.jobs) cronControlAudit("add", "slash", undefined, job);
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
			} catch (err: any) {
				ctx.ui.notify(`session import failed: ${errorText(err)}`, "error");
			}
		},
	});

	pi.registerCommand("new-trigger", {
		description: "Create a dynamic natural-language trigger rule — /new-trigger <request>",
		handler: async (args, ctx) => {
			lastCtx = ctx;
			if (!args.trim()) {
				ctx.ui.notify("usage: /new-trigger <natural-language trigger request>", "warning");
				return;
			}
			const prompt =
				"The user asked pi to create a dynamic trigger. Extract the trigger condition and action from the request, then call new_trigger with structured condition and action fields. Dynamic triggers fire once by default; set fire_once=false only when the user explicitly asks for a repeating trigger. Do not require a fixed syntax. If either the condition or action is missing, ask one concise clarification question instead of calling tools.\n\nUser request:\n" +
				args.trim();
			await handOver(newTriggerRow(prompt, rowAddress()));
		},
	});


	function diagnostic(message: string, level?: "info" | "warning"): void {
		const at = level ?? "warning";
		log.write(at === "warning" ? "warn" : "info", message);
		if (lastCtx?.hasUI) lastCtx.ui.notify(`[cron] ${message}`, at);
		else if (at === "warning") process.stderr.write(`[pi-loops] ${message}\n`);
	}

	const toolHost: ToolHost = {
		stores,
		rules: stores.rules,
		pollSecs: () => config.triggerPollIntervalSecs,
		owner: () => ownerView(),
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
		ensureHost: () => void hostTick(false).catch((err: any) => log.info(`host: ${errorText(err)}`)),
		scheduledTurn: () => unattendedTurn(executor.currentTurn()),
	};
	function toolHostFor(req: Pick<SubagentRequest, "cwd" | "model" | "thinking">): ToolHost {
		const scoped: ToolHost = {
			...toolHost,
			session: () => ({ ...session, cwd: req.cwd, model: req.model ?? session.model, thinking: req.thinking ?? session.thinking }),
			createJob: (input, s) => createLoopJob(scoped, input, s),
		};
		return scoped;
	}
	function confirmTool(ctx: ExtensionContext, req: ControlPlaneRequest, atHop: number): Promise<string | undefined> {
		const turn: ConfirmTurn = unattendedTurn(executor.currentTurn()) ? { kind: "scheduled", seated: windowSeats.of(ctx.sessionManager) !== undefined } : { kind: "person" };
		return confirmControlPlane(ctx, req, atHop, turn);
	}
	const windowSeats = new GuardSeats();
	for (const def of automationTools({ hop, actor: "tool" }, toolHost)) pi.registerTool(def);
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
			controlTarget: (tool, input) => controlTarget(toolHost, tool, input, toolHost.session().cwd),
		}),
	);


	async function keepLauncher(ctx: ExtensionContext): Promise<void> {
		const { entryDir, node, why, agentDir } = launcherSource();
		if (node === undefined) return log.info(`launcher: left as it is: ${why}`);
		const target = launcherTarget(undefined);
		const prefs = readUiPrefs(dir);
		const state = target ? launcherState(entryDir, node, agentDir, target).state : undefined;
		const action = launcherAction({ target, state, hasUI: ctx.hasUI, declined: prefs.launcher === "declined", failedIn: prefs.launcher === "failed" ? prefs.launcherFailedIn : undefined, installedByPi: state === "absent" && installedByPi() });
		if (!target || action === "none") return;
		if (action === "refresh") {
			const done = refreshLauncher(entryDir, node, agentDir, target);
			if (!done) return;
			log.info(`launcher: ${done.message}`);
			if (ctx.hasUI) ctx.ui.notify(`[pi-loops] ${done.message}`, done.ok ? "info" : "warning");
			return;
		}
		const added = addLauncher(entryDir, node, agentDir, target);
		if (added.kind === "none") return;
		if (added.kind === "added") {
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

	function afterHistory(ctx: ExtensionContext, say: () => void): void {
		if (ctx.mode !== "tui") return say();
		// pi hands each event a new context object, so the session is told apart by a count instead.
		const generation = sessionGeneration;
		setTimeout(() => {
			if (generation === sessionGeneration) say();
		}, 1000).unref();
	}
	let sessionGeneration = 0;

	let startLines: string[] | undefined;
	let startShown: (() => void)[] = [];
	let leftLine: string | undefined;
	function sayInfo(line: string): void {
		if (startLines) startLines.push(line);
		else if (lastCtx?.hasUI) lastCtx.ui.notify(line, "info");
	}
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
		if (startHandled) return;
		startHandled = true;
		leaving = false;
		session = sessionSnapshot(ctx);
		startLines = [];
		startShown = [];
		try {
			bindSession(ctx);
			config = loadConfig(dir);
			goal = latestGoal(ctx.sessionManager.getEntries() as any);
			if (goal && ctx.hasUI) ctx.ui.setStatus(GOAL_STATUS_KEY, `goal: ${goal.status}`);
			const flagRaw = pi.getFlag("trigger-poll-secs");
			if (flagRaw !== undefined && flagRaw !== "") config.errors.push(`triggers: --trigger-poll-secs is ignored: pi-loops checks rules every [triggers] poll_interval_secs in config.toml (now ${config.triggerPollIntervalSecs}s)`);
			// Without a UI, hook failures go to stderr instead of vanishing.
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
			await startMcpSources();
			void keepLauncher(ctx).catch((err: any) => log.info(`launcher: ${errorText(err)}`));
			const holdLine = holdLineForNoUi(dir, ctx.hasUI);
			if (holdLine) process.stderr.write(holdLine);
			const hostMode = ctx.mode === "tui" || ctx.mode === "rpc" || hostEnv() === "on";
			if (!hostMode) return;
			watchStore();
			const saysPause = loadOrNone(() => stores.jobs.load()).some((j) => sameProject(j.cwd, session.cwd) && j.enabled && j.stateful) || loadOrNone(() => stores.rules.load()).some((r) => sameProject(r.cwd, session.cwd) && r.enabled);
			shownPause = saysPause && hostHasWork() ? hostPauseReason() : undefined;
			hostTick(false).catch((err: any) => log.info(`host: ${errorText(err)}`));
			runsShownAfter = stamp();
			ticker.start();
			schedulerStarted = true;
			refreshBadge();
			pruneLogs(dir);
			const myJobs = listedNow().filter((j) => sameProject(j.cwd, session.cwd) && j.enabled && runsHere(j, ownerView()));
			const myRules = loadOrNone(() => stores.rules.load()).filter((r) => sameProject(r.cwd, session.cwd) && r.enabled);
			const failing = failingSummary(myJobs);
			log.info(`session start: ${myJobs.length} enabled loop(s), ${myRules.length} enabled rule(s)${failing ? `, ${failing}` : ""} in ${session.cwd}`);
			{
				const hold = ctx.hasUI ? holdSaid(dir) : undefined;
				if (hold) {
					holdWatch.shown();
					afterHistory(ctx, () => ctx.ui.notify(`[pi-loops] ${hold}`, "warning"));
				}
			}
			{
				const line = awayLine(awayHere());
				if (line) sayInfo(line);
			}
			if (ctx.hasUI && readUiPrefs(dir).heldJobsNotice !== "shown") {
				const line = heldJobsNotice(stores.jobs.load());
				if (line) {
					sayInfo(line);
					startShown.push(() => writeUiPref(dir, "heldJobsNotice", "shown"));
				}
			}
			if (ctx.hasUI && readUiPrefs(dir).toolsCapNotice !== "shown") {
				const line = toolsCapNotice(stores.jobs.load(), capWords);
				if (line) {
					sayInfo(line);
					startShown.push(() => writeUiPref(dir, "toolsCapNotice", "shown"));
				}
			}
			if (ctx.hasUI) {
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
		} finally {
			flushStartLines(ctx);
		}
	});

	function markTurn(event: keyof typeof TURN_EVENTS): void {
		try {
			binding.markEvent(event, stamp());
		} catch (err: any) {
			log.info(`lease: ${errorText(err)}`);
		}
	}

	pi.on("agent_start", async (_e, ctx) => {
		bindSession(ctx);
		markTurn("agent_start");
		executor.agentStarted(Date.now());
		await fireHook({ event: "agent_start" }, ctx);
	});
	pi.on("input", async (e, ctx) => {
		if (executor.inputSeen({ source: e.source, text: e.text, streamingBehavior: e.streamingBehavior }, Date.now())) answerGoal(ctx);
	});
	function answerGoal(ctx: ExtensionContext): void {
		const resumed = goal && answeredGoal(goal);
		if (!resumed) return;
		persistGoal(ctx, resumed);
		notifyOrLog(ctx, "[goal] your answer resumed the goal", "info");
	}
	pi.on("turn_start", async (_e, ctx) => fireHook({ event: "turn_start" }, ctx));
	pi.on("turn_end", async (e, ctx) => fireHook({ event: "turn_end", message_kind: messageKind(e.message), message_summary: messageSummary(e.message) }, ctx));
	pi.on("message_start", async (e, ctx) => {
		if (executor.messageStarted(e.message, Date.now())) answerGoal(ctx);
		await fireHook({ event: "message_start", message_kind: messageKind(e.message), message_summary: messageSummary(e.message) }, ctx);
	});
	pi.on("message_update", async (e, ctx) => fireHook({ event: "message_update", message_kind: messageKind(e.message), message_summary: messageSummary(e.message), assistant_event: (e.assistantMessageEvent as any)?.type }, ctx));
	pi.on("message_end", async (e, ctx) => {
		const marked = executor.messageEnded(e.message, Date.now());
		const role = (e.message as { role?: unknown } | undefined)?.role;
		if ((role === "user" || role === "custom") && executor.handedOver.size) setImmediate(() => void drainRequests().catch((err: any) => log.info(`requests: ${errorText(err)}`)));
		await fireHook({ event: "message_end", message_kind: messageKind(e.message), message_summary: messageSummary(e.message) }, ctx);
		return marked;
	});
	pi.on("tool_execution_start", async (e, ctx) => fireHook({ event: "tool_start", tool_call_id: e.toolCallId, tool_name: e.toolName, tool_args: e.args }, ctx));
	pi.on("tool_execution_update", async (e, ctx) => fireHook({ event: "tool_update", tool_call_id: e.toolCallId, tool_name: e.toolName, tool_args: e.args, tool_result_summary: resultSummary(e.partialResult) }, ctx));
	pi.on("tool_execution_end", async (e: any, ctx) => fireHook({ event: "tool_end", tool_call_id: e.toolCallId, tool_name: e.toolName, tool_is_error: !!e.isError, tool_result_summary: resultSummary(e.result) }, ctx));
	pi.on("session_before_compact", async () => {
		executor.compaction(true);
		markTurn("session_before_compact");
	});
	pi.on("session_compact", async (e, ctx) => {
		executor.compaction(false);
		markTurn("session_compact");
		await fireHook({ event: "compaction", compaction_trigger: e.reason === "manual" ? "manual" : "auto", compaction_tokens_before: e.compactionEntry?.tokensBefore, compaction_summary: e.compactionEntry?.summary ? truncateSummary(e.compactionEntry.summary) : undefined }, ctx);
	});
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
			const stopped = goal && abortedTurn(goal);
			if (stopped) {
				persistGoal(ctx, stopped.state);
				notifyOrLog(ctx, `[goal] paused: ${stopped.action.kind === "pause" ? stopped.action.reason : ""}`, "warning");
			}
		}
		await fireHook({ event: "agent_end" }, ctx);
		refreshBadge();
	});
	pi.on("agent_settled", async (event, ctx) => {
		markTurn("agent_settled");
		executor.settled(event.aborted);
		await windowAnswers.settled(event.aborted, Date.now()).catch((err: any) => log.info(`answers: ${errorText(err)}`));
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
		runSettleOffers(ctx)?.catch((err: any) => log.info(`settle offers: ${errorText(err)}`));
	});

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
			say: (id, word) => answers.say(id, word, from),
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

	pi.on("session_shutdown", async (event, ctx) => {
		sessionGeneration++;
		leaving = true;
		let mine = 0;
		let startedOnQuit = false;
		if (event.reason === "quit") {
			try {
				const file = ctx.sessionManager.getSessionFile();
				mine = file && fs.existsSync(file) ? stores.jobs.load().filter((j) => j.enabled && !j.stateful && j.sessionId === session.sessionId).length : 0;
				const work = automationCounts();
				const what = quitWhat(work, mine);
				if (what && ctx.hasUI && ctx.mode === "tui") {
					process.once("exit", () => {
						const live = liveHostRecord();
						const pause = hostPauseReason();
						const lastWindow = !config.hostAuto && readUiPrefs(dir).host !== "started" && ![...openWindowPids(binding.store)].some((pid) => pid !== process.pid);
						const line = quitLine(what, { lastWindow, live: !!live, startedOnQuit, pause });
						process.stderr.write(`[pi-loops] ${line}\n`);
					});
				}
			} catch (err: any) {
				log.info(`quit line: ${errorText(err)}`);
			}
		}
		startHandled = false;
		if (schedulerStarted) {
			schedulerStarted = false;
			await ticker.stop();
		}
		requestWatch?.close();
		requestWatch = undefined;
		storeWatch?.close();
		storeWatch = undefined;
		clearTimeout(storeWatchTimer);
		storeWatchTimer = undefined;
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
		if (event.reason !== "quit") {
			try {
				const left = event.reason !== "reload" ? session.sessionId : undefined;
				const plain = left ? stores.jobs.load().filter((j) => j.enabled && !j.stateful && j.sessionId === left).length : 0;
				leftLine = left ? leftConversationLine(left, plain, config.hostAuto) : undefined;
			} catch (err: any) {
				log.info(`left line: ${errorText(err)}`);
			}
			await hookRunner?.drain(3000);
			return;
		}
		if (mine && config.hostAuto) {
			const out = await hostTick(false, false, false).catch((err: any) => void log.info(`host: ${errorText(err)}`));
			startedOnQuit = out?.action.kind === "spawn" && !!out.pid && !out.error;
		}
		await hookRunner?.drain(3000);
		await mcpPool.stopAll();
		await stopMcpSources();
		if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
		if (ctx.mode === "tui") ctx.ui.setWidget(PANEL_KEY, undefined);
	});
}
