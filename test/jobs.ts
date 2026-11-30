/** Jobs as version 3 holds them, for the scenes: added as a definition and a cursor, and read back as the lists read them. */
import type { ClockStore, JobClock } from "../src/clock.ts";
import { listedJob, runHistory } from "../src/job-status.ts";
import type { JobStore, LoopJob } from "../src/store.ts";

/** Adds a job as version 3 holds it: the definition to jobs.json and its cursor to clock.json. */
export async function addJob(stores: { jobs: JobStore; clock: ClockStore }, job: LoopJob, clock: JobClock = { runs: 0 }): Promise<LoopJob> {
	await stores.jobs.add(job);
	stores.clock.seed({ [job.id]: clock });
	return job;
}
/** A job as the lists read it: the definition with the status derived from its cursor and the run log. */
export function listed(stores: { jobs: JobStore; clock: ClockStore }, id: string) {
	const job = stores.jobs.load().find((j) => j.id === id);
	return job && listedJob(job, stores.clock.read().jobs[id], [], runHistory(stores.jobs.allRuns()).get(id));
}
