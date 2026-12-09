import * as sdk from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { piTooOld } from "./pi-floor.ts";

export default async function (pi: ExtensionAPI) {
	const refusal = piTooOld(sdk.VERSION);
	if (refusal) throw new Error(refusal);
	const { default: piLoops } = await import("./pi-loops.ts");
	return piLoops(pi);
}
