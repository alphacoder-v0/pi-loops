import { clockStore } from "./clock.ts";
import { type ListedJob, listedJobs } from "./job-status.ts";
import { sameProject } from "./paths.ts";
import { previewRedacted } from "./redact.ts";
import { RequestStore } from "./requests.ts";
import { formatSchedule } from "./schedule.ts";
import { JobStore } from "./store.ts";
import { historyOf } from "./stores.ts";
import { type DynamicTriggerRule, TriggerStore } from "./triggers.ts";

export function scopedList<T extends { cwd: string }>(rows: T[], cwd: string, everywhere = false): T[] {
	return everywhere ? rows : rows.filter((row) => sameProject(row.cwd, cwd));
}

export function jobSummary(job: ListedJob, error: string | undefined) {
	const { id, name, enabled, proposed, stateful, status } = job;
	return {
		id, name, enabled, stateful, proposed: proposed ? true : undefined, verify: job.verify ?? false,
		schedule: formatSchedule(job.schedule), action_preview: previewRedacted(job.prompt, 120),
		last_error: error ? previewRedacted(error, 120) : undefined,
		consecutive_failures: status.streak || undefined,
	};
}

export function ruleSummary(rule: DynamicTriggerRule) {
	const { id, enabled, proposed, fireOnce, promoteToChat } = rule;
	return {
		id, enabled, proposed: proposed ? true : undefined, fire_once: fireOnce, promote_to_chat: promoteToChat,
		condition: previewRedacted(rule.condition, 200), action: previewRedacted(rule.action, 200),
	};
}

/** A shell read must not start a host or convert old stores. Ownership and next dispatch need a live host. */
export function projectAutomation(dir: string, cwd: string) {
	const jobs = new JobStore(dir);
	const rules = new TriggerStore(dir);
	const history = historyOf(jobs)();
	const listed = listedJobs({
		book: () => ({ jobs: scopedList(jobs.load(), cwd), clock: clockStore(dir).read() }),
		requests: new RequestStore(dir), history: () => history,
	});
	return {
		// The live status can show a wait reason or an active run in place of the last failure.
		jobs: listed.map((j) => ({
			...jobSummary(j, history.get(j.id)?.failed?.error), consecutive_failures: j.status.streak,
		})),
		rules: scopedList(rules.load(), cwd).map(ruleSummary),
	};
}
