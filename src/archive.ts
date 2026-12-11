/**
 * Session archives — a portable `.pisession`, carrying the loop-state files
 * One uncompressed ustar tar, owner-only, never overwritten:
 *
 *   manifest.json
 *   session.jsonl                 pi's session file, verbatim
 *   sidecars/cron.json            this project's cron jobs   (optional)
 *   sidecars/triggers.json        this project's trigger rules (optional; --exclude-triggers)
 *   loops/<job-id>.md             loop state per stateful job (optional)
 *
 * Import rewrites only what must be local: a fresh session id and the target cwd in the
 * session header, and sidecar bookkeeping (automation disabled unless activated, running
 * markers / errors / overlap counters cleared). Importing the same archive twice adds nothing
 * the second time.
 */
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { sameProject } from "./paths.ts";
import { LOOP_STATE_MAX_CHARS, capChars } from "./protocol.ts";
import { type CommandGate, type GatePolicy, commandGateOf, defaultGatePolicy, gateCommandWhy, gateShown } from "./gate.ts";
import { previewRedacted } from "./redact.ts";
import { computeNext, formatSchedule, isValidSchedule, stamp } from "./schedule.ts";
import type { Clock, ClockFile, RunClose } from "./clock.ts";
import { fromArchiveCarry, toArchiveJob } from "./convert-v2.ts";
import { DISABLED_BY_PERSON, fromV2, type JobStore, type LoopJob, type V2Job } from "./store.ts";
import { newId } from "./id.ts";
import { plural } from "./plural.ts";
import { piSessionFileName } from "./session-head.ts";
import { type DynamicTriggerRule, type TriggerStore, newRuleId, pathGateAt } from "./triggers.ts";

export const ARCHIVE_SCHEMA = "pi-loops.session_export.v1";
export const ARCHIVE_EXT = ".pisession";
const MANIFEST_PATH = "manifest.json";
const SESSION_PATH = "session.jsonl";
const CRON_PATH = "sidecars/cron.json";
const TRIGGERS_PATH = "sidecars/triggers.json";
const LOOPS_DIR = "loops/";
const MAX_MANIFEST_BYTES = 128 * 1024;
const MAX_SESSION_BYTES = 50 * 1024 * 1024;
const MAX_SIDECAR_BYTES = 2 * 1024 * 1024;


function padOctal(n: number, len: number): string {
	return n.toString(8).padStart(len - 1, "0") + "\0";
}

function header(name: string, size: number, mode: number, mtime: number): Buffer {
	const buf = Buffer.alloc(512);
	buf.write(name, 0, 100, "utf8");
	buf.write(padOctal(mode, 8), 100);
	buf.write(padOctal(0, 8), 108);
	buf.write(padOctal(0, 8), 116);
	buf.write(padOctal(size, 12), 124);
	buf.write(padOctal(mtime, 12), 136);
	buf.write("        ", 148); // checksum placeholder
	buf.write("0", 156);
	buf.write("ustar\0", 257);
	buf.write("00", 263);
	let sum = 0;
	for (const b of buf) sum += b;
	buf.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
	return buf;
}

export function writeTar(entries: Array<{ name: string; data: Buffer; mode?: number }>, mtime = Math.floor(Date.now() / 1000)): Buffer {
	const parts: Buffer[] = [];
	for (const e of entries) {
		if (Buffer.byteLength(e.name) > 100) throw new Error(`tar entry name too long: ${e.name}`);
		parts.push(header(e.name, e.data.length, e.mode ?? 0o600, mtime), e.data);
		const pad = (512 - (e.data.length % 512)) % 512;
		if (pad) parts.push(Buffer.alloc(pad));
	}
	parts.push(Buffer.alloc(1024));
	return Buffer.concat(parts);
}

export function readTar(buf: Buffer): Map<string, Buffer> {
	const out = new Map<string, Buffer>();
	let off = 0;
	while (off + 512 <= buf.length) {
		const block = buf.subarray(off, off + 512);
		if (block.every((b) => b === 0)) break;
		const name = block.toString("utf8", 0, 100).replace(/\0.*$/, "");
		const size = parseInt(block.toString("utf8", 124, 136).replace(/\0.*$/, "").trim() || "0", 8);
		const type = block.toString("utf8", 156, 157);
		off += 512;
		if (Number.isNaN(size) || off + size > buf.length) throw new Error("corrupt tar archive");
		if (type === "0" || type === "\0" || type === "") out.set(name, Buffer.from(buf.subarray(off, off + size)));
		off += size + ((512 - (size % 512)) % 512);
	}
	return out;
}

function validateArchivePath(name: string): void {
	if (path.isAbsolute(name) || name.split("/").some((seg) => seg === ".." || seg === "") || name.includes("\\")) {
		throw new Error(`archive contains an unsafe path: ${name}`);
	}
}


export interface Manifest {
	schema: string;
	created_at: string;
	pi_version: string;
	pi_loops_version: string;
	source: { session_id: string; cwd: string; session_path: string };
	content: { session_jsonl_sha256: string; entry_count: number; has_triggers: boolean; has_cron: boolean; loop_state_count: number };
	sensitivity: { session_transcript_preserved: true; separate_auth_stores_included: false; provider_credentials_included: false; mcp_config_included: false; inbox_included: false };
}

const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");

interface SessionHeader {
	type: "session";
	id: string;
	cwd?: string;
	[k: string]: unknown;
}

/** The first line as a pi session header, or a refusal error. */
function parseSessionHeader(line: string): SessionHeader {
	let header: SessionHeader;
	try {
		header = JSON.parse(line);
	} catch {
		throw new Error("session.jsonl header is not JSON");
	}
	if (header?.type !== "session" || typeof header.id !== "string") throw new Error("session.jsonl does not start with a pi session header");
	return header;
}

/** One entry line, checked against the ids `seen` so far: no duplicates, no dangling reference. Returns its id, or undefined for a blank line. */
function parseSessionEntry(line: string, seen: Set<string>): string | undefined {
	if (!line.trim()) return undefined;
	let entry: { id?: unknown; parentId?: unknown; targetId?: unknown };
	try {
		entry = JSON.parse(line);
	} catch {
		throw new Error("session.jsonl contains a line that is not JSON");
	}
	if (typeof entry?.id !== "string") throw new Error("session.jsonl contains an entry without an id");
	if (seen.has(entry.id)) throw new Error("session.jsonl contains a duplicate entry id");
	if (typeof entry.parentId === "string" && !seen.has(entry.parentId)) throw new Error("session.jsonl contains a dangling parentId");
	if (typeof entry.targetId === "string" && !seen.has(entry.targetId)) throw new Error("session.jsonl contains a dangling entry target");
	return entry.id;
}

/**
 * Parse and structurally validate a pi session transcript.
 *
 * Beyond "every line is JSON", three things make a transcript unopenable rather than merely odd,
 * and they are checked at parse time so a broken archive is refused here instead of silently
 * truncating history the first time the session is opened: duplicate entry ids, a `parentId` no
 * earlier entry declared, and an entry pointing at a target that does not exist (pi's `label` and
 * `leaf` entries carry `targetId`).
 */
function parseSessionJsonl(text: string): { header: SessionHeader; headerLine: string; rest: string[]; entryCount: number } {
	const lines = text.split("\n");
	while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
	if (!lines.length) throw new Error("session.jsonl is empty");
	const header = parseSessionHeader(lines[0]);
	let entryCount = 0;
	const seen = new Set<string>();
	for (const line of lines.slice(1)) {
		const id = parseSessionEntry(line, seen);
		if (id === undefined) continue;
		seen.add(id);
		entryCount++;
	}
	return { header, headerLine: lines[0], rest: lines.slice(1), entryCount };
}


export interface ExportInput {
	sessionFile: string;
	cwd: string;
	jobs: LoopJob[];
	/** The cursors of `jobs` (`clock.json`): an archive carries each job's run count and last fire, as 0.24.2's did. */
	clock: ClockFile;
	rules: DynamicTriggerRule[];
	/** loop state per job id */
	states: Record<string, string>;
	excludeTriggers?: boolean;
	outputPath: string;
	piVersion: string;
	piLoopsVersion: string;
}

export interface ExportSummary {
	outputPath: string;
	sessionId: string;
	entryCount: number;
	hasTriggers: boolean;
	hasCron: boolean;
	loopStateCount: number;
}

export function defaultExportPath(cwd: string, sessionId: string): string {
	return path.join(cwd, `pi-session-${sessionId.slice(0, 16)}${ARCHIVE_EXT}`);
}

/**
 * What an export of `sessionId` in `cwd` carries: this project's automation, narrowed to what that
 * session created.
 *
 * The store is machine-global, so the project alone would sweep in a colleague's loops — or your
 * own from another window — and the session that created a job or rule is what scopes the archive.
 * A job or rule from before `createdBy` existed has no owner to ask, and counts as this session's
 * when it is in this project; so does a job the project owns (`owner: "project"`). "This project" is `sameProject`, not a string comparison: a worktree
 * or a symlinked path is the same project and its loops belong in the same archive.
 */
export function automationOf(jobs: LoopJob[], rules: DynamicTriggerRule[], cwd: string, sessionId?: string): { jobs: LoopJob[]; rules: DynamicTriggerRule[] } {
	const mine = (owner: { sessionId?: string } | undefined, ownerCwd: string): boolean => (owner?.sessionId ? owner.sessionId === sessionId : sameProject(ownerCwd, cwd));
	return {
		jobs: jobs.filter((j) => sameProject(j.cwd, cwd) && mine(j.createdBy, j.cwd)),
		rules: rules.filter((r) => sameProject(r.cwd, cwd) && mine(r.createdBy, r.cwd)),
	};
}

export function exportSession(input: ExportInput): ExportSummary {
	const sessionBytes = fs.readFileSync(input.sessionFile);
	if (sessionBytes.length > MAX_SESSION_BYTES) throw new Error("session file exceeds the 50 MiB archive cap");
	const parsed = parseSessionJsonl(sessionBytes.toString("utf8"));
	// --exclude-triggers drops every automation sidecar (trigger rules and cron jobs); loop
	// state follows the jobs.
	const rules = input.excludeTriggers ? [] : input.rules;
	const jobs = input.excludeTriggers ? [] : input.jobs;
	const states = Object.entries(input.states).filter(([id, text]) => jobs.some((j) => j.id === id && j.stateful) && text.trim());
	const manifest: Manifest = {
		schema: ARCHIVE_SCHEMA,
		created_at: stamp(),
		pi_version: input.piVersion,
		pi_loops_version: input.piLoopsVersion,
		source: { session_id: parsed.header.id, cwd: input.cwd, session_path: input.sessionFile },
		content: { session_jsonl_sha256: sha256(sessionBytes), entry_count: parsed.entryCount, has_triggers: rules.length > 0, has_cron: jobs.length > 0, loop_state_count: states.length },
		sensitivity: { session_transcript_preserved: true, separate_auth_stores_included: false, provider_credentials_included: false, mcp_config_included: false, inbox_included: false },
	};
	const entries: Array<{ name: string; data: Buffer }> = [
		{ name: MANIFEST_PATH, data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`) },
		{ name: SESSION_PATH, data: sessionBytes },
	];
	if (jobs.length) entries.push({ name: CRON_PATH, data: Buffer.from(`${JSON.stringify({ version: 1, jobs: jobs.map((job) => toArchiveJob(job, input.clock.jobs[job.id])) }, null, 2)}\n`) });
	if (rules.length) entries.push({ name: TRIGGERS_PATH, data: Buffer.from(`${JSON.stringify({ version: 1, rules }, null, 2)}\n`) });
	for (const [id, text] of states) entries.push({ name: `${LOOPS_DIR}${id}.md`, data: Buffer.from(`${capChars(text, LOOP_STATE_MAX_CHARS)}\n`) });
	for (const e of entries) if (e.name !== SESSION_PATH && e.data.length > MAX_SIDECAR_BYTES) throw new Error(`${e.name} exceeds the 2 MiB sidecar cap`);
	// Owner-only, and never truncate an existing file.
	const fd = fs.openSync(input.outputPath, "wx", 0o600);
	try {
		fs.writeFileSync(fd, writeTar(entries));
	} finally {
		fs.closeSync(fd);
	}
	return { outputPath: input.outputPath, sessionId: parsed.header.id, entryCount: parsed.entryCount, hasTriggers: rules.length > 0, hasCron: jobs.length > 0, loopStateCount: states.length };
}


export interface ImportInput {
	archivePath: string;
	/** Directory pi keeps this project's sessions in (`ctx.sessionManager.getSessionDir()`). */
	sessionDir: string;
	targetCwd: string;
	/** --activate-triggers: automation stays disabled unless true. */
	activate: boolean;
	existingJobIds: Set<string>;
	existingRuleIds: Set<string>;
	/**
	 * What the store already holds. With them, a job/rule this archive was already imported from is
	 * recognised by provenance + payload, so re-importing adds nothing and importing the same archive
	 * into a second project still works; without them only a taken id can be recognised, which covers
	 * the plain re-import but treats a `--cwd` copy as a duplicate too.
	 */
	existingJobs?: LoopJob[];
	existingRules?: DynamicTriggerRule[];
	now?: () => Date;
	/** What an imported gate is checked by; omitted, this process's loops directory with no allowlist. */
	gatePolicy?: GatePolicy;
}

/**
 * What makes two imported jobs "the same job": the session that first created it (provenance that
 * travels with the archive), the project it runs in, and what it runs. Ids alone are not enough —
 * an older pi-loops regenerated them on collision, so a second copy carries a different id.
 */
function jobKey(job: { createdBy?: { sessionId?: string }; cwd: string; prompt: string }): string {
	return [job.createdBy?.sessionId ?? "", job.cwd, job.prompt].join("\u0000");
}

function ruleKey(rule: { createdBy?: { sessionId?: string }; cwd: string; condition: string; action: string }): string {
	return [rule.createdBy?.sessionId ?? "", rule.cwd, rule.condition, rule.action].join("\u0000");
}

export interface ImportSummary {
	sessionId: string;
	sessionPath: string;
	originalSessionId: string;
	entryCount: number;
	jobs: LoopJob[];
	/** What each imported job's cursor starts from, by its (possibly regenerated) id: its run count and last fire. */
	carry: Record<string, RunClose>;
	rules: DynamicTriggerRule[];
	/** loop state per (possibly regenerated) job id */
	states: Record<string, string>;
	originallyEnabledJobs: string[];
	originallyEnabledRules: string[];
	automationEnabled: boolean;
	manifest: Manifest;
	/** Already present in the store and therefore not imported again (a second import of one archive). */
	skippedJobs: number;
	skippedRules: number;
	/** What the import did that the caller should say out loud. */
	notes: string[];
}

/** Ids become file and directory names (`state/<id>.md`, `sessions/<id>/`): plain tokens only. */
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/**
 * What an archive holds, without writing anything. A backup format you cannot look inside is one
 * you have to trust blindly at exactly the moment you are least able to (restoring on a new
 * machine); a summary is printed before importing, which makes it available on its own.
 */
// Each gate whole, as every surface shows one (`gateShown`): it is a command the archive's author wrote.
function inspectGateOf(value: unknown): { gate?: string } {
	const gate = commandGateOf(value);
	return gate ? { gate: gateShown(gate.command) } : {};
}

function inspectJobs(cron: Buffer | undefined): Array<{ schedule: string; prompt: string; enabled: boolean; gate?: string }> {
	const jobs: Array<{ schedule: string; prompt: string; enabled: boolean; gate?: string }> = [];
	if (!cron) return jobs;
	for (const j of (JSON.parse(cron.toString("utf8"))?.jobs ?? []) as LoopJob[]) {
		jobs.push({ schedule: isValidSchedule(j.schedule) ? formatSchedule(j.schedule) : "(invalid)", prompt: previewRedacted(j.prompt ?? "", 100), enabled: !!j.enabled, ...inspectGateOf(j.gate) });
	}
	return jobs;
}

function inspectRules(trig: Buffer | undefined): Array<{ condition: string; action: string; enabled: boolean; gate?: string }> {
	const rules: Array<{ condition: string; action: string; enabled: boolean; gate?: string }> = [];
	if (!trig) return rules;
	for (const r of (JSON.parse(trig.toString("utf8"))?.rules ?? []) as DynamicTriggerRule[]) {
		rules.push({ condition: previewRedacted(r.condition ?? "", 80), action: previewRedacted(r.action ?? "", 80), enabled: !!r.enabled, ...inspectGateOf(r.gate) });
	}
	return rules;
}

function manifestField(manifest: Manifest): Pick<ReturnType<typeof inspectArchive>, "schema" | "createdAt" | "sourceCwd" | "entryCount" | "loopStateCount"> {
	return {
		schema: manifest?.schema ?? "(unknown)",
		createdAt: manifest?.created_at ?? "(unknown)",
		sourceCwd: manifest?.source?.cwd ?? "(unknown)",
		entryCount: manifest?.content?.entry_count ?? 0,
		loopStateCount: manifest?.content?.loop_state_count ?? 0,
	};
}

export function inspectArchive(archivePath: string): { schema: string; createdAt: string; sourceCwd: string; entryCount: number; loopStateCount: number; jobs: Array<{ schedule: string; prompt: string; enabled: boolean; gate?: string }>; rules: Array<{ condition: string; action: string; enabled: boolean; gate?: string }> } {
	const files = readTar(fs.readFileSync(archivePath));
	for (const name of files.keys()) validateArchivePath(name);
	const manifestBytes = files.get(MANIFEST_PATH);
	if (!manifestBytes) throw new Error("archive has no manifest.json");
	const manifest = JSON.parse(manifestBytes.toString("utf8")) as Manifest;
	return {
		...manifestField(manifest),
		jobs: inspectJobs(files.get(CRON_PATH)),
		rules: inspectRules(files.get(TRIGGERS_PATH)),
	};
}

type ParsedSessionArchive = ReturnType<typeof parseSessionJsonl>;

interface SessionArchiveRead {
	files: Map<string, Buffer>;
	manifest: Manifest;
	parsed: ParsedSessionArchive;
}

function readSessionArchive(archivePath: string): SessionArchiveRead {
	const files = readTar(fs.readFileSync(archivePath));
	for (const name of files.keys()) validateArchivePath(name);
	const manifestBytes = files.get(MANIFEST_PATH);
	if (!manifestBytes) throw new Error("archive has no manifest.json");
	if (manifestBytes.length > MAX_MANIFEST_BYTES) throw new Error("manifest.json exceeds cap");
	const manifest = JSON.parse(manifestBytes.toString("utf8")) as Manifest;
	if (manifest?.schema !== ARCHIVE_SCHEMA) throw new Error(`unsupported archive schema ${JSON.stringify(manifest?.schema)} (expected ${ARCHIVE_SCHEMA})`);
	const sessionBytes = files.get(SESSION_PATH);
	if (!sessionBytes) throw new Error("archive has no session.jsonl");
	if (sessionBytes.length > MAX_SESSION_BYTES) throw new Error("session.jsonl exceeds the 50 MiB cap");
	if (sha256(sessionBytes) !== manifest.content?.session_jsonl_sha256) throw new Error("session.jsonl does not match the manifest checksum");
	return { files, manifest, parsed: parseSessionJsonl(sessionBytes.toString("utf8")) };
}

function importedSessionHeader(parsed: ParsedSessionArchive, manifest: Manifest, input: ImportInput, sessionId: string, timestamp: string): Record<string, unknown> {
	const { parentSession: _parent, parentSessionPath: _parentPath, ...headerRest } = parsed.header as Record<string, unknown>;
	return { ...headerRest, id: sessionId, cwd: input.targetCwd, timestamp, importedFrom: { session_id: parsed.header.id, cwd: manifest.source?.cwd, exported_at: manifest.created_at, pi_version: manifest.pi_version, pi_loops_version: manifest.pi_loops_version } };
}

function importGateChecker(gatePolicy: GatePolicy, gateNotes: string[]): (value: unknown, what: string) => CommandGate | undefined {
	return (value: unknown, what: string): CommandGate | undefined => {
		const gate = commandGateOf(value);
		if (!gate) return undefined;
		const why = gateCommandWhy(gate.command, gatePolicy);
		if (why) {
			gateNotes.push(`${what}: its gate was not imported (${why})`);
			return undefined;
		}
		gateNotes.push(`${what} runs \`${gateShown(gate.command)}\` before each run (its gate)`);
		return gate;
	};
}

function validateArchiveJob(raw: LoopJob): void {
	if (!raw || typeof raw.id !== "string" || typeof raw.prompt !== "string") throw new Error("cron sidecar contains an invalid job");
	// The schedule drives `computeDue` on every tick in every pi: a malformed one from a
	// hand-made archive would throw there, and the tick has no per-job recovery upstream.
	if (!isValidSchedule(raw.schedule)) throw new Error(`cron sidecar contains an invalid schedule for job ${raw.id}`);
	// And one that parses but can never match ("0 0 30 2 *"): the job would go quiet with nothing
	// to see, and every scan for its next run walks the whole lookahead window on the scheduler's
	// tick. `/cron add` and `/cron set` have refused it since they existed; an archive is user
	// input at the same boundary. Only cron is asked — a `once` whose time has passed is due now.
	if (raw.schedule.kind === "cron" && computeNext({ schedule: raw.schedule, createdAt: Date.parse(raw.createdAt) || Date.now() }, Date.now()) === undefined) {
		throw new Error(`cron sidecar contains a schedule with no next run for job ${raw.id}: ${formatSchedule(raw.schedule)}`);
	}
	if (!SAFE_ID.test(raw.id)) throw new Error("cron sidecar contains an invalid job id");
}

function archiveJobProjection(raw: LoopJob, input: ImportInput, parsed: ParsedSessionArchive, manifest: Manifest, sessionId: string): { job: LoopJob; theirGate: unknown } {
	// Automation off unless activated, stale run bookkeeping cleared.
	// A `host` stamp from a pre-0.19.0 archive is dropped: pi-loops runs on one machine.
	// `createdBy` is left as the archive carries it: it names the session that created the job,
	// which is what lets a second import of the same archive recognise itself. Re-stamping it
	// with the fresh import session would make every import look new and double the automation.
	// A job the project owns stays the project's; one with no owner at all is from before
	// `createdBy` and counts as the exporting conversation's.
	const { host: _legacyHost, owner: _owner, createdBy: _createdBy, disabled: _disabled, gate: theirGate, ...rawJob } = fromV2(raw as unknown as V2Job).job as LoopJob & { host?: unknown };
	const projectOwned = raw.owner === "project";
	const enabled = raw.enabled && input.activate;
	const job: LoopJob = {
		...rawJob,
		cwd: input.targetCwd,
		enabled,
		...(enabled ? {} : { disabled: { code: "person" as const, why: DISABLED_BY_PERSON, at: stamp() } }),
		sessionId: raw.stateful ? undefined : sessionId,
		...(projectOwned ? { owner: "project" as const } : { createdBy: raw.createdBy ?? { sessionId: parsed.header.id, cwd: manifest.source?.cwd ?? input.targetCwd } }),
	};
	return { job, theirGate };
}

interface CronProjection {
	jobs: LoopJob[];
	carry: Record<string, RunClose>;
	originallyEnabledJobs: string[];
	idMap: Map<string, string>;
}

function projectCronJobs(files: Map<string, Buffer>, input: ImportInput, parsed: ParsedSessionArchive, manifest: Manifest, sessionId: string, dedup: Dedup, checkedGate: (value: unknown, what: string) => CommandGate | undefined): CronProjection {
	const out: CronProjection = { jobs: [], carry: {}, originallyEnabledJobs: [], idMap: new Map() };
	const cronBytes = files.get(CRON_PATH);
	if (!cronBytes) return out;
	if (cronBytes.length > MAX_SIDECAR_BYTES) throw new Error("cron sidecar exceeds cap");
	const file = JSON.parse(cronBytes.toString("utf8"));
	if (!Array.isArray(file?.jobs)) throw new Error("cron sidecar has no jobs array");
	for (const raw of file.jobs as LoopJob[]) {
		validateArchiveJob(raw);
		const { job, theirGate } = archiveJobProjection(raw, input, parsed, manifest, sessionId);
		if (dedup.hasJob(job)) continue;
		// A loop's gate travels with it when it passes the check; one this build does not read, or one on a plain job, is dropped.
		const gate = raw.stateful ? checkedGate(theirGate, `loop "${previewRedacted(gateShown(String(job.name ?? raw.id)), 60)}"`) : undefined;
		if (gate) job.gate = gate;
		if (input.existingJobIds.has(job.id)) job.id = newId("cron");
		out.idMap.set(raw.id, job.id);
		out.carry[job.id] = fromArchiveCarry(raw);
		if (raw.enabled) out.originallyEnabledJobs.push(job.id);
		out.jobs.push(job);
	}
	return out;
}

function validateArchiveRule(raw: DynamicTriggerRule): void {
	if (!raw || typeof raw.id !== "string" || typeof raw.condition !== "string" || typeof raw.action !== "string") throw new Error("trigger sidecar contains an invalid rule");
	if (!SAFE_ID.test(raw.id)) throw new Error("trigger sidecar contains an invalid rule id");
}

interface RulesProjection {
	rules: DynamicTriggerRule[];
	originallyEnabledRules: string[];
}

function projectTriggerRules(files: Map<string, Buffer>, input: ImportInput, parsed: ParsedSessionArchive, dedup: Dedup, checkedGate: (value: unknown, what: string) => CommandGate | undefined): RulesProjection {
	const out: RulesProjection = { rules: [], originallyEnabledRules: [] };
	const trigBytes = files.get(TRIGGERS_PATH);
	if (!trigBytes) return out;
	if (trigBytes.length > MAX_SIDECAR_BYTES) throw new Error("trigger sidecar exceeds cap");
	const file = JSON.parse(trigBytes.toString("utf8"));
	if (!Array.isArray(file?.rules)) throw new Error("trigger sidecar has no rules array");
	for (const raw of file.rules as DynamicTriggerRule[]) {
		validateArchiveRule(raw);
		const { host: _legacyRuleHost, precheck: _theirPrecheck, gate: theirGate, ...rawRule } = raw as typeof raw & { host?: unknown };
		const rule: DynamicTriggerRule = { ...rawRule, cwd: input.targetCwd, enabled: raw.enabled && input.activate, createdBy: raw.createdBy ?? { sessionId: parsed.header.id } };
		// A command gate is the rule's when it passes the check; a path is read again here,
		// against this project and this home: the archive's was resolved on the machine that wrote it.
		if (dedup.hasRule(rule)) continue;
		const command = checkedGate(theirGate, `rule "${previewRedacted(gateShown(raw.condition), 60)}"`);
		if (command) rule.gate = command;
		else Object.assign(rule, pathGateAt(rule.condition, input.targetCwd));
		if (input.existingRuleIds.has(rule.id)) rule.id = newRuleId();
		if (raw.enabled) out.originallyEnabledRules.push(rule.id);
		out.rules.push(rule);
	}
	return out;
}

function projectLoopStates(files: Map<string, Buffer>, idMap: Map<string, string>): Record<string, string> {
	const states: Record<string, string> = {};
	for (const [name, data] of files) {
		if (!name.startsWith(LOOPS_DIR) || !name.endsWith(".md")) continue;
		if (data.length > MAX_SIDECAR_BYTES) throw new Error(`${name} exceeds cap`);
		const original = name.slice(LOOPS_DIR.length, -".md".length);
		const id = idMap.get(original);
		if (id) states[id] = capChars(data.toString("utf8"), LOOP_STATE_MAX_CHARS);
	}
	return states;
}

function writeImportedSession(sessionDir: string, sessionPath: string, header: Record<string, unknown>, parsed: ParsedSessionArchive): void {
	fs.mkdirSync(sessionDir, { recursive: true });
	const fd = fs.openSync(sessionPath, "wx", 0o600);
	try {
		fs.writeFileSync(fd, `${[JSON.stringify(header), ...parsed.rest].join("\n")}\n`);
	} finally {
		fs.closeSync(fd);
	}
}

export function importSession(input: ImportInput): ImportSummary {
	const { files, manifest, parsed } = readSessionArchive(input.archivePath);

	// Fresh id + local cwd; provenance kept in the header as `importedFrom`.
	const now = (input.now ?? (() => new Date()))();
	const sessionId = randomUUID();
	// Match the UTC timestamp pi writes in a new session header.
	const timestamp = now.toISOString();
	const header = importedSessionHeader(parsed, manifest, input, sessionId, timestamp);
	const sessionPath = path.join(input.sessionDir, piSessionFileName(timestamp, sessionId));

	// Every sidecar is staged and validated before anything is committed: a rejected archive
	// must not leave an orphan session file behind.
	const dedup = new Dedup(input);
	// The archive's author set its gates, not the person importing: each one gets the whole check a
	// gate gets where a person sets it, and every gate that comes in, or does not, is said out loud.
	const gateNotes: string[] = [];
	const checkedGate = importGateChecker(input.gatePolicy ?? defaultGatePolicy(), gateNotes);
	const cron = projectCronJobs(files, input, parsed, manifest, sessionId, dedup, checkedGate);
	const triggers = projectTriggerRules(files, input, parsed, dedup, checkedGate);
	const states = projectLoopStates(files, cron.idMap);

	writeImportedSession(input.sessionDir, sessionPath, header, parsed);
	return {
		sessionId,
		sessionPath,
		originalSessionId: parsed.header.id,
		entryCount: parsed.entryCount,
		jobs: cron.jobs,
		rules: triggers.rules,
		states,
		carry: cron.carry,
		originallyEnabledJobs: cron.originallyEnabledJobs,
		originallyEnabledRules: triggers.originallyEnabledRules,
		automationEnabled: input.activate,
		manifest,
		skippedJobs: dedup.jobs,
		skippedRules: dedup.rules,
		notes: [...dedup.notes(), ...gateNotes],
	};
}

/**
 * What `--activate-triggers` says about the automation an archive carries: leave it off and say
 * nothing (`off`), ask once after the import whether to switch back on what the source had on
 * (`ask`, the default), or activate it as part of the import (`on`).
 */
export type ActivateMode = "off" | "ask" | "on";

/** `--activate-triggers=X` and `--activate-triggers X`, wherever either is typed. */
export function parseActivateMode(value: string | undefined): ActivateMode {
	if (value === undefined) return "ask";
	if (value === "off" || value === "ask" || value === "on") return value;
	throw new Error(`--activate-triggers must be off, ask or on (got ${value})`);
}

/**
 * Commit an import to the stores: jobs, then their loop state, then rules.
 *
 * A write that fails part way is rolled back — the imported session file, the imported jobs and
 * their state files go, and the original error is rethrown — because the alternative is a store
 * holding half an archive: jobs whose rules never arrived, or a session file nothing points at.
 * The rollback is best effort by construction; the failure it is undoing is usually a store that
 * cannot be written.
 */
export async function applyImport(imp: ImportSummary, jobStore: JobStore, triggerStore: TriggerStore, clock: Pick<Clock, "closeRun">): Promise<void> {
	try {
		if (imp.jobs.length) await jobStore.mutate((jobs) => ({ jobs: [...jobs, ...imp.jobs], result: undefined }));
		for (const job of imp.jobs) if (imp.carry[job.id]) clock.closeRun(job.id, imp.carry[job.id]);
		for (const [id, text] of Object.entries(imp.states)) jobStore.writeState(id, text);
		if (imp.rules.length) await triggerStore.mutate((rules) => rules.push(...imp.rules));
	} catch (err) {
		const ids = new Set(imp.jobs.map((j) => j.id));
		const attempt = (fn: () => void) => {
			try {
				fn();
			} catch {
				/* best effort */
			}
		};
		attempt(() => fs.rmSync(imp.sessionPath, { force: true }));
		await jobStore.mutate((jobs) => ({ jobs: jobs.filter((j) => !ids.has(j.id)), result: undefined })).catch(() => {});
		for (const id of ids) attempt(() => fs.rmSync(jobStore.statePath(id), { force: true }));
		throw err;
	}
}

/** The line above an import's gates, in the question that enables them and before `--activate-triggers=on` enables them. */
export const GATES_HEAD = "These gates run a command in the background before each run:";

/**
 * Each gate an import brings on the loops and rules named in `enabled`, one line each. A gate is a
 * command that runs unattended once they are on: shown whole, through `gateShown` (an imported gate
 * passed `gateCommandWhy`, so it shows as itself), and a name from the archive is cleaned the same way.
 */
export function importedGateLines(imp: Pick<ImportSummary, "jobs" | "rules">, enabled: { readonly jobs: readonly string[]; readonly rules: readonly string[] }): string[] {
	return [
		...imp.jobs.filter((j) => enabled.jobs.includes(j.id) && j.gate).map((j) => `- loop "${gateShown(j.name ?? j.id)}" runs first: ${gateShown(j.gate!.command)}`),
		...imp.rules.filter((r) => enabled.rules.includes(r.id) && r.gate?.kind === "command").map((r) => `- rule ${r.id} runs first: ${gateShown((r.gate as CommandGate).command)}`),
	];
}

/**
 * What `ask` means: after an import that did not activate, offer once to switch back on what the
 * source session had on, and do it if the answer is yes. Returns what was enabled.
 *
 * `confirm` is the caller's way of asking — a TUI dialog, a terminal prompt — and a caller with
 * nobody to ask passes nothing, which is the same as no. `onJobEnabled` is the hook the extension
 * uses to keep its cron audit trail; nothing else needs it.
 */
export async function offerToEnable(
	imp: ImportSummary,
	jobStore: JobStore,
	triggerStore: TriggerStore,
	confirm?: (question: string, detail: string) => boolean | Promise<boolean>,
	onJobEnabled?: (before: LoopJob, after: LoopJob) => void,
): Promise<{ jobs: number; rules: number }> {
	const none = { jobs: 0, rules: 0 };
	if (imp.automationEnabled) return none;
	const pending = imp.originallyEnabledJobs.length + imp.originallyEnabledRules.length;
	if (!pending || !confirm) return none;
	const gates = importedGateLines(imp, { jobs: imp.originallyEnabledJobs, rules: imp.originallyEnabledRules });
	const ok = await confirm("Enable imported automation?", `${plural(imp.originallyEnabledJobs.length, "loop")} and ${plural(imp.originallyEnabledRules.length, "rule")} were enabled in the source conversation. Enable them here now?${gates.length ? `\n${GATES_HEAD}\n${gates.join("\n")}` : ""}`);
	if (!ok) return none;
	for (const id of imp.originallyEnabledJobs) {
		const before = jobStore.load().find((j) => j.id === id);
		const after = await jobStore.update(id, (j) => {
			j.enabled = true;
		});
		if (before && after) onJobEnabled?.(before, after);
	}
	for (const id of imp.originallyEnabledRules) await triggerStore.setEnabled(id, true);
	return { jobs: imp.originallyEnabledJobs.length, rules: imp.originallyEnabledRules.length };
}

/**
 * Recognises automation this store already imported from the same archive. Without it, importing an
 * archive twice leaves two live copies of every job and rule, each running and each billing.
 */
class Dedup {
	jobs = 0;
	rules = 0;
	private readonly input: ImportInput;
	private readonly jobKeys?: Set<string>;
	private readonly ruleKeys?: Set<string>;
	constructor(input: ImportInput) {
		this.input = input;
		if (input.existingJobs) this.jobKeys = new Set(input.existingJobs.map(jobKey));
		if (input.existingRules) this.ruleKeys = new Set(input.existingRules.map(ruleKey));
	}

	hasJob(job: LoopJob): boolean {
		// Without the store's jobs, a taken id is the only evidence available — and an id in an archive
		// is stable, so a taken one does mean "imported already".
		const dup = this.jobKeys ? this.jobKeys.has(jobKey(job)) : this.input.existingJobIds.has(job.id);
		if (dup) this.jobs++;
		return dup;
	}

	hasRule(rule: DynamicTriggerRule): boolean {
		const dup = this.ruleKeys ? this.ruleKeys.has(ruleKey(rule)) : this.input.existingRuleIds.has(rule.id);
		if (dup) this.rules++;
		return dup;
	}

	notes(): string[] {
		const out: string[] = [];
		if (this.jobs) out.push(`${plural(this.jobs, "loop")} already imported from this archive ${this.jobs === 1 ? "was" : "were"} skipped`);
		if (this.rules) out.push(`${plural(this.rules, "rule")} already imported from this archive ${this.rules === 1 ? "was" : "were"} skipped`);
		return out;
	}
}

/** `/session-import`'s usage, said when it is not given one archive. */
export const SESSION_IMPORT_USAGE = "usage: /session-import <path> [--activate-triggers=off|ask|on] [--cwd <dir>] [--resume]";

/**
 * `/session-import <path> [--activate-triggers=off|ask|on] [--cwd <dir>] [--resume]`, read against the
 * window's `cwd`: the archive, how its rules come on, the project it lands in and whether the window
 * resumes it. `--activate-triggers` takes both forms, as the command line does. A bad mode throws
 * (`parseActivateMode`); anything but one archive is the usage.
 */
export function parseSessionImportArgs(args: string, cwd: string): { archivePath: string; mode: ActivateMode; resume: boolean; targetCwd: string } | { usage: string } {
	const parts = args.split(/\s+/).filter(Boolean);
	let mode: ActivateMode = "ask";
	let resume = false;
	let targetCwd = cwd;
	const positional: string[] = [];
	for (let i = 0; i < parts.length; i++) {
		const arg = parts[i];
		if (arg === "--resume") resume = true;
		else if (arg.startsWith("--activate-triggers=")) mode = parseActivateMode(arg.slice("--activate-triggers=".length));
		else if (arg === "--activate-triggers") mode = parseActivateMode(parts[++i]);
		else if (arg === "--cwd") targetCwd = path.resolve(cwd, parts[++i] ?? ".");
		else positional.push(arg);
	}
	if (positional.length !== 1) return { usage: SESSION_IMPORT_USAGE };
	return { archivePath: path.resolve(cwd, positional[0]), mode, resume, targetCwd };
}
