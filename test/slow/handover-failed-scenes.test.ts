/**
 * The hand-over with real processes: a newer copy that cannot start leaves the old process running.
 * The scenes and what they share: test/slow/handover-world.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { askingLine, tookOverLine } from "../../src/handover.ts";
import { hostServiceAlive, readHostService, readSpawnLog, spawnHost } from "../../src/host-control.ts";
import { askHost } from "../../src/host-control-channel.ts";
import { BASE, type Lost, NEXT, SOON_MS, STARTS_MS, end, gone, inEnv, inOrder, logOf, setVersion, skip, until, up, world } from "./handover-world.ts";

test("[handover] a newer copy that does not load, or that this pi is too old for, leaves the old process running and says why; repaired, it takes over", { timeout: 180_000, skip }, async () => {
	const w = world();
	const first = inEnv(w, () => spawnHost({ dir: w.dir, packageDir: w.copy }));
	const failures = () => logOf(w).split("\n").filter((l) => l.includes("is installed but did not start ("));
	// The old process says each failure. It says none once it has ended, or once the newer version runs.
	const lost: Lost = () => (gone(first) && "the old process has ended") || (logOf(w).includes("took over from") && "the newer version took over");
	const stillFirst = async (why: RegExp) => {
		const { rec, snap } = await up(w, { started: first });
		assert.equal(rec.pid, first, "the same process holds the record");
		assert.equal(snap.version, BASE, "and answers");
		assert.equal(snap.handover?.failed, true);
		assert.match(snap.handover!.line, why);
		return snap;
	};
	try {
		await up(w, { started: first });
		// A tree left half-written: the version says newer, a module is not there.
		const push = path.join(w.copy, "src", "push.ts");
		const pushSource = fs.readFileSync(push);
		fs.rmSync(push);
		setVersion(w, NEXT);
		assert.deepEqual(await askHost(w.dir, { op: "handover" }), { ok: true, handover: "go" });
		await until("the old process says the newer one did not start", w, () => failures().length === 1, STARTS_MS, lost);
		// Its own error, not its exit status: the person does not have to open the log to know.
		const said = new RegExp(`pi-loops ${NEXT.replaceAll(".", "\\.")} is installed but did not start \\(.*push\\.ts.*\\); pi-loops ${BASE.replaceAll(".", "\\.")} keeps running in the background and tries it again at \\d\\d:\\d\\d\\. See host\\.log; \`pi-loops upgrade\` or \`pi update --extensions\` installs it again$`);
		assert.match(failures()[0], said);
		const snap = await stillFirst(new RegExp(`^pi-loops ${NEXT.replaceAll(".", "\\.")} is installed but did not start \\(.*push\\.ts.*\\); ${BASE.replaceAll(".", "\\.")} keeps running; next try \\d\\d:\\d\\d$`));
		assert.equal(snap.notices?.length, 1, "every window is told");
		assert.match(snap.notices![0].text, said);
		assert.equal(logOf(w).includes("asking pi-loops"), false, "the newer one asked nothing");

		// Whole again, but for a pi newer than this one: the sentence the extension says to an old pi.
		fs.writeFileSync(push, pushSource);
		const floor = path.join(w.copy, "src", "pi-floor.ts");
		const floorSource = fs.readFileSync(floor, "utf8");
		const raised = floorSource.replace(/export const PI_MIN_VERSION = "[^"]+";/, 'export const PI_MIN_VERSION = "999.0.0";');
		assert.notEqual(raised, floorSource);
		fs.writeFileSync(floor, raised);
		// Asked again by an installer, it does not wait out the backoff.
		assert.deepEqual(await askHost(w.dir, { op: "handover" }), { ok: true, handover: "go" });
		await until("the old process says so a second time", w, () => failures().length === 2, STARTS_MS, lost);
		assert.match(failures()[1], /did not start \(pi-loops needs pi 999\.0\.0 or newer and this is pi \d+\.\d+\.\d+[^)]*: upgrade pi \(`pi update`, or `npm i -g @earendil-works\/pi-coding-agent`\)\); pi-loops /);
		await stillFirst(/did not start \(pi-loops needs pi 999\.0\.0 or newer and this is pi /);
		assert.deepEqual(readSpawnLog(w.dir).crashes ?? [], [], "a start that failed before its claim is no crash");

		// Repaired: the same request hands over.
		fs.writeFileSync(floor, floorSource);
		assert.deepEqual(await askHost(w.dir, { op: "handover" }), { ok: true, handover: "go" });
		const now = await until(
			"the repaired version holds the record",
			w,
			() => {
				const rec = readHostService(w.dir);
				return rec && rec.pid !== first && hostServiceAlive(rec) ? rec : undefined;
			},
			STARTS_MS,
			() => failures().length > 2 && "it did not start, a third time",
		);
		assert.equal(now.version, NEXT);
		await until("the old process is gone", w, () => gone(first), SOON_MS);
		assert.equal(failures().length, 2);
		// The record comes before the line that says it.
		await until("the repaired version says that it took over", w, () => logOf(w).includes(tookOverLine({ pid: first, version: BASE })), SOON_MS, () => gone(now.pid) && "it has ended");
		inOrder(w, [askingLine({ pid: first, version: BASE }, NEXT), tookOverLine({ pid: first, version: BASE })]);
	} finally {
		await end(w);
	}
});
