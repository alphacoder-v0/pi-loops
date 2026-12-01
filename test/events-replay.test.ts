import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmp } from "./tmp.ts";
import { UsageError, runCli } from "../src/cli.ts";
import { CHECK_SOURCE } from "../src/check-tick.ts";
import { EventLog } from "../src/events.ts";
import { checkLane, loopLane } from "../src/lane.ts";
import { pushRowId, pushTrigger, writePush } from "../src/push.ts";
import { RequestStore } from "../src/requests.ts";
import { stamp } from "../src/schedule.ts";
import { JobStore, type LoopJob } from "../src/store.ts";
import { TriggerStore } from "../src/triggers.ts";

const JOB = "cron-0123456789abcdef0123456789abcdef";
const BY = { pid: 1, instance: "bg", version: "0" };
const note = (key: string) => JSON.stringify({ method: "ci/build", params: { _meta: { pi_dedup_key: key, pi_summary: "build red" } } });

/** A loops directory and the CLI pointed at it, as a shell would run `pi-loops`. */
function shell() {
	const root = tmp("pi-loops-replay-");
	const dir = path.join(root, "loops");
	fs.mkdirSync(dir);
	const run = async (argv: string[]): Promise<{ code: number; lines: string[] }> => {
		const lines: string[] = [];
		const saved = { dir: process.env.PI_LOOPS_DIR, agent: process.env.PI_CODING_AGENT_DIR };
		process.env.PI_LOOPS_DIR = dir;
		process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
		try {
			const code = await runCli(argv, (l) => lines.push(l));
			return { code, lines };
		} finally {
			for (const [k, v] of [["PI_LOOPS_DIR", saved.dir], ["PI_CODING_AGENT_DIR", saved.agent]] as const) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		}
	};
	const replay = async (id: string) => {
		const result = await run(["events", "replay", id]);
		// Two replays in one millisecond would derive one id.
		await new Promise((resolve) => setTimeout(resolve, 2));
		return result;
	};
	return { root, dir, run, replay, events: new EventLog(dir, "background"), requests: new RequestStore(dir), rules: new TriggerStore(dir), jobs: new JobStore(dir) };
}

test("[events-replay] a push is replayed as a row in each project with an enabled rule, naming the event, though its first row is there; a second replay writes a second row", async () => {
	const s = shell();
	const a = tmp("replay-a-");
	const b = tmp("replay-b-");
	await s.rules.add({ condition: "a build fails", action: "say so", cwd: a });
	await s.rules.add({ condition: "a build fails", action: "say so", cwd: b });
	const event = s.events.append("mcp:ci", note("k1"));
	const trigger = pushTrigger(event)!;
	writePush(s.requests, { event, key: trigger.idempotencyKey, policy: trigger.replacementPolicy, label: "ci / build", sourceLabel: trigger.sourceLabel, project: a, earlier: [], done: () => false, createdBy: BY, now: Date.now() });

	const first = await s.replay(event.id);
	assert.equal(first.code, 0);
	assert.equal(first.lines[0], `replayed ${event.id}: 2 row(s) in ${[checkLane(a), checkLane(b)].join(", ")}`);
	const rowsA = s.requests.list(checkLane(a)!);
	assert.equal(rowsA.length, 2, "the first row and the replay's");
	const replayed = rowsA.find((r) => r.id !== pushRowId(event.id, a))!;
	assert.deepEqual([replayed.source, replayed.mode, replayed.payload?.events, replayed.payload?.cwd], ["push:mcp:ci", "unattended", [event.id], a]);
	assert.deepEqual(s.requests.list(checkLane(b)!).map((r) => r.payload?.events), [[event.id]]);

	assert.equal((await s.replay(event.id)).code, 0);
	const again = s.requests.list(checkLane(a)!);
	assert.equal(again.length, 3, "a second replay is a second row");
	assert.equal(new Set(again.map((r) => r.id)).size, 3);
});

test("[events-replay] a rule's gate reading is replayed as one check of that rule, a loop's as one run of that loop, each naming the event", async () => {
	const s = shell();
	const project = tmp("replay-p-");
	const rule = await s.rules.add({ condition: "the queue is long", action: "say so", cwd: project });
	const ruleEvent = s.events.append(`gate:${rule.id}`, "reading");
	await s.jobs.add({ id: JOB, schedule: { kind: "every", ms: 3_600_000 }, stateful: true, prompt: "look at the queue", cwd: project, enabled: true, catchUp: false, createdAt: stamp(Date.now()), runCount: 0, skippedOverlap: 0 } as LoopJob);
	const loopEvent = s.events.append(`gate:${JOB}`, "reading");

	const check = await s.replay(ruleEvent.id);
	assert.equal(check.code, 0);
	assert.equal(check.lines[0], `replayed ${ruleEvent.id}: 1 row(s) in ${checkLane(project)}`);
	const [row] = s.requests.list(checkLane(project)!);
	assert.deepEqual([row.source, row.payload?.rules, row.payload?.events], [CHECK_SOURCE, [rule.id], [ruleEvent.id]]);
	await s.replay(ruleEvent.id);
	assert.equal(s.requests.list(checkLane(project)!).length, 2, "a second replay is a second check");

	const run = await s.replay(loopEvent.id);
	assert.equal(run.code, 0);
	const lane = loopLane(JOB)!;
	assert.equal(run.lines[0], `replayed ${loopEvent.id}: 1 row(s) in ${lane}`);
	const [loopRow] = s.requests.list(lane);
	assert.deepEqual([loopRow.source, loopRow.mode, loopRow.payload?.events], [`cron-run:${JOB}`, "unattended", [loopEvent.id]], "a run, not a slot");
	await s.replay(loopEvent.id);
	assert.equal(s.requests.list(lane).length, 2, "a second replay is a second run");
});

test("[events-replay] an unknown id, an event that is no push or gate reading, a push no rule checks and a gate whose rule or job is gone are each refused in one line", async () => {
	const s = shell();
	const push = s.events.append("mcp:ci", note("k1"));
	const goneRule = s.events.append("gate:dyn-0123456789abcdef0123456789abcdef", "reading");
	const goneJob = s.events.append(`gate:${JOB}`, "reading");
	fs.appendFileSync(path.join(s.dir, "events.jsonl"), `${JSON.stringify({ id: "evt-hand", received_at: stamp(Date.now()), source: "file:notes", receiver: { pid: 1, kind: "background" }, raw: "x" })}\n`);
	// A push a window stored is one it put in its chat; so is one from a server mcp.toml says injects.
	const injected = new EventLog(s.dir, "window").append("mcp:ci", note("k2"));
	fs.writeFileSync(path.join(s.dir, "mcp.toml"), `[[server]]\nname = "feed"\nkind = "stdio"\ncommand = "true"\ninject_summary = true\n`);
	const fed = s.events.append("mcp:feed", note("k3"));
	const cases: [string, string][] = [
		[injected.id, `event ${injected.id} is a push from ci that injects into a chat: a replay writes no row for it`],
		[fed.id, `event ${fed.id} is a push from feed that injects into a chat: a replay writes no row for it`],
		["evt-nope", "no event evt-nope in events.jsonl"],
		["evt-hand", "event evt-hand is from file:notes: only a push (mcp:) or a gate reading (gate:) is replayed"],
		[push.id, `event ${push.id}: no project has an enabled rule that checks a push`],
		[goneRule.id, `event ${goneRule.id}: rule dyn-0123456789abcdef0123456789abcdef is gone`],
		[goneJob.id, `event ${goneJob.id}: job ${JOB} is gone`],
	];
	for (const [id, line] of cases) assert.deepEqual(await s.replay(id), { code: 1, lines: [line] }, id);
	assert.deepEqual(fs.readdirSync(s.dir).filter((f) => f.startsWith("requests")).flatMap((d) => fs.readdirSync(path.join(s.dir, d))), [], "nothing written");
});

test("[events-replay] a loop's gate reading is refused while the loop is proposed or disabled, in the words /cron run and /triggers run use, and writes no row", async () => {
	const s = shell();
	const project = tmp("replay-off-");
	const base = { schedule: { kind: "every", ms: 3_600_000 }, stateful: true, prompt: "look", cwd: project, catchUp: false, createdAt: stamp(Date.now()), runCount: 0, skippedOverlap: 0 };
	const off = "cron-" + "1".repeat(32);
	const proposed = "cron-" + "2".repeat(32);
	await s.jobs.add({ ...base, id: off, name: "queue-watch", enabled: false } as LoopJob);
	await s.jobs.add({ ...base, id: proposed, enabled: false, proposed: true } as LoopJob);
	const offEvent = s.events.append(`gate:${off}`, "reading");
	const proposedEvent = s.events.append(`gate:${proposed}`, "reading");
	assert.deepEqual(await s.replay(offEvent.id), { code: 1, lines: [`event ${offEvent.id}: queue-watch is disabled — /cron enable queue-watch first`] });
	assert.deepEqual(await s.replay(proposedEvent.id), { code: 1, lines: [`event ${proposedEvent.id}: ${proposed} is proposed and waits for your yes: /cron enable ${proposed} asks again`] });
	assert.deepEqual([s.requests.list(loopLane(off)!), s.requests.list(loopLane(proposed)!)], [[], []], "nothing written");
});

test("[events-replay] a project's own server's push is replayed in that project only; one its server injected is refused", async () => {
	const s = shell();
	const a = path.join(s.dir, "a");
	const b = path.join(s.dir, "b");
	fs.mkdirSync(a);
	fs.mkdirSync(b);
	const rules = new TriggerStore(s.dir);
	await rules.add({ condition: "c", action: "x", cwd: a });
	await rules.add({ condition: "c", action: "x", cwd: b });
	const own = s.events.append("mcp:repo", note("k1"), { project: a, delivery: "sub_agent" });
	const fed = s.events.append("mcp:repo", note("k2"), { project: a, delivery: "inject_summary" });
	const out = await s.replay(own.id);
	assert.equal(out.code, 0, out.lines.join("\n"));
	assert.equal(new RequestStore(s.dir).list(checkLane(a)!).length, 1);
	assert.deepEqual(new RequestStore(s.dir).list(checkLane(b)!), [], "the other project's rules never see it");
	assert.deepEqual(await s.replay(fed.id), { code: 1, lines: [`event ${fed.id} is a push from repo that injects into a chat: a replay writes no row for it`] });
});

test("[events-list] an empty log is named and exits successfully", async () => {
	const s = shell();
	assert.deepEqual(await s.run(["events", "list"]), { code: 0, lines: ["no events in events.jsonl"] });
});

test("[events-list] lists newest first, screens source text and shows only stored projects", async () => {
	const s = shell();
	const one = s.events.append("mcp:build", "x", { project: "/project/one" });
	const two = s.events.append("gate:rule", "x");
	const three = s.events.append("mcp:\u001b[31mx", "x", { project: "/project/two" });
	const result = await s.run(["events", "list"]);
	assert.equal(result.code, 0);
	assert.equal(result.lines.length, 3);
	assert.ok(result.lines[0].startsWith(`${three.id}  `));
	assert.match(result.lines[0], /mcp: \[31mx  \/project\/two$/);
	assert.ok(result.lines[1].startsWith(`${two.id}  `));
	assert.match(result.lines[1], /gate:rule$/);
	assert.ok(result.lines[2].startsWith(`${one.id}  `));
	assert.match(result.lines[2], /mcp:build  \/project\/one$/);
	assert.ok(!result.lines.join("\n").includes("\u001b"));
});

test("[events-list] limit counts, invalid limits and replay limits are handled", async () => {
	const s = shell();
	s.events.append("gate:first", "x");
	s.events.append("gate:second", "x");
	s.events.append("gate:third", "x");
	const limited = await s.run(["events", "list", "--limit", "2"]);
	assert.equal(limited.lines.length, 3);
	assert.equal(limited.lines[2], "… 1 more (--limit 3 lists them all)");
	for (const limit of ["0", "x"]) {
		await assert.rejects(s.run(["events", "list", "--limit", limit]), (err: unknown) => err instanceof Error && err.message === `--limit takes a whole number of events ≥ 1; got ${JSON.stringify(limit)}`);
	}
	await assert.rejects(s.run(["events", "replay", "evt-missing", "--limit", "2"]), (err: unknown) => err instanceof Error && err.message === "events replay does not take --limit");
});

test("[events-replay] a unique id prefix replays the same event", async () => {
	const s = shell();
	const project = tmp("replay-prefix-");
	await s.rules.add({ condition: "c", action: "x", cwd: project });
	const event = s.events.append("mcp:ci", note("prefix"));
	const full = await s.replay(event.id);
	const prefix = await s.replay(event.id.slice(0, -2));
	assert.equal(full.code, 0);
	assert.equal(prefix.code, 0);
	assert.match(prefix.lines[0], new RegExp(`^replayed ${event.id}: 1 row\\(s\\)`));
	assert.equal(s.requests.list(checkLane(project)!).length, 2);
});

test("[events-replay] an ambiguous id prefix names each match and writes no row", async () => {
	const s = shell();
	const record = (id: string, seq: number) => ({ id, received_at: stamp(Date.now()), seq, source: "mcp:ci", receiver: { pid: 1, kind: "background" }, raw: note(id) });
	fs.writeFileSync(path.join(s.dir, "events.jsonl"), `${JSON.stringify(record("evt-shared-a", 1))}\n${JSON.stringify(record("evt-shared-b", 2))}\n`);
	const result = await s.run(["events", "replay", "evt-shared"]);
	assert.deepEqual(result, { code: 1, lines: ["evt-shared is a prefix of 2 events; give more of the id:", "  evt-shared-b", "  evt-shared-a"] });
	assert.equal(fs.existsSync(path.join(s.dir, "requests")), false);
});

test("[events-replay] an exact id wins over a prefix it shares; blank is a usage mistake; matches and refusals are screened", async () => {
	const s = shell();
	const record = (id: string, seq: number) => ({ id, received_at: stamp(Date.now()), seq, source: "mcp:ci", receiver: { pid: 1, kind: "background" }, raw: note(id) });
	fs.writeFileSync(path.join(s.dir, "events.jsonl"), `${JSON.stringify(record("evt-a", 1))}\n`);
	// One event: a blank ref would match it as a prefix of everything, and replay it (a model call).
	await assert.rejects(s.run(["events", "replay", " "]), (err: unknown) => err instanceof UsageError && err.message === "events replay needs an event id");
	fs.appendFileSync(path.join(s.dir, "events.jsonl"), `${JSON.stringify(record("evt-ab", 2))}\n${JSON.stringify(record("evt-ac\u001b]0;pwn\u0007", 3))}\n`);
	const exact = await s.run(["events", "replay", "evt-a"]);
	assert.ok(!exact.lines.some((l) => /is a prefix of/.test(l)), `evt-a is the event evt-a, not a prefix of three: ${JSON.stringify(exact.lines)}`);
	const many = await s.run(["events", "replay", "evt-"]);
	assert.equal(many.code, 1);
	assert.ok(many.lines.length === 4 && many.lines.every((l) => !/[\u0000-\u001f\u007f-\u009f]/.test(l)), JSON.stringify(many.lines));
	const none = await s.run(["events", "replay", "evt-zz\u001b[2J"]);
	assert.deepEqual([none.code, /[\u0000-\u001f]/.test(none.lines.join(""))], [1, false], JSON.stringify(none.lines));
});

test("[events-list] an event whose receipt time does not parse is shown as ? and sorted as the oldest", async () => {
	const s = shell();
	const record = (id: string, received_at: string) => ({ id, received_at, seq: 0, source: "mcp:ci", receiver: { pid: 1, kind: "background" }, raw: "{}" });
	fs.writeFileSync(path.join(s.dir, "events.jsonl"), [record("evt-bad", "bogus"), record("evt-old", "2020-01-01T00:00:00.000Z"), record("evt-new", "2021-01-01T00:00:00.000Z")].map((r) => JSON.stringify(r)).join("\n") + "\n");
	const listed = await s.run(["events", "list"]);
	assert.deepEqual(listed.lines.map((l) => l.split("  ")[0]), ["evt-new", "evt-old", "evt-bad"]);
	assert.equal(listed.lines[2].split("  ")[1], "?");
});

test("[event-log] newest sorts by sequence then receipt time and counts a rotated copy once", () => {
	const dir = tmp("pi-loops-events-newest-");
	const keep = new Set<string>();
	const log = new EventLog(dir, "background", { maxBytes: 700, keep: () => keep });
	const first = log.append("gate:first", "a".repeat(200));
	keep.add(first.id);
	log.append("gate:second", "b".repeat(200));
	log.append("gate:third", "c".repeat(200));
	assert.ok(fs.existsSync(path.join(dir, "events.1.jsonl")));
	const duplicate = { ...first, seq: 0, received_at: "2020-01-01T00:00:00.000Z" };
	const sameSeqOld = { ...first, id: "evt-same-old", seq: 9, received_at: "2020-01-01T00:00:00.000Z" };
	const sameSeqNew = { ...first, id: "evt-same-new", seq: 9, received_at: "2021-01-01T00:00:00.000Z" };
	fs.appendFileSync(path.join(dir, "events.jsonl"), `${JSON.stringify(duplicate)}\n${JSON.stringify(sameSeqOld)}\n${JSON.stringify(sameSeqNew)}\n`);
	const newest = log.newest();
	assert.equal(newest.filter((event) => event.id === first.id).length, 1);
	assert.ok(newest.findIndex((event) => event.id === "evt-same-new") < newest.findIndex((event) => event.id === "evt-same-old"));
	assert.ok(newest.findIndex((event) => event.seq === 3) < newest.findIndex((event) => event.seq === 2));
});
