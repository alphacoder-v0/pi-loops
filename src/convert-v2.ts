import * as fs from "node:fs";
import * as path from "node:path";
import { loopLane, parseLane } from "./lane.ts";
import { withFileLockSync, writeFileAtomic } from "./lock.ts";
import { answerStep } from "./ask.ts";
import { Inbox, UNDER_INBOX_LOCK } from "./inbox.ts";
import { writerAlive, LeaseStore } from "./lease.ts";
import { RequestStore } from "./requests.ts";
import { RULES_FILE, RULES_LOCK, TriggerStore } from "./triggers.ts";
import { type JobClock, type RunClose, clockStore } from "./clock.ts";
import { stamp, validStamp } from "./schedule.ts";
import { holdUpgrade, upgradeHeld } from "./upgrade-hold.ts";
import { DISABLED_BY_PERSON, fromV2, JOBS_FILE, JOBS_FILE_VERSION, JOBS_LOCK, JobStore, type LoopJob, type RunningMarker, type V2Job } from "./store.ts";
import { errorText } from "./error-text.ts";
import { conversationHas, sessionFileEntries } from "./engine.ts";

export const RETIRED_FILES: readonly string[] = ["next-runs.json", "scheduler.json", "presence", "polls.json", "dedup.json"];

export function toArchiveJob(job: LoopJob, clock: JobClock | undefined): Record<string, unknown> {
	const { disabled, proposed: _proposed, ...definition } = job;
	return {
		...definition,
		runCount: clock?.runs ?? 0,
		skippedOverlap: 0,
		...(clock?.fired ? { lastFiredAt: clock.fired } : {}),
		...(disabled && disabled.why !== DISABLED_BY_PERSON ? { lastError: disabled.why } : {}),
	};
}

export function fromArchiveCarry(raw: unknown): RunClose {
	const job = raw as { runCount?: unknown; lastFiredAt?: unknown };
	const runs = typeof job.runCount === "number" && Number.isInteger(job.runCount) && job.runCount > 0 ? job.runCount : undefined;
	const fired = typeof job.lastFiredAt === "string" && Number.isFinite(Date.parse(job.lastFiredAt)) ? job.lastFiredAt : undefined;
	return { ...(runs === undefined ? {} : { ordinal: runs }), ...(fired === undefined ? {} : { fired }) };
}

export interface Conversion {
	readonly removed: readonly string[];
	readonly jobs: number;
	readonly held: boolean;
	readonly gates: number;
}

export function convertStores(dir: string, log: (line: string) => void = () => {}): Conversion {
	const converted = convertJobs(dir, log);
	const gates = convertRules(dir, log);

	convertClaimRows({ inbox: new Inbox(dir), requests: new RequestStore(dir), audit: new TriggerStore(dir) }, log);
	const removed: string[] = [];
	for (const name of RETIRED_FILES) {
		const file = path.join(dir, name);
		if (name === "presence" && upgradeHeld(dir)) continue;
		try {
			if (!fs.lstatSync(file, { throwIfNoEntry: false })) continue;
			fs.rmSync(file, { recursive: true, force: true });
			removed.push(name);
		} catch (err: any) {
			log(`could not remove ${name}, which an older version left: ${errorText(err)}`);
		}
	}
	return { removed, jobs: converted.jobs, gates, held: converted.held };
}

function retiredFilesThere(dir: string): boolean {
	return RETIRED_FILES.some((name) => {
		try { return !!fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false }); }
		catch { return false; }
	});
}

function convertRules(dir: string, log: (line: string) => void): number {
	const file = path.join(dir, RULES_FILE);
	if (!fs.existsSync(file)) return 0;
	return withFileLockSync(path.join(dir, RULES_LOCK), () => {
		let parsed: { rules?: unknown };
		try { parsed = JSON.parse(fs.readFileSync(file, "utf8")) as typeof parsed; }
		catch { return 0; }
		if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.rules)) return 0;
		let filled = 0;
		for (const rule of parsed.rules as unknown[]) {
			if (!rule || typeof rule !== "object" || Array.isArray(rule)) continue;
			const r = rule as { gate?: unknown; precheck?: unknown };
			const pre = r.precheck as { of?: unknown; raw?: unknown; resolved?: unknown } | undefined;
			if (r.gate !== undefined || !pre || typeof pre !== "object" || Array.isArray(pre)) continue;
			r.gate = { kind: "path", of: pre.of, raw: pre.raw, resolved: pre.resolved };
			filled++;
		}
		if (!filled) return 0;
		writeFileAtomic(file, `${JSON.stringify(parsed, null, 2)}\n`);
		log(`triggers.json: ${filled} rule(s) that wait for a path have their gate`);
		return filled;
	});
}


function convertJobs(dir: string, log: (line: string) => void): { jobs: number; held: boolean } {
	const none = { jobs: 0, held: false };
	const jobsFile = path.join(dir, JOBS_FILE);
	if (!fs.existsSync(jobsFile)) {
		if (!retiredFilesThere(dir)) return none;
		return withFileLockSync(path.join(dir, JOBS_LOCK), () => {
			if (fs.existsSync(jobsFile)) return none;
			holdUpgrade(dir);
			writeFileAtomic(jobsFile, `${JSON.stringify({ version: JOBS_FILE_VERSION, jobs: [] }, null, 2)}\n`);
			log("jobs.json: an older pi-loops worked here with rules only; pi-loops is paused until no older pi-loops runs here");
			return { jobs: 0, held: true };
		});
	}
	return withFileLockSync(path.join(dir, JOBS_LOCK), () => {
		let text: string;
		try { text = fs.readFileSync(jobsFile, "utf8"); }
		catch (err: any) { if (err?.code === "ENOENT") return none; throw err; }
		let parsed: { version?: unknown; jobs?: unknown };
		try { parsed = JSON.parse(text) as typeof parsed; }
		catch { return none; }
		if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.jobs)) return none;
		if (typeof parsed.version !== "number" || parsed.version >= JOBS_FILE_VERSION) return none;
		const jobs = (parsed.jobs as unknown[]).filter((job): job is V2Job => !!job && typeof job === "object" && !Array.isArray(job) && typeof (job as V2Job).id === "string");
		const dropped = parsed.jobs.length - jobs.length;
		const requests = new RequestStore(dir);
		const store = new JobStore(dir);
		const records = store.allRuns();
		const entries: Record<string, JobClock> = {};
		const owed: Array<{ job: V2Job; slot: string }> = [];
		for (const job of jobs) {
			const entry = { ...fromV2(job).clock };
			if (validStamp(job.cwdMissingSince)) entry.cwdMissing = job.cwdMissingSince;
			const lane = job.stateful ? loopLane(job.id) : typeof job.sessionId === "string" && parseLane(job.sessionId)?.kind === "conversation" ? job.sessionId : undefined;
			const running = job.running as unknown;
			const marker = running && typeof running === "object" && typeof (running as RunningMarker).runId === "string" && Number.isInteger((running as RunningMarker).pid) && validStamp((running as RunningMarker).startedAt) ? running as RunningMarker : undefined;
			const lastDue = validStamp(job.lastDueAt) ? job.lastDueAt : undefined;
			let slot = validStamp(job.owedSlot) ? job.owedSlot : undefined;
			if (marker) {
				const record = records.find((r) => r.runId === marker.runId);
				if (record) entry.runs = Math.max(entry.runs, record.ordinal ?? entry.runs + 1);
				else {
					const alive = marker.pid === process.pid || writerAlive(marker.pid, undefined, marker.startedAt);
					if (alive) log(`cron ${job.name ?? job.id}: an older pi-loops process still runs it; its record will come`);
					else if (job.stateful) slot ??= lastDue ?? marker.startedAt;
					else if (lane && !promptWritten(requests, lane, marker.runId)) slot ??= lastDue ?? marker.startedAt;
					else if (lane && !requests.list(lane).some((row) => row.id === marker.runId)) entry.runs++;
				}
			}
			entries[job.id] = entry;
			if (slot) owed.push({ job, slot });
		}
		clockStore(dir).seed(entries);
		for (const { job, slot } of owed) log(`cron ${job.name ?? job.id}: its owed run of ${slot} is not queued: once the pause ends the loop runs as a loop turned on again does`);
		holdUpgrade(dir);
		const v3 = jobs.map((job) => {
			const { host: _host, ...rest } = job as V2Job & { host?: unknown };
			return fromV2(rest as V2Job).job;
		});
		writeFileAtomic(`${jobsFile}.v2.bak`, text);
		const converted = `${JSON.stringify({ version: JOBS_FILE_VERSION, jobs: v3 }, null, 2)}\n`;
		writeFileAtomic(`${jobsFile}.bak`, converted);
		writeFileAtomic(jobsFile, converted);
		log(`jobs.json: version 2 converted to version 3 (${jobs.length} job(s)${dropped ? `, ${dropped} entr${dropped === 1 ? "y" : "ies"} with no id left out` : ""}); the version 2 file is jobs.json.v2.bak; pi-loops is paused until no older pi-loops runs here`);
		return { jobs: jobs.length, held: true };
	});
}

function promptWritten(requests: RequestStore, session: string, runId: string): boolean {
	let file: string | undefined;
	try { file = new LeaseStore(requests.dir).read(session)?.sessionFile; }
	catch { /* no lease, or one that is no lease */ }
	return !!file && conversationHas(sessionFileEntries(file), runId);
}

export interface ClaimRowStores {
	inbox: Pick<Inbox, "sectionSync">;
	requests: Pick<RequestStore, "sessions" | "list" | "removeIf">;
	audit: Pick<TriggerStore, "appendAudit">;
}

const OLD_CLAIM = "inbox:";

export function convertClaimRows(stores: ClaimRowStores, log: (line: string) => void): { handed: number; reopened: number } {
	const out = { handed: 0, reopened: 0 };
	for (const lane of stores.requests.sessions()) {
		for (const row of stores.requests.list(lane)) {
			const source = row.source as string;
			if (row.kind !== "input" || !source.startsWith(OLD_CLAIM)) continue;
			const finding = source.slice(OLD_CLAIM.length);
			try {
				let reason: string | undefined;
				let cwd = row.payload?.cwd ?? "";
				const taken = stores.inbox.sectionSync((tx) =>
					stores.requests.removeIf(lane, row.id, (now) => {
						if (now.handed_at !== undefined) {
							reason = "handed over before the upgrade";
							return true;
						}
						const there = tx.find(finding);
						if (!there) reason = "its finding is not in the inbox";
						else {
							cwd = there.cwd;
							const reopen = answerStep("K2", there, { to: "none" }, { at: stamp(), lane: undefined });
							if (!("refused" in reopen)) {
								tx.write(reopen);
								out.reopened++;
							}
							reason = !("refused" in reopen) || there.status === "new" ? "open again after the upgrade" : "its finding was answered since";
						}
						return true;
					}, UNDER_INBOX_LOCK),
				);
				if (taken.outcome !== "removed" || reason === undefined) continue;
				if (taken.row.handed_at !== undefined) out.handed++;
				stores.audit.appendAudit({ cwd, type: "request", traceId: row.id, state: "converted", sourceLabel: source, eventLabel: lane, details: { session_id: lane, kind: row.kind, finding, reason } });
			} catch (err: unknown) {
				log(`the claim ${row.id} queued before the upgrade was not converted; the next start tries again: ${errorText(err)}`);
			}
		}
	}
	if (out.handed || out.reopened) log(`${out.handed} claim(s) handed over before the upgrade left their queue; ${out.reopened} claim(s) queued before the upgrade are open again in the inbox`);
	return out;
}
