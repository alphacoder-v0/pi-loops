
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export function thinkingLevelOrUndefined(value: string | undefined): string | undefined {
	return value && (THINKING_LEVELS as readonly string[]).includes(value) ? value : undefined;
}

export function requireThinkingLevel(value: string): string {
	const level = thinkingLevelOrUndefined(value);
	if (!level) throw new Error(`unknown thinking level "${value}"; pick one of ${THINKING_LEVELS.join(", ")}`);
	return level;
}
