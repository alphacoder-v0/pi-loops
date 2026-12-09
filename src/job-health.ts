import { FAILING_AFTER } from "./backoff.ts";
import type { ListedJob } from "./job-status.ts";
import { checkLane } from "./lane.ts";
import { fitChars } from "./redact.ts";
import type { DynamicTriggerRule } from "./triggers.ts";

export function failingJobs(jobs: readonly ListedJob[]): ListedJob[] {
	return jobs.filter((j) => j.enabled && j.status.streak >= FAILING_AFTER).sort((a, b) => b.status.streak - a.status.streak);
}

export function failingSummary(jobs: readonly ListedJob[]): string | undefined {
	const failing = failingJobs(jobs);
	const worst = failing[0];
	if (!worst) return undefined;
	const label = worst.name ?? worst.id;
	return `${failing.length} ${failing.length === 1 ? "loop" : "loops"} failing (${fitChars(label, 24)} ×${worst.status.streak})`;
}

export function ruleFailureMark(rule: Pick<DynamicTriggerRule, "enabled" | "cwd">, history: ReadonlyMap<string, { readonly streak: number }>): string | undefined {
	const lane = checkLane(rule.cwd);
	const n = lane ? (history.get(lane)?.streak ?? 0) : 0;
	return rule.enabled && n >= FAILING_AFTER ? `[failing ×${n}]` : undefined;
}
