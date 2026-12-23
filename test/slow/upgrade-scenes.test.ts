/**
 * The upgrade rehearsal with real processes: the previous release's own code writes loop state,
 * and after the upgrade head boots on it with everything still there. The first scene of
 * AGENT-LESSONS' upgrade rehearsals; the harness is test/slow/upgrade-world.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { readHostService, spawnHost } from "../../src/host-control.ts";
import { askHost } from "../../src/host-control-channel.ts";
import { pidAlive } from "../../src/lock.ts";
import { BASE, SOON_MS, STARTS_MS, end, inEnv, logOf, skip, until, up } from "./handover-world.ts";
import { checkRunAfterUpgrade } from "./upgrade-run.ts";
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

test("[upgrade] the release's inbox findings and stored events are head's too", { timeout: 180_000, skip: skip || (TAG === undefined && "the checkout does not know the release tags") }, async () => {
	const released = releaseWorld(TAG);
	assert.ok(released, "the release extracts");
	const { w, tree } = released;

	// The release's own writers file one finding and store one event: what a loop left in the
	// loops directory while the release ran it.
	const { Inbox } = (await import(path.join(tree, "src", "inbox.ts"))) as {
		Inbox: new (dir: string) => { append(entry: Record<string, unknown>): Promise<unknown> };
	};
	const { EventLog } = (await import(path.join(tree, "src", "events.ts"))) as {
		EventLog: new (dir: string, kind: string) => { append(source: string, raw: string): void };
	};
	await new Inbox(w.dir).append({
		source: "cron:rehearsal",
		run_id: "run-rehearsal-1",
		job_id: "cron-aaaa1111aaaa1111aaaa1111aaaa1111",
		cwd: w.dir,
		text: "a finding the release filed",
		kind: "news",
	});
	new EventLog(w.dir, "background").append("gate:rehearsal", "the raw event the release stored");

	const first = inEnv(w, () => spawnHost({ dir: w.dir, packageDir: w.copy }));
	try {
		const old = await up(w, { started: first });
		assert.equal(old.snap.inboxNew, 1, "the release counts its own finding");

		await askHost(w.dir, { op: "stop" });
		await until("the release's host leaves", w, () => !pidAlive(old.rec.pid) || undefined, SOON_MS);

		upgradeCopy(w);
		const second = inEnv(w, () => spawnHost({ dir: w.dir, packageDir: w.copy }));
		try {
			const head = await up(w, { started: second, not: old.rec.pid });
			assert.equal(head.snap.inboxNew, 1, `head counts the release's finding as new; host.log:\n${logOf(w)}`);

			// The shell of the upgraded copy reads both stores as the release wrote them.
			const cli = path.join(w.copy, "src", "cli-entry.mjs");
			const env = { ...process.env, ...w.env };
			const inbox = JSON.parse(execFileSync(process.execPath, [cli, "inbox", "list", "--all", "--json"], { env, encoding: "utf8" })) as { findings: Array<{ text?: string }> };
			assert.ok(inbox.findings.some((f) => f.text === "a finding the release filed"), "head's shell lists the release's finding");
			const events = execFileSync(process.execPath, [cli, "events", "list"], { env, encoding: "utf8" });
			assert.ok(events.includes("gate:rehearsal"), `head's shell lists the release's stored event: ${events}`);
		} finally {
			await end(w);
		}
	} finally {
		await end(w);
	}
});

const V2_TAG = "v0.24.2";

test("[upgrade] a loops directory the last version-2 release left converts at head's start", { timeout: 180_000, skip: skip || (TAG === undefined && "the checkout does not know the release tags") }, async () => {
	const released = releaseWorld(V2_TAG);
	assert.ok(released, `${V2_TAG} extracts`);
	const { w, tree } = released;

	// v0.24.2 is the last release whose jobs.json is version 2: its own JobStore writes the bytes
	// the conversion (src/convert-v2.ts) exists for. No boot of it — what converts is the state.
	const store = (await import(path.join(tree, "src", "store.ts"))) as {
		JobStore: new (dir: string) => { add(job: unknown): Promise<unknown> };
	};
	const jobs = new store.JobStore(w.dir);
	await jobs.add({
		id: "cron-v2aa1111v2aa1111v2aa1111v2aa1111",
		name: "rehearsal-v2",
		schedule: { kind: "cron", expr: "0 9 * * *" },
		stateful: true,
		prompt: "the v2 rehearsal loop",
		cwd: w.dir,
		enabled: true,
		catchUp: false,
		createdAt: new Date().toISOString(),
		owner: "project",
	});
	const before = JSON.parse(fs.readFileSync(path.join(w.dir, "jobs.json"), "utf8")) as { version: number };
	assert.equal(before.version, 2, "the release really wrote a version 2 file");

	// Head's code on the release's state: the conversion runs at head's start, in the directory
	// exactly as the older version left it.
	upgradeCopy(w);
	const started = inEnv(w, () => spawnHost({ dir: w.dir, packageDir: w.copy }));
	try {
		const head = await up(w, { started });
		assert.equal(head.snap.version, BASE, "head boots on the unconverted directory");

		// The conversion's contract: version 3 with the job carried, the version 2 file kept as a
		// backup, and nothing in the boot complaining.
		const after = JSON.parse(fs.readFileSync(path.join(w.dir, "jobs.json"), "utf8")) as {
			version: number;
			jobs: Array<{ id: string; schedule?: { expr?: string }; enabled: boolean }>;
		};
		assert.equal(after.version, 3, "head converted the jobs file");
		assert.ok(fs.existsSync(path.join(w.dir, "jobs.json.v2.bak")), "and kept the version 2 original");
		const carried = after.jobs.find((j) => j.id === "cron-v2aa1111v2aa1111v2aa1111v2aa1111");
		assert.ok(carried, "the v2 loop is still there");
		assert.equal(carried!.schedule?.expr, "0 9 * * *", "with its schedule");
		assert.equal(carried!.enabled, true, "with its state");
		assert.deepEqual(head.snap.jobs, { enabled: 1, total: 1 }, `head serves the converted loop; host.log:\n${logOf(w)}`);
		assert.ok(!/error|fail/i.test(logOf(w).replace(/^.*logged an error.*$/gm, "")), `nothing in the boot complains; host.log:\n${logOf(w)}`);
	} finally {
		await end(w);
	}
});

// The scenes reuse compiled modules at one install path. Each gets fresh state and starts its own hosts.
test("[upgrade] a loop the release ran is not run again after the upgrade", {
	timeout: 120_000,
	skip: skip || (TAG === undefined && "the checkout does not know the release tags"),
}, () => checkRunAfterUpgrade(TAG));
