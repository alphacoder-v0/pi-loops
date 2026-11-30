import { test } from "node:test";
import assert from "node:assert/strict";
import { openStores, switchJob } from "../src/stores.ts";
import { DISABLED_BY_PERSON, type LoopJob } from "../src/store.ts";
import { tmp } from "./tmp.ts";

test("[switch-job] a person's off is the person's, and on clears the cursor so the slots missed while off are not caught up", async () => {
	const stores = openStores(tmp("pi-loops-switch-"));
	const job: LoopJob = { id: "cron-a", schedule: { kind: "every", ms: 60_000 }, stateful: true, prompt: "look", cwd: "/p", enabled: true, catchUp: true, createdAt: "2026-01-01T00:00:00.000Z" };
	await stores.jobs.add(job);
	const off = await switchJob(stores, "cron-a", false, "2026-01-02T00:00:00.000Z");
	assert.deepEqual([off?.enabled, off?.disabled], [false, { code: "person", why: DISABLED_BY_PERSON, at: "2026-01-02T00:00:00.000Z" }]);
	assert.equal(stores.clock.read().jobs["cron-a"]?.cleared, undefined, "off leaves the cursor");
	const on = await switchJob(stores, "cron-a", true, "2026-01-03T00:00:00.000Z");
	assert.deepEqual([on?.enabled, on?.disabled], [true, undefined]);
	assert.equal(stores.clock.read().jobs["cron-a"]?.cleared, "2026-01-03T00:00:00.000Z");
});
