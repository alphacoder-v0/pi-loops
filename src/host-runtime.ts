import * as fs from "node:fs";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import * as path from "node:path";
import type { LoopsConfig } from "./config.ts";
import { HookRunner, runEndEvent, runStartEvent } from "./hooks.ts";
import { type McpNotification, PI_BUILTIN_TOOL_NAMES, mcpTaken } from "./mcp.ts";
import { redact } from "./redact.ts";
import { keepNotice, parseRingNote, type Notice } from "./host-control-channel.ts";
import type { SubagentRequest, SubagentRunner } from "./runner.ts";
import { type LeaseHolder, LeaseStore, liveHolderPid, procStart, sameHolder, hostMayHold } from "./lease.ts";
import { type EngineSinks, laneClaimLive, promotionTarget, promotionView, ruleResultRow, proofOf, sessionFileEntries, landed } from "./engine.ts";
import type { ClaimedRow, Row } from "./requests.ts";
import { type AnswerLanes, createAnswerLanes } from "./answer-lanes.ts";
import { type Answers, conversationFile, createAnswers } from "./answers.ts";
import { ConversationIndex } from "./conversation-rows.ts";
import { type LaneId, checkLane, parseLane } from "./lane.ts";
import { PI_LOOPS_VERSION } from "./version.ts";
import { upgradeHeld } from "./upgrade-hold.ts";
import { type BackgroundExecutor, createBackgroundExecutor } from "./background-executor.ts";
import { PAUSED_WHY, RunList } from "./run-list.ts";
import type { OwnerView, SessionSnapshot } from "./job-owner.ts";
import { stamp } from "./schedule.ts";
import { budgetState, jobCounts, budgetHeldLine, runCount } from "./job-status.ts";
import { createCheckTick } from "./check-tick.ts";
import { SubagentSlots } from "./slots.ts";
import { DEAD_SESSION_MARKER, type LoopJob, type RunRecord } from "./store.ts";
import { newId } from "./id.ts";
import { DEFAULT_TICK_MS, RUNTIME_RIDERS, type Rider, type Riders, type TickFacts } from "./ticker.ts";
import { openStores, type Stores } from "./stores.ts";
import { createLoopLanes, createCheckLanes, abortRemovedJobs, type CheckLanes, type LoopLanes } from "./background-executor.ts";
import { gateSources, runClockTick, type TickScope, slotDue } from "./clock.ts";
import { type GatePolicy, lookCommand } from "./gate.ts";
import { FAILING_AFTER, failurePauseEnds } from "./backoff.ts";
import { type ToolHost, automationTools, controlTarget, createLoopJob } from "./tools.ts";
import type { GuardSeats } from "./guard.ts";
import { checkCap, checkSessionDir, promotionToInbox } from "./check-run.ts";
import { withinProject } from "./paths.ts";
import { auditCronFinish, auditCronStart, controlPlanePreflight } from "./triggers.ts";
import { shortSessionId } from "./session-head.ts";
import { EventLog, type RawEvent } from "./events.ts";
import { type DeriveDeps, type InjectDeps, PUSH_WINDOW_MS, type PushDelivery, derivePush, eventsInRows, injectPush, pushTrigger, rawPush } from "./push.ts";
import { errorText } from "./error-text.ts";

export interface HostRuntimeDeps {
	dir: string;
	stores?: Stores;
	config: () => LoopsConfig;
	session: () => SessionSnapshot;
	runner: SubagentRunner;
	mcpTools: () => ToolDefinition<any, any>[];
	projectMcpTools?: (cwd: string, taken: Set<string>, trusted?: boolean) => Promise<ToolDefinition<any, any>[]>;
	isProjectTrusted?: (cwd: string) => boolean;
	ownerTrusts?: (cwd: string) => boolean;
	log: (message: string) => void;
	sessionExists?: (sessionId: string) => boolean;
	sessionsRoot?: string;
	pageHolds?: (sessionId: string) => boolean;
	heldWhy?: () => string | undefined;
	guardSeats?: Pick<GuardSeats, "of">;
}

export interface HostRuntime {
	stores: ReturnType<typeof openStores>;
	runs: RunList;
	loops: LoopLanes;
	answers: Answers;
	answerLanes: AnswerLanes;
	budget(): ReturnType<typeof budgetState>;
	slotCount(): { inUse: number; limit: number };
	drain(ms: number): Promise<void>;
	riders: Riders<(typeof RUNTIME_RIDERS)[number]>;
	receivePush(server: string, delivery: PushDelivery, n: McpNotification, cwd?: string, inject?: boolean): boolean;
	rederivePushes(subAgent: (server: string) => boolean): number;
	customTools: (req: SubagentRequest) => Promise<ToolDefinition<any, any>[]>;
	controlTarget(tool: string, input: unknown, cwd: string | undefined): string | undefined;
	notice(text: string, cwd?: string): void;
	notices(): Notice[];
	ring(sessionId: string): void;
	heldTurn(sessionId: string): { runId: string; label: string } | undefined;
	start(): void;
	stop(): Promise<void>;
}

const RINGS_PER_TICK = 60;

export function createHostRuntime(deps: HostRuntimeDeps): HostRuntime {
	const { dir } = deps;
	const log = (message: string): void => deps.log(redact(message));
	const kept: Notice[] = [];
	let noticeSeq = 0;
	let budgetSaid: string | undefined;
	const failingSaid = new Map<string, string>();
	const sayFailing = (job: Pick<LoopJob, "id" | "name" | "cwd">): void => {
		const history = stores.history().get(job.id);
		const failed = history?.failed;
		if (!failed || history.streak < FAILING_AFTER || failingSaid.get(job.id) === failed.at) return;
		failingSaid.set(job.id, failed.at);
		const message = `${job.name ?? job.id} has failed ${history.streak} times in a row; backing off (last: ${failed.error ?? "unknown"})`;
		log(message);
		notice(message, job.cwd);
	};
	const notice = (text: string, cwd?: string) => {
		noticeSeq = keepNotice(kept, noticeSeq, text, cwd, Date.now());
	};
	const stores = deps.stores ?? openStores(dir, log);
	let persistenceSaid: string | undefined;
	stores.rules.onPersistenceError ??= (message) => {
		if (message === persistenceSaid) return;
		persistenceSaid = message;
		log(message);
	};
	const leases = new LeaseStore(dir);
	const requests = stores.requests;
	const ownStart = procStart(process.pid);
	const createdBy = (): Row["created_by"] => ({ pid: process.pid, instance: "host", procStart: ownStart, version: PI_LOOPS_VERSION });
	const me = (busy?: LeaseHolder["busy"]): LeaseHolder => ({ kind: "host", pid: process.pid, instance: "host", procStart: ownStart, acquiredAt: stamp(), pushServers: [], ...(busy ? { busy } : {}) });
	const fileMtime = (file: string | undefined): number | undefined => {
		if (!file) return undefined;
		try {
			return fs.statSync(file).mtimeMs;
		} catch {
			return undefined;
		}
	};
	const heldWhy = (): string | undefined => (upgradeHeld(dir) ? PAUSED_WHY : deps.heldWhy?.());
	const runs = new RunList(heldWhy);
	let background: BackgroundExecutor;
	const canHold = (sessionId: string | undefined): boolean => hostMayHold(leases, sessionId, deps.pageHolds);
	const ownerView: OwnerView = { holdsOwn: false, hostRuns: (sessionId) => canHold(sessionId) };

	const sinks = (): EngineSinks => ({ jobs: { exists: (id) => stores.jobs.load().some((j) => j.id === id), enabled: (id) => stores.jobs.load().find((j) => j.id === id)?.enabled ?? false, goalActive: () => false, paused: heldWhy }, inbox: stores.inbox, audit: stores.rules, ledger: stores.jobs, counts: (id) => jobCounts(stores.history().get(id), stores.clock.read().jobs[id]?.cleared), self: createdBy });


	const runHooks = new Map<string, HookRunner>();
	const saidHookDiagnostics = new Set<string>();

	function hookRunnerFor(job: LoopJob, runId: string, opts: { projectHooks: boolean } = { projectHooks: true }): HookRunner | undefined {
		const trusted = opts.projectHooks && !!deps.isProjectTrusted?.(job.cwd);
		const runner = new HookRunner({
			loopsDir: dir,
			projectCwd: job.cwd,
			allowProjectHooks: deps.config().allowProjectHooks,
			projectTrust: trusted || (opts.projectHooks ? "pi has not trusted that directory" : "the job is gone"),
			getSession: () => ({ sessionId: runId, cwd: job.cwd, model: job.model ?? deps.session().model, thinking: job.thinking ?? deps.session().thinking }),
			warn: (msg) => log(`hooks: ${msg}`),
			log: (msg) => log(msg),
		});
		runner.load();
		for (const d of runner.diagnostics) {
			const everyProject = d.startsWith("hooks user:");
			const key = everyProject ? d : `${job.cwd}\n${d}`;
			if (saidHookDiagnostics.has(key)) continue;
			saidHookDiagnostics.add(key);
			log(`hooks: ${d}`);
			notice(`hooks: ${d}`, everyProject ? undefined : job.cwd);
		}
		if (!runner.hooks.length) return undefined;
		runHooks.set(runId, runner);
		return runner;
	}

	const slots = new SubagentSlots(() => deps.config().maxConcurrentRuns);

	const toInbox = async (content: string, trigger: { sourceLabel: string; traceId: string; cwd?: string }, forSession?: string) => {
		await promotionToInbox(stores.inbox, stores.rules, content, trigger, { cwd: trigger.cwd ?? "", sessionId: forSession });
		return "inbox" as const;
	};

	background = createBackgroundExecutor({
		dir,
		requests,
		leases,
		jobs: stores.jobs,
		runsOf: (id) => runCount(false, stores.clock.read().jobs[id], undefined),
		runs,
		runner: deps.runner,
		sinks,
		holder: me,
		pageHolds: deps.pageHolds,
		ownerTrusts: deps.ownerTrusts,
		appended: (row, into) => {
			stores.rules.appendAudit({ cwd: row.payload?.cwd ?? "", type: "trigger_promotion", traceId: row.id, state: "appended", details: { session_id: into.sessionId } });
			notice(`a rule's result was added to conversation ${shortSessionId(into.sessionId)}, which is closed: pi --session ${into.sessionFile} shows it`, row.payload?.cwd);
		},
		deliveryFailed: (sessionId) => void quietUntilTick.add(sessionId),
		failing: (job) => sayFailing(job),
		answers: (sessionId) => answerLanes.drain(parseLane(sessionId)!, Date.now()),
		log,
	});
	const loopStarted = (job: LoopJob, row: ClaimedRow): void => {
		auditCronStart(stores.rules, job, row.run.id, row.collapsed_slot ?? row.payload?.slot);
		log(`loop ${job.name ?? job.id}: run ${row.run.id.slice(0, 12)} started`);
		const hooks = hookRunnerFor(job, row.run.id);
		if (hooks) void hooks.fire(runStartEvent(job, row.run.id)).catch((err: any) => log(`hooks: ${errorText(err)}`));
	};
	const loopFinished = (record: RunRecord): void => {
		auditCronFinish(stores.rules, { id: record.jobId, cwd: record.cwd }, record, !!record.aborted);
		log(`loop ${record.jobName ?? record.jobId}: ${record.ok ? "ok" : record.stoppedBy === "person" ? `stopped by you (from ${record.stoppedFrom === "page" ? "the page" : "a terminal"})` : `FAILED (${record.error ?? ""})`} · ${record.findings} finding(s)${record.usage?.cost ? ` · $${record.usage.cost.toFixed(3)}` : ""}`);
		const hooks = runHooks.get(record.runId);
		if (hooks) void hooks.fire(runEndEvent({ id: record.jobId, name: record.jobName, cwd: record.cwd } as LoopJob, record)).then(() => runHooks.delete(record.runId), () => runHooks.delete(record.runId));
		if (!record.ok) {
			const job = stores.book().jobs.find((candidate) => candidate.id === record.jobId);
			if (job && !job.stateful) sayFailing(job);
		}
	};
	const answerRunEnd = (record: RunRecord, lane: LaneId): void => {
		const parsed = parseLane(lane);
		const jobId = parsed?.kind === "loop" ? parsed.id.slice(1) : undefined;
		if (jobId === undefined || record.jobId !== jobId) {
			log(`answer ${record.runId.slice(0, 12)}: run_end not fired, the record names ${record.jobId} and the lane is ${lane}`);
			return;
		}
		if (runHooks.has(record.runId)) return loopFinished(record);
		const job = stores.book().jobs.find((candidate) => candidate.id === jobId);
		const named = record.jobName === undefined && job?.name !== undefined ? { ...record, jobName: job.name } : record;
		hookRunnerFor(job ?? ({ id: jobId, name: record.jobName, cwd: record.cwd } as LoopJob), record.runId, { projectHooks: job !== undefined });
		loopFinished(named);
	};
	const loopLog = (message: string, level?: "info" | "warning", job?: Pick<LoopJob, "cwd">): void => { log(message); if (level !== "info") notice(message, job?.cwd); };
	const events = new EventLog(dir, "background", { keep: () => eventsInRows(stores.requests) });
	const gatePolicy = (): GatePolicy => ({ loopsDir: dir, allowCommands: deps.config().allowCommands });
	const loopGates = gateSources({ look: (command, cwd) => lookCommand(command, { cwd, policy: gatePolicy() }), store: (source, raw) => events.append(source, raw).id, write: (job, last) => stores.clock.noteLook(job, last) });
	const loops: LoopLanes = createLoopLanes({
		stores,
		events,
		runs,
		runner: deps.runner,
		session: deps.session,
		hop: 0,
		holder: () => ({ pid: process.pid, procStart: ownStart }),
		engine: sinks,
		slots,
		budgetCap: () => deps.config().dailyBudgetUsd,
		cwdExists: fs.existsSync,
		sinks: {
			started: loopStarted,
			finished: loopFinished,
			filed: () => undefined,
			retired: (job, reason) => {
				stores.rules.appendAudit({ cwd: job.cwd, type: "cron_control_plane", traceId: newId("audit"), state: "remove", sourceLabel: "clock", eventLabel: job.id, summary: `${job.name ?? job.id}: ${reason}` });
			},
			log: loopLog,
		},
	});
	const checks: CheckLanes = createCheckLanes({
		requests: stores.requests,
		runs,
		slots,
		allRuns: () => stores.jobs.allRuns(),
		events,
		rules: stores.rules,
		budget: () => budgetState(stores.jobs, deps.config().dailyBudgetUsd, Date.now()),
		check: () => ({
			runner: deps.runner,
			rules: stores.rules,
			jobs: stores.jobs,
			inbox: stores.inbox,
			clock: stores.clock,
			promote: (content, trigger, forSession) => promote(content, trigger, forSession),
			session: deps.session(),
			hop: 0,
			runTimeoutMs: deps.config().triggerRunTimeoutMs,
			log: (message) => log(message),
			now: Date.now,
		}),
		engine: sinks,
		holder: () => ({ pid: process.pid, procStart: ownStart }),
		log: (message) => log(message),
	});
	const checkTick = createCheckTick({
		rules: stores.rules,
		requests: stores.requests,
		clock: stores.clock,
		events,
		gatePolicy,
		pollIntervalSecs: () => deps.config().triggerPollIntervalSecs,
		history: () => stores.history(),
		createdBy: () => createdBy(),
		log: (message) => log(message),
	});
	const pushDeps: DeriveDeps = { requests: stores.requests, events, rules: stores.rules, runs: () => stores.jobs.allRuns(), createdBy: () => createdBy() };
	const derived = (seq: number): void => {
		try { stores.clock.derivePushed(seq); }
		catch (error) { log(`push #${seq} derived, but clock.json could not say so: ${errorText(error)}`); }
	};
	const injectDeps: InjectDeps = {
		events,
		audit: stores.rules,
		budget: () => budgetState(stores.jobs, deps.config().dailyBudgetUsd, Date.now()),
		promote: (content, trigger) => promote(content, trigger),
		injectAndRun: (prompt, trigger) => toInbox(prompt, trigger),
		log: (message) => log(message),
		now: Date.now,
	};
	const checkDir = (cwd: string): string => checkSessionDir(stores.jobs, cwd);
	const answers: Answers = createAnswers({
		inbox: stores.inbox,
		requests,
		jobs: stores.jobs,
		audit: stores.rules,
		sessionFile: conversationFile(leases, new ConversationIndex(deps.sessionsRoot, undefined, () => leases.list().flatMap((l) => (l.sessionFile ? [l.sessionFile] : [])))),
		entries: (file) => (fs.existsSync(file) ? sessionFileEntries(file) : undefined),
		checkSessionDir: checkDir,
		checkLaneOf: checkLane,
		runEnd: answerRunEnd,
		self: createdBy,
		now: Date.now,
		log,
	});
	const transcriptHeld = (id: string): boolean => {
		if (parseLane(id)?.kind !== "conversation") return false;
		if (deps.pageHolds?.(id)) return true;
		const holder = liveHolderPid(leases, id) === undefined ? undefined : leases.read(id)?.holder;
		return !!holder && !sameHolder(holder, me());
	};
	const answerLanes: AnswerLanes = createAnswerLanes({
		answers,
		stores,
		runs,
		runner: deps.runner,
		slots,
		session: deps.session,
		hop: 0,
		holder: () => ({ pid: process.pid, procStart: ownStart }),
		budgetCap: () => deps.config().dailyBudgetUsd,
		cwdExists: fs.existsSync,
		transcriptHeld,
		checkSessionDir: checkDir,
		checkCap: (cwd) => checkCap(cwd, stores.rules.load().filter((r) => r.enabled && !r.proposed && withinProject(r.cwd, cwd)), deps.config().triggerRunTimeoutMs),
		conversations: background.conversations,
		started: loopStarted,
		log: loopLog,
	});
	const promote = async (content: string, trigger: { sourceLabel: string; traceId: string; cwd?: string }, forSession?: string): Promise<"queued" | "chat" | "inbox"> => {
		const route = promotionTarget(forSession, promotionView(leases, trigger.cwd));
		if (route.to === "inbox") return toInbox(content, trigger, route.sessionId);
		requests.append(ruleResultRow(route.sessionId, content, trigger, createdBy()));
		if (!canHold(route.sessionId)) return "queued";
		return (await background.deliverQueued(route.sessionId, trigger.traceId)) ? "chat" : "queued";
	};

	function releaseStrayLeases(now: number): void {
		const running = new Set(runs.all().map((run) => run.runId));
		for (const lease of leases.list()) {
			const busy = lease.holder?.busy;
			if (!lease.holder || !busy || !sameHolder(lease.holder, me()) || running.has(busy.runId) || now - Date.parse(busy.since) < 60_000) continue;
			try {
				leases.release(lease.sessionId, me(), { epoch: lease.epoch, fileMtimeMs: fileMtime(lease.sessionFile) });
				log(`gave back session ${shortSessionId(lease.sessionId)}, held for run ${busy.runId} that is no longer running`);
			} catch (err: any) {
				log(`lease ${shortSessionId(lease.sessionId)}: ${errorText(err)}`);
			}
		}
	}

	async function deliverToClosed(): Promise<void> {
		quietUntilTick.clear();
		rungSinceTick.clear();
		try {
			const swept = requests.sweepImages();
			if (swept.length) log(`removed ${swept.length} image file(s) no request names any more`);
		} catch (err: any) {
			log(`requests: ${errorText(err)}`);
		}
		for (const sessionId of requests.sessions()) {
			try {
				await background.deliverSession(sessionId);
			} catch (err: any) {
				log(`requests for session ${shortSessionId(sessionId)}: ${errorText(err)}`);
			}
		}
	}


	const delivering = new Set<string>();
	const ringAgain = new Set<string>();
	const quietUntilTick = new Set<string>();
	const rungSinceTick = new Map<string, number>();
	function ring(sessionId: string): void {
		if (quietUntilTick.has(sessionId)) return;
		const rung = (rungSinceTick.get(sessionId) ?? 0) + 1;
		rungSinceTick.set(sessionId, rung);
		if (rung > RINGS_PER_TICK) {
			quietUntilTick.add(sessionId);
			log(`doorbell for session ${shortSessionId(sessionId)}: rang ${RINGS_PER_TICK} times since the last tick; left to the tick`);
			return;
		}
		if (delivering.has(sessionId)) {
			ringAgain.add(sessionId);
			return;
		}
		delivering.add(sessionId);
		background
			.deliverSession(sessionId)
			.catch((err: any) => log(`requests for session ${shortSessionId(sessionId)}: ${errorText(err)}`))
			.then(() => {
				delivering.delete(sessionId);
				if (ringAgain.delete(sessionId)) ring(sessionId);
			})
			.catch((err: any) => log(`doorbell: ${errorText(err)}`));
	}

	const checkDraining = new Set<LaneId>();
	function drainCheckLane(lane: LaneId): void {
		if (checkDraining.has(lane)) return;
		checkDraining.add(lane);
		checks.drain(lane, Date.now())
			.catch((error) => log(`check lane ${lane}: ${errorText(error)}`))
			.finally(() => checkDraining.delete(lane))
			.catch((error) => log(`check lane ${lane}: ${errorText(error)}`));
	}
	const watchers: fs.FSWatcher[] = [];
	function watch(): void {
		if (watchers.length) return;
		const stores: Array<{ sub: "requests" | "leases"; ext: string; kind: "request" | "lease" }> = [
			{ sub: "requests", ext: ".jsonl", kind: "request" },
			{ sub: "leases", ext: ".json", kind: "lease" },
		];
		for (const { sub, ext, kind } of stores) {
			const where = path.join(dir, sub);
			try {
				fs.mkdirSync(where, { recursive: true });
				const watcher = fs.watch(where, (_event, name) => {
					const file = String(name ?? "");
					if (!file.endsWith(ext)) return;
					const lane = kind === "request" ? parseLane(file.slice(0, -ext.length)) : undefined;
					if (lane?.kind === "check") return drainCheckLane(lane.id);
					const note = parseRingNote(`${kind}:${file.slice(0, -ext.length)}`);
					if (note) ring(note.sessionId);
				});
				watcher.on("error", (err) => log(`${sub} watch: ${errorText(err)}`));
				watchers.push(watcher);
			} catch (err: any) {
				log(`${sub} watch: ${errorText(err)}`);
			}
		}
	}

	const conversationSeat = (session: object | undefined): boolean => {
		const seat = deps.guardSeats?.of(session);
		return seat !== undefined && parseLane(seat.lane)?.kind === "conversation";
	};

	const toolHostFor = (req: Pick<SubagentRequest, "cwd" | "model" | "thinking" | "builtinTools" | "tools" | "kind" | "parentSessionId">): ToolHost => {
		const held = req.kind === "held";
		const host: ToolHost = {
			stores,
			runs,
			rules: stores.rules,
			pollSecs: () => deps.config().triggerPollIntervalSecs,
			owner: () => ownerView,
			session: () => ({ ...deps.session(), sessionId: req.parentSessionId, cwd: req.cwd, model: req.model ?? deps.session().model, thinking: req.thinking ?? deps.session().thinking, builtinTools: req.builtinTools ?? req.tools?.filter((t) => PI_BUILTIN_TOOL_NAMES.includes(t)) ?? deps.session().builtinTools, trusted: false }),
			createJob: (input, scope) => createLoopJob(host, input, scope),
			cronControlAudit: (op, actor, before, after) => {
				const job = after ?? before;
				const id = newId("audit");
				stores.rules.appendAudit({ cwd: req.cwd, type: "cron_control_plane", traceId: id, state: op, sourceLabel: actor, eventLabel: job?.id, summary: job ? `${job.name ?? job.id}: ${job.prompt}` : undefined, details: { before_enabled: before?.enabled, after_enabled: after?.enabled } });
				log(`cron control plane: ${op} by ${actor} ${job?.id ?? ""}`);
				return id;
			},
			confirmTool: async (ctx, request, atHop) => (held && atHop === 0 && conversationSeat(ctx?.sessionManager) ? undefined : controlPlanePreflight({ hop: held ? 0 : Math.max(1, atHop), hasUI: false, held }, request.label)),
			refreshBadge: () => undefined,
			scheduledTurn: () => held,
		};
		return host;
	};

	const plainRuns = new Set<Promise<void>>();
	const plainProof = (lane: string) => {
		const file = leases.read(lane)?.sessionFile;
		return proofOf(lane, () => (file ? sessionFileEntries(file) : []), () => stores.jobs.allRuns());
	};
	function firePlain(now: number): void {
		const book = stores.book();
		const budget = budgetState(stores.jobs, deps.config().dailyBudgetUsd, now);
		for (const job of book.jobs) {
			if (job.stateful || !job.sessionId || !canHold(job.sessionId) || !job.enabled) continue;
			const manual = background.manualOwed(job, now);
			let due: number | undefined;
			try {
				const proof = plainProof(job.sessionId);
				due = slotDue(job, book.clock.jobs[job.id], stores.requests.list(job.sessionId).filter((row) => !landed(row, proof)), now);
			}
			catch (error) { log(`cron ${job.name ?? job.id}: ${errorText(error)}`); continue; }
			if (due === undefined && !background.owes(job, now)) continue;
			if (due !== undefined && budget.over) continue;
			const pauseEnds = failurePauseEnds(stores.history().get(job.id));
			if (!manual && pauseEnds !== undefined && now < pauseEnds) continue;
			const permit = slots.acquire();
			if (!permit) continue;
			const dueAt = due === undefined ? undefined : stamp(due);
			const task = background.fire(job as LoopJob, dueAt, permit, async () => {
				if (dueAt === undefined) return "fired";
				const heldEpoch = leases.read(job.sessionId!)?.epoch;
				if (heldEpoch === undefined || !leases.holds(job.sessionId!, me(), heldEpoch)) return "lost";
				const scope: TickScope = { kind: "background", self: createdBy(), startedAt: tickerFacts.startedAt, tickMs: tickerFacts.tickMs, catchUp: deps.config().cronCatchUp, budgetOver: false, mine: (candidate) => candidate.id === job.id ? { kind: "plain", epoch: heldEpoch } : undefined };
				const sources = { book: () => stores.book(), history: () => stores.history(), requests: stores.requests, clock: stores.clock, proof: plainProof, cwdExists: fs.existsSync, heldEpoch: (sessionId: string) => leases.holds(sessionId, me(), heldEpoch) ? leases.read(sessionId)?.epoch : undefined };
				await runClockTick(scope, sources, { jobs: { remove: (id) => stores.jobs.remove(id), disable: (id, disabled) => stores.jobs.disable(id, disabled) }, log: (message) => log(message) }, now);
				return stores.book().clock.jobs[job.id]?.slot === dueAt ? "fired" : "lost";
			}, now);
			const tracked = task.finally(() => { permit.release(); plainRuns.delete(tracked); }).catch((error) => log(`cron ${job.name ?? job.id}: ${errorText(error)}`));
			plainRuns.add(tracked);
		}
	}
	let lastDeadSessionScan = 0;
	let tickerFacts: TickFacts = { startedAt: Date.now(), tickMs: DEFAULT_TICK_MS };
	const unlessPaused = (rider: Rider): Rider => (now, facts) => (upgradeHeld(dir) ? undefined : rider(now, facts));
	const riders: Riders<(typeof RUNTIME_RIDERS)[number]> = {
		"stray-leases": (now) => releaseStrayLeases(now),
		"closed-conversations": () => deliverToClosed(),
		"rule-checks": unlessPaused((now) => checkTick.tick(now)),
		"removed-jobs": () => { abortRemovedJobs(runs, (id) => stores.jobs.load().some((job) => job.id === id), log); },
		"dead-sessions": async (now) => {
			if (!deps.sessionExists || now - lastDeadSessionScan < 10 * 60_000) return;
			lastDeadSessionScan = now;
			for (const job of stores.jobs.load()) {
				if (!job.enabled || job.stateful || !job.sessionId || deps.sessionExists(job.sessionId)) continue;
				const why = `disabled: session ${shortSessionId(job.sessionId)} ${DEAD_SESSION_MARKER}`;
				await stores.jobs.disable(job.id, { code: "session-gone", why, at: stamp(now) });
				log(`cron ${job.name ?? job.id}: disabled, its session ${shortSessionId(job.sessionId)} no longer exists`);
			}
		},
		clock: async (now, facts) => {
			tickerFacts = facts;
			if (upgradeHeld(dir)) return;
			const sources = {
				book: () => stores.book(), history: () => stores.history(), requests: stores.requests, clock: stores.clock,
				proof: (lane: string) => {
					const file = lane.startsWith("@") ? undefined : leases.read(lane)?.sessionFile;
					return proofOf(lane, () => file ? sessionFileEntries(file) : [], () => stores.jobs.allRuns());
				},
				cwdExists: fs.existsSync,
				heldEpoch: (sessionId: string) => leases.holds(sessionId, me()) ? leases.read(sessionId)?.epoch : undefined,
				claimLive: (row: ClaimedRow) => laneClaimLive(row, { pid: process.pid, procStart: ownStart }, (runId) => runs.get(runId) !== undefined),
				gate: loopGates,
			};
			const scope: TickScope = { kind: "background", self: createdBy(), startedAt: facts.startedAt, tickMs: facts.tickMs, catchUp: deps.config().cronCatchUp, budgetOver: budgetState(stores.jobs, deps.config().dailyBudgetUsd, now).over, mine: (job) => job.stateful ? { kind: "loop" } : undefined };
			await runClockTick(scope, sources, { jobs: { remove: (id) => stores.jobs.remove(id), disable: (id, disabled) => stores.jobs.disable(id, disabled) }, caughtUp: (job) => log(`loop ${job.name ?? job.id}: catching up a missed tick`), log: (message, level, job) => { log(message); if (level !== "info") notice(message, job?.cwd); } }, now);
			firePlain(now);
		},
		answers: (now) => answerLanes.tick(now),
		"check-lanes": (now) => checks.drainAll(now),
		"loop-lanes": (now) => loops.drainAll(now),
		notices: (now, facts) => {
			const budget = budgetState(stores.jobs, deps.config().dailyBudgetUsd, now);
			const day = stamp(now).slice(0, 10);
			if (budget.over && budgetSaid !== day) {
				budgetSaid = day;
				const message = budgetHeldLine(budget);
				log(message); notice(message);
			}
			for (const job of stores.book().jobs) {
				if (!job.stateful) continue;
				const failed = stores.history().get(job.id)?.failed;
				if (failed && Date.parse(failed.at) > facts.startedAt) sayFailing(job);
			}
		},
	};
	return {
		stores,
		runs,
		loops,
		answers,
		answerLanes,
		budget: () => budgetState(stores.jobs, deps.config().dailyBudgetUsd, Date.now()),
		slotCount: () => ({ inUse: slots.inUseCount, limit: slots.limit }),
		drain: async (ms) => {
			const deadline = Date.now() + ms;
			while (plainRuns.size && Date.now() < deadline) await Promise.race([Promise.allSettled([...plainRuns]), new Promise((resolve) => setTimeout(resolve, 25))]);
			await loops.settle(Math.max(0, deadline - Date.now()));
			await checks.settle(Math.max(0, deadline - Date.now()));
			await answerLanes.settle(Math.max(0, deadline - Date.now()));
		},
		riders,
		receivePush: (server: string, delivery: PushDelivery, n: McpNotification, cwd?: string, inject = true): boolean => {
			let event: RawEvent;
			try { event = events.append(`mcp:${server}`, rawPush(n), { ...(cwd ? { project: cwd } : {}), delivery }); }
			catch (error) {
				log(`push from ${server} not acted on: it could not be stored first (${errorText(error)})`);
				return true;
			}
			const stored = pushTrigger(event);
			if (!stored) return false;
			const trigger = cwd ? { ...stored, cwd } : stored;
			if (delivery === "sub_agent") {
				let lanes: LaneId[];
				try { lanes = derivePush(pushDeps, event, trigger, Date.now()); }
				catch (error) {
					log(`push ${event.id} from ${server} stored, but its rows could not be written (${errorText(error)}); pi-loops events replay ${event.id} writes them`);
					return true;
				}
				derived(event.seq);
				for (const lane of lanes) {
					checks.drain(lane, Date.now()).catch((error) => log(`check lane ${lane}: ${errorText(error)}`));
				}
				return true;
			}
			if (!inject) return true;
			injectPush(injectDeps, event, trigger, delivery)
				.then((outcome) => { if (outcome) log(`trigger ${trigger.traceId.slice(0, 8)} ${delivery} ok`); })
				.catch((error) => log(`trigger ${trigger.traceId.slice(0, 8)}: ${errorText(error)}`));
			return true;
		},
		rederivePushes: (subAgent: (server: string) => boolean): number => {
			let queued = 0;
			const now = Date.now();
			const cursor = stores.clock.pushesDerived();
			const last = events.lastSeq();
			if (cursor === undefined || cursor > last) {
				derived(last);
				return 0;
			}
			for (const event of events.after(cursor, now - PUSH_WINDOW_MS)) {
				if (event.receiver.kind !== "background" || !event.source.startsWith("mcp:")) continue;
				if (event.delivery !== undefined ? event.delivery !== "sub_agent" : event.project !== undefined || !subAgent(event.source.slice("mcp:".length))) continue;
				const trigger = pushTrigger(event);
				if (!trigger) continue;
				queued += derivePush(pushDeps, event, trigger, now, true).length;
				derived(event.seq);
			}
			return queued;
		},
		notice,
		notices: () => [...kept],
		ring,
		heldTurn: (sessionId) => {
			const turn = runs.turnIn(sessionId);
			return turn && { runId: turn.runId, label: turn.label };
		},
		controlTarget: (tool, input, cwd) => controlTarget({ stores, rules: stores.rules }, tool, input, cwd ?? ""),
		customTools: async (req) => {
			const shared = deps.mcpTools();
			const automation = automationTools(req.kind === "held" ? { hop: 0, actor: "tool", parentSessionId: req.parentSessionId, parentCwd: req.parentCwd } : { hop: req.hop, actor: "sub-agent", parentSessionId: req.parentSessionId, parentCwd: req.parentCwd }, toolHostFor(req));
			const taken = mcpTaken([...shared.map((t) => t.name), ...automation.map((t) => t.name)]);
			const project = req.cwd ? ((await deps.projectMcpTools?.(req.cwd, taken, req.trusted)) ?? []) : [];
			return [...shared, ...project, ...automation];
		},
		start: () => { watch(); },
		stop: async () => {
			for (const w of watchers.splice(0)) w.close();
			await answerLanes.stop(5_000);
			await loops.stop(5_000);
			await checks.stop(5_000);
			for (const run of runs.all()) run.ctrl.abort();
			await Promise.race([Promise.allSettled([...plainRuns]), new Promise((resolve) => setTimeout(resolve, 5_000).unref())]);
			for (const run of runs.all()) run.ctrl.abort();
			await Promise.all([...runHooks.values()].map((h) => h.drain(3000)));
		},
	};
}
