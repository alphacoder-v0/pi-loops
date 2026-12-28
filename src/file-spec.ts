interface ComparisonJob {
	recipe?: string;
	prompt: string;
	verify?: boolean;
	gate?: unknown;
}

export function isFileComparison(job: ComparisonJob): boolean {
	return !!job.recipe && /^@file-change(?:\s|$)/.test(job.prompt);
}

/** Check the final job, including edits that add a comparison to an existing command gate. */
export function comparisonSpec(job: ComparisonJob) {
	if (!isFileComparison(job)) return undefined;
	const spec = /^@file-change ([A-Za-z0-9][A-Za-z0-9_.-]{0,63}) (#(?:[._-]#)*)$/.exec(job.prompt);
	if (!spec || job.verify || job.gate) {
		throw new Error("Invalid file comparison. Use @file-change NAME #.#.# alone, without a gate or checker.");
	}
	return { name: spec[1], mask: spec[2] };
}
