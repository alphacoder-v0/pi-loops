import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface LockOptions {
	staleMs?: number;
	timeoutMs?: number;
}

function writeOwner(lockPath: string): string | undefined {
	const token = `${process.pid}.${randomBytes(6).toString("hex")}`;
	try {
		fs.writeFileSync(path.join(lockPath, "owner"), token, "utf8");
		return token;
	} catch {
		return undefined;
	}
}

function releaseOwned(lockPath: string, token: string | undefined): void {
	if (!token) return;
	let current: string;
	try {
		current = fs.readFileSync(path.join(lockPath, "owner"), "utf8");
	} catch {
		return;
	}
	if (current !== token) return;
	try {
		fs.rmSync(lockPath, { recursive: true, force: true });
	} catch {
		/* the stale window will break it */
	}
}

export function withFileLockSync<T>(lockPath: string, fn: () => T, opts: LockOptions = {}): T {
	const staleMs = opts.staleMs ?? 10_000;
	const deadline = Date.now() + (opts.timeoutMs ?? staleMs + 5_000);
	fs.mkdirSync(path.dirname(lockPath), { recursive: true });
	const spin = new Int32Array(new SharedArrayBuffer(4));
	for (;;) {
		try {
			fs.mkdirSync(lockPath);
			break;
		} catch (err: any) {
			if (err?.code !== "EEXIST") throw err;
			if (Date.now() > deadline) throw new Error(`timed out waiting for lock ${lockPath}`);
			try {
				if (Date.now() - fs.statSync(lockPath).mtimeMs > staleMs) {
					fs.rmSync(lockPath, { recursive: true, force: true });
					continue;
				}
			} catch {
				/* vanished, or unreadable: wait and try again */
			}
			Atomics.wait(spin, 0, 0, 5 + Math.floor(Math.random() * 10));
		}
	}
	const token = writeOwner(lockPath);
	try {
		return fn();
	} finally {
		releaseOwned(lockPath, token);
	}
}

export async function withFileLock<T>(lockPath: string, fn: () => Promise<T> | T, opts: LockOptions = {}): Promise<T> {
	const staleMs = opts.staleMs ?? 10_000;
	const timeoutMs = opts.timeoutMs ?? staleMs + 5_000;
	const deadline = Date.now() + timeoutMs;
	fs.mkdirSync(path.dirname(lockPath), { recursive: true });
	for (;;) {
		try {
			fs.mkdirSync(lockPath);
			break;
		} catch (err: any) {
			if (err?.code !== "EEXIST") throw err;
			if (Date.now() > deadline) throw new Error(`timed out waiting for lock ${lockPath}`);
			try {
				const age = Date.now() - fs.statSync(lockPath).mtimeMs;
				if (age > staleMs) {
					fs.rmSync(lockPath, { recursive: true, force: true });
					continue;
				}
			} catch {
				/* vanished between EEXIST and stat, or unreadable: wait and try again */
			}
			await sleep(20 + Math.floor(Math.random() * 30));
		}
	}
	const token = writeOwner(lockPath);
	try {
		return await fn();
	} finally {
		releaseOwned(lockPath, token);
	}
}

export function appendLines(file: string, text: string): void {
	fs.appendFileSync(file, endsTorn(file) ? `\n${text}` : text, "utf8");
}

function endsTorn(file: string): boolean {
	let fd: number | undefined;
	try {
		fd = fs.openSync(file, "r");
		const size = fs.fstatSync(fd).size;
		if (size === 0) return false;
		const last = Buffer.alloc(1);
		fs.readSync(fd, last, 0, 1, size - 1);
		return last[0] !== 0x0a;
	} catch {
		return false;
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
}

export function writeFileAtomic(file: string, data: string, mode?: number): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
	let fd: number | undefined;
	try {
		fd = fs.openSync(tmp, "w", mode);
		fs.writeFileSync(fd, data, "utf8");
		try {
			fs.fsyncSync(fd);
		} catch {
			/* not supported here */
		}
	} catch (err) {
		try {
			fs.rmSync(tmp, { force: true });
		} catch {
			/* nothing more to do */
		}
		throw err;
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
	try {
		fs.renameSync(tmp, file);
	} catch (err) {
		try {
			fs.rmSync(tmp, { force: true });
		} catch {
			/* nothing more to do */
		}
		throw err;
	}
	try {
		const dir = fs.openSync(path.dirname(file), "r");
		try {
			fs.fsyncSync(dir);
		} finally {
			fs.closeSync(dir);
		}
	} catch {
		/* directory fsync is not portable; the file fsync above is the important half */
	}
}

export function pidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err: any) {
		return err?.code === "EPERM";
	}
}
