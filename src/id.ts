import { createHash, randomBytes } from "node:crypto";

/** A new id: `prefix-` and 32 random hex digits. */
export function newId(prefix: string): string {
	return `${prefix}-${randomBytes(16).toString("hex")}`;
}

/** The id of something that is made once: `prefix-` and the first 32 hex digits of SHA-256(`seed`). Pure. */
export function hashId<P extends string>(prefix: P, seed: string): `${P}-${string}` {
	return `${prefix}-${hex32(seed)}`;
}

/** The first 32 hex digits of SHA-256(`seed`). */
export function hex32(seed: string): string {
	return createHash("sha256").update(seed).digest("hex").slice(0, 32);
}

/** Whether `value` is an id of `prefix` as `newId` and `hashId` make it: matched whole. */
export function isId(prefix: string, value: unknown): value is string {
	return typeof value === "string" && value.length === prefix.length + 33 && value.startsWith(`${prefix}-`) && /^[0-9a-f]{32}$/.test(value.slice(prefix.length + 1));
}
