/**
 * The upgrade rehearsal with real processes: the previous release's own code writes loop state,
 * and after the upgrade head boots on it with everything still there. The first scene of
 * AGENT-LESSONS' upgrade rehearsals; the harness is test/slow/upgrade-world.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { readHostService, spawnHost } from "../../src/host-control.ts";
import { askHost } from "../../src/host-control-channel.ts";
import { pidAlive } from "../../src/lock.ts";
import { BASE, SOON_MS, STARTS_MS, end, inEnv, logOf, skip, until, up } from "./handover-world.ts";
import { latestReleaseTag, releaseWorld, upgradeCopy } from "./upgrade-world.ts";

const TAG = latestReleaseTag();

test("[upgrade] head boots on the previous release's state: its loops are still there, still enabled as they were", { timeout: 180_000, skip: skip || (TAG === undefined && "the checkout does not know the release tags") }, async () => {
	const released = releaseWorld(TAG);
	assert.ok(released, "the release extracts");
	const { w, tree } = released;
	const releaseVersion = JSON.parse(fs.readFileSync(path.join(w.copy, "package.json"), "utf8")).version;
	assert.equal(releaseVersion, TAG!.replace(/^v/, ""), "the tag is the release it names");

	// Two loops of the release's own writing: one enabled, one off — the upgrade owes each its state.
	const store = (await import(path.join(tree, "src", "store.ts"))) as {
		JobStore: new (dir: string) => { add(job: unknown): void };
	};
	const jobs = new store.JobStore(w.dir);
	const job = (id: string, enabled: boolean): Record<string, unknown> => ({
		id,
		name: `rehearsal-${id}`,
		schedule: { kind: "cron", expr: "0 9 * * *" },
		stateful: true,
		prompt: `the ${id} rehearsal loop`,
		cwd: w.dir,
		enabled,
		catchUp: false,
		createdAt: new Date().toISOString(),
		owner: "project",
	});
	jobs.add(job("cron-aaaa1111aaaa1111aaaa1111aaaa1111", true));
	jobs.add(job("cron-bbbb2222bbbb2222bbbb2222bbbb2222", false));

	const first = inEnv(w, () => spawnHost({ dir: w.dir, packageDir: w.copy }));
	try {
		const old = await up(w, { started: first });
		assert.equal(old.snap.version, releaseVersion, "the release itself boots on its state");
		assert.deepEqual(old.snap.jobs, { enabled: 1, total: 2 }, "and reads its own loops");

		await askHost(w.dir, { op: "stop" });
		await until(
			"the release's host leaves",
			w,
			() => !pidAlive(old.rec.pid) || undefined,
			SOON_MS,
		);

		upgradeCopy(w);
		const second = inEnv(w, () => spawnHost({ dir: w.dir, packageDir: w.copy }));
		try {
			const head = await up(w, { started: second, not: old.rec.pid });
			assert.equal(head.snap.version, BASE, "head takes the loops directory over");
			assert.deepEqual(head.snap.jobs, { enabled: 1, total: 2 }, `head reads the release's loops as they were; host.log:\n${logOf(w)}`);
			assert.ok(!/error|fail/i.test(logOf(w).replace(/^.*logged an error.*$/gm, "")), `nothing in the boot complains; host.log:\n${logOf(w)}`);
		} finally {
			await end(w);
		}
	} finally {
		await end(w);
	}
});
