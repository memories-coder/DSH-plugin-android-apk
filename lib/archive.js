// Archive validation and safe extraction helpers (Node built-ins only).
//
// Every archive is validated BEFORE extraction (path traversal, absolute paths,
// drive prefixes, Windows ADS/reserved names, duplicate paths, symlink escape
// entries, encrypted/unsupported ZIP entries, and zip-bomb size/ratio limits).
// Extraction always happens into a fresh private directory followed by a
// realpath containment walk, never directly over a live shared directory.
import { createReadStream } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, readlink, realpath, rename, rm } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createGunzip } from "node:zlib";
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";

const execFileAsync = promisify(execFile);

const DEFAULT_MAX_ENTRIES = 200_000;
const DEFAULT_MAX_UNCOMPRESSED = 6 * 1024 ** 3; // 6 GiB across the whole archive
const MAX_RATIO = 200;
const MIN_RATIO_CHECK_BYTES = 32 * 1024 * 1024;

/** True when `child` equals or lies inside `parent` on this platform. */
export function isPathInside(parent, child) {
	const rel = relative(resolve(parent), resolve(child));
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function makeAbortError() {
	const err = new Error("operation aborted");
	err.name = "AbortError";
	return err;
}

function throwIfAborted(signal) {
	if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : makeAbortError();
}

/**
 * Validate a single archive member name and return its normalized relative
 * POSIX path (no leading/trailing slash, never containing `..`).
 */
export function normalizeEntryName(rawName) {
	if (typeof rawName !== "string" || rawName.length === 0 || rawName.includes("\0")) {
		throw new Error("archive entry has an empty name or NUL byte");
	}
	const norm = rawName.replace(/\\/g, "/");
	if (norm.startsWith("/") || norm.startsWith("//") || /^[a-zA-Z]:/.test(norm)) {
		throw new Error(`unsafe absolute/drive archive entry: ${JSON.stringify(rawName)}`);
	}
	const isDir = norm.endsWith("/");
	const rawSegs = norm.split("/");
	if (rawSegs.some((s) => s === "..")) {
		throw new Error(`path traversal in archive entry: ${JSON.stringify(rawName)}`);
	}
	const segs = rawSegs.filter((s) => s !== "" && s !== ".");
	const clean = segs.join("/");
	for (const seg of segs) {
		if (seg.includes(":")) {
			throw new Error(`drive/NTFS-stream colon in archive entry: ${JSON.stringify(rawName)}`);
		}
		// eslint-disable-next-line no-control-regex
		if (/[\x00-\x1f]/.test(seg)) {
			throw new Error(`control character in archive entry: ${JSON.stringify(rawName)}`);
		}
		if (process.platform === "win32") {
			if (/[<>|"]/.test(seg) || /[. ]$/.test(seg) || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i.test(seg)) {
				throw new Error(`unsafe Windows archive entry segment: ${JSON.stringify(seg)}`);
			}
		}
	}
	return { clean, isDir };
}

function entryKey(clean) {
	return process.platform === "win32" ? clean.toLowerCase() : clean;
}

function assertLimits(limits) {
	return {
		maxEntries: limits.maxEntries ?? DEFAULT_MAX_ENTRIES,
		maxUncompressedBytes: limits.maxUncompressedBytes ?? DEFAULT_MAX_UNCOMPRESSED,
	};
}

/** Read a big-endian uint64 into a safe JS number, rejecting >2^53. */
function readSafeUInt64LE(buf, offset) {
	const value = buf.readBigUInt64LE(offset);
	if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("ZIP64 integer exceeds safe range");
	return Number(value);
}

/** Resolve ZIP64 per-entry sizes from the extra field when 32-bit fields are 0xffffffff. */
function zip64Sizes(extra, uncompSize, compSize) {
	if (uncompSize !== 0xffffffff && compSize !== 0xffffffff) return { uncompSize, compSize };
	let pos = 0;
	while (pos + 4 <= extra.length) {
		const id = extra.readUInt16LE(pos);
		const size = extra.readUInt16LE(pos + 2);
		pos += 4;
		if (pos + size > extra.length) break;
		if (id === 0x0001) {
			let p = pos;
			const end = pos + size;
			if (uncompSize === 0xffffffff && p + 8 <= end) {
				uncompSize = readSafeUInt64LE(extra, p);
				p += 8;
			}
			if (compSize === 0xffffffff && p + 8 <= end) {
				compSize = readSafeUInt64LE(extra, p);
			}
			break;
		}
		pos += size;
	}
	if (uncompSize === 0xffffffff || compSize === 0xffffffff) {
		throw new Error("incomplete ZIP64 size extra field");
	}
	return { uncompSize, compSize };
}

/** Parse EOCD (and ZIP64 EOCD when needed) from a file handle. */
async function readZipEnd(handle, fileSize) {
	const tailLen = Math.min(fileSize, 65_557);
	const tail = Buffer.alloc(tailLen);
	await handle.read(tail, 0, tailLen, fileSize - tailLen);
	let eocd = -1;
	for (let i = tailLen - 22; i >= 0; i--) {
		if (tail.readUInt32LE(i) !== 0x06054b50) continue;
		const commentLen = tail.readUInt16LE(i + 20);
		if (i + 22 + commentLen === tailLen) {
			eocd = i;
			break;
		}
	}
	if (eocd < 0) throw new Error("not a valid ZIP archive (end-of-central-directory record not found)");
	const diskNum = tail.readUInt16LE(eocd + 4);
	const cdDisk = tail.readUInt16LE(eocd + 6);
	if (diskNum !== 0 || cdDisk !== 0 || tail.readUInt16LE(eocd + 8) !== tail.readUInt16LE(eocd + 10)) {
		throw new Error("multi-disk ZIP archives are not supported");
	}
	let entries = tail.readUInt16LE(eocd + 10);
	let cdSize = tail.readUInt32LE(eocd + 12);
	let cdOffset = tail.readUInt32LE(eocd + 16);
	if (entries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
		// ZIP64 end-of-central-directory locator sits immediately before EOCD.
		let locPos = fileSize - tailLen + eocd - 20;
		let locBuf;
		if (locPos >= 0 && tail.length >= eocd - 0 && eocd >= 20) {
			locBuf = tail.subarray(eocd - 20, eocd);
			locPos = fileSize - tailLen + eocd - 20;
		} else {
			locBuf = Buffer.alloc(20);
			if (locPos < 0) throw new Error("missing ZIP64 locator");
			await handle.read(locBuf, 0, 20, locPos);
		}
		if (locBuf.readUInt32LE(0) !== 0x07064b50) throw new Error("missing ZIP64 locator");
		const zip64Offset = readSafeUInt64LE(locBuf, 8);
		const z64 = Buffer.alloc(56);
		await handle.read(z64, 0, 56, zip64Offset);
		if (z64.readUInt32LE(0) !== 0x06064b50) throw new Error("invalid ZIP64 EOCD record");
		entries = readSafeUInt64LE(z64, 32);
		cdSize = readSafeUInt64LE(z64, 40);
		cdOffset = readSafeUInt64LE(z64, 48);
	}
	if (cdOffset + cdSize > fileSize) throw new Error("ZIP central directory extends past end of file");
	return { entries, cdSize, cdOffset };
}

/** Validate a ZIP archive before any extraction; returns entry/size stats. */
export async function validateZipArchive(zipPath, limits = {}) {
	const { maxEntries, maxUncompressedBytes } = assertLimits(limits);
	const handle = await open(zipPath, "r");
	try {
		const st = await handle.stat();
		const { entries, cdSize, cdOffset } = await readZipEnd(handle, st.size);
		if (entries > maxEntries) throw new Error(`archive has too many entries (${entries} > ${maxEntries})`);
		if (entries === 0) throw new Error("ZIP archive is empty");
		const cd = Buffer.alloc(cdSize);
		await handle.read(cd, 0, cdSize, cdOffset);
		let pos = 0;
		let totalUncompressed = 0;
		let totalCompressed = 0;
		const seen = new Set();
		for (let i = 0; i < entries; i++) {
			if (pos + 46 > cd.length || cd.readUInt32LE(pos) !== 0x02014b50) {
				throw new Error(`corrupt ZIP central directory at entry ${i}`);
			}
			const flags = cd.readUInt16LE(pos + 8);
			const method = cd.readUInt16LE(pos + 10);
			const nameLen = cd.readUInt16LE(pos + 28);
			const extraLen = cd.readUInt16LE(pos + 30);
			const commentLen = cd.readUInt16LE(pos + 32);
			const next = pos + 46 + nameLen + extraLen + commentLen;
			if (next > cd.length) throw new Error("truncated ZIP central directory record");
			if (flags & 1) throw new Error("encrypted ZIP entries are not allowed");
			if (method !== 0 && method !== 8) throw new Error(`unsupported ZIP compression method ${method}`);
			const externalAttr = cd.readUInt32LE(pos + 38);
			const unixType = (externalAttr >>> 16) & 0o170000;
			if (unixType === 0o120000) throw new Error("symlink entries inside ZIP archives are not allowed");
			const { uncompSize, compSize } = zip64Sizes(
				cd.subarray(pos + 46 + nameLen, pos + 46 + nameLen + extraLen),
				cd.readUInt32LE(pos + 24),
				cd.readUInt32LE(pos + 20),
			);
			const { clean, isDir } = normalizeEntryName(cd.toString("utf8", pos + 46, pos + 46 + nameLen));
			if (clean) {
				const key = entryKey(clean);
				if (seen.has(key)) throw new Error(`duplicate archive path: ${JSON.stringify(clean)}`);
				seen.add(key);
			}
			if (!isDir) {
				totalUncompressed += uncompSize;
				totalCompressed += compSize;
				if (uncompSize >= MIN_RATIO_CHECK_BYTES && uncompSize / Math.max(compSize, 1) > MAX_RATIO) {
					throw new Error(`suspicious ZIP compression ratio on ${clean} — possible zip bomb`);
				}
				if (totalUncompressed > maxUncompressedBytes) {
					throw new Error(`archive uncompressed size exceeds limit (${totalUncompressed} bytes)`);
				}
			}
			pos = next;
		}
		if (totalUncompressed >= MIN_RATIO_CHECK_BYTES && totalUncompressed / Math.max(totalCompressed, 1) > MAX_RATIO) {
			throw new Error("suspicious overall ZIP compression ratio — possible zip bomb");
		}
		return { format: "zip", entryCount: entries, uncompressedBytes: totalUncompressed };
	} finally {
		await handle.close();
	}
}

function isZeroBlock(buf, offset) {
	for (let i = offset; i < offset + 512; i++) if (buf[i] !== 0) return false;
	return true;
}

function parseTarNumber(buf, start, length) {
	const first = buf[start];
	if (first & 0x80) {
		// POSIX base-256 encoding (positive values only).
		let value = BigInt(first & 0x7f);
		for (let i = start + 1; i < start + length; i++) value = (value << 8n) | BigInt(buf[i]);
		if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("tar entry size too large");
		return Number(value);
	}
	const text = buf.toString("ascii", start, start + length).replace(/\0/g, "").trim();
	if (!text) return 0;
	if (!/^[0-7]+$/.test(text)) throw new Error(`invalid tar numeric field: ${JSON.stringify(text)}`);
	return parseInt(text, 8);
}

function parsePax(body) {
	const out = {};
	let pos = 0;
	while (pos < body.length) {
		const space = body.indexOf(32, pos);
		if (space < 0) break;
		const len = Number(body.toString("ascii", pos, space));
		if (!Number.isInteger(len) || len <= space - pos || pos + len > body.length) break;
		const record = body.toString("utf8", space + 1, pos + len).replace(/\n$/, "");
		const eq = record.indexOf("=");
		if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
		pos += len;
	}
	return out;
}

function checkTarLink(clean, linkname, type) {
	if (!linkname || linkname.includes("\0")) throw new Error("tar link entry has an empty target");
	const targetNorm = linkname.replace(/\\/g, "/");
	if (targetNorm.startsWith("/") || /^[a-zA-Z]:/.test(targetNorm)) {
		throw new Error(`tar link target escapes root: ${linkname}`);
	}
	// POSIX symlinks resolve relative to the link's parent; hardlinks resolve from root.
	const baseDir = type === "2" ? posix.dirname(clean) : ".";
	const resolved = posix.normalize(posix.join(baseDir, targetNorm));
	if (resolved === ".." || resolved.startsWith("../")) {
		throw new Error(`tar link target escapes archive root: ${clean} -> ${linkname}`);
	}
}

/** Validate a .tar.gz archive (including PAX and symlink/hardlink targets). */
export async function validateTarGzArchive(archivePath, { signal, ...limits } = {}) {
	const { maxEntries, maxUncompressedBytes } = assertLimits(limits);
	const source = createReadStream(archivePath);
	const gunzip = createGunzip();
	source.pipe(gunzip);
	let pending = Buffer.alloc(0);
	let entries = 0;
	let totalUncompressed = 0;
	const seen = new Set();
	let paxNext = {};
	let paxGlobal = {};
	const readString = (buf, start, len) => {
		const end = start + len;
		let zero = buf.indexOf(0, start);
		if (zero < 0 || zero > end) zero = end;
		return buf.toString("utf8", start, zero);
	};
	try {
		for await (const chunk of gunzip) {
			throwIfAborted(signal);
			pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
			while (pending.length >= 512) {
				if (isZeroBlock(pending, 0)) {
					pending = pending.subarray(512);
					continue;
				}
				const header = pending.subarray(0, 512);
				const size = parseTarNumber(header, 124, 12);
				const blocks = Math.ceil(size / 512) * 512;
				if (pending.length < 512 + blocks) break;
				const type = String.fromCharCode(header[156] || 48);
				const body = pending.subarray(512, 512 + size);
				pending = pending.subarray(512 + blocks);
				if (type === "x") {
					paxNext = { ...paxNext, ...parsePax(body) };
					continue;
				}
				if (type === "g") {
					paxGlobal = { ...paxGlobal, ...parsePax(body) };
					continue;
				}
				const pax = { ...paxGlobal, ...paxNext };
				paxNext = {};
				const nameField = readString(header, 0, 100);
				const prefixField = readString(header, 345, 155);
				const rawName = pax.path ?? (prefixField ? `${prefixField}/${nameField}` : nameField);
				const stripped = rawName.replace(/\\/g, "/").replace(/\/+$/, "");
				let clean = "";
				let isDir = type === "5" || rawName.endsWith("/");
				if (stripped !== "" && stripped !== ".") {
					({ clean, isDir } = normalizeEntryName(rawName));
				}
				if (clean) {
					const key = entryKey(clean);
					if (seen.has(key)) throw new Error(`duplicate tar entry path: ${JSON.stringify(clean)}`);
					seen.add(key);
				}
				if (type === "2" || type === "1") {
					checkTarLink(clean || ".", pax.linkpath ?? readString(header, 157, 100), type);
				} else if (type !== "0" && type !== "5") {
					throw new Error(`unsupported tar entry type '${type}' in ${rawName}`);
				}
				entries++;
				if (entries > maxEntries) throw new Error(`archive has too many entries (> ${maxEntries})`);
				if (!isDir && type !== "2" && type !== "1") {
					totalUncompressed += size;
					if (totalUncompressed > maxUncompressedBytes) {
						throw new Error(`archive uncompressed size exceeds limit (${totalUncompressed} bytes)`);
					}
				}
			}
		}
		if (entries === 0) throw new Error("tar.gz archive is empty");
		return { format: "tar.gz", entryCount: entries, uncompressedBytes: totalUncompressed };
	} finally {
		source.destroy();
		gunzip.destroy();
	}
}

async function verifyExtractedTree(rootDir, { maxEntries = DEFAULT_MAX_ENTRIES } = {}) {
	const rootReal = await realpath(rootDir);
	let count = 0;
	const walk = async (dir, depth) => {
		if (depth > 80) throw new Error("extracted directory nesting is too deep");
		const entries = await readdir(dir, { withFileTypes: true });
		for (const entry of entries) {
			throwIfAborted();
			count++;
			if (count > maxEntries) throw new Error("extracted file count exceeds validation limit");
			const full = join(dir, entry.name);
			const st = await lstat(full);
			if (st.isSymbolicLink()) {
				const target = await readlink(full);
				if (isAbsolute(target) || /^[a-zA-Z]:/.test(target)) {
					throw new Error(`extracted absolute symlink is not allowed: ${full}`);
				}
				const rp = await realpath(full).catch(() => null);
				if (!rp || !isPathInside(rootReal, rp)) {
					throw new Error(`extracted symlink escapes destination root: ${full} -> ${target}`);
				}
			} else if (st.isDirectory()) {
				await walk(full, depth + 1);
			} else if (st.isFile()) {
				const rp = await realpath(full);
				if (!isPathInside(rootReal, rp)) throw new Error(`extracted file escapes root: ${full}`);
			}
		}
	};
	await walk(rootReal, 0);
	return count;
}

async function runExtractor(cmd, args, { signal, timeoutMs = 300_000, extraEnv, attempts, label }) {
	throwIfAborted(signal);
	try {
		await execFileAsync(cmd, args, {
			windowsHide: true,
			timeout: timeoutMs,
			signal,
			maxBuffer: 4 * 1024 * 1024,
			...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}),
		});
		return true;
	} catch (err) {
		if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : makeAbortError();
		const detail = String(err?.stderr || err?.message || err).trim().slice(-400);
		attempts.push(`${label ?? cmd}: ${detail}`);
		return false;
	}
}

/** Sniff archive type by magic bytes (never trusts filename extension alone). */
export async function sniffArchiveFormat(filePath) {
	const handle = await open(filePath, "r");
	try {
		const buf = Buffer.alloc(8);
		const { bytesRead } = await handle.read(buf, 0, 8, 0);
		if (bytesRead >= 4 && buf[0] === 0x50 && buf[1] === 0x4b) return "zip";
		if (bytesRead >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) return "tar.gz";
		return null;
	} finally {
		await handle.close();
	}
}

/**
 * Validate `archivePath` and extract it into a fresh private directory under
 * `tempParentDir`. Returns `{ dir, format, stats }`; caller owns removing/moving
 * `dir` once done. Never extracts directly over a shared directory.
 */
export async function extractValidatedToTemp(archivePath, tempParentDir, opts = {}) {
	const { signal, timeoutMs = 300_000 } = opts;
	throwIfAborted(signal);
	const format = await sniffArchiveFormat(archivePath);
	if (!format) throw new Error(`downloaded archive is not a ZIP or gzip file (refusing HTML/error payload): ${archivePath}`);
	const stats = format === "zip"
		? await validateZipArchive(archivePath, opts)
		: await validateTarGzArchive(archivePath, { ...opts, signal });
	await mkdir(tempParentDir, { recursive: true });
	const tmpDir = await mkdtemp(join(tempParentDir, ".extract-"));
	const attempts = [];
	let ok = false;
	try {
		if (format === "tar.gz") {
			if (await runExtractor("tar", ["-xzf", archivePath, "-C", tmpDir], { signal, timeoutMs, attempts })) ok = true;
		} else if (process.platform === "win32") {
			if (await runExtractor("tar", ["-xf", archivePath, "-C", tmpDir], { signal, timeoutMs, attempts })) ok = true;
			if (!ok) {
				const script =
					"try { Expand-Archive -LiteralPath $env:DSH_ZIP -DestinationPath $env:DSH_DEST -Force -ErrorAction Stop }" +
					" catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }";
				if (await runExtractor("powershell", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
					signal,
					timeoutMs,
					attempts,
					label: "Expand-Archive",
					extraEnv: { DSH_ZIP: archivePath, DSH_DEST: tmpDir },
				})) ok = true;
			}
		} else {
			if (await runExtractor("unzip", ["-q", "-o", archivePath, "-d", tmpDir], { signal, timeoutMs, attempts })) ok = true;
			if (!ok && await runExtractor("python3", ["-m", "zipfile", "-e", archivePath, tmpDir], { signal, timeoutMs, attempts })) ok = true;
			if (!ok && await runExtractor("tar", ["-xf", archivePath, "-C", tmpDir], { signal, timeoutMs, attempts })) ok = true;
		}
		if (!ok) throw new Error(`failed to extract ${archivePath}: ${attempts.join(" | ") || "no extractor available"}`);
		await verifyExtractedTree(tmpDir, { maxEntries: opts.maxEntries });
		ok = true;
		return { dir: tmpDir, format, stats };
	} finally {
		if (!ok) await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
	}
}

/** Rename `from` to `to` (same volume fast path), falling back to recursive copy. */
export async function movePath(from, to) {
	try {
		await rename(from, to);
	} catch (err) {
		if (err?.code !== "EXDEV" && err?.code !== "EPERM" && err?.code !== "EACCES") throw err;
		const { cp } = await import("node:fs/promises");
		await cp(from, to, { recursive: true, force: false, errorOnExist: true });
		await rm(from, { recursive: true, force: true });
	}
}

/**
 * Backward-compatible safe `extractZip` helper: validates and extracts to a
 * private temp dir first, then moves top-level entries into `destDir` without
 * overwriting or deleting any pre-existing destination entries.
 */
export async function extractZip(zipPath, destDir, opts = {}) {
	const parent = dirname(destDir);
	const extracted = await extractValidatedToTemp(zipPath, parent, opts);
	try {
		await mkdir(destDir, { recursive: true });
		const names = await readdir(extracted.dir);
		if (names.length === 0) throw new Error(`archive extracted nothing: ${zipPath}`);
		// Pre-flight collision check across all top-level entries so merge is all-or-nothing on name clashes.
		const targets = names.map((name) => join(destDir, name));
		for (const t of targets) {
			const exists = await lstat(t).then(() => true, () => false);
			if (exists) throw new Error(`refusing to overwrite existing path during extraction: ${t}`);
		}
		for (const [i, name] of names.entries()) {
			await movePath(join(extracted.dir, name), targets[i]);
		}
		return destDir;
	} finally {
		await rm(extracted.dir, { recursive: true, force: true }).catch(() => {});
	}
}
