import type { ClockStore, JobClock } from "../src/clock.ts";
import { listedJob, runHistory } from "../src/job-status.ts";
import type { JobStore, LoopJob } from "../src/store.ts";

export async function addJob(stores: { jobs: JobStore; clock: ClockStore }, job: LoopJob, clock: JobClock = { runs: 0 }): Promise<LoopJob> {
	await stores.jobs.add(job);
	stores.clock.seed({ [job.id]: clock });
	return job;
}
export function listed(stores: { jobs: JobStore; clock: ClockStore }, id: string) {
	const job = stores.jobs.load().find((j) => j.id === id);
	return job && listedJob(job, stores.clock.read().jobs[id], [], runHistory(stores.jobs.allRuns()).get(id));
}
