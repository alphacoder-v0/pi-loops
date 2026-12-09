export type Random = () => number;

export function prng(seed: number): Random {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return (t ^ (t >>> 14)) >>> 0;
	};
}

export const pick = <T>(list: readonly T[], n: number): T => list[n % list.length];

export function weighted<K extends string>(weights: ReadonlyArray<readonly [K, number]>, n: number): K {
	let left = n % weights.reduce((sum, [, weight]) => sum + weight, 0);
	for (const [key, weight] of weights) {
		if (left < weight) return key;
		left -= weight;
	}
	return weights[weights.length - 1][0];
}
