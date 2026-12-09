export const PI_MIN_VERSION = "0.84.3";

export function compareVersions(a: string, b: string): number {
	const left = parse(a) ?? [0, 0, 0];
	const right = parse(b) ?? [0, 0, 0];
	for (let i = 0; i < 3; i++) {
		if (left[i] !== right[i]) return left[i] > right[i] ? 1 : -1;
	}
	return 0;
}

function parse(version: string): [number, number, number] | undefined {
	const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
	return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

export function piTooOld(version: string | undefined, min: string = PI_MIN_VERSION): string | undefined {
	const have = version === undefined ? undefined : parse(version);
	const need = parse(min);
	if (!need) throw new Error(`PI_MIN_VERSION is not a version: ${JSON.stringify(min)}`);
	const upgrade = "upgrade pi (`pi update`, or `npm i -g @earendil-works/pi-coding-agent`)";
	if (!have) return `pi-loops needs pi ${min} or newer and this pi reports ${version === undefined ? "no version" : `version ${JSON.stringify(version)}`}: ${upgrade}`;
	for (let i = 0; i < 3; i++) {
		if (have[i] > need[i]) return undefined;
		if (have[i] < need[i]) return `pi-loops needs pi ${min} or newer and this is pi ${version}: ${upgrade}`;
	}
	return undefined;
}
