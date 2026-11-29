/**
 * The hand-over with real processes: a newer copy that is not ready in time is stopped, ended when
 * it ignores the stop, and refused when it asks to take over all the same.
 * The scenes and what they share: test/slow/handover-world.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnHost } from "../../src/host-control.ts";
import { askHost } from "../../src/host-control-channel.ts";
import { loopLane } from "../../src/lane.ts";
import { openStores } from "../../src/stores.ts";
import { addV2 } from "../v2-jobs.ts";
import { BASE, NEXT, SOON_MS, STARTS_MS, end, gone, inEnv, inOrder, logOf, setVersion, skip, timer, until, up, world } from "./handover-world.ts";

/** What the scene writes into its copy for the minute a newer copy has to get ready, and for the 10 s it then has to end. */
const SUCCESSOR_START_MS = 3_000;
const SUCCESSOR_KILL_MS = 1_000;

test("[handover] a newer copy that hangs before it is ready is stopped when its time to get ready is over, and the old process stays and says so; one that ignores the stop is ended, and blocks no later hand-over", { timeout: 120_000, skip }, async () => {
	const w = world();
	// The minute a copy has, as 3 s in this one, and the 10 s it then has to end, as 1 s.
	timer(w, "export const SUCCESSOR_START_MS = 60_000;", SUCCESSOR_START_MS);
	timer(w, "export const SUCCESSOR_KILL_MS = 10_000;", SUCCESSOR_KILL_MS);
	const first = inEnv(w, () => spawnHost({ dir: w.dir, packageDir: w.copy }));
	try {
		await up(w, { started: first });
		// The newer copy never gets to its claim: it waits before it loads anything.
		const entry = path.join(w.copy, "src", "host-entry.mjs");
		const source = fs.readFileSync(entry, "utf8");
		const loads = 'import { importTs } from "./ts-entry.mjs";\n';
		assert.equal(source.split(loads).length - 1, 1);
		const hang = "await new Promise((r) => setTimeout(r, 600_000));\n";
		fs.writeFileSync(entry, source.replace(loads, loads + hang));
		setVersion(w, NEXT);
		const asked = Date.now();
		assert.deepEqual(await askHost(w.dir, { op: "handover" }), { ok: true, handover: "go" });
		assert.deepEqual(await askHost(w.dir, { op: "handover" }), { ok: true, handover: "under way" }, "a second request starts no second copy");
		// From the start of the newer copy the old process starts no run: it would cut the run on its way
		// out. `pi-loops run` queues the loop's row and drains its lane before it answers, so the row is
		// decided by now: it waits, and no run has claimed it.
		const stores = openStores(w.dir);
		await addV2(stores, { id: "cron-held", schedule: { kind: "every", ms: 3_600_000 }, stateful: true, prompt: "look", cwd: w.dir, enabled: true, catchUp: false, createdAt: new Date().toISOString(), runCount: 0, skippedOverlap: 0 });
		assert.deepEqual(await askHost(w.dir, { op: "run", jobId: "cron-held" }), { ok: true, ran: true });
		const lane = loopLane("cron-held")!;
		const queued = stores.requests.list(lane);
		assert.deepEqual(queued.map((row) => [row.source, row.run, row.attempts]), [["cron-run:cron-held", undefined, 0]], "the row is queued: not claimed, and no attempt counted");
		// Taken out again, with its loop: this scene asks no model.
		stores.requests.remove(lane, queued.map((row) => row.id));
		await stores.jobs.remove("cron-held");
		assert.equal(logOf(w).includes("is installed but did not start ("), false, "the newer copy was still starting when the row was read");
		const late = `pi-loops ${NEXT} is installed but did not start (not ready within ${SUCCESSOR_START_MS / 1000} s); pi-loops ${BASE} keeps running in the background`;
		await until(
			"the old process says the newer one was not ready in time",
			w,
			() => logOf(w).includes(late),
			SUCCESSOR_START_MS + SOON_MS,
			() => (gone(first) && "the old process has ended") || (logOf(w).split("\n").some((l) => l.includes("is installed but did not start (") && !l.includes(late)) && "it gives another reason") || (logOf(w).includes("took over from") && "the newer version took over"),
		);
		assert.ok(Date.now() - asked >= SUCCESSOR_START_MS, "not before its time was over");
		const { rec, snap } = await up(w, { started: first });
		assert.equal(rec.pid, first);
		assert.equal(snap.handover?.failed, true);
		// The copy that hung is gone: nothing of it is left to claim later.
		const strays = () => fs.readdirSync("/proc").filter((p) => /^\d+$/.test(p) && Number(p) !== first).filter((p) => {
			try {
				return fs.readFileSync(`/proc/${p}/cmdline`, "utf8").includes(path.join(w.copy, "src", "host-entry.mjs"));
			} catch {
				return false; // ended while this looked
			}
		});
		if (fs.existsSync("/proc/self/cmdline")) await until("the copy that hung has ended", w, () => strays().length === 0, SOON_MS);
		const ending = /the newer copy \(pid \d+\) did not end within 1 s of being stopped; ending it with SIGKILL/g;
		assert.equal(logOf(w).match(ending), null, "the stop was enough");

		// A copy whose event loop is held up runs no handler for the signal that stops it: this one ignores it.
		fs.writeFileSync(entry, source.replace(loads, `${loads}process.on("SIGTERM", () => {});\n${hang}`));
		const failures = () => logOf(w).split(late).length - 1;
		const again = Date.now();
		assert.deepEqual(await askHost(w.dir, { op: "handover" }), { ok: true, handover: "go" }, "asked again by an installer");
		await until("the old process says a second time that the newer one was not ready in time", w, () => failures() === 2, SUCCESSOR_START_MS + SUCCESSOR_KILL_MS + SOON_MS, () => gone(first) && "the old process has ended");
		assert.ok(Date.now() - again >= SUCCESSOR_START_MS + SUCCESSOR_KILL_MS, "not before it had its time to end");
		assert.equal(logOf(w).match(ending)?.length, 1, `the old process says that it ended it:\n${logOf(w)}`);
		if (fs.existsSync("/proc/self/cmdline")) await until("the copy that ignored the stop has ended", w, () => strays().length === 0, SOON_MS);
		// The old process waits for no copy any more: a request starts the next one.
		assert.deepEqual(await askHost(w.dir, { op: "handover" }), { ok: true, handover: "go" }, "not under way");
	} finally {
		await end(w);
	}
});

test("[handover] a newer copy that asks to take over after it was stopped for being late is refused: the old process stays, and the copy leaves", { timeout: 120_000, skip }, async () => {
	const w = world();
	// The minute a copy has, as 1 s. The 10 s it then has to end are made longer than any start: the
	// copy must still run when it asks.
	const startMs = 1_000;
	timer(w, "export const SUCCESSOR_START_MS = 60_000;", startMs);
	timer(w, "export const SUCCESSOR_KILL_MS = 10_000;", 600_000);
	const first = inEnv(w, () => spawnHost({ dir: w.dir, packageDir: w.copy }));
	try {
		await up(w, { started: first });
		// The newer copy loads nothing until the old process has stopped it, and then starts as every
		// copy does: its request to make way arrives after its time was over, in every run. A copy that
		// is only slow sends that request a moment before the stop reaches it, which no scene can time.
		const entry = path.join(w.copy, "src", "host-entry.mjs");
		const source = fs.readFileSync(entry, "utf8");
		const loads = 'import { importTs } from "./ts-entry.mjs";\n';
		assert.equal(source.split(loads).length - 1, 1);
		const stopped = 'await new Promise((r) => {\n\tconst wait = setInterval(() => {}, 1000);\n\tprocess.once("SIGTERM", () => {\n\t\tclearInterval(wait);\n\t\tr();\n\t});\n});\n';
		fs.writeFileSync(entry, source.replace(loads, loads + stopped));
		setVersion(w, NEXT);
		assert.deepEqual(await askHost(w.dir, { op: "handover" }), { ok: true, handover: "go" });
		const late = `pi-loops ${NEXT} is installed but did not start (not ready within ${startMs / 1000} s); pi-loops ${BASE} keeps running in the background`;
		await until(
			"the old process says the newer one was not ready in time",
			w,
			() => logOf(w).includes(late),
			startMs + STARTS_MS + SOON_MS,
			() => (gone(first) && "the old process has ended") || (logOf(w).includes("a newer pi-loops asked this process to make way; leaving") && "the old process is leaving") || (logOf(w).includes("took over from") && "the newer version took over"),
		);
		inOrder(w, [
			`asking pi-loops ${BASE} (pid ${first}) to make way for ${NEXT}`,
			"asked to make way while the newer copy (pid ",
			") is being stopped for not being ready in time; staying, so that pi-loops keeps running in the background",
			`pi-loops ${BASE} (pid ${first}) has not left; leaving it in place`,
			late,
		]);
		assert.ok(!logOf(w).includes("a newer pi-loops asked this process to make way; leaving"), `the old process did not leave:\n${logOf(w)}`);
		const { rec, snap } = await up(w, { started: first });
		assert.equal(rec.pid, first);
		assert.equal(snap.handover?.failed, true);
		const copy = Number(/asked to make way while the newer copy \(pid (\d+)\)/.exec(logOf(w))?.[1]);
		await until("the copy that asked too late has ended", w, () => gone(copy), SOON_MS);
	} finally {
		await end(w);
	}
});
