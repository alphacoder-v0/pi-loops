import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { tmp } from "./tmp.ts";
import { HOLD_ENDED, HOLD_FILE, HOLD_FIRST, type HoldWatch, holdGapMs, holdLine, holdLineForNoUi, holdRider, holdSaid, holdUpgrade, olderBackground, olderPids, olderRunningLine, olderStillRunning, resumeUpgrade, upgradeHeld, watchHold } from "../src/upgrade-hold.ts";
import { psName } from "../src/host-control.ts";
import { procStart, procStartedAt } from "../src/lease.ts";
import { PAUSED_WHY, RunList } from "../src/run-list.ts";
import { DEFAULT_TICK_MS } from "../src/ticker.ts";

const NOW = Date.parse("2026-11-26T12:00:00.000Z");
/** An entry as pi-loops 0.22.8 writes it under `presence/`. */
function presence(dir: string, name: string, over: Record<string, unknown> = {}): void {
	fs.mkdirSync(path.join(dir, "presence"), { recursive: true });
	fs.writeFileSync(path.join(dir, "presence", name), JSON.stringify({ pid: 4242, host: os.hostname(), instance: "i", cwd: "/p", kind: "interactive", heartbeatAt: new Date(NOW - 10_000).toISOString(), ...over }));
}

test("[upgrade-hold] the pause holds while its file is there; resume removes it, and a second resume says nothing was paused", () => {
	const dir = tmp();
	assert.equal(upgradeHeld(dir), false);
	holdUpgrade(dir, NOW);
	assert.equal(upgradeHeld(dir), true);
	assert.deepEqual(resumeUpgrade(dir, NOW, () => false), { resumed: true, held: true });
	assert.equal(upgradeHeld(dir), false);
	assert.deepEqual(resumeUpgrade(dir, NOW, () => false), { resumed: true, held: false });
});

test("[upgrade-hold] a hold file that is not a regular file holds nothing, and reading it does not block", { skip: process.platform === "win32" }, () => {
	const dir = tmp();
	assert.equal(spawnSync("mkfifo", [path.join(dir, HOLD_FILE)]).status, 0, "mkfifo");
	assert.equal(upgradeHeld(dir), false);
});

test("[upgrade-hold] resume refuses while pi-loops 0.22 still runs here, by a fresh presence entry of a live pid on this machine", () => {
	const dir = tmp();
	holdUpgrade(dir, NOW);
	presence(dir, "a.json");
	presence(dir, "b.json", { pid: 4343, kind: "host" });
	const refused = resumeUpgrade(dir, NOW, () => true);
	assert.deepEqual(refused, { resumed: false, olderPids: [4242, 4343] });
	assert.equal(upgradeHeld(dir), true, "still paused");
	assert.equal(olderRunningLine([4242, 4343]), "an older pi-loops still runs here (pid 4242, 4343): close that pi, or end it (kill 4242 4343). The pause ends by itself once no older pi-loops is seen here.");
	assert.deepEqual(resumeUpgrade(dir, NOW, () => false), { resumed: true, held: true }, "the pids are gone: it resumes");
});

test("[upgrade-hold] a stale, future, dead, leasing, foreign, torn, oversized or non-regular presence entry is not pi-loops 0.22 running here", { skip: process.platform === "win32" }, () => {
	const dir = tmp();
	presence(dir, "stale.json", { heartbeatAt: new Date(NOW - 91_000).toISOString() });
	presence(dir, "future.json", { heartbeatAt: new Date(NOW + 91_000).toISOString() });
	presence(dir, "leasing.json", { leases: true });
	presence(dir, "elsewhere.json", { host: "another-machine" });
	presence(dir, "zero.json", { pid: 0 });
	fs.writeFileSync(path.join(dir, "presence", "torn.json"), "{not json");
	fs.writeFileSync(path.join(dir, "presence", "big.json"), JSON.stringify({ pid: 4242, host: os.hostname(), heartbeatAt: new Date(NOW).toISOString(), cwd: "x".repeat(20_000) }));
	assert.equal(spawnSync("mkfifo", [path.join(dir, "presence", "fifo.json")]).status, 0, "mkfifo");
	fs.symlinkSync("/dev/zero", path.join(dir, "presence", "zero-link.json"));
	// The pids are alive and are not pi: another program got the number of a pi that went away.
	assert.deepEqual(olderStillRunning(dir, NOW, () => true, () => false), []);
	presence(dir, "dead.json");
	assert.deepEqual(olderStillRunning(dir, NOW, () => false, () => true), [], "a pid that is gone");
	assert.deepEqual(olderStillRunning(tmp(), NOW, () => true), [], "no presence directory");
});

test("[upgrade-hold] the pi that wrote a presence entry is pi-loops 0.22 running here however old its heartbeat is; a process that started after the heartbeat is not that pi", () => {
	const dir = tmp();
	// Stopped with Ctrl-Z ten minutes ago, or its event loop held up: it writes no heartbeat, and checks its rules again when it goes on.
	const beat = NOW - 10 * 60_000;
	presence(dir, "old.json", { heartbeatAt: new Date(beat).toISOString() });
	const before = () => beat - 60 * 60_000;
	assert.deepEqual(olderStillRunning(dir, NOW, () => true, () => true, before), [4242], "a live pi that started before its heartbeat");
	assert.deepEqual(olderStillRunning(dir, NOW, () => true, () => false, before), [], "the pid is another program's now");
	assert.deepEqual(olderStillRunning(dir, NOW, () => true, () => undefined, before), [], "a command line that cannot be read: the heartbeat's age decides, as it did");
	assert.deepEqual(olderStillRunning(dir, NOW, () => false, () => true, before), [], "a pid that is gone");
	// The 0.22 window ended without removing its entry, and the number went to a process that is a pi
	// too: the person's new window. Counted, it would hold the pause for as long as that window is open.
	assert.deepEqual(olderStillRunning(dir, NOW, () => true, () => true, () => beat + 1), [], "a pi that started after the heartbeat got the pid later");
	assert.deepEqual(olderStillRunning(dir, NOW, () => true, () => true, () => beat + 5 * 60_000), [], "minutes later");
	assert.deepEqual(olderStillRunning(dir, NOW, () => true, () => true, () => undefined), [], "a start time that cannot be read: the heartbeat's age decides");
	presence(dir, "old.json");
	assert.deepEqual(olderStillRunning(dir, NOW, () => true, () => false, () => NOW), [4242], "a fresh heartbeat counts, whatever the command line and the start time say");
});

test("[upgrade-hold] a process is a pi by its name alone where only ps can say: a pi among another command's arguments is not one", { skip: process.platform === "win32" }, async () => {
	const named = spawn(process.execPath, ["-e", 'process.title = "pi"; console.log("ready"); setInterval(() => {}, 1000);'], { stdio: ["ignore", "pipe", "ignore"] });
	// As `ssh pi` or `tmux attach -t pi`: the word is an argument.
	const argument = spawn(process.execPath, ["-e", 'console.log("ready"); setInterval(() => {}, 1000);', "pi"], { stdio: ["ignore", "pipe", "ignore"] });
	try {
		await Promise.all([once(named.stdout!, "data"), once(argument.stdout!, "data")]);
		assert.equal(psName(named.pid!), "pi");
		assert.notEqual(psName(argument.pid!), "pi");
		assert.equal(typeof psName(argument.pid!), "string");
	} finally {
		named.kill("SIGKILL");
		argument.kill("SIGKILL");
	}
	await once(named, "exit");
	assert.equal(psName(named.pid!), undefined, "a process that is gone has no name");
});

test("[upgrade-hold] a process's start time is read as a time: just before a process this test started, and not for one that is gone", { skip: process.platform !== "linux" && process.platform !== "darwin" }, async () => {
	const before = Date.now();
	const child = spawn(process.execPath, ["-e", 'console.log("ready"); setInterval(() => {}, 1000);'], { stdio: ["ignore", "pipe", "ignore"] });
	try {
		await once(child.stdout!, "data");
		const started = procStartedAt(child.pid!);
		// The system gives it in whole seconds or from a boot time in whole seconds: up to a second early, never after the process ran.
		assert.ok(started !== undefined && started > before - 2_000 && started <= Date.now(), `started ${started}, spawned at ${before}, now ${Date.now()}`);
	} finally {
		child.kill("SIGKILL");
	}
	await once(child, "exit");
	assert.equal(procStartedAt(child.pid!), undefined);
});

test("[upgrade-hold] a pi that is stopped (Ctrl-Z) holds the pause through every look, with a heartbeat ten minutes old", { skip: process.platform === "win32" }, async () => {
	// A process that names itself as pi does (`process.title`), then stopped as a shell stops a job.
	const pi = spawn(process.execPath, ["-e", 'process.title = "pi"; console.log("ready"); setInterval(() => {}, 1000);'], { stdio: ["ignore", "pipe", "ignore"] });
	try {
		await once(pi.stdout!, "data");
		process.kill(pi.pid!, "SIGSTOP");
		const dir = tmp();
		// Its last heartbeat is from after its start, as every heartbeat of a pi is, and ten minutes old at each look.
		const beat = Date.now();
		const now = beat + 10 * 60_000;
		holdUpgrade(dir, now);
		presence(dir, "stopped.json", { pid: pi.pid, heartbeatAt: new Date(beat).toISOString() });
		assert.deepEqual(olderStillRunning(dir, now), [pi.pid]);
		assert.equal(holdSaid(dir, now), holdLine([pi.pid!]), "one look of a command a person runs");
		const TICK = DEFAULT_TICK_MS;
		let watch: HoldWatch = {};
		for (const at of [now, now + TICK, now + 2 * TICK]) watch = watchHold(dir, watch, at, holdGapMs(TICK)).watch;
		assert.equal(upgradeHeld(dir), true, "three ticks");
		// It is closed: the pause ends as before.
		pi.kill("SIGKILL");
		await once(pi, "exit");
		assert.equal(holdSaid(dir, now + 3 * TICK), undefined);
		assert.equal(upgradeHeld(dir), false);
	} finally {
		pi.kill("SIGKILL");
	}
});

test("[upgrade-hold] resume refuses while an older pi-loops in the background still runs here, by host-service.json; a newer one, a dead one or a recycled pid is not it", () => {
	const dir = tmp();
	holdUpgrade(dir, NOW);
	const service = (over: Record<string, unknown>) => fs.writeFileSync(path.join(dir, "host-service.json"), JSON.stringify({ v: 1, pid: process.pid, procStart: procStart(process.pid), version: "0.22.8", startedAt: "x", entry: "e", node: "n", dir, socket: "s", token: "t", ...over }));
	// 0.22.8: lower than any version this is tested at (the release bumps package.json to 0.24.3).
	service({});
	assert.equal(olderBackground(dir, () => true), process.pid);
	assert.deepEqual(resumeUpgrade(dir, NOW, () => true), { resumed: false, olderPids: [process.pid] });
	service({ version: "99.0.0" });
	assert.equal(olderBackground(dir, () => true), undefined, "a newer one");
	service({});
	assert.equal(olderBackground(dir, () => false), undefined, "a dead one");
	// A start time that cannot be read now (a `ps` that failed) is unknown, not another process.
	service({ procStart: "recorded" });
	assert.equal(olderBackground(dir, () => true, () => undefined), process.pid, "a start time that cannot be read");
	service({ procStart: "recorded", startedAt: "2000-01-01T00:00:00.000Z" });
	assert.equal(olderBackground(dir, () => true, () => undefined), undefined, "a start time that cannot be read, on a record from before this boot: another process");
	service({ procStart: "recorded" });
	assert.equal(olderBackground(dir, () => true, () => "recorded"), process.pid);
	assert.equal(olderBackground(dir, () => true, () => "another"), undefined, "another start time: a recycled pid");
	service({ procStart: "another start" });
	assert.equal(olderBackground(dir, () => true), undefined, "a recycled pid");
	assert.deepEqual(resumeUpgrade(dir, NOW, () => true), { resumed: true, held: true });
});

test("[upgrade-hold] a run list that is held claims no row, and writes no claim", () => {
	let held = true;
	const list = new RunList(() => (held ? PAUSED_WHY : undefined));
	const claims: string[] = [];
	const requests = { claim: (_lane: string, id: string) => { claims.push(id); return true; } };
	const row = { id: "r1", lane: "@cron-a", kind: "input" } as any;
	const run = { jobId: "a", label: "a", promptPreview: "", ctrl: new AbortController() };
	assert.equal(list.claim(requests as any, row, { pid: 1, procStart: undefined }, run, NOW), undefined);
	assert.deepEqual([claims, list.all()], [[], []]);
	held = false;
	assert.ok(list.claim(requests as any, row, { pid: 1, procStart: undefined }, run, NOW));
	assert.deepEqual(claims, ["r1"]);
});

/** pi-loops 0.22 running here now: a presence entry of this test's own live pid, heartbeat now. */
function olderHere(dir: string): void {
	presence(dir, "live.json", { pid: process.pid, heartbeatAt: new Date().toISOString() });
}

test("[upgrade-hold] a pi with no UI says the pause on stderr while an older pi-loops runs here, ends a pause that nothing holds, and a window says it in its notice instead", () => {
	const dir = tmp();
	assert.equal(holdLineForNoUi(dir, false), undefined);
	holdUpgrade(dir);
	olderHere(dir);
	assert.equal(holdLineForNoUi(dir, false), `[pi-loops] ${holdLine([process.pid])}\n`);
	assert.equal(holdLineForNoUi(dir, true), undefined);
	assert.equal(upgradeHeld(dir), true);
	fs.rmSync(path.join(dir, "presence"), { recursive: true });
	assert.equal(holdLineForNoUi(dir, false), undefined, "nothing older: nothing said");
	assert.equal(upgradeHeld(dir), false, "and the pause is over");
});

test("[upgrade-hold] the pause line keeps its first sentence, names every pid it sees and says that the pause ends by itself", () => {
	assert.equal(HOLD_FIRST, "pi-loops is paused after the upgrade, so that a pi that still runs an older pi-loops does not run your loops and rules a second time.");
	assert.equal(holdLine([4242]), `${HOLD_FIRST} An older pi-loops still runs here (pid 4242): close that pi, or end it (kill 4242). The pause ends by itself once no older pi-loops is seen here.`);
	assert.equal(holdLine([4242, 4250]), `${HOLD_FIRST} An older pi-loops still runs here (pid 4242, 4250): close that pi, or end it (kill 4242 4250). The pause ends by itself once no older pi-loops is seen here.`);
	assert.equal(holdLine([]), `${HOLD_FIRST} None is seen here now, so the pause ends by itself within about a minute.`);
	assert.equal(HOLD_ENDED, "the pause after the upgrade ended: no older pi-loops runs here; loops, plain jobs and rules run again");
});

test("[upgrade-hold] olderPids is both checks, sorted and once each, and reads only", () => {
	const dir = tmp();
	holdUpgrade(dir, NOW);
	presence(dir, "a.json", { pid: process.pid + 1 });
	fs.writeFileSync(path.join(dir, "host-service.json"), JSON.stringify({ v: 1, pid: process.pid, procStart: procStart(process.pid), version: "0.22.8", startedAt: "x", entry: "e", node: "n", dir, socket: "s", token: "t" }));
	assert.deepEqual(olderPids(dir, NOW, () => true), [process.pid, process.pid + 1]);
	presence(dir, "b.json", { pid: process.pid });
	assert.deepEqual(olderPids(dir, NOW, () => true), [process.pid, process.pid + 1], "a pid both checks see is named once");
	assert.deepEqual(olderPids(dir, NOW, () => false), []);
	assert.equal(upgradeHeld(dir), true, "a look removes nothing");
});

test("[upgrade-hold] holdSaid ends a pause that nothing holds and says nothing; while an older pi-loops runs here it says the line with its pid", () => {
	const dir = tmp();
	assert.equal(holdSaid(dir, NOW, () => true), undefined, "no pause");
	holdUpgrade(dir, NOW);
	presence(dir, "a.json");
	assert.equal(holdSaid(dir, NOW, () => true), holdLine([4242]));
	assert.equal(upgradeHeld(dir), true);
	assert.equal(holdSaid(dir, NOW, () => false), undefined, "one clear look is enough for a surface a person reads");
	assert.equal(upgradeHeld(dir), false);
});

test("[upgrade-hold] a tick ends the pause only on the second clear look in a row, at least the gap after the first", () => {
	const dir = tmp();
	const GAP = 15_000;
	holdUpgrade(dir, NOW);
	const first = watchHold(dir, {}, NOW, GAP, () => false);
	assert.deepEqual(first, { watch: { held: true, clearAt: NOW }, ended: false }, "the first clear look ends nothing and says nothing");
	assert.equal(upgradeHeld(dir), true);
	const early = watchHold(dir, first.watch, NOW + GAP - 1, GAP, () => false);
	assert.deepEqual(early, { watch: { held: true, clearAt: NOW }, ended: false }, "a look sooner than the gap is not the second one");
	assert.equal(upgradeHeld(dir), true);
	const second = watchHold(dir, early.watch, NOW + GAP, GAP, () => false);
	assert.deepEqual(second, { watch: {}, say: HOLD_ENDED, ended: true });
	assert.equal(upgradeHeld(dir), false, "the second clear look ends it");
	assert.deepEqual(watchHold(dir, second.watch, NOW + 2 * GAP, GAP, () => false), { watch: {}, ended: false }, "after the end, nothing more");
});

test("[upgrade-hold] a tick that sees an older pi-loops starts the count again and says the line once for each set of pids", () => {
	const dir = tmp();
	const GAP = 15_000;
	holdUpgrade(dir, NOW);
	presence(dir, "a.json");
	let watch: HoldWatch = watchHold(dir, {}, NOW, GAP, () => false).watch;
	assert.equal(watch.clearAt, NOW, "a dead pid is a clear look");
	// The laptop's 0.22 window writes its heartbeat again: it is seen, and the clear look before does not count.
	const seen = watchHold(dir, watch, NOW + GAP, GAP, () => true);
	assert.deepEqual(seen, { watch: { held: true, said: holdLine([4242]) }, say: holdLine([4242]), ended: false });
	watch = seen.watch;
	const again = watchHold(dir, watch, NOW + 2 * GAP, GAP, () => true);
	assert.deepEqual(again, { watch: { held: true, said: holdLine([4242]) }, ended: false }, "the same pids are not said twice");
	presence(dir, "b.json", { pid: 4343 });
	assert.equal(watchHold(dir, again.watch, NOW + 3 * GAP, GAP, () => true).say, holdLine([4242, 4343]), "another set of pids is said");
	// It closes: one clear look, then the second ends the pause.
	const clear = watchHold(dir, again.watch, NOW + 4 * GAP, GAP, () => false);
	assert.deepEqual([clear.ended, clear.say, upgradeHeld(dir)], [false, undefined, true]);
	const done = watchHold(dir, clear.watch, NOW + 5 * GAP, GAP, () => false);
	assert.deepEqual([done.ended, done.say, upgradeHeld(dir)], [true, HOLD_ENDED, false]);
});

test("[upgrade-hold] a tick says the end of a pause that another process ended, once", () => {
	const dir = tmp();
	holdUpgrade(dir, NOW);
	presence(dir, "a.json");
	const held = watchHold(dir, {}, NOW, 15_000, () => true);
	assert.equal(held.ended, false);
	assert.deepEqual(resumeUpgrade(dir, NOW, () => false), { resumed: true, held: true }, "pi-loops resume, in another process");
	const ended = watchHold(dir, held.watch, NOW + 15_000, 15_000, () => true);
	assert.deepEqual(ended, { watch: {}, say: HOLD_ENDED, ended: true });
	assert.deepEqual(watchHold(dir, ended.watch, NOW + 30_000, 15_000, () => true), { watch: {}, ended: false });
	assert.deepEqual(watchHold(tmp(), {}, NOW, 15_000, () => true), { watch: {}, ended: false }, "no pause, never one: nothing said");
});

test("[upgrade-hold] a rider's two clear looks are a tick apart: half a tick is not enough, a tick that fires a little early is", () => {
	const TICK = DEFAULT_TICK_MS;
	assert.ok(holdGapMs(TICK) > TICK / 2 && holdGapMs(TICK) <= TICK, `the gap is about one tick: ${holdGapMs(TICK)}`);
	const dir = tmp();
	holdUpgrade(dir, NOW);
	const lines: string[] = [];
	const rider = holdRider(dir, { log: (line) => lines.push(line) }, () => false);
	rider.tick(NOW, TICK);
	// A ticker stopped and started again runs a tick at once (src/ticker.ts start): not the second look.
	rider.tick(NOW + TICK / 2 + 1_000, TICK);
	assert.equal(upgradeHeld(dir), true, "a look half a tick after the first ends nothing");
	rider.tick(NOW + TICK - 500, TICK);
	assert.equal(upgradeHeld(dir), false, "the next tick, a little early, ends it");
	assert.deepEqual(lines, [HOLD_ENDED], "and the background logs that it ended, once");
});

test("[upgrade-hold] a window that showed the pause tells the person once that it ended, whichever process ended it; after its own resume, not again", () => {
	const TICK = DEFAULT_TICK_MS;
	const window = (dir: string) => {
		const told: string[] = [];
		const logged: string[] = [];
		return { told, logged, rider: holdRider(dir, { log: (line) => logged.push(line), ended: (line) => told.push(line) }, () => true) };
	};
	// It showed the pause; an older pi-loops runs, so its ticks end nothing; another process ends the pause.
	const shownDir = tmp();
	holdUpgrade(shownDir, NOW);
	presence(shownDir, "a.json");
	const shown = window(shownDir);
	shown.rider.shown();
	shown.rider.tick(NOW, TICK);
	assert.deepEqual(shown.told, [], "nothing ended yet");
	assert.deepEqual(shown.logged, [holdLine([4242])], "the line names the pid it sees");
	assert.deepEqual(resumeUpgrade(shownDir, NOW, () => false), { resumed: true, held: true }, "pi-loops resume, in another process");
	shown.rider.tick(NOW + TICK, TICK);
	shown.rider.tick(NOW + 2 * TICK, TICK);
	assert.deepEqual(shown.told, [`[pi-loops] ${HOLD_ENDED}`], "told once");
	assert.deepEqual(shown.logged, [holdLine([4242]), HOLD_ENDED]);
	// Its own resume said that the pause ended: the tick does not say it a second time.
	const resumedDir = tmp();
	holdUpgrade(resumedDir, NOW);
	presence(resumedDir, "a.json");
	const resumed = window(resumedDir);
	resumed.rider.shown();
	resumed.rider.tick(NOW, TICK);
	resumeUpgrade(resumedDir, NOW, () => false);
	resumed.rider.told();
	resumed.rider.tick(NOW + TICK, TICK);
	assert.deepEqual(resumed.told, [], "its resume said it");
	// A window that never showed the pause tells nobody, and logs the end only.
	const quietDir = tmp();
	holdUpgrade(quietDir, NOW);
	presence(quietDir, "a.json");
	const quiet = window(quietDir);
	quiet.rider.tick(NOW, TICK);
	resumeUpgrade(quietDir, NOW, () => false);
	quiet.rider.tick(NOW + TICK, TICK);
	assert.deepEqual(quiet.told, []);
	assert.deepEqual(quiet.logged, [holdLine([4242]), HOLD_ENDED]);
});
