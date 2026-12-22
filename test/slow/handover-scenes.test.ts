/**
 * The hand-over with real processes: a newer version takes over, a checkout is not followed, a copy
 * that is not newer starts nothing, and a person's stop wins.
 * The scenes and what they share: test/slow/handover-world.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { askingLine, handedLine, handoverLine, tookOverLine } from "../../src/handover.ts";
import { readHostService, readSpawnLog, spawnHost } from "../../src/host-control.ts";
import { askHost } from "../../src/host-control-channel.ts";
import { pidAlive } from "../../src/lock.ts";
import { realpathish } from "../../src/paths.ts";
import { readUiPrefs } from "../../src/ui-prefs.ts";
import { BASE, NEXT, SOON_MS, STARTS_MS, end, gone, inEnv, inOrder, logOf, setVersion, skip, until, up, world } from "./handover-world.ts";

test("[handover] a newer version on disk takes over: the old process leaves only when the new one asks, and nothing is counted or marked", { timeout: 120_000, skip }, async () => {
	const w = world();
	const first = inEnv(w, () => spawnHost({ dir: w.dir, packageDir: w.copy }));
	try {
		const old = await up(w, { started: first });
		assert.equal(old.rec.pid, first);
		assert.equal(old.snap.version, BASE);
		assert.equal(old.snap.handover, undefined);
		assert.equal(old.rec.follows, realpathish(w.copy), "it names the copy it follows, so a newer window from that copy leaves the hand-over to it");

		setVersion(w, NEXT);
		assert.deepEqual(await askHost(w.dir, { op: "handover" }), { ok: true, handover: "go" });
		const now = await up(w, { not: first });
		assert.equal(now.rec.version, NEXT);
		assert.equal(now.rec.managed, "spawned");
		assert.equal(now.snap.version, NEXT);
		await until("the old process is gone", w, () => gone(first), SOON_MS);

		inOrder(w, [
			handoverLine({ kind: "go", version: NEXT }, BASE, first)!,
			askingLine({ pid: first, version: BASE }, NEXT),
			"a newer pi-loops asked this process to make way; leaving",
			"pi-loops stopped (exit 0)",
			`pi-loops ${NEXT} started (pid ${now.rec.pid}, `,
			tookOverLine({ pid: first, version: BASE }),
		]);
		assert.equal(logOf(w).includes("did not start"), false);
		// Every window hears of it once, also one whose code is older than the hand-over.
		assert.deepEqual((now.snap.notices ?? []).map((n) => n.text), [handedLine(NEXT, BASE)]);
		// Not a restart by a person, and not a crash: no mark, no count, and nothing holds older clients back any more.
		const spawns = readSpawnLog(w.dir);
		assert.deepEqual(spawns.crashes ?? [], []);
		assert.equal(spawns.upgradedBy, undefined);
		assert.deepEqual(spawns.attempts, []);
		assert.equal(readUiPrefs(w.dir).host, undefined, "neither stopped nor started");
		// The copy it runs is the copy on disk now: nothing to hand over.
		assert.deepEqual(await askHost(w.dir, { op: "handover" }), { ok: true, handover: "none" });
	} finally {
		await end(w);
	}
});

test("[handover] a newer version in a checkout is not followed: the process says once that a restart runs it, and starts nothing, whoever asks", { timeout: 90_000, skip }, async () => {
	// `git checkout` of a branch with a higher version: nobody asked for that branch to run unattended.
	const w = world("checkout");
	const first = inEnv(w, () => spawnHost({ dir: w.dir, packageDir: w.copy }));
	try {
		await up(w, { started: first });
		setVersion(w, NEXT);
		const none = { ok: true, handover: "none" };
		assert.deepEqual(await askHost(w.dir, { op: "handover" }), none);
		assert.deepEqual(await askHost(w.dir, { op: "handover" }), none, "asked again");
		const { rec, snap } = await up(w, { started: first });
		assert.equal(rec.pid, first, "the same process holds the record");
		assert.equal(rec.follows, undefined, "a checkout is followed by nobody, so a newer window from it still asks the process to make way");
		assert.equal(snap.version, BASE);
		assert.equal(snap.handover, undefined, "nothing waits and nothing failed");
		const line = handoverLine({ kind: "not-followed", version: NEXT }, BASE, first)!;
		assert.equal(logOf(w).split(line).length - 1, 1, `said once:\n${logOf(w)}`);
		assert.equal(/is installed|is being installed|asking pi-loops/.test(logOf(w)), false, `nothing was started:\n${logOf(w)}`);
	} finally {
		await end(w);
	}
});

test("[handover] the same version with other files, a lower version and a copy that cannot be read start nothing, whoever asks", { timeout: 90_000, skip }, async () => {
	const w = world();
	const first = inEnv(w, () => spawnHost({ dir: w.dir, packageDir: w.copy }));
	try {
		await up(w, { started: first });
		const none = { ok: true, handover: "none" };
		// Written again: the file's time is new, the version is not.
		setVersion(w, BASE);
		fs.appendFileSync(path.join(w.copy, "src", "push.ts"), "\n// changed\n");
		assert.deepEqual(await askHost(w.dir, { op: "handover" }), none, "the same version");
		setVersion(w, "0.0.1");
		assert.deepEqual(await askHost(w.dir, { op: "handover" }), none, "a downgrade");
		setVersion(w, "newest");
		assert.deepEqual(await askHost(w.dir, { op: "handover" }), none, "a version that is none");
		fs.writeFileSync(path.join(w.copy, "package.json"), '{ "name": "@alphacoder-v0/pi-loops", "vers');
		assert.deepEqual(await askHost(w.dir, { op: "handover" }), none, "a package.json in the middle of a write");
		const { rec, snap } = await up(w, { started: first });
		assert.equal(rec.pid, first);
		assert.equal(snap.handover, undefined);
		assert.equal(/is installed|is being installed/.test(logOf(w)), false, `nothing was started and nothing said:\n${logOf(w)}`);
	} finally {
		await end(w);
	}
});

test("[handover] a person's pi-loops stop during the hand-over wins: nothing runs afterwards, and the stop is still marked", { timeout: 120_000, skip }, async () => {
	const w = world();
	const first = inEnv(w, () => spawnHost({ dir: w.dir, packageDir: w.copy }));
	try {
		await up(w, { started: first });
		setVersion(w, NEXT);
		assert.deepEqual(await askHost(w.dir, { op: "handover" }), { ok: true, handover: "go" });
		// The command a person types, while the newer version is still starting.
		const stop = spawn(process.execPath, [path.join(w.copy, "src", "cli-entry.mjs"), "stop"], { env: { ...process.env, ...w.env }, stdio: ["ignore", "pipe", "pipe"] });
		let said = "";
		stop.stdout!.on("data", (d) => (said += d));
		stop.stderr!.on("data", (d) => (said += d));
		await until("pi-loops stop has ended", w, () => gone(stop), SOON_MS);
		assert.equal(stop.exitCode, 0, said);
		assert.equal(pidAlive(first), false, "the old process left at once");
		// The newer one gets to its claim, finds the stop, and leaves.
		await until("the newer version found the stop", w, () => logOf(w).includes("pi-loops was stopped by hand while it started; leaving"), STARTS_MS, () => logOf(w).includes(`pi-loops ${NEXT} started`) && "it runs");
		await until("no record is left", w, () => readHostService(w.dir) === undefined, SOON_MS);
		assert.equal(readUiPrefs(w.dir).host, "stopped");
		assert.equal(logOf(w).includes(`pi-loops ${NEXT} started`), false, logOf(w));
		assert.equal(await askHost(w.dir, { op: "status" }, 500), undefined, "nothing answers");
		assert.deepEqual(readSpawnLog(w.dir).crashes ?? [], []);
	} finally {
		await end(w);
	}
});

