import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { writeFileAtomic } from "./lock.ts";
import { stamp } from "./schedule.ts";
import { errorText } from "./error-text.ts";

export const DEVICE_COOKIE = "pi_web_device";
export const DEVICE_STORAGE_KEY = "pi-loops-device";
export const DEVICE_MAX_TRIES = 20;
export const DEVICE_CAP = 64;

export interface DeviceRecord {
	since: string;
	lastSeen: string;
	secretHash: string;
}

export interface DeviceFile {
	v: 1;
	tokenHash: string;
	devices: Record<string, DeviceRecord>;
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const DEVICE_ID = /^[0-9a-f]{32}$/;

export function sameSecret(given: string, kept: string): boolean {
	const a = Buffer.from(given);
	const b = Buffer.from(kept);
	return a.length === b.length && timingSafeEqual(a, b);
}

export function deviceVerdict(record: DeviceRecord | undefined, secret: string | undefined): "ok" | "unknown" | "bad" {
	if (!record) return "unknown";
	if (!secret) return "bad";
	return sameSecret(sha256(secret), record.secretHash) ? "ok" : "bad";
}

export function parseDeviceFile(text: string | undefined, tokenHash: string): DeviceFile {
	const empty: DeviceFile = { v: 1, tokenHash, devices: {} };
	if (text === undefined) return empty;
	let raw: any;
	try {
		raw = JSON.parse(text);
	} catch {
		return empty;
	}
	if (raw?.v !== 1 || raw.tokenHash !== tokenHash || typeof raw.devices !== "object" || raw.devices === null) return empty;
	const devices: Record<string, DeviceRecord> = {};
	for (const [id, r] of Object.entries<any>(raw.devices)) {
		if (DEVICE_ID.test(id) && typeof r?.secretHash === "string" && typeof r.since === "string" && typeof r.lastSeen === "string") devices[id] = { since: r.since, lastSeen: r.lastSeen, secretHash: r.secretHash };
	}
	return { v: 1, tokenHash, devices };
}

export class DeviceStore {
	private readonly file: string;
	private data: DeviceFile;
	private readonly tries = new Map<string, number>();
	private readonly log: (line: string) => void;

	constructor(dir: string, token: string, log: (line: string) => void) {
		this.log = log;
		this.file = path.join(dir, "web-devices.json");
		let text: string | undefined;
		try {
			text = fs.readFileSync(this.file, "utf8");
		} catch {
			text = undefined;
		}
		this.data = parseDeviceFile(text, sha256(token));
	}

	known(id: string | undefined): boolean {
		return id !== undefined && Object.hasOwn(this.data.devices, id);
	}

	enroll(id: string | undefined): { id: string; secret: string } {
		const now = stamp();
		const keep = this.known(id) ? (id as string) : randomBytes(16).toString("hex");
		const secret = randomBytes(32).toString("hex");
		this.data.devices[keep] = { since: this.data.devices[keep]?.since ?? now, lastSeen: now, secretHash: sha256(secret) };
		this.tries.delete(keep);
		const others = Object.keys(this.data.devices)
			.filter((other) => other !== keep)
			.sort((a, b) => Date.parse(this.data.devices[b].lastSeen) - Date.parse(this.data.devices[a].lastSeen));
		for (const old of others.slice(DEVICE_CAP - 1)) delete this.data.devices[old];
		this.save();
		return { id: keep, secret };
	}

	trade(id: string | undefined, secret: string | undefined): { ok: true } | { status: 401 | 403; why: string } {
		const record = this.known(id) ? this.data.devices[id as string] : undefined;
		const verdict = deviceVerdict(record, secret);
		if (verdict === "unknown") return { status: 401, why: "no device" };
		const device = id as string;
		if (verdict === "bad") {
			const n = (this.tries.get(device) ?? 0) + 1;
			this.tries.set(device, n);
			if (n >= DEVICE_MAX_TRIES) {
				delete this.data.devices[device];
				this.tries.delete(device);
				this.save();
				this.log("pi-loops web: a browser gave the wrong device secret twenty times; it pairs again from now on");
			}
			return { status: 403, why: "bad device secret" };
		}
		this.tries.delete(device);
		this.data.devices[device].lastSeen = stamp();
		this.save();
		return { ok: true };
	}

	private save() {
		try {
			writeFileAtomic(this.file, `${JSON.stringify(this.data, null, 2)}\n`, 0o600);
		} catch (err: any) {
			this.log(`pi-loops web: could not write ${this.file}: ${errorText(err)}`);
		}
	}
}


export type KeyKind = "events" | "file" | "preview" | "background";
export const KEY_KINDS: readonly KeyKind[] = ["events", "file", "preview"];

export interface UrlKey {
	sessionId: string;
	kind: KeyKind;
	path?: string;
	expires: number;
}

export const KEY_TTL_MS: Readonly<Record<KeyKind, number>> = { events: 10 * 60_000, file: 60_000, preview: 60_000, background: 60_000 };
export const KEYS_CAP = 256;

export function keyOpens(key: UrlKey | undefined, ask: { kind: KeyKind; sessionId?: string; path?: string }, now: number): boolean {
	if (!key || key.kind !== ask.kind || key.expires <= now) return false;
	if (ask.kind === "background") return true;
	if (ask.kind !== "preview" && key.sessionId !== ask.sessionId) return false;
	return ask.kind === "events" || key.path === ask.path;
}

export class UrlKeys {
	private readonly keys = new Map<string, UrlKey>();

	mint(sessionId: string, kind: KeyKind, keyPath?: string, now = Date.now()): string {
		for (const [k, v] of this.keys) if (v.expires <= now) this.keys.delete(k);
		const key = randomBytes(16).toString("hex");
		this.keys.set(key, { sessionId, kind, path: keyPath, expires: now + KEY_TTL_MS[kind] });
		while (this.keys.size > KEYS_CAP) this.keys.delete(this.keys.keys().next().value as string);
		return key;
	}

	spend(key: string | null, ask: { kind: KeyKind; sessionId?: string; path?: string }, now = Date.now()): boolean {
		if (!key) return false;
		const found = this.keys.get(key);
		if (found && found.kind !== "events") this.keys.delete(key);
		return keyOpens(found, ask, now);
	}
}
