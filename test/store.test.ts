import { test } from "node:test";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { tmp } from "./tmp.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { FINDING_FIELDS, Inbox, inProject, resolveInboxRef } from "../src/inbox.ts";
import { withFileLock } from "../src/lock.ts";
import { personAnswers } from "../src/answers.ts";
import { RequestStore } from "../src/requests.ts";
import { TriggerStore } from "../src/triggers.ts";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { withinProject } from "../src/paths.ts";
import { budgetState } from "../src/job-status.ts";
import { reportedFor } from "../src/notes.ts";
import { piAgentDir } from "../src/config.ts";
import { JOBS_FILE_VERSION, JobStore, type LoopJob, type RunRecord, owningSessionId, resolveJobRef, sessionExists } from "../src/store.ts";
import { newId } from "../src/id.ts";


function job(over: Partial<LoopJob> = {}): LoopJob {
	return {
		id: newId("cron"),
		schedule: { kind: "every", ms: 60_000 },
		stateful: true,
		prompt: "p",
		cwd: "/tmp",
		enabled: true,
		catchUp: true,
		createdAt: new Date().toISOString(),
		runCount: 0,
		skippedOverlap: 0,
		...over,
	};
}

test("job store round trip, update, remove keeps state unless purged", async () => {
	const store = new JobStore(tmp("pi-loops-test-"));
	assert.deepEqual(store.load(), []);
	const a = await store.add(job({ name: "a" }));
	const b = await store.add(job({ name: "b" }));
	assert.equal(store.load().length, 2);
	await store.update(a.id, (j) => {
		j.runCount = 5;
	});
	assert.equal(store.load().find((j) => j.id === a.id)?.runCount, 5);
	store.writeState(a.id, "notes " + "x".repeat(5000));
	assert.equal(store.readState(a.id), "notes " + "x".repeat(5000), "read as written: the notes are capped once, at the write (notesWrite)");
	assert.equal(store.readState(b.id), undefined);
	assert.equal(resolveJobRef(store.load(), "2"), undefined, "a number is a position in a list, so only a caller that printed one gets it");
	assert.equal(resolveJobRef(store.load(), "2", { ordinals: true })?.id, b.id);
	assert.equal(resolveJobRef(store.load(), "a")?.id, a.id);
	// Ids are random, so build the prefixes from them: a prefix only a has, and one both have.
	let n = 8;
	while (b.id.startsWith(a.id.slice(0, n))) n++;
	assert.equal(resolveJobRef(store.load(), a.id.slice(0, n))?.id, a.id, "a prefix of one id is that job");
	assert.equal(resolveJobRef(store.load(), "cron-"), undefined, "a prefix of two ids is neither");
	// Removing keeps the notes: remove-and-re-add is how a schedule or prompt is changed, and a
	// stateful loop's accumulated state is the thing that makes it able to report only what changed.
	await store.remove(a.id);
	assert.ok(fs.existsSync(store.statePath(a.id)), "the loop state survives a plain remove");
	assert.deepEqual(store.orphanStates().map((o) => o.id), [a.id], "and is listed as orphaned");
	await store.remove(a.id, { purge: true });
	store.purgeState(a.id);
	assert.equal(store.load().length, 1);
	assert.ok(!fs.existsSync(store.statePath(a.id)));
});

test("[purge-state] purgeState removes a loop's notes directory with its index and transcripts, and orphanStates counts the directory", async () => {
	const dir = tmp("pi-loops-purge-notes-");
	const store = new JobStore(dir);
	const live = await store.add(job({ id: "cron-live", name: "live" }));
	store.writeState("cron-gone", "notes");
	store.writeOverflow("cron-gone", "the whole text");
	fs.mkdirSync(path.join(store.notesDir("cron-gone"), "deep"), { recursive: true });
	fs.writeFileSync(path.join(store.notesDir("cron-gone"), "deep", "prs.md"), "prs");
	fs.mkdirSync(store.notesDir("cron-only-files"), { recursive: true });
	fs.writeFileSync(path.join(store.notesDir("cron-only-files"), "a.md"), "abcd");
	store.writeOverflow(live.id, "kept");
	assert.equal(store.notesDir("cron-gone"), path.join(dir, "state", "cron-gone"));
	const orphans = new Map(store.orphanStates().map((o) => [o.id, o.bytes]));
	assert.deepEqual([...orphans.keys()].sort(), ["cron-gone", "cron-only-files"], "a notes directory alone makes an orphan; a live job's is not one");
	assert.equal(orphans.get("cron-gone"), "notes\n".length + "the whole text\n".length + "prs".length, "the index and the whole directory tree");
	store.purgeState("cron-gone");
	store.purgeState("cron-only-files");
	assert.equal(fs.existsSync(store.statePath("cron-gone")), false);
	assert.equal(fs.existsSync(store.notesDir("cron-gone")), false, "the notes directory goes with its index");
	assert.equal(fs.existsSync(store.notesDir("cron-only-files")), false);
	assert.equal(fs.existsSync(path.join(store.notesDir(live.id), "overflow.md")), true, "a live job's notes are not touched");
	await store.remove(live.id, { purge: true });
	assert.equal(fs.existsSync(store.notesDir(live.id)), false, "remove with purge takes the notes directory too");
});

test("orphanStates lists a job that left only transcripts, and purgeState removes them", async () => {
	const dir = tmp("pi-loops-orphan-");
	const store = new JobStore(dir);
	const live = await store.add(job({ id: "cron-live", name: "live" }));
	const transcript = path.join(store.sessionsDir, "cron-gone", "x.jsonl");
	fs.mkdirSync(path.dirname(transcript), { recursive: true });
	fs.writeFileSync(transcript, "transcript\n");
	const nested = path.join(store.sessionsDir, "cron-gone", "deep", "nested.jsonl");
	fs.mkdirSync(path.dirname(nested), { recursive: true });
	fs.writeFileSync(nested, "nested transcript\n");
	const liveTranscript = path.join(store.sessionsDir, live.id, "y.jsonl");
	fs.mkdirSync(path.dirname(liveTranscript), { recursive: true });
	fs.writeFileSync(liveTranscript, "live\n");
	assert.deepEqual(store.orphanStates(), [{ id: "cron-gone", bytes: fs.statSync(transcript).size + fs.statSync(nested).size }]);
	store.purgeState("cron-gone");
	assert.equal(fs.existsSync(path.dirname(transcript)), false);
	assert.equal(fs.existsSync(path.dirname(liveTranscript)), true, "a live job's transcripts are not touched");
});

test("a pass that changes nothing writes nothing, and an empty store creates no file at all", async () => {
	const store = new JobStore(tmp("pi-loops-test-"));
	// What the scheduler does on every 30s tick, in every open pi window.
	await store.mutate((jobs) => ({ jobs, result: undefined }));
	assert.equal(fs.existsSync(store.jobsFile), false, "an idle store must not accrete a sidecar file");
	const a = await store.add(job({ name: "a" }));
	const before = fs.statSync(store.jobsFile).ino;
	await store.mutate((jobs) => ({ jobs, result: undefined }));
	await store.update("cron-missing", () => undefined);
	assert.equal(fs.statSync(store.jobsFile).ino, before, "an unchanged tick does not rewrite jobs.json");
	await store.update(a.id, (j) => {
		j.runCount = 1;
	});
	assert.notEqual(fs.statSync(store.jobsFile).ino, before, "a real change is still persisted");
});

test("a jobs.json written by a newer pi-loops is refused, not rewritten in the old shape", async () => {
	const store = new JobStore(tmp("pi-loops-test-"));
	const future = `${JSON.stringify({ version: JOBS_FILE_VERSION + 1, jobs: [{ ...job({ name: "from-the-future" }), somethingNew: true }] }, null, 2)}\n`;
	fs.mkdirSync(store.dir, { recursive: true });
	fs.writeFileSync(store.jobsFile, future);
	assert.throws(() => store.load(), /newer pi-loops/);
	await assert.rejects(store.add(job()), /newer pi-loops/);
	assert.equal(fs.readFileSync(store.jobsFile, "utf8"), future, "the file the newer build owns is left untouched");
});

test("a transcript a new finding names survives pruning; the pin is capped", () => {
	const store = new JobStore(tmp("pi-loops-pinned-"));
	const dir = store.sessionDirFor("j");
	const files: string[] = [];
	for (let i = 0; i < 105; i++) {
		const file = path.join(dir, `${String(i).padStart(3, "0")}.jsonl`);
		fs.writeFileSync(file, "transcript");
		fs.utimesSync(file, new Date(1_000 + i * 1_000), new Date(1_000 + i * 1_000));
		files.push(file);
	}
	store.pruneSessions("j", 2, new Set(files.map((file) => path.resolve(file))));
	assert.equal(fs.existsSync(files[104]), true);
	assert.equal(fs.existsSync(files[5]), true);
	assert.equal(fs.existsSync(files[4]), false);
	assert.equal(fs.existsSync(files[0]), false);
});

test("a run record names the session that created its job", () => {
	const store = new JobStore(tmp("pi-loops-test-"));
	store.appendRun({ runId: "r", jobId: "j", stateful: true, cwd: "/", pid: 1, startedAt: "a", finishedAt: "b", ok: true, findings: 0, droppedFindings: 0, stateUpdated: false, forSession: "session-a" });
	assert.equal(store.allRuns()[0].forSession, "session-a");
});

test("run log append/list/rotation", () => {
	const store = new JobStore(tmp("pi-loops-test-"));
	for (let i = 0; i < 5; i++) {
		store.appendRun({ runId: `r${i}`, jobId: i % 2 ? "x" : "y", stateful: true, cwd: "/", pid: 1, startedAt: "a", finishedAt: "b", ok: true, findings: 0, droppedFindings: 0, stateUpdated: false });
	}
	assert.equal(store.listRuns().length, 5);
	assert.equal(store.listRuns("x").length, 2);
	assert.equal(store.listRuns(undefined, 2).length, 2);
});

test("run log appends take the rotation lock, so a rotation elsewhere cannot drop them", () => {
	const dir = tmp("pi-loops-test-");
	const store = new JobStore(dir);
	const record: RunRecord = { runId: "r-waited", jobId: "j", stateful: true, cwd: "/", pid: 1, startedAt: "a", finishedAt: "b", ok: true, findings: 0, droppedFindings: 0, stateUpdated: false };
	// Another process is mid-rotation: it read the file and is about to rewrite it. An append that
	// walks in now is lost, so it has to wait. The lock is aged so it goes stale ~200ms from here.
	const lock = path.join(dir, "runs.lock");
	fs.mkdirSync(lock);
	const held = new Date(Date.now() - 9_800);
	fs.utimesSync(lock, held, held);
	const started = Date.now();
	store.appendRun(record);
	assert.ok(Date.now() - started >= 100, "the append waited for the lock instead of racing the rotation");
	assert.deepEqual(store.listRuns().map((r) => r.runId), ["r-waited"]);
});

/** A person's word over `inbox`'s directory: the writer every surface claims and dismisses through (src/answers.ts). */
function answersOver(inbox: Inbox) {
	const dir = path.dirname(inbox.file);
	return personAnswers({ inbox, requests: new RequestStore(dir), jobs: new JobStore(dir), audit: new TriggerStore(dir), sessionFile: () => undefined, self: () => ({ pid: process.pid, instance: "test", version: "0" }), now: Date.now, log: () => undefined });
}

test("inbox append/list/claim/dismiss, corrupt lines skipped", async () => {
	const inbox = new Inbox(tmp("pi-loops-test-"));
	assert.equal(inbox.newCount(), 0);
	const a = await inbox.append({ source: "loop:x", text: "  found a flaky test  ", run_id: "r", job_id: "j", cwd: "/" });
	const b = await inbox.append({ source: "loop:x", text: "x".repeat(2000), run_id: "r", job_id: "j", cwd: "/" });
	assert.equal(a.text, "found a flaky test");
	assert.ok(Array.from(b.text).length <= 501);
	fs.appendFileSync(inbox.file, "{not json\n");
	const c = await inbox.append({ source: "loop:y", text: "after corruption", run_id: "r2", job_id: "j", cwd: "/" });
	assert.equal(inbox.list().length, 3);
	assert.equal(inbox.newCount(), 3);
	assert.equal(resolveInboxRef(inbox.listNew(), "1"), undefined, "a number needs a caller that printed the list");
	assert.equal(resolveInboxRef(inbox.listNew(), "1", { ordinals: true })?.id, a.id);
	assert.equal(resolveInboxRef(inbox.listNew(), c.id.slice(0, 8))?.id, c.id);
	const claimed = await answersOver(inbox).say(a.id, "yes", { by: "cli" });
	assert.equal(claimed.said === "YC" && claimed.finding.status, "claimed");
	assert.equal(inbox.newCount(), 2);
	assert.deepEqual(await answersOver(inbox).say("inb-missing", "yes", { by: "cli" }), { said: "nothing", refusal: { refused: "missing" } });
	assert.equal((await answersOver(inbox).clear(undefined, { by: "terminal", session: "s" })).length, 2);
	assert.equal(inbox.newCount(), 0);
	assert.equal(inbox.list().length, 3);
});

test("findings are scoped to a project: what /inbox lists, what a number resolves to, what clear dismisses", async () => {
	const root = tmp("pi-loops-test-");
	const here = path.join(root, "repo-a");
	const sub = path.join(here, "src");
	const there = path.join(root, "repo-b");
	// pi-loops' own test for "the same project" — a worktree, a symlink or a subdirectory of the
	// project root all belong to a job that names the root.
	const sameProject = (a: string, b: string) => withinProject(b, a) || withinProject(a, b);
	const inbox = new Inbox(tmp("pi-loops-test-"));
	const elsewhere = await inbox.append({ source: "loop:b", text: "b's finding", run_id: "r", job_id: "j-b", cwd: there });
	const mine = await inbox.append({ source: "loop:a", text: "a's finding", run_id: "r", job_id: "j-a", cwd: sub });
	const homeless = await inbox.append({ source: "loop:?", text: "written without a cwd", run_id: "r", job_id: "j-?", cwd: "" });

	const listed = inProject(inbox.listNew(), here, sameProject);
	assert.deepEqual(listed.map((e) => e.id), [mine.id, homeless.id], "this project's findings, plus one that belongs to no project");
	// The numbers on screen are the numbers `/inbox claim <n>` resolves — the whole point of the
	// scoping: claiming #1 must not run another repository's finding in this directory.
	assert.equal(resolveInboxRef(listed, "1", { ordinals: true })?.id, mine.id);
	assert.equal(resolveInboxRef(inbox.listNew(), elsewhere.id.slice(0, 8))?.id, elsewhere.id, "an id still resolves machine-wide");

	const clear = (match?: (e: { id: string }) => boolean) => answersOver(inbox).clear(match, { by: "terminal", session: "s" }).then((d) => d.length);
	assert.equal(await clear((e) => listed.some((l) => l.id === e.id)), 2, "clear dismisses what was listed");
	assert.deepEqual(inbox.listNew().map((e) => e.id), [elsewhere.id], "and leaves the other project's findings alone");
	assert.equal(await clear(), 1, "with no filter it still dismisses everything");
});

test("file lock serializes and breaks stale locks", async () => {
	const dir = tmp("pi-loops-test-");
	const lock = path.join(dir, "x.lock");
	let inside = 0;
	let maxInside = 0;
	await Promise.all(
		Array.from({ length: 5 }, () =>
			withFileLock(lock, async () => {
				inside++;
				maxInside = Math.max(maxInside, inside);
				await new Promise((r) => setTimeout(r, 15));
				inside--;
			}),
		),
	);
	assert.equal(maxInside, 1);
	fs.mkdirSync(lock);
	const old = new Date(Date.now() - 60_000);
	fs.utimesSync(lock, old, old);
	await withFileLock(lock, () => 1, { staleMs: 1000 });
	assert.ok(!fs.existsSync(lock));
});

test("a line of inbox.jsonl is the finding of the contract, and the two older shapes still read", async () => {
	const dir = tmp("pi-loops-inbox-");
	const inbox = new Inbox(dir);
	const a = await inbox.append({ source: "loop:x", text: "finding", run_id: "run-1", job_id: "cron-1", cwd: "/p", session_id: "s1", verified: true, verified_reason: "checked" });
	const raw = JSON.parse(fs.readFileSync(inbox.file, "utf8").trim());
	assert.deepEqual(Object.keys(raw).slice(0, FINDING_FIELDS.length), [...FINDING_FIELDS], "the contract's fields first, in its order");
	assert.equal(raw.run_id, "run-1");
	assert.equal(raw.kind, "news");
	assert.equal(raw.dismiss_reason, null);
	// pi-loops' own fields follow on the same line; the contract does not ask for them.
	assert.equal(raw.session_id, "s1");
	assert.equal(raw.job_id, "cron-1");
	assert.equal(raw.verified_reason, "checked");
	// A line from pi-loops ≤ 0.1.2 (camelCase), and one in the shape written until 0.21.0 (`trace_id`,
	// optional keys left out) — both read, with the defaults the missing keys stand for.
	fs.appendFileSync(inbox.file, `${JSON.stringify({ id: "inb-00000000000000000000000000000001", createdAt: "2026-09-08T00:00:00.000Z", source: "loop:y", text: "legacy", runId: "r0", jobId: "j0", cwd: "/q", status: "new", claimedBy: "s0" })}\n`);
	fs.appendFileSync(inbox.file, `${JSON.stringify({ id: "inb-00000000000000000000000000000021", created_at: "2026-09-15T00:00:00.000Z", source: "loop:z", text: "from 0.21.0", trace_id: "r1", session_id: null, status: "new", job_id: "j1", cwd: "/r" })}\n`);
	const all = inbox.list();
	assert.deepEqual(
		all.map((e) => [e.id, e.run_id, e.kind, e.verified, e.dismiss_reason, e.claimed_by]),
		[
			[a.id, "run-1", "news", true, null, undefined],
			["inb-00000000000000000000000000000001", "r0", "news", null, null, "s0"],
			["inb-00000000000000000000000000000021", "r1", "news", null, null, undefined],
		],
	);
	assert.equal(all[0].session_id, "s1");
});

test("ids are <prefix>-<32 hex>", () => {
	assert.match(newId("cron"), /^cron-[0-9a-f]{32}$/);
});

test("owningSessionId: plain jobs created by a sub-agent bind to the parent session, loops to none", () => {
	assert.equal(owningSessionId(false, "child-session", "parent-session"), "parent-session");
	assert.equal(owningSessionId(false, "interactive-session", undefined), "interactive-session");
	assert.equal(owningSessionId(true, "any", "parent-session"), undefined);
});

test("sessionExists scans pi's sessions root; removeWhere drops jobs with their state and transcripts", async () => {
	const root = tmp("pi-loops-sess-");
	fs.mkdirSync(path.join(root, "--home-x-proj--"), { recursive: true });
	fs.writeFileSync(path.join(root, "--home-x-proj--", "2026-09-09T00-00-00-000Z_abc-123.jsonl"), "{}\n");
	assert.equal(sessionExists(root, "abc-123"), true);
	assert.equal(sessionExists(root, "nope"), false);
	assert.equal(sessionExists(path.join(root, "missing"), "abc-123"), false);
	// A session started from the browser front end is created by asking pi to switch to a path that
	// does not exist yet, and the id pi mints for it cannot be known in time to put in the name. The
	// header says what it is; believing the name parked every inject-and-run job in one of those,
	// and `/cron gc` deletes what this parks.
	fs.writeFileSync(
		path.join(root, "--home-x-proj--", "2026-09-09T00-01-00-000Z_11111111-2222-4333-8444-555555555555.jsonl"),
		`${JSON.stringify({ type: "session", version: 3, id: "minted-by-pi", timestamp: "t", cwd: "/home/x/proj" })}\n`,
	);
	assert.equal(sessionExists(root, "minted-by-pi"), true, "the header is the authority, not the file name");
	assert.equal(sessionExists(root, "11111111-2222-4333-8444-555555555555"), true, "and the name still answers on its own");
	// A link is not a session file pi wrote: its header is not read, wherever it points.
	const elsewhere = path.join(tmp("pi-loops-elsewhere-"), "s.jsonl");
	fs.writeFileSync(elsewhere, `${JSON.stringify({ type: "session", version: 3, id: "behind-a-link", timestamp: "t", cwd: "/home/x/proj" })}\n`);
	fs.symlinkSync(elsewhere, path.join(root, "--home-x-proj--", "2026-09-09T00-02-00-000Z_link.jsonl"));
	assert.equal(sessionExists(root, "behind-a-link"), false, "a link's header is not read");
	// A first line longer than the old 4 KB read, and than 16 KB: read as far as the conversation list reads it.
	fs.writeFileSync(path.join(root, "--home-x-proj--", "2026-09-09T00-03-00-000Z_unnamed.jsonl"), `${JSON.stringify({ type: "session", version: 3, id: "a-long-head", timestamp: "t", cwd: `/home/x/${"p".repeat(20_000)}` })}\n`);
	assert.equal(sessionExists(root, "a-long-head"), true, "a long first line still names its session");
	// Nothing in the directory claims to be this one, by either route — and saying so means reading
	// every file in it, which is where a fifo named like a session hangs `openSync` for ever. This
	// scan runs on the scheduler's leader tick; it does not get to block.
	if (process.platform !== "win32") {
		spawnSync("mkfifo", [path.join(root, "--home-x-proj--", "afifo.jsonl")]);
		fs.mkdirSync(path.join(root, "--home-x-proj--", "adirectory.jsonl"), { recursive: true });
	}
	const started = Date.now();
	assert.equal(sessionExists(root, "never-existed"), false);
	assert.ok(Date.now() - started < 5000, "and answers rather than waiting for a writer that never comes");
	const store = new JobStore(tmp("pi-loops-store-"));
	const a = await store.add({ id: newId("cron"), schedule: { kind: "every", ms: 1000 }, stateful: true, prompt: "p", cwd: "/", enabled: false, catchUp: true, createdAt: "t", runCount: 0, skippedOverlap: 0, lastError: "disabled: session x no longer exists" });
	const b = await store.add({ id: newId("cron"), schedule: { kind: "every", ms: 1000 }, stateful: true, prompt: "p", cwd: "/", enabled: true, catchUp: true, createdAt: "t", runCount: 0, skippedOverlap: 0 });
	store.writeState(a.id, "notes");
	const removed = await store.removeWhere((j) => !j.enabled, { purge: true });
	assert.deepEqual(removed.map((j) => j.id), [a.id]);
	assert.deepEqual(store.load().map((j) => j.id), [b.id]);
	assert.equal(fs.existsSync(store.statePath(a.id)), false);
});

test("removeWhere keeps state and transcripts unless the caller asks", async () => {
	const store = new JobStore(tmp("pi-loops-removewhere-"));
	const seed = async (name: string) => {
		const added = await store.add(job({ name }));
		store.writeState(added.id, "notes");
		const transcript = path.join(store.sessionDirFor(added.id), "x.jsonl");
		fs.writeFileSync(transcript, "t\n");
		return added;
	};
	const a = await seed("a");
	const b = await seed("b");
	const removed = await store.removeWhere((j) => j.id === a.id || j.id === b.id);
	assert.deepEqual(removed.map((j) => j.id).sort(), [a.id, b.id].sort());
	for (const j of [a, b]) {
		assert.ok(fs.existsSync(store.statePath(j.id)), "state survives a removeWhere that did not ask for a purge");
		assert.ok(fs.existsSync(path.join(store.sessionsDir, j.id)), "and so do its transcripts");
	}

	const c = await seed("c");
	const d = await seed("d");
	await store.removeWhere((j) => j.id === c.id || j.id === d.id, { purge: true });
	for (const j of [c, d]) {
		assert.equal(fs.existsSync(store.statePath(j.id)), false);
		assert.equal(fs.existsSync(path.join(store.sessionsDir, j.id)), false);
	}
});

test("an empty jobs.json is damage, not an empty store, and the last good copy is kept", async () => {
	const dir = tmp("pi-loops-empty-");
	const store = new JobStore(dir);
	const job: LoopJob = { id: "cron-keepme", schedule: { kind: "every", ms: 60_000 }, stateful: true, prompt: "irreplaceable", cwd: dir, enabled: true, catchUp: true, createdAt: new Date().toISOString(), runCount: 0, skippedOverlap: 0 };
	await store.add(job);
	await store.update("cron-keepme", (j) => {
		j.runCount = 1;
	});
	assert.ok(fs.existsSync(path.join(dir, "jobs.json.bak")), "a good copy is kept alongside");

	// A torn write / external truncation leaves the file empty.
	fs.writeFileSync(path.join(dir, "jobs.json"), "");
	assert.throws(() => store.load(), /is empty; restore it/, "an empty file must not read as 'no jobs'");
	// …and the next tick must not be able to overwrite it with an empty store.
	await assert.rejects(store.mutate((jobs) => ({ jobs, result: undefined })), /is empty/);
	assert.match(fs.readFileSync(path.join(dir, "jobs.json.bak"), "utf8"), /irreplaceable/, "the job is still recoverable");

	// Restoring the backup brings it back.
	fs.copyFileSync(path.join(dir, "jobs.json.bak"), path.join(dir, "jobs.json"));
	assert.equal(store.load()[0].id, "cron-keepme");

	// A machine that never had jobs still reads as empty and creates nothing.
	const fresh = new JobStore(tmp("pi-loops-fresh-"));
	assert.deepEqual(fresh.load(), []);
	await fresh.mutate((jobs) => ({ jobs, result: undefined }));
	assert.equal(fs.existsSync(path.join(fresh.jobsFile)), false);
});

test("spend() adds up what automation cost, by job and by window", () => {
	const dir = tmp("pi-loops-spend-");
	const store = new JobStore(dir);
	const at = (hoursAgo: number) => new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
	const rec = (jobId: string, cost: number, hoursAgo: number, checker?: number) => ({
		runId: `run-${jobId}-${hoursAgo}`, jobId, jobName: jobId === "cron-a" ? "nightly" : undefined, stateful: true, cwd: dir, pid: 1,
		startedAt: at(hoursAgo), finishedAt: at(hoursAgo), ok: true, findings: 0, droppedFindings: 0, stateUpdated: false,
		usage: { input: 1, output: 1, cost, turns: 1 }, ...(checker ? { checker: { runId: "c", ok: true, kept: 0, dropped: [], cost: checker, startedAt: at(hoursAgo), finishedAt: at(hoursAgo) } } : {}),
	});
	for (const r of [rec("cron-a", 0.05, 1, 0.02), rec("cron-a", 0.05, 2), rec("cron-b", 0.10, 3), rec("cron-a", 999, 72)]) store.appendRun(r as any);

	const day = store.spend(Date.now() - 24 * 3_600_000);
	assert.equal(day.runs, 3, "the 3-day-old run is outside the window");
	assert.ok(Math.abs(day.total - 0.22) < 1e-9, `${day.total} = 0.05+0.02 checker +0.05 +0.10`);
	assert.ok(Math.abs(day.byJob.get("cron-a")!.cost - 0.12) < 1e-9, "the checker's cost counts against its job");
	assert.equal(day.byJob.get("cron-a")!.name, "nightly");
	assert.equal(day.byJob.get("cron-b")!.runs, 1);

	assert.equal(store.spend(0).runs, 4, "all = everything still in the log");
	assert.equal(store.spend(Date.now() + 1000).runs, 0, "a window in the future is empty, not an error");
});

test("spend() counts a project's checks, under a line that names them as checks and not as a job", () => {
	const dir = tmp("pi-loops-spend-check-");
	const store = new JobStore(dir);
	const now = new Date().toISOString();
	const base = { stateful: false, pid: 1, startedAt: now, finishedAt: now, ok: true, findings: 0, droppedFindings: 0, stateUpdated: false, usage: { input: 1, output: 1, cost: 0.25, turns: 1 } };
	store.appendRun({ ...base, runId: "c1", jobId: "@check-web-0123abcd", cwd: path.join(dir, "web"), cause: "check" });
	store.appendRun({ ...base, runId: "c2", jobId: "@check-web-0123abcd", cwd: path.join(dir, "web"), cause: "push" });
	store.appendRun({ ...base, runId: "r1", jobId: "cron-a", cwd: dir, stateful: true });
	const day = store.spend(Date.now() - 3_600_000);
	assert.ok(Math.abs(day.total - 0.75) < 1e-9, "today's budget counts the checks");
	assert.deepEqual(day.byJob.get("@check-web-0123abcd"), { cost: 0.5, runs: 2, name: "checks of web" });
	assert.equal(day.byJob.get("cron-a")!.name, undefined, "a job with no name keeps none");
});

test("a run stamped with nonsense does not count against today's budget forever", () => {
	const dir = tmp("pi-loops-spend-nan-");
	const store = new JobStore(dir);
	store.appendRun({
		runId: "run-bad", jobId: "cron-a", stateful: true, cwd: dir, pid: 1,
		startedAt: "not a date", finishedAt: "not a date", ok: true, findings: 0, droppedFindings: 0, stateUpdated: false,
		usage: { input: 1, output: 1, cost: 99, turns: 1 },
	} as any);
	// Date.parse of that is NaN, and `NaN < since` is false — so a plain comparison would let this
	// one record sit above any cap for the rest of time and pause every job.
	assert.equal(store.spend(Date.now() - 3_600_000).total, 0);
	assert.equal(store.spend(Date.now() - 3_600_000).runs, 0);
});

test("what rotation drops still counts toward the day's spend", () => {
	const dir = tmp("pi-loops-spend-rot-");
	const store = new JobStore(dir);
	const now = new Date().toISOString();
	const rec = (n: number) => ({
		runId: `run-${n}`, jobId: "cron-a", stateful: true, cwd: dir, pid: 1,
		startedAt: now, finishedAt: now, ok: true, findings: 0, droppedFindings: 0, stateUpdated: false,
		// A wide `notes` field is what actually makes the log cross 1 MB in a handful of records.
		notes: "x".repeat(4_000), usage: { input: 1, output: 1, cost: 0.01, turns: 1 },
	});
	const midnight = new Date(); midnight.setHours(0, 0, 0, 0);
	// Rotation halves the file as soon as it passes 1 MB, so the size never climbs past that —
	// what says it happened is the log holding fewer records than were appended.
	let n = 0;
	let kept = 0;
	while (n < 2_000) {
		store.appendRun(rec(n++) as any);
		if (n % 50 === 0) {
			kept = store.allRuns().length;
			if (kept < n) break;
		}
	}
	assert.ok(kept < n, `rotation happened: ${kept} of ${n} records left`);
	const spend = store.spend(midnight.getTime());
	assert.ok(spend.rotated > 0, "the dropped records were folded into a ledger rotation cannot eat");
	assert.ok(Math.abs(spend.total - n * 0.01) < 1e-6, `${spend.total} still adds up to all ${n} runs`);
	// Yesterday's folded total must not leak into a window that starts today.
	assert.equal(store.spend(Date.now() + 86_400_000).total, 0);
});

test("a holder that overran the stale window does not delete the next holder's lock", async () => {
	const dir = tmp("pi-loops-lockown-");
	const lock = path.join(dir, "x.lock");
	const order: string[] = [];

	// A holds the lock far longer than staleMs, so B breaks it and takes over.
	const a = withFileLock(lock, async () => {
		order.push("a-in");
		await new Promise((r) => setTimeout(r, 400));
		order.push("a-out");
	}, { staleMs: 50, timeoutMs: 2000 });
	await new Promise((r) => setTimeout(r, 120));
	const b = withFileLock(lock, async () => {
		order.push("b-in");
		await new Promise((r) => setTimeout(r, 400));
		// While B works, A finishes and its `finally` runs. It must not remove B's lock.
		assert.ok(fs.existsSync(lock), "B still holds a lock when A releases");
		order.push("b-out");
	}, { staleMs: 50, timeoutMs: 2000 });
	await Promise.all([a, b]);
	assert.deepEqual(order, ["a-in", "b-in", "a-out", "b-out"]);
	assert.equal(fs.existsSync(lock), false, "and the real holder's release does remove it");
});


test("a host stamp an older build left in jobs.json is ignored on read and gone on the next write", async () => {
	const dir = tmp("pi-loops-store-");
	const job = { id: "cron-" + "a".repeat(32), schedule: { kind: "every", everyMs: 60_000 }, stateful: true, prompt: "p", cwd: dir, enabled: true, catchUp: true, createdAt: new Date().toISOString(), runCount: 0, skippedOverlap: 0, host: "the-old-laptop" };
	fs.writeFileSync(path.join(dir, "jobs.json"), JSON.stringify({ version: JOBS_FILE_VERSION, jobs: [job] }));
	const store = new JobStore(dir);
	const loaded = store.load();
	assert.equal(loaded.length, 1);
	assert.equal((loaded[0] as any).host, undefined, "pi-loops runs on one machine; the stamp means nothing");
	await store.update(loaded[0].id, (j) => void (j.enabled = false));
	assert.ok(!fs.readFileSync(path.join(dir, "jobs.json"), "utf8").includes("the-old-laptop"), "and it does not survive a write");
});

test("a dismiss with a reason is kept on the entry, a bare dismiss and a claim keep none, and [reported] shows the loop each with its reason", async () => {
	const inbox = new Inbox(tmp("pi-loops-test-"));
	const a = await inbox.append({ source: "cron:x", text: "finding a", run_id: "r1", job_id: "job-x", cwd: "/" });
	const b = await inbox.append({ source: "cron:x", text: "finding b", run_id: "r1", job_id: "job-x", cwd: "/" });
	const c = await inbox.append({ source: "cron:y", text: "finding c", run_id: "r2", job_id: "job-y", cwd: "/" });
	const d = await inbox.append({ source: "cron:x", text: "finding d", run_id: "r1", job_id: "job-x", cwd: "/" });
	await answersOver(inbox).say(a.id, "no", { by: "cli" }, { reason: "  that file is\n generated  " });
	await answersOver(inbox).say(b.id, "no", { by: "cli" });
	await answersOver(inbox).say(c.id, "no", { by: "cli" }, { reason: "other loop's business" });
	await answersOver(inbox).say(d.id, "yes", { by: "cli" }, { reason: "a claim carries no reason" });
	const raw = fs.readFileSync(inbox.file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
	assert.equal(raw[0].dismiss_reason, "that file is generated", "collapsed to one line, on disk under its documented name");
	assert.ok(raw[0].dismissed_at);
	assert.equal(raw[1].dismiss_reason, null);
	assert.ok(raw[1].dismissed_at, "a bare dismiss is still stamped");
	assert.equal(raw[3].dismiss_reason, null, "only a dismiss records a reason");
	const day = raw[0].dismissed_at.slice(5, 10);
	assert.deepEqual(reportedFor(inbox.list(), "job-x", Date.now()).sort(), [`- ${day} dismissed ("that file is generated"): finding a`, `- ${day} dismissed: finding b`, `- ${raw[3].created_at.slice(5, 10)} claimed: finding d`].sort(), "this loop's findings only, each with what the person did");
});

test("piAgentDir gives pi's own answer, so the CLI need not load pi's SDK to find the loops directory", () => {
	const before = process.env.PI_CODING_AGENT_DIR;
	try {
		for (const value of [undefined, "/abs/agent", "~", "~/elsewhere/agent", "relative/agent"]) {
			if (value === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = value;
			assert.equal(piAgentDir(), getAgentDir(), String(value));
		}
	} finally {
		if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = before;
	}
});

test("appendRunOnce serializes the check with the append and returns the one stored record.", () => {
	const store = new JobStore(tmp("pi-loops-runlog-"));
	const record: RunRecord = { runId: "once", jobId: "j", stateful: true, cwd: "/", pid: 1, startedAt: "2026-01-01T00:00:00Z", finishedAt: "2026-01-01T00:00:01Z", ok: true, findings: 0, droppedFindings: 0, stateUpdated: false };
	const append = () => store.appendRunOnce((records) => records.some((item) => item.runId === record.runId) ? undefined : record);
	assert.deepEqual(append(), record);
	assert.equal(append(), undefined);
	assert.deepEqual(store.allRuns(), [record]);
});

test("[null-run-line] listRuns drops non-object JSON and budgetState still counts valid daily spend.", () => {
	const dir = tmp("pi-loops-runlog-");
	const store = new JobStore(dir);
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(store.runsFile, `null\n7\n"x"\n[]\n`);
	const record: RunRecord = { runId: "r", jobId: "j", stateful: true, cwd: "/", pid: 1, startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), ok: true, findings: 0, droppedFindings: 0, stateUpdated: false, usage: { input: 0, output: 0, cost: 0.75, turns: 1 } };
	store.appendRun(record);
	assert.deepEqual(store.listRuns(), [record]);
	assert.deepEqual(budgetState(store, 0.5, Date.now()), { spent: 0.75, cap: 0.5, over: true });
});

test("a proposal is stored with enabled false and its conversation, and JobStore.enable leaves it for its answer", async () => {
	const store = new JobStore(tmp("pi-loops-store-proposal-"));
	const proposed = { at: new Date().toISOString(), session: "s" };
	await store.add({ id: "cron-p", name: "pr-watch", schedule: { kind: "every", ms: 600_000 }, stateful: true, prompt: "look", cwd: "/", enabled: false, catchUp: true, createdAt: new Date().toISOString(), proposed });
	assert.deepEqual(store.load()[0].proposed, proposed, "jobs.json keeps it");
	const after = await store.enable("cron-p");
	assert.deepEqual([after?.enabled, after?.proposed], [false, proposed]);
});

test("[run-records-of] the run log's one reading: each line that is a JSON object, past a torn line, a blank one and one that is no object", async () => {
	const { runRecordsOf } = await import("../src/store.ts");
	const text = `{"runId":"a","jobId":"j"}\n{"runId":"b","jo\n\nnull\n[1]\n42\n{"runId":"c","jobId":"k"}\n`;
	assert.deepEqual(runRecordsOf(text).map((r) => r.runId), ["a", "c"]);
	assert.deepEqual(runRecordsOf(""), []);
});
