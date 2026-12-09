import { createHash, randomBytes } from "node:crypto";

export function newId(prefix: string): string {
	return `${prefix}-${randomBytes(16).toString("hex")}`;
}

export function hashId<P extends string>(prefix: P, seed: string): `${P}-${string}` {
	return `${prefix}-${hex32(seed)}`;
}

export function hex32(seed: string): string {
	return createHash("sha256").update(seed).digest("hex").slice(0, 32);
}

export function isId(prefix: string, value: unknown): value is string {
	return typeof value === "string" && value.length === prefix.length + 33 && value.startsWith(`${prefix}-`) && /^[0-9a-f]{32}$/.test(value.slice(prefix.length + 1));
}
