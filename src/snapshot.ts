
export const SNAPSHOT_MIN_GAP_MS = 60_000;

export function snapshotFingerprint(data: any): string {
	return JSON.stringify({
		scheduler: { running: data.scheduler?.running, host: data.scheduler?.host?.running },
		paused: data.paused,
		counts: data.counts,
		mcp: (data.mcp ?? []).map((m: any) => ({ name: m.name, state: m.state, tools: m.tools, attention: m.attention, lastError: m.lastError })),
		mcpConfigError: data.mcpConfigError,
		hooks: data.hooks,
		tools: data.tools,
	});
}

export function shouldEmitSnapshot(prev: { fingerprint?: string; at: number }, next: string, now: number, force: boolean): boolean {
	if (force) return true;
	if (next === prev.fingerprint) return false;
	return now - prev.at >= SNAPSHOT_MIN_GAP_MS;
}
