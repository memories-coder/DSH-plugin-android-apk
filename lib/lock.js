// Cross-process file lock with token ownership, mtime heartbeat, dead-holder
// detection, and race-safe stale-lock reclamation via atomic rename.
import { open, mkdir, readFile, rename, rm, stat, utimes } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";

const HEARTBEAT_MS = 10_000;

function makeAbortError() {
	const err = new Error("operation aborted");
	err.name = "AbortError";
	return err;
}

function sleep(ms, signal) {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(signal.reason instanceof Error ? signal.reason : makeAbortError());
			return;
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal.reason instanceof Error ? signal.reason : makeAbortError());
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

function parseHolder(text) {
	// Format: `<pid>:<token>` (also tolerates legacy `<pid>@<time>` locks).
	const m = /^(\d+)[:@]/.exec(String(text).trim());
	return m ? Number(m[1]) : null;
}

function isPidAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		// EPERM means the process exists but belongs to another user/session.
		return err?.code === "EPERM";
	}
}

/**
 * Atomically move `lockPath` aside and remove it ONLY if its content still
 * matches `expectedContent` (or was unreadable when checked). Two concurrent
 * cleaners cannot both steal: exactly one `rename` wins. A brand-new lock
 * created at `lockPath` after the rename is never touched.
 */
async function reclaimIfUnchanged(lockPath, expectedContent) {
	const tomb = `${lockPath}.stale-${process.pid}-${randomUUID()}`;
	try {
		await rename(lockPath, tomb);
	} catch {
		return false; // another cleaner moved it, or owner already released
	}
	try {
		const moved = await readFile(tomb, "utf8").catch(() => null);
		if (moved === expectedContent) {
			await rm(tomb, { force: true }).catch(() => {});
			return true;
		}
		// Content changed (or unreadable): restore the file if the slot is free.
		try {
			await rename(tomb, lockPath);
		} catch {
			await rm(tomb, { force: true }).catch(() => {});
		}
		return false;
	} catch {
		await rm(tomb, { force: true }).catch(() => {});
		return false;
	}
}

/**
 * Run `fn` while holding an exclusive cross-process lock at `lockPath`.
 *
 * Stale reclamation rules:
 *  - never steal a lock whose recorded holder PID is still alive;
 *  - reclaim immediately (via atomic rename) when the holder PID is confirmed dead;
 *  - only fall back to `staleMs` age when the lock content has no readable PID
 *    (e.g. crash between create and write, or a foreign lock format).
 */
export async function withFileLock(lockPath, options, fn) {
	if (typeof options === "function") {
		fn = options;
		options = {};
	}
	const { log = () => {}, signal, timeoutMs = 30 * 60_000, staleMs = 120_000 } = options ?? {};
	const started = Date.now();
	const token = `${process.pid}:${randomUUID()}`;
	await mkdir(dirname(lockPath), { recursive: true });
	for (;;) {
		if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : makeAbortError();
		try {
			const handle = await open(lockPath, "wx");
			try {
				await handle.writeFile(`${token}\n`);
			} finally {
				await handle.close();
			}
			break;
		} catch (err) {
			if (err?.code !== "EEXIST") throw err;
		}

		const raw = await readFile(lockPath, "utf8").catch(() => null);
		if (raw === null) continue; // vanished between open and read — retry immediately
		const holderPid = parseHolder(raw);
		let stale = false;
		let why = "";
		if (holderPid !== null && holderPid !== process.pid && !isPidAlive(holderPid)) {
			stale = true;
			why = `holder pid ${holderPid} is gone`;
		} else if (holderPid === null) {
			try {
				const info = await stat(lockPath);
				if (Date.now() - info.mtimeMs > staleMs) {
					stale = true;
					why = "lock has unreadable owner metadata and is stale";
				}
			} catch {
				continue;
			}
		}
		if (stale) {
			if (await reclaimIfUnchanged(lockPath, raw)) {
				log(`[lock] reclaimed stale lock ${lockPath} (${why})`);
				continue;
			}
			continue;
		}
		if (Date.now() - started > timeoutMs) {
			throw new Error(`timed out waiting for toolchain lock ${lockPath}${holderPid ? ` (holder pid ${holderPid})` : ""}`);
		}
		await sleep(500, signal);
	}

	let released = false;
	const heartbeat = setInterval(() => {
		void (async () => {
			try {
				const current = await readFile(lockPath, "utf8");
				if (current.trim() === token) {
					const now = new Date();
					await utimes(lockPath, now, now);
				}
			} catch {
				// best-effort heartbeat; release still verifies token
			}
		})();
	}, HEARTBEAT_MS);
	heartbeat.unref?.();

	const release = async () => {
		if (released) return;
		released = true;
		clearInterval(heartbeat);
		const current = await readFile(lockPath, "utf8").catch(() => null);
		if (current !== null && current.trim() === token) {
			await rm(lockPath, { force: true }).catch(() => {});
		}
	};

	try {
		return await fn();
	} finally {
		await release();
	}
}
