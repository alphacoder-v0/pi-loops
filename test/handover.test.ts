/**
 * The background follows its own copy on disk (src/handover.ts): the decision, the look, what a
 * start does about its claim, and every line the hand-over says. The processes themselves are in
 * test/slow/handover-*.test.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmp } from "./tmp.ts";
import {
	DEFER_MAX_MS,
	FOREGROUND_MIN_MS,
	HANDOVER_EXIT,
	HANDOVER_WHY,
	QUIET_MS,
	RETRY_MS,
	SUCCESSOR_KILL_MS,
	SUCCESSOR_START_MS,
	UPGRADE_POLL_MS,
	UPGRADE_SLOW_MS,
	afterUpgrade,
	askingLine,
	clockTime,
	copyVersion,
	decideHandover,
	endingLine,
	failedLine,
	followsCopy,
	foregroundRestarts,
	handedLine,
	handoverAnswer,
	handoverFailed,
	handoverOwed,
	handoverLine,
	handoverStatus,
	holdsRuns,
	leavingForLine,
	lookAtCopy,
	notLeftLine,
	olderBackgroundLine,
	olderWindowLine,
	readyLine,
	refusesLeave,
	retryAt,
	stayingLine,
	stopsLateSuccessor,
	succeedsPid,
	successorStep,
	successorWhy,
	tookOverLine,
	upgradeReport,
	type CopyLook,
	type HandoverFacts,
	type HandoverState,
	type UpgradeOutcome,
	type UpgradeWorld,
} from "../src/handover.ts";

const T0 = Date.parse("2026-11-29T10:00:00Z");
const look = (version: string, print = "p1"): CopyLook => ({ version, print });
const facts = (over: Partial<HandoverFacts> = {}): HandoverFacts => ({ running: "0.24.5", look: look("0.24.6"), follows: true, busy: 0, now: T0, ...over });
/** The looks of one process, one after the other: the state each returns goes into the next. */
function looks(steps: Array<Partial<HandoverFacts>>, start: HandoverState = {}) {
	let state = start;
	const actions = steps.map((step) => {
		const out = decideHandover(state, facts(step));
		state = out.state;
		return out.action;
	});
	return { state, actions, kinds: actions.map((a) => a.kind) };
}

test("[handover] only a higher version on disk counts: the same, a lower, an unreadable one and no look do nothing", () => {
	assert.deepEqual(decideHandover({}, facts({ look: look("0.24.5") })), { state: {}, action: { kind: "none" } }, "the same version, whatever its files say");
	assert.deepEqual(decideHandover({}, facts({ look: look("0.24.4") })).action, { kind: "none" }, "a downgrade");
	assert.deepEqual(decideHandover({}, facts({ look: look("not a version") })).action, { kind: "none" });
	assert.deepEqual(decideHandover({}, facts({ look: undefined })).action, { kind: "none" }, "a copy that cannot be read, as in the middle of an install");
	// The same four, however long the files have been quiet.
	for (const version of ["0.24.5", "0.24.4", "not a version"]) assert.deepEqual(looks([{ look: look(version) }, { look: look(version), now: T0 + 10 * QUIET_MS }]).kinds, ["none", "none"], version);
	// What is remembered of a quiet copy goes with it; a failure is kept, since a look can fail for a moment.
	const failed = { version: "0.24.6", at: T0, times: 1, why: "exit 1" };
	assert.deepEqual(decideHandover({ seen: { print: "p1", since: T0 }, failed }, facts({ look: undefined })).state, { failed });
});

test("[handover] a newer copy is started once its files are the same on two looks, a tick apart", () => {
	const first = decideHandover({}, facts());
	assert.deepEqual(first, { state: { seen: { print: "p1", since: T0 } }, action: { kind: "settling", version: "0.24.6" } }, "the first sight starts nothing");
	assert.deepEqual(decideHandover(first.state, facts({ now: T0 + QUIET_MS - 1 })).action, { kind: "settling", version: "0.24.6" }, "nor does a second look that came early");
	assert.deepEqual(decideHandover(first.state, facts({ now: T0 + 30_000 })).action, { kind: "go", version: "0.24.6" }, "the next tick does");
	assert.ok(QUIET_MS < 30_000 && QUIET_MS > 15_000, "under one tick, so the second look of a 30 s ticker is enough, and over half of one");
	// Files still being written: each change starts the wait again.
	const copying = looks([{}, { look: look("0.24.6", "p2"), now: T0 + 30_000 }, { look: look("0.24.6", "p3"), now: T0 + 60_000 }, { look: look("0.24.6", "p3"), now: T0 + 90_000 }]);
	assert.deepEqual(copying.kinds, ["settling", "settling", "settling", "go"]);
	assert.deepEqual(copying.state.seen, { print: "p3", since: T0 + 60_000 });
});

test("[handover] runs in flight delay a hand-over nobody asked for, for 30 minutes at most", () => {
	const quiet = T0 + 30_000;
	const latest = T0 + QUIET_MS + DEFER_MAX_MS;
	const out = looks([{ busy: 2 }, { busy: 2, now: quiet }, { busy: 1, now: latest - 1 }, { busy: 1, now: latest }]);
	assert.deepEqual(out.actions, [
		{ kind: "settling", version: "0.24.6" },
		{ kind: "waiting", version: "0.24.6", busy: 2, latest },
		{ kind: "waiting", version: "0.24.6", busy: 1, latest },
		{ kind: "go", version: "0.24.6" },
	]);
	assert.equal(DEFER_MAX_MS, 30 * 60_000);
	assert.deepEqual(looks([{ busy: 3 }, { busy: 0, now: quiet }]).kinds, ["settling", "go"], "it goes as soon as nothing is in flight");
});

test("[handover] a version that did not take over is tried again after 5 minutes, 30 minutes, then every 6 hours", () => {
	assert.deepEqual([...RETRY_MS], [5 * 60_000, 30 * 60_000, 6 * 60 * 60_000]);
	const seen = { print: "p1", since: T0 - 60_000 };
	let state = handoverFailed({ seen }, "0.24.6", "exit 1", T0);
	assert.deepEqual(state, { seen, failed: { version: "0.24.6", at: T0, times: 1, why: "exit 1" } });
	const at = (now: number) => decideHandover(state, facts({ now })).action;
	assert.deepEqual(at(T0 + 1), { kind: "retry-later", version: "0.24.6", at: T0 + RETRY_MS[0], why: "exit 1" });
	assert.equal(at(T0 + RETRY_MS[0] - 1).kind, "retry-later");
	assert.equal(at(T0 + RETRY_MS[0]).kind, "go", "the second try, 5 minutes after the first");
	// The second failure, and the third and every later one.
	const second = T0 + RETRY_MS[0];
	state = handoverFailed(state, "0.24.6", "exit 78", second);
	assert.equal(state.failed?.times, 2);
	assert.deepEqual(at(second + RETRY_MS[1] - 1), { kind: "retry-later", version: "0.24.6", at: second + RETRY_MS[1], why: "exit 78" });
	assert.equal(at(second + RETRY_MS[1]).kind, "go");
	const third = second + RETRY_MS[1];
	state = handoverFailed(state, "0.24.6", "exit 78", third);
	assert.equal(at(third + RETRY_MS[2] - 1).kind, "retry-later");
	assert.equal(at(third + RETRY_MS[2]).kind, "go");
	state = handoverFailed(state, "0.24.6", "exit 78", third + RETRY_MS[2]);
	assert.equal(state.failed?.times, 4);
	assert.equal(retryAt(state.failed!), third + 2 * RETRY_MS[2], "every 6 hours from then on, never sooner");
	assert.equal(at(third + 2 * RETRY_MS[2] - 1).kind, "retry-later");
	// With runs in flight a retry does not wait for them again: its 30 minutes ran out long ago.
	assert.equal(decideHandover(state, facts({ now: third + 2 * RETRY_MS[2], busy: 2 })).action.kind, "go");
});

test("[handover] a failure of one version does not hold back the next one", () => {
	const state = handoverFailed({ seen: { print: "p1", since: T0 - 60_000 } }, "0.24.6", "exit 1", T0);
	const next = looks([{ look: look("0.24.7", "p2"), now: T0 + 1000 }, { look: look("0.24.7", "p2"), now: T0 + 31_000 }], state);
	assert.deepEqual(next.kinds, ["settling", "go"]);
	assert.equal(next.state.failed, undefined, "and the old failure is forgotten");
	// A failure of another version starts the count again.
	assert.equal(handoverFailed(state, "0.24.7", "exit 1", T0 + 40_000).failed?.times, 1);
});

test("[handover] an installer that has finished asks: no wait for quiet files or for a backoff, and still only for a higher version", () => {
	assert.deepEqual(decideHandover({}, facts({ asked: true })).action, { kind: "go", version: "0.24.6" }, "at first sight");
	const failed = handoverFailed({ seen: { print: "p1", since: T0 } }, "0.24.6", "exit 1", T0);
	assert.deepEqual(decideHandover(failed, facts({ asked: true, now: T0 + 1000 })).action, { kind: "go", version: "0.24.6" }, "it was installed again");
	assert.deepEqual(decideHandover({}, facts({ asked: true, look: look("0.24.5") })).action, { kind: "none" });
	assert.deepEqual(decideHandover({}, facts({ asked: true, look: look("0.24.4") })).action, { kind: "none" });
	assert.deepEqual(decideHandover({}, facts({ asked: true, look: undefined })).action, { kind: "none" });
});

test("[handover] an installer that asks while runs are in flight waits for them, 30 minutes at most from its ask", () => {
	// The copy was seen long ago and its own 30 minutes ran out: the ask starts a wait of its own.
	const seenLongAgo: HandoverState = { seen: { print: "p1", since: T0 - 2 * DEFER_MAX_MS } };
	const steps = looks(
		[
			{ asked: true, busy: 2 },
			{ busy: 1, now: T0 + 1000 },
			{ busy: 1, now: T0 + DEFER_MAX_MS - 1 },
			{ busy: 1, now: T0 + DEFER_MAX_MS },
		],
		seenLongAgo,
	);
	assert.deepEqual(steps.actions[0], { kind: "waiting", version: "0.24.6", busy: 2, latest: T0 + DEFER_MAX_MS });
	assert.deepEqual(steps.kinds, ["waiting", "waiting", "waiting", "go"], "the ticks after the ask keep its deadline");
	const quiet = looks([{ asked: true, busy: 1 }, { busy: 0, now: T0 + 1000 }]);
	assert.deepEqual(quiet.kinds, ["waiting", "go"], "once the runs end it goes at the next look, with no wait for quiet files");
});

test("[handover] an ask does not outlive a start that did not take over: the backoff holds again", () => {
	const asked = decideHandover({}, facts({ asked: true })).state;
	const failed = handoverFailed(asked, "0.24.6", "exit 1", T0);
	assert.equal(decideHandover(failed, facts({ now: T0 + QUIET_MS + 1000 })).action.kind, "retry-later");
});

test("[handover] a newer version in a copy that is not followed is said and never started, whoever asks and however long its files are quiet", () => {
	const notFollowed = { kind: "not-followed", version: "0.24.6" };
	assert.deepEqual(decideHandover({}, facts({ follows: false })), { state: {}, action: notFollowed });
	assert.deepEqual(looks([{ follows: false }, { follows: false, now: T0 + QUIET_MS }, { follows: false, now: T0 + QUIET_MS + DEFER_MAX_MS }]).kinds, ["not-followed", "not-followed", "not-followed"]);
	assert.deepEqual(decideHandover({}, facts({ follows: false, asked: true })).action, notFollowed, "an installer that asks starts nothing either");
	assert.deepEqual(decideHandover({}, facts({ follows: false, look: look("0.24.5") })).action, { kind: "none" }, "nothing newer: nothing to say");
	assert.equal(
		handoverLine({ kind: "not-followed", version: "0.24.6" }, "0.24.5", 4242),
		"pi-loops 0.24.6 is on disk, but this process (0.24.5) starts a newer copy by itself only from an install under node_modules, and its copy is a checkout or a git install; pi-loops restart runs 0.24.6",
	);
	assert.equal(handoverStatus({ kind: "not-followed", version: "0.24.6" }, "0.24.5"), undefined, "nothing waits and nothing failed");
});

test("[handover] a copy is followed only where an installer put it: under a node_modules directory, with no .git entry", () => {
	const root = tmp("pi-loops-follows-");
	const installed = path.join(root, "lib", "node_modules", "@alphacoder-v0", "pi-loops");
	const checkout = path.join(root, "code", "pi-loops");
	for (const dir of [installed, checkout]) fs.mkdirSync(dir, { recursive: true });
	assert.equal(followsCopy(installed), true, "an npm install");
	assert.equal(followsCopy(checkout), false, "not under node_modules: a checkout, or a git install");
	// `git checkout` of any branch changes such a copy, and nobody asked for that branch to run unattended.
	fs.mkdirSync(path.join(installed, ".git"));
	assert.equal(followsCopy(installed), false, "a clone under node_modules");
	fs.rmdirSync(path.join(installed, ".git"));
	fs.writeFileSync(path.join(installed, ".git"), "gitdir: /elsewhere\n");
	assert.equal(followsCopy(installed), false, "a work tree under node_modules: its .git is a file");
});

/** A copy as an install leaves it: package.json and a few files under src/. */
function copyOnDisk(version: unknown = "0.24.6"): string {
	const dir = tmp("pi-loops-copy-");
	fs.mkdirSync(path.join(dir, "src", "web"), { recursive: true });
	fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "x", version }));
	fs.writeFileSync(path.join(dir, "src", "host.ts"), "export {};\n");
	fs.writeFileSync(path.join(dir, "src", "web", "page.js"), "// page\n");
	return dir;
}

test("[handover] a look reads the copy's version, and nothing of a copy that is not whole", () => {
	const dir = copyOnDisk();
	assert.equal(lookAtCopy(dir)?.version, "0.24.6");
	assert.match(lookAtCopy(dir)!.print, /^[0-9a-f]{64}$/);
	assert.equal(lookAtCopy(tmp("pi-loops-copy-")), undefined, "no package.json");
	const torn = copyOnDisk();
	fs.writeFileSync(path.join(torn, "package.json"), '{ "name": "x", "vers');
	assert.equal(lookAtCopy(torn), undefined, "a package.json caught in the middle of a write");
	assert.equal(lookAtCopy(copyOnDisk(7)), undefined, "a version that is not a string");
	assert.equal(lookAtCopy(copyOnDisk("")), undefined);
	const noSrc = copyOnDisk();
	fs.rmSync(path.join(noSrc, "src"), { recursive: true });
	assert.equal(lookAtCopy(noSrc), undefined, "no src/");
	const notAFile = copyOnDisk();
	fs.rmSync(path.join(notAFile, "package.json"));
	fs.mkdirSync(path.join(notAFile, "package.json"));
	assert.equal(lookAtCopy(notAFile), undefined, "a package.json that is no file");
});

test("[handover] the print is the same for an unchanged copy and changes with a file, a size, a time and the pi beside it", () => {
	const dir = copyOnDisk();
	const pi = tmp("pi-loops-copy-pi-");
	fs.writeFileSync(path.join(pi, "package.json"), JSON.stringify({ version: "1.6.1" }));
	const first = lookAtCopy(dir, pi)!;
	assert.deepEqual(lookAtCopy(dir, pi), first, "two looks at an unchanged tree");
	const prints = new Set([first.print]);
	const changed = (what: string) => {
		const print = lookAtCopy(dir, pi)!.print;
		assert.equal(prints.has(print), false, `${what} changes the print`);
		prints.add(print);
	};
	fs.writeFileSync(path.join(dir, "src", "push.ts"), "export {};\n");
	changed("an added file");
	// Each of the two alone: other bytes at the same time, then the same bytes at another time.
	const page = path.join(dir, "src", "web", "page.js");
	const then = new Date(2026, 10, 29, 10, 0, 0);
	fs.utimesSync(page, then, then);
	changed("a changed time, in a directory below src/");
	fs.writeFileSync(page, "// page, longer\n");
	fs.utimesSync(page, then, then);
	changed("a changed size");
	fs.writeFileSync(page, "// page, longer\n");
	fs.utimesSync(page, then, then);
	assert.equal(prints.has(lookAtCopy(dir, pi)!.print), true, "the same bytes written again at the same time are the same copy");
	fs.writeFileSync(path.join(pi, "package.json"), JSON.stringify({ version: "1.6.2" }));
	changed("a pi replaced beside it");
	fs.rmSync(path.join(dir, "src", "push.ts"));
	changed("a removed file");
	// A pi that is not found is a look all the same.
	assert.equal(lookAtCopy(dir, path.join(pi, "nowhere"))?.version, "0.24.6");
	assert.equal(lookAtCopy(dir, path.join(pi, "nowhere"))?.print, lookAtCopy(dir)?.print);
});

test("[handover] a start that finds the record held leaves, unless it was started to replace that process and is newer", () => {
	const old = { pid: 4242, version: "0.24.5", managed: "spawned" as const };
	const step = (over: Partial<Parameters<typeof successorStep>[0]>) => successorStep({ succeeds: 4242, other: old, mine: "0.24.6", parent: 1, ...over });
	assert.equal(step({ other: undefined }), "claimed", "the claim was taken: it goes on as every start does");
	assert.equal(step({ other: undefined, succeeds: undefined }), "claimed");
	assert.equal(step({ succeeds: undefined }), "leave", "a second process that lost the claim, as before");
	assert.equal(step({ other: { ...old, pid: 4243 } }), "leave", "the record names another process than the one it was started to replace");
	assert.equal(step({ other: { ...old, version: "0.24.6" } }), "leave", "the same version");
	assert.equal(step({ other: { ...old, version: "0.24.7" } }), "leave", "a newer one");
	assert.equal(step({}), "take", "it asks, waits and claims again");
	assert.equal(step({ parent: 4242 }), "take", "started by the process it replaces, which no service manager runs");
	// Under `pi-loops start --foreground` the process must stay the manager's: the successor only says it is ready.
	assert.equal(step({ other: { ...old, managed: "foreground" }, parent: 4242 }), "ready");
	assert.equal(step({ other: { ...old, managed: "foreground" }, parent: 1 }), "take", "not its child: nothing would start this copy after an exit 75");
	assert.equal(step({ other: { ...old, managed: "foreground", version: "0.24.6" }, parent: 4242 }), "leave");
	assert.equal(HANDOVER_EXIT, 75);
});

test("[handover] PI_LOOPS_SUCCEEDS is a pid or nothing", () => {
	assert.equal(succeedsPid("4242"), 4242);
	for (const not of [undefined, "", "0", "-3", "1.5", "abc", "12abc", "0x1F", "1e3", " 7 ", "+7", "007"]) assert.equal(succeedsPid(not), undefined, String(not));
});

test("[handover] a copy that is not ready in time is stopped, but never once the old process is leaving", () => {
	assert.equal(stopsLateSuccessor({ leaving: false, ended: false }), true, "it hangs before its claim");
	assert.equal(stopsLateSuccessor({ leaving: false, ended: true }), false, "it has ended: there is nothing to stop");
	// Asked to make way, the old process lets a turn in the page finish, for up to two minutes; the copy
	// that asked waits for it. Stopped then, nothing would run once the old process has left.
	assert.equal(stopsLateSuccessor({ leaving: true, ended: false }), false);
	assert.equal(stopsLateSuccessor({ leaving: true, ended: true }), false);
});

test("[handover] a copy that is being stopped for being late cannot make the old process leave, whichever comes first", () => {
	// Its time is over first: it is stopped, and the request to make way that it had already sent is refused.
	assert.equal(stopsLateSuccessor({ leaving: false, ended: false }), true);
	assert.equal(refusesLeave({ reason: "upgrade", successorTimedOut: true }), true, "the old process would leave, the copy would end, and nothing would run");
	// Its request first: the old process is leaving from then on, and does not stop the copy.
	assert.equal(refusesLeave({ reason: "upgrade", successorTimedOut: false }), false);
	assert.equal(stopsLateSuccessor({ leaving: true, ended: false }), false);
	// A person's stop or restart is that person's decision, whatever the copy does.
	for (const reason of ["stop", "restart"] as const) for (const successorTimedOut of [true, false]) assert.equal(refusesLeave({ reason, successorTimedOut }), false, `${reason}, ${successorTimedOut}`);
	assert.equal(stayingLine(4243), "asked to make way while the newer copy (pid 4243) is being stopped for not being ready in time; staying, so that pi-loops keeps running in the background");
});

test("[handover] the old process starts no run from the start of the newer copy until that copy has ended without taking over", () => {
	assert.equal(holdsRuns({ successor: false, leavingForIt: false }), false, "no hand-over: runs start");
	assert.equal(holdsRuns({ successor: true, leavingForIt: false }), true, "the copy is starting, or has asked and this process waits for a turn in the page");
	assert.equal(holdsRuns({ successor: false, leavingForIt: true }), true, "under start --foreground the copy said it is ready and ended: this process leaves for it");
	// The copy ended and did not take over: `successor` is false again, and what waited runs here.
	assert.equal(HANDOVER_WHY, "pi-loops in the background is handing over to a newer version, which runs this");
});

test("[handover] pi-loops start --foreground starts its child again on exit 75, unless the child left at once", () => {
	assert.equal(FOREGROUND_MIN_MS, 10_000);
	assert.equal(foregroundRestarts(75, 10_000), true);
	assert.equal(foregroundRestarts(75, 3 * 24 * 3600_000), true);
	assert.equal(foregroundRestarts(75, 9_999), false, "a child that asks to be started again as soon as it starts would loop");
	for (const code of [0, 1, 78, null]) assert.equal(foregroundRestarts(code, 60_000), false, `exit ${code} is the child's own end`);
});

test("[handover] why a newer version did not start: its own last error line, else how it ended", () => {
	const log = [
		"2026-11-29T10:00:00.000+00:00 pi-loops 0.24.6 is installed; starting it to take over from this process (0.24.5, pid 4242)",
		"pi-loops: an earlier refusal",
		"2026-11-29T10:00:01.000+00:00 tick: something of the old process",
		"pi-loops: Cannot find module '/pkg/src/push.ts' imported from /pkg/src/host.ts",
		"  a second line of the same error",
		"",
	].join("\n");
	assert.equal(successorWhy({ code: 78, signal: null }, log), "Cannot find module '/pkg/src/push.ts' imported from /pkg/src/host.ts", "the line src/host-entry.mjs writes before exit 78, the last one");
	assert.equal(successorWhy({ code: 78, signal: null }, "pi-loops: pi-loops needs pi 0.84.3 or newer and this is pi 0.80.0: upgrade pi (`pi update`, or `npm i -g @earendil-works/pi-coding-agent`)\n"), "pi-loops needs pi 0.84.3 or newer and this is pi 0.80.0: upgrade pi (`pi update`, or `npm i -g @earendil-works/pi-coding-agent`)", "the floor's sentence, whole");
	assert.equal(successorWhy({ code: 1, signal: null }, "2026-11-29T10:00:02.000+00:00 uncaught: TypeError: x is not a function\n    at file:///pkg/src/host.ts:1:1\n"), "TypeError: x is not a function", "an error thrown before its claim");
	assert.equal(successorWhy({ code: 78, signal: null }, "2026-11-29T10:00:01.000+00:00 a line of the old process\n"), "exit 78");
	assert.equal(successorWhy({ code: 1, signal: null }, ""), "exit 1");
	assert.equal(successorWhy({ code: null, signal: "SIGKILL" }, ""), "signal SIGKILL");
	assert.equal(successorWhy({ code: 0, signal: null }, "pi-loops: said before by something else\n"), "it left without taking over", "an exit 0 is no error, whatever the log holds");
	assert.equal(successorWhy({ code: 0, signal: null, timedOut: true }, "pi-loops: said before by something else\n"), "not ready within 60 s");
	assert.equal(successorWhy({ code: null, signal: "SIGTERM", timedOut: true }, ""), "not ready within 60 s");
	assert.equal(SUCCESSOR_START_MS, 60_000);
	// What a person reads is redacted and cut, by characters.
	const secret = `sk-ant-${"a".repeat(40)}`;
	assert.equal(successorWhy({ code: 78, signal: null }, `pi-loops: could not read ${secret}\n`).includes(secret), false);
	const long = successorWhy({ code: 78, signal: null }, `pi-loops: ${"é".repeat(500)}\n`);
	assert.equal(Array.from(long).length, 201, "200 characters and the mark that it was cut");
});

test("[handover] every line the old process writes, in full", () => {
	const at = (ms: number) => `<${ms - T0}>`;
	assert.equal(handoverLine({ kind: "settling", version: "0.24.6" }, "0.24.5", 4242, at), "pi-loops 0.24.6 is being installed over this copy (0.24.5); waiting until its files stop changing");
	assert.equal(handoverLine({ kind: "waiting", version: "0.24.6", busy: 1, latest: T0 + 5 }, "0.24.5", 4242, at), "pi-loops 0.24.6 is installed; this process (0.24.5) hands over when the run or turn in flight ends, at <5> at the latest");
	assert.equal(handoverLine({ kind: "waiting", version: "0.24.6", busy: 3, latest: T0 + 5 }, "0.24.5", 4242, at), "pi-loops 0.24.6 is installed; this process (0.24.5) hands over when the 3 runs and turns in flight end, at <5> at the latest");
	assert.equal(handoverLine({ kind: "go", version: "0.24.6" }, "0.24.5", 4242, at), "pi-loops 0.24.6 is installed; starting it to take over from this process (0.24.5, pid 4242)");
	assert.equal(handoverLine({ kind: "none" }, "0.24.5", 4242, at), undefined);
	assert.equal(handoverLine({ kind: "retry-later", version: "0.24.6", at: T0, why: "exit 1" }, "0.24.5", 4242, at), undefined, "said once, when it failed");
	assert.equal(failedLine("0.24.6", "0.24.5", "exit 78", "14:05"), "pi-loops 0.24.6 is installed but did not start (exit 78); pi-loops 0.24.5 keeps running in the background and tries it again at 14:05. See host.log; `pi-loops upgrade` tries it again at once");
	assert.equal(leavingForLine("0.24.6"), "pi-loops 0.24.6 is ready; leaving so that pi-loops start --foreground starts it");
	assert.equal(endingLine(5151), "the newer copy (pid 5151) did not end within 10 s of being stopped; ending it with SIGKILL");
	assert.equal(SUCCESSOR_KILL_MS, 10_000);
	// The time of day in these lines, local.
	const noon = new Date(2026, 10, 29, 9, 5).getTime();
	assert.equal(clockTime(noon), "09:05");
	assert.match(handoverLine({ kind: "waiting", version: "0.24.6", busy: 1, latest: noon }, "0.24.5", 4242)!, /, at 09:05 at the latest$/);
});

test("[handover] what pi-loops status says of a hand-over that waits or failed, and nothing otherwise", () => {
	const at = (ms: number) => `<${ms - T0}>`;
	assert.deepEqual(handoverStatus({ kind: "waiting", version: "0.24.6", busy: 2, latest: T0 + 7 }, "0.24.5", at), { line: "pi-loops 0.24.6 is installed; taking over when the 2 runs and turns in flight end, at <7> at the latest" });
	assert.deepEqual(handoverStatus({ kind: "waiting", version: "0.24.6", busy: 1, latest: T0 + 7 }, "0.24.5", at), { line: "pi-loops 0.24.6 is installed; taking over when the run or turn in flight ends, at <7> at the latest" });
	assert.deepEqual(handoverStatus({ kind: "retry-later", version: "0.24.6", at: T0 + 9, why: "exit 78" }, "0.24.5", at), { line: "pi-loops 0.24.6 is installed but did not start (exit 78); 0.24.5 keeps running; next try <9>", failed: true, why: "exit 78" });
	for (const action of [{ kind: "none" }, { kind: "settling", version: "0.24.6" }, { kind: "go", version: "0.24.6" }] as const) assert.equal(handoverStatus(action, "0.24.5", at), undefined, action.kind);
});

test("[handover] every line the successor writes, and what it tells every window, in full", () => {
	const old = { pid: 4242, version: "0.24.5" };
	assert.equal(askingLine(old, "0.24.6"), "asking pi-loops 0.24.5 (pid 4242) to make way for 0.24.6");
	assert.equal(readyLine(old, "0.24.6"), "pi-loops 0.24.6 is ready to replace pid 4242, which pi-loops start --foreground runs; it starts this version");
	assert.equal(notLeftLine(old), "pi-loops 0.24.5 (pid 4242) has not left; leaving it in place");
	assert.equal(tookOverLine(old), "took over from pi-loops 0.24.5 (pid 4242)");
	assert.equal(handedLine("0.24.6", "0.24.5"), "pi-loops in the background now runs 0.24.6 (it ran 0.24.5): the installed copy changed");
	assert.equal(handedLine("0.24.6"), "pi-loops in the background now runs 0.24.6: the installed copy changed", "started again by pi-loops start --foreground, it does not know what ran before");
});

/**
 * A world for `afterUpgrade`: a clock that `sleep` moves, records the test scripts by poll, and a
 * list of what was said and asked.
 */
function upgradeWorld(over: Partial<UpgradeWorld> & { records?: Array<{ pid: number; version: string } | undefined> }) {
	let now = T0;
	let polls = 0;
	const said: string[] = [];
	const calls: string[] = [];
	const records = over.records ?? [{ pid: 4242, version: "0.24.5" }];
	const world: UpgradeWorld = {
		running: "0.24.5",
		packageDir: "/pkg",
		copy: () => "0.24.6",
		record: () => records[Math.min(polls, records.length - 1)],
		ask: async () => {
			calls.push("ask");
			return "go";
		},
		failure: async () => undefined,
		replaceOlder: async () => {
			calls.push("replaceOlder");
			return { kind: "up", pid: 5151 };
		},
		say: (line) => said.push(line),
		slow: (line) => said.push(line),
		now: () => now,
		sleep: async (ms) => {
			now += ms;
			polls++;
		},
		...over,
	};
	return { world, said, calls, elapsed: () => now - T0 };
}

const WAIT = 240_000;

test("[handover] pi-loops upgrade: success is the copy on disk and a new record, not pi's exit status", async () => {
	for (const copy of [undefined, "0.24.5", "0.24.4"]) {
		const w = upgradeWorld({ copy: () => copy });
		assert.deepEqual(await afterUpgrade(w.world, WAIT), { kind: "unchanged", packageDir: "/pkg", ...(copy ? { found: copy } : {}) }, `copy ${copy}`);
		assert.deepEqual(w.calls, [], "the background is not asked");
	}
	const none = upgradeWorld({ records: [undefined] });
	assert.deepEqual(await afterUpgrade(none.world, WAIT), { kind: "not-running", version: "0.24.6" });
	assert.deepEqual(none.calls, [], "no background: none is started");
	const already = upgradeWorld({ records: [{ pid: 5151, version: "0.24.6" }] });
	assert.deepEqual(await afterUpgrade(already.world, WAIT), { kind: "handed-over", version: "0.24.6", pid: 5151 }, "its tick was quicker");
	assert.deepEqual(already.calls, []);
});

test("[handover] pi-loops upgrade asks the background now and waits for the new record of another pid", async () => {
	const w = upgradeWorld({ records: [{ pid: 4242, version: "0.24.5" }, { pid: 4242, version: "0.24.5" }, undefined, { pid: 5151, version: "0.24.6" }] });
	assert.deepEqual(await afterUpgrade(w.world, WAIT), { kind: "handed-over", version: "0.24.6", pid: 5151 });
	assert.deepEqual(w.calls, ["ask"]);
	assert.equal(w.elapsed(), 3 * UPGRADE_POLL_MS, "the gap with no record is waited through");
	assert.deepEqual(w.said, [], "under 2 s: no wait line");
	const sameVersion = upgradeWorld({ records: [{ pid: 4242, version: "0.24.5" }, { pid: 5151, version: "0.24.5" }, { pid: 6161, version: "0.24.6" }] });
	assert.deepEqual(await afterUpgrade(sameVersion.world, WAIT), { kind: "handed-over", version: "0.24.6", pid: 6161 }, "another pid of the old version is not success");
	const underWay = upgradeWorld({ ask: async () => "under way", records: [{ pid: 4242, version: "0.24.5" }, { pid: 5151, version: "0.24.6" }] });
	assert.deepEqual(await afterUpgrade(underWay.world, WAIT), { kind: "handed-over", version: "0.24.6", pid: 5151 }, "a copy its tick started is waited for too");
});

test("[handover] pi-loops upgrade: a failure the status shows, no answer, a refusal and the time limit", async () => {
	let looks = 0;
	const failed = upgradeWorld({ failure: async () => (++looks < 3 ? undefined : "exit 78") });
	assert.deepEqual(await afterUpgrade(failed.world, WAIT), { kind: "did-not-start", version: "0.24.6", old: "0.24.5", why: "exit 78" });
	const silent = upgradeWorld({ ask: async () => undefined });
	assert.deepEqual(await afterUpgrade(silent.world, WAIT), { kind: "not-yet", version: "0.24.6", pid: 4242 });
	assert.equal(silent.elapsed(), 0, "no answer: nothing to wait for");
	const declined = upgradeWorld({ ask: async () => "none" });
	assert.deepEqual(await afterUpgrade(declined.world, WAIT), { kind: "declined", version: "0.24.6", old: "0.24.5", pid: 4242 });
	assert.equal(declined.elapsed(), 0);
	const slow = upgradeWorld({});
	assert.deepEqual(await afterUpgrade(slow.world, WAIT), { kind: "not-yet", version: "0.24.6", pid: 4242 });
	assert.equal(slow.elapsed(), WAIT, "waits the whole limit, and no longer");
	// The new copy is starting, which can take most of a minute the first time. No turn in the page is waited for yet.
	assert.deepEqual(slow.said, ["waiting for pi-loops 0.24.6 to start in the background…"], `the wait line once, after ${UPGRADE_SLOW_MS} ms: it names the start of the new version, not a turn in the browser page`);
});

test("[handover] pi-loops upgrade: a background that waits for its runs says so, and that is not a failure", async () => {
	const w = upgradeWorld({ ask: async () => "waiting" });
	const outcome = await afterUpgrade(w.world, WAIT);
	assert.deepEqual(outcome, { kind: "waiting", version: "0.24.6", old: "0.24.5", pid: 4242 });
	assert.equal(w.elapsed(), 0, "nothing to wait for here: the background hands over by itself");
	const report = upgradeReport(outcome, "host.log", 0);
	assert.equal(report.code, 0);
	assert.deepEqual(report.lines, ["upgraded to 0.24.6", "pi-loops in the background (pid 4242) runs 0.24.5 until its runs and page turns in flight end, 30 min at the latest, then restarts as 0.24.6 by itself; pi-loops status says what it waits for, and pi-loops restart restarts it now and cuts them"]);
});

test("[handover] the handover op says go, waiting or none for a look's action", () => {
	assert.equal(handoverAnswer({ kind: "go", version: "0.24.6" }), "go");
	assert.equal(handoverAnswer({ kind: "waiting", version: "0.24.6", busy: 1, latest: T0 }), "waiting", "pi-loops upgrade reports it and exits 0");
	for (const action of [{ kind: "none" }, { kind: "settling", version: "0.24.6" }, { kind: "not-followed", version: "0.24.6" }, { kind: "retry-later", version: "0.24.6", at: T0, why: "exit 1" }] as const) assert.equal(handoverAnswer(action), "none", action.kind);
});

test("[handover] pi-loops upgrade: a background from before the hand-over is asked to make way, as a newer window does", async () => {
	const results = [{ kind: "up", pid: 5151 }, { kind: "failed", why: "exit 1" }, { kind: "declined" }, { kind: "stayed" }] as const;
	const expected: UpgradeOutcome[] = [
		{ kind: "handed-over", version: "0.24.6", pid: 5151 },
		{ kind: "made-way", version: "0.24.6", old: "0.24.5", why: "exit 1" },
		{ kind: "declined", version: "0.24.6", old: "0.24.5", pid: 4242 },
		{ kind: "not-yet", version: "0.24.6", pid: 4242 },
	];
	for (const [i, result] of results.entries()) {
		let version: string | undefined;
		const w = upgradeWorld({
			ask: async () => "unknown op",
			replaceOlder: async (v) => {
				version = v;
				return result;
			},
		});
		assert.deepEqual(await afterUpgrade(w.world, WAIT), expected[i], result.kind);
		assert.equal(version, "0.24.6", "the version on disk is the one it starts");
		assert.deepEqual(w.said, ["pi-loops in the background (0.24.5, pid 4242) cannot restart itself; asking it to make way for 0.24.6"]);
	}
	assert.equal(olderBackgroundLine({ pid: 1, version: "0.24.4" }, "0.24.6"), "pi-loops in the background (0.24.4, pid 1) cannot restart itself; asking it to make way for 0.24.6");
});

test("[handover] every line pi-loops upgrade prints after the install, in full, with its exit status", () => {
	const log = "/loops/host.log";
	const report = (o: UpgradeOutcome, windows = 0) => upgradeReport(o, log, windows);
	assert.deepEqual(report({ kind: "handed-over", version: "0.24.6", pid: 5151 }), { code: 0, lines: ["upgraded to 0.24.6", "pi-loops in the background restarted as 0.24.6 (pid 5151)"] });
	assert.deepEqual(report({ kind: "not-running", version: "0.24.6" }), { code: 0, lines: ["upgraded to 0.24.6", "pi-loops is not running in the background; it runs 0.24.6 when it starts again"] });
	assert.deepEqual(report({ kind: "did-not-start", version: "0.24.6", old: "0.24.5", why: "exit 78" }), { code: 1, lines: ["upgraded to 0.24.6, but it did not start in the background (exit 78); pi-loops 0.24.5 keeps running there. See /loops/host.log"] });
	assert.deepEqual(report({ kind: "made-way", version: "0.24.6", old: "0.24.4", why: "exit 1" }), { code: 1, lines: ["upgraded to 0.24.6, but it did not start in the background (exit 1) after pi-loops 0.24.4 made way for it. See /loops/host.log; pi-loops start tries again"] });
	assert.deepEqual(report({ kind: "declined", version: "0.24.6", old: "0.24.5", pid: 4242 }), { code: 1, lines: ["upgraded to 0.24.6", "pi-loops in the background (pid 4242) still runs 0.24.5 and did not start 0.24.6; see /loops/host.log, or run pi-loops restart"] });
	assert.deepEqual(report({ kind: "not-yet", version: "0.24.6", pid: 4242 }), { code: 1, lines: ["upgraded to 0.24.6", "pi-loops in the background (pid 4242) has not restarted yet; see /loops/host.log"] });
	assert.deepEqual(report({ kind: "unchanged", packageDir: "/pkg", found: "0.24.5" }), { code: 1, lines: ["pi install finished, but /pkg still says 0.24.5: nothing was upgraded"] });
	assert.deepEqual(report({ kind: "unchanged", packageDir: "/pkg" }), { code: 1, lines: ["pi install finished, but the package.json in /pkg cannot be read: see pi's output above"] });
	assert.equal(report({ kind: "handed-over", version: "0.24.6", pid: 5151 }, 1).lines.at(-1), "1 open pi window still runs the pi-loops it loaded; restart it to load 0.24.6");
	assert.equal(report({ kind: "not-yet", version: "0.24.6", pid: 4242 }, 3).lines.at(-1), "3 open pi windows still run the pi-loops they loaded; restart them to load 0.24.6");
	assert.equal(report({ kind: "unchanged", packageDir: "/pkg", found: "0.24.5" }, 3).lines.length, 1, "nothing was upgraded: nothing to say of the windows");
});

test("[handover] pi-loops upgrade with nothing to install asks a background that is behind the copy on disk, and says the result without an upgrade it did not make", () => {
	assert.equal(handoverOwed({ copy: "0.24.6", background: "0.24.5" }), true, "its hand-over failed, or it has not looked yet");
	assert.equal(handoverOwed({ copy: "0.24.6", background: "0.24.6" }), false, "it runs the copy on disk");
	assert.equal(handoverOwed({ copy: "0.24.6", background: "0.24.7" }), false, "it is newer: it was loaded from another copy");
	assert.equal(handoverOwed({ copy: "0.24.6", background: undefined }), false, "no background: none is started");
	assert.equal(handoverOwed({ copy: undefined, background: "0.24.5" }), false, "a copy that cannot be read");
	const log = "/loops/host.log";
	const report = (o: UpgradeOutcome, windows = 0) => upgradeReport(o, log, windows, false);
	assert.deepEqual(report({ kind: "handed-over", version: "0.24.6", pid: 5151 }), { code: 0, lines: ["pi-loops in the background restarted as 0.24.6 (pid 5151)"] });
	assert.deepEqual(report({ kind: "not-running", version: "0.24.6" }), { code: 0, lines: ["pi-loops is not running in the background; it runs 0.24.6 when it starts again"] });
	assert.deepEqual(report({ kind: "did-not-start", version: "0.24.6", old: "0.24.5", why: "exit 78" }), { code: 1, lines: ["pi-loops 0.24.6 did not start in the background (exit 78); pi-loops 0.24.5 keeps running there. See /loops/host.log"] });
	assert.deepEqual(report({ kind: "made-way", version: "0.24.6", old: "0.24.4", why: "exit 1" }), { code: 1, lines: ["pi-loops 0.24.6 did not start in the background (exit 1) after pi-loops 0.24.4 made way for it. See /loops/host.log; pi-loops start tries again"] });
	assert.deepEqual(report({ kind: "declined", version: "0.24.6", old: "0.24.5", pid: 4242 }), { code: 1, lines: ["pi-loops in the background (pid 4242) still runs 0.24.5 and did not start 0.24.6; see /loops/host.log, or run pi-loops restart"] });
	assert.deepEqual(report({ kind: "not-yet", version: "0.24.6", pid: 4242 }), { code: 1, lines: ["pi-loops in the background (pid 4242) has not restarted yet; see /loops/host.log"] });
	assert.equal(report({ kind: "handed-over", version: "0.24.6", pid: 5151 }, 1).lines.length, 1, "a window that is open may have been opened since the install: nothing is said of it");
});

test("[handover] a window older than the background says so, and how to load the newer one only when its own copy has it", () => {
	assert.equal(olderWindowLine({ background: "0.24.6", mine: "0.24.5", onDisk: "0.24.6" }), "[pi-loops] pi-loops in the background runs 0.24.6, and this window still runs 0.24.5: restart this pi to load 0.24.6");
	assert.equal(olderWindowLine({ background: "0.24.6", mine: "0.24.5", onDisk: "0.24.5" }), "[pi-loops] pi-loops in the background runs 0.24.6, and this window runs 0.24.5", "loaded from another copy: a restart loads this one again");
	assert.equal(olderWindowLine({ background: "0.24.6", mine: "0.24.5", onDisk: undefined }), "[pi-loops] pi-loops in the background runs 0.24.6, and this window runs 0.24.5");
	for (const background of ["0.24.5", "0.24.4", undefined]) assert.equal(olderWindowLine({ background, mine: "0.24.5", onDisk: "0.24.6" }), undefined, `background ${background}`);
});

test("[handover] copyVersion reads the version a copy states now, and nothing it cannot read", () => {
	const dir = tmp("pi-loops-copy-version-");
	assert.equal(copyVersion(dir), undefined);
	fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version: "0.24.6" }));
	assert.equal(copyVersion(dir), "0.24.6");
	fs.writeFileSync(path.join(dir, "package.json"), "{\"version\":");
	assert.equal(copyVersion(dir), undefined, "torn");
});
