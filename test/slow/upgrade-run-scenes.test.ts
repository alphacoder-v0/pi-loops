/**
 * The upgrade rehearsal with a run really run: the previous release's host runs a loop once
 * through the stand-in model, and after the upgrade head does not run it again — the cursor the
 * release's own runtime wrote is head's truth of what already ran. The byte-level scenes are
 * test/slow/upgrade-scenes.test.ts; the harness is test/slow/upgrade-world.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnHost } from "../../src/host-control.ts";
import { askHost } from "../../src/host-control-channel.ts";
import { pidAlive } from "../../src/lock.ts";
import { openStores } from "../../src/stores.ts";
import { BASE, SOON_MS, STARTS_MS, end, inEnv, logOf, skip, until, up } from "./handover-world.ts";
import { latestReleaseTag, releaseWorld, upgradeCopy } from "./upgrade-world.ts";

const TAG = latestReleaseTag();
const JOB = "cron-ran1111aaaa1111aaaa1111aaaa1111";

test("[upgrade] a loop the release ran is not run again after the upgrade", { timeout: 120_000, skip: skip || (TAG === undefined && "the checkout does not know the release tags") }, async () => {
	const released = releaseWorld(TAG);
	assert.ok(released, "the release extracts");
	const { w, tree } = released;

	// The stand-in model answers plainly: the run starts and ends in seconds. Its log is the
	// truth of a run having started at all — every run's first request is a line there.
	const portFile = path.join(w.dir, "model.port");
	const modelLog = path.join(w.dir, "model.log");
	const model = spawn(process.execPath, [path.join(import.meta.dirname, "..", "downstream", "fake-model.mjs"), portFile], {
		env: { ...process.env, FAKE_MODEL_LOG: modelLog },
		stdio: "ignore",
	});
	try {
		await until("the stand-in model listens", w, () => fs.existsSync(portFile) || undefined, STARTS_MS);
		const agentDir = w.env.PI_CODING_AGENT_DIR;
		fs.mkdirSync(agentDir, { recursive: true });
		fs.writeFileSync(
			path.join(agentDir, "models.json"),
			JSON.stringify({ providers: { fake: { baseUrl: `http://127.0.0.1:${fs.readFileSync(portFile, "utf8").trim()}/v1`, api: "openai-completions", apiKey: "fake", models: [{ id: "fake-model" }] } } }),
		);

		// Due since long ago, hourly: the release's host runs it once at startup, and it is not due
		// again within the scene — unless the upgrade loses that it ran.
		const store = (await import(path.join(tree, "src", "store.ts"))) as {
			JobStore: new (dir: string) => { add(job: unknown): Promise<unknown> };
		};
		await new store.JobStore(w.dir).add({
			id: JOB,
			name: "rehearsal-ran",
			schedule: { kind: "every", ms: 3_600_000 },
			stateful: true,
			prompt: "report",
			cwd: w.dir,
			enabled: true,
			catchUp: true,
			createdAt: "2026-01-01T00:00:00.000+00:00",
			owner: "project",
		});

		const first = inEnv(w, () => spawnHost({ dir: w.dir, packageDir: w.copy }));
		try {
			const old = await up(w, { started: first });
			const stores = openStores(w.dir);
			const closed = () => stores.jobs.allRuns().filter((r) => r.jobId === JOB && r.finishedAt);
			await until("the release runs the loop once", w, () => closed().length > 0 || undefined, STARTS_MS);
			assert.equal(closed().length, 1, "one closed run");
			await askHost(w.dir, { op: "stop" });
			await until("the release's host leaves", w, () => !pidAlive(old.rec.pid) || undefined, SOON_MS);
			const requestsThen = fs.readFileSync(modelLog, "utf8").trim().split("\n").length;

			upgradeCopy(w);
			const second = inEnv(w, () => spawnHost({ dir: w.dir, packageDir: w.copy }));
			try {
				const head = await up(w, { started: second, not: old.rec.pid });
				assert.equal(head.snap.version, BASE, "head takes the loops directory over");
				// A spurious run fires at startup: a few seconds past the boot it would have reached
				// the model. None did — the cursor the release wrote is what head goes by.
				await new Promise((r) => setTimeout(r, 6_000));
				const requestsNow = fs.readFileSync(modelLog, "utf8").trim().split("\n").length;
				assert.equal(requestsNow, requestsThen, `no run started after the upgrade; host.log:\n${logOf(w)}`);
				assert.equal(closed().length, 1, "still exactly one closed run");
			} finally {
				await end(w);
			}
		} finally {
			await end(w);
		}
	} finally {
		if (model.exitCode === null && model.signalCode === null) model.kill("SIGKILL");
	}
});
