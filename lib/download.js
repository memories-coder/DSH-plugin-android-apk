// dsh-plugin-android-apk — download helpers (Node built-ins only).
//
// Security defaults:
//   - Fail closed on checksum: without a trusted upstream digest (from the
//     official vendor, NEVER a mirror's own checksum file), downloadFile and
//     tryMirrors refuse to download unless `allowUnverified: true` is set.
//   - Gradle mirror archives are checked against services.gradle.org's SHA-256;
//     TUNA Adoptium archives of the exact API filename carry the API SHA-256.
//   - HTTPS-only redirects (no https -> http downgrade), bounded redirects,
//     total + idle timeouts, byte caps, and PK/gzip magic verification.
//   - Streams via stream/promises.pipeline into a temp `.part` file and renames
//     only after size and digest checks pass.

import { createWriteStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { dirname } from "node:path";
import { createHash, randomUUID } from "node:crypto";

export { extractZip } from "./archive.js";

const ADOPTIUM_OS = { win32: "windows", linux: "linux", darwin: "mac" };
const ADOPTIUM_ARCH = {
	ia32: "x86",
	x64: "x64",
	arm64: "aarch64",
	arm: "arm",
	ppc64le: "ppc64le",
	s390x: "s390x",
	riscv64: "riscv64"
};

/** Ascending LTS feature releases tried when the requested one lacks a platform build. */
const JDK_FALLBACK_LADDER = [21, 25];

const HASH_LENGTHS = { sha1: 40, sha256: 64, sha512: 128 };

function jdkTarget() {
	const os = ADOPTIUM_OS[process.platform] ?? "linux";
	const arch = ADOPTIUM_ARCH[process.arch] ?? process.arch;
	return { os, arch, ext: process.platform === "win32" ? "zip" : "tar.gz" };
}

function makeAbortError() {
	const err = new Error("operation aborted");
	err.name = "AbortError";
	return err;
}

/** Controller combining caller abort with a total timeout and an idle (no-chunk) timeout. */
function createDownloadController(parentSignal, { timeoutMs, idleTimeoutMs }) {
	const controller = new AbortController();
	let kind = null; // 'caller' | 'total' | 'idle' | null
	let idleTimer;
	const onParentAbort = () => {
		kind = "caller";
		controller.abort(parentSignal?.reason ?? makeAbortError());
	};
	if (parentSignal?.aborted) onParentAbort();
	else parentSignal?.addEventListener("abort", onParentAbort, { once: true });

	const totalTimer = timeoutMs > 0
		? setTimeout(() => {
			kind ??= "total";
			controller.abort(makeAbortError());
		}, timeoutMs)
		: null;
	totalTimer?.unref?.();

	const touchIdle = () => {
		clearTimeout(idleTimer);
		if (idleTimeoutMs > 0 && kind === null) {
			idleTimer = setTimeout(() => {
				kind ??= "idle";
				controller.abort(makeAbortError());
			}, idleTimeoutMs);
			idleTimer.unref?.();
		}
	};
	touchIdle();

	return {
		signal: controller.signal,
		touchIdle,
		kind: () => kind,
		cleanup: () => {
			clearTimeout(totalTimer);
			clearTimeout(idleTimer);
			parentSignal?.removeEventListener("abort", onParentAbort);
		}
	};
}

/** Fetch with manual redirect handling so every hop stays on HTTPS. */
async function fetchHttps(initialUrl, { signal, maxRedirects = 5 } = {}) {
	let current = String(initialUrl);
	for (let hop = 0; ; hop++) {
		const parsed = new URL(current);
		if (parsed.protocol !== "https:") throw new Error(`refusing non-HTTPS URL: ${current}`);
		if (parsed.username || parsed.password) throw new Error("refusing URL with embedded credentials");
		const res = await fetch(current, { signal, redirect: "manual" });
		const location = res.headers.get("location");
		if (res.status >= 300 && res.status < 400 && location) {
			if (hop >= maxRedirects) {
				await res.body?.cancel().catch(() => {});
				throw new Error(`too many redirects for ${initialUrl}`);
			}
			const next = new URL(location, current).href;
			await res.body?.cancel().catch(() => {});
			current = next;
			continue;
		}
		return res;
	}
}

function validateExpect(expect) {
	if (!expect?.value) return null;
	const algo = String(expect.algo || "sha256").toLowerCase();
	const hex = String(expect.value).trim().toLowerCase();
	if (!(algo in HASH_LENGTHS) || !new RegExp(`^[0-9a-f]{${HASH_LENGTHS[algo]}}$`).test(hex)) {
		throw new Error(`invalid checksum expectation (${algo}): ${JSON.stringify(expect)}`);
	}
	const size = Number(expect.size);
	return { algo, value: hex, from: expect.from, ...(Number.isSafeInteger(size) && size > 0 ? { size } : {}) };
}

/**
 * Download `url` to `dest` with fail-closed checksum, size and magic checks.
 * `dest` only appears after full verification (writes go to a `.part` sibling).
 */
export async function downloadFile(url, dest, options = {}) {
	const {
		signal,
		onProgress,
		expect: rawExpect,
		requireChecksum = true,
		allowUnverified = false,
		timeoutMs = 15 * 60_000,
		idleTimeoutMs = 60_000,
		maxBytes = 2 * 1024 ** 3,
		expectArchive = true
	} = options;
	const expect = validateExpect(rawExpect);
	if (!expect && requireChecksum && !allowUnverified) {
		const err = new Error(`no trusted checksum for ${url}; refusing unverified download (set allowUnverifiedDownloads=true only if you accept the supply-chain risk)`);
		err.code = "CHECKSUM_REQUIRED";
		throw err;
	}
	await mkdir(dirname(dest), { recursive: true });
	const partPath = `${dest}.part-${process.pid}-${randomUUID().slice(0, 12)}`;
	const ctrl = createDownloadController(signal, { timeoutMs, idleTimeoutMs });
	let received = 0;
	try {
		ctrl.touchIdle();
		const res = await fetchHttps(url, { signal: ctrl.signal });
		if (!res.ok || !res.body) {
			throw new Error(`HTTP ${res.status} ${res.statusText} — ${url}`);
		}
		const total = Number(res.headers.get("content-length") || 0);
		const encoding = res.headers.get("content-encoding") || "identity";
		const compressedTransfer = encoding !== "identity" && encoding !== "";
		const hash = expect ? createHash(expect.algo) : null;
		let magicChecked = false;

		const trans = new Transform({
			transform(chunk, _encoding, cb) {
				try {
					ctrl.touchIdle();
					received += chunk.byteLength;
					if (received > maxBytes) throw new Error(`download exceeded maximum allowed size (${maxBytes} bytes)`);
					if (expect?.size && received > expect.size) {
						throw new Error(`download exceeded expected size ${expect.size} bytes`);
					}
					if (!magicChecked && received >= 4) {
						magicChecked = true;
						if (expectArchive) {
							const isZip = chunk[0] === 0x50 && chunk[1] === 0x4b;
							const isGzip = chunk[0] === 0x1f && chunk[1] === 0x8b;
							if (!isZip && !isGzip) throw new Error("response body is not a ZIP/gzip archive (server may have returned HTML)");
						}
					}
					hash?.update(chunk);
					if (typeof onProgress === "function") {
						try { onProgress(received, total, false); } catch { /* logger must not break transfer */ }
					}
					cb(null, chunk);
				} catch (err) {
					cb(err);
				}
			}
		});
		await pipeline(Readable.fromWeb(res.body), trans, createWriteStream(partPath), { signal: ctrl.signal });

		if (total > 0 && !compressedTransfer && received !== total) {
			throw new Error(`incomplete download: got ${received} of ${total} bytes — ${url}`);
		}
		if (expect?.size && received !== expect.size) {
			throw new Error(`size mismatch for ${url}: expected ${expect.size} bytes, got ${received}`);
		}
		if (hash) {
			const actual = hash.digest("hex");
			if (actual !== expect.value) {
				throw new Error(`checksum mismatch (${expect.algo}) for ${url}: expected ${expect.value}, got ${actual}`);
			}
		}
		// Remove stale destination only at commit point; dest is a per-attempt temp path in callers.
		await rm(dest, { force: true }).catch(() => {});
		await rename(partPath, dest);
		if (typeof onProgress === "function") {
			try { onProgress(received, total, true); } catch { /* ignore logger errors */ }
		}
		return { path: dest, bytes: received };
	} catch (err) {
		await rm(partPath, { force: true }).catch(() => {});
		const kind = ctrl.kind();
		if (kind === "caller" || (!kind && signal?.aborted)) {
			throw signal?.reason instanceof Error || signal?.reason ? signal.reason : makeAbortError();
		}
		if (kind === "idle" || kind === "total") {
			const tErr = new Error(`download timed out (${kind === "idle" ? `no data for ${Math.round(idleTimeoutMs / 1000)}s` : `exceeded ${Math.round(timeoutMs / 1000)}s`}): ${url}`, { cause: err });
			tErr.code = "DOWNLOAD_TIMEOUT";
			throw tErr;
		}
		throw err;
	} finally {
		ctrl.cleanup();
	}
}

/** Bounded plain-text GET over HTTPS, returning null on any failure. */
async function fetchText(url, signal, timeoutMs = 15_000) {
	const timeout = AbortSignal.timeout(timeoutMs);
	const combined = signal ? (AbortSignal.any ? AbortSignal.any([signal, timeout]) : timeout) : timeout;
	try {
		const res = await fetchHttps(url, { signal: combined });
		if (!res.ok) return null;
		const text = await res.text();
		return text.length > 40_000_000 ? null : text; // cap XML/listing memory
	} catch {
		return null;
	}
}


/** Extract a hex digest of the exact width required by `algo`. */
export function parseHexHash(text, algo) {
	const len = HASH_LENGTHS[String(algo).toLowerCase()];
	if (!len) return null;
	const m = new RegExp(`\\b[0-9a-fA-F]{${len}}\\b`).exec(String(text ?? ""));
	return m ? m[0].toLowerCase() : null;
}

/** Parse Google repository XML `<complete>` metadata for an exact archive filename. */
function findAndroidPackageInfo(xml, name) {
	if (!/^[\w.-]+$/.test(name)) return null;
	const needle = `<url>${name}</url>`;
	let from = 0;
	while (true) {
		const idx = xml.indexOf(needle, from);
		if (idx < 0) return null;
		const start = xml.lastIndexOf("<complete>", idx);
		const prevClose = xml.lastIndexOf("</complete>", idx);
		const end = xml.indexOf("</complete>", idx);
		if (start >= 0 && end > start && start > prevClose) {
			const block = xml.slice(start, end);
			const hashes = [...block.matchAll(/<checksum\s+type="(sha256|sha1)">([0-9a-fA-F]+)<\/checksum>/g)];
			const sha256 = hashes.find((h) => h[1] === "sha256" && h[2].length === 64);
			const sha1 = hashes.find((h) => h[1] === "sha1" && h[2].length === 40);
			const chosen = sha256 ?? sha1;
			if (chosen) {
				const sizeMatch = /<size>(\d+)<\/size>/.exec(block);
				return {
					algo: chosen[1],
					value: chosen[2].toLowerCase(),
					...(sizeMatch ? { size: Number(sizeMatch[1]) } : {})
				};
			}
		}
		from = idx + needle.length;
	}
}

/**
 * Look up a trusted digest from the OFFICIAL upstream — never from a mirror's
 * own `.sha256` file (a compromised mirror could replace both zip and digest).
 */
export async function resolveExpectedChecksum(url, signal) {
	try {
		const parsed = new URL(url);
		const fileName = (() => {
			const raw = parsed.pathname.split("/").pop() || "";
			try { return decodeURIComponent(raw); } catch { return raw; }
		})();

		if (/^gradle-[\w.-]+\.zip$/i.test(fileName) && /gradle/i.test(url)) {
			const official = `https://services.gradle.org/distributions/${fileName}.sha256`;
			const text = await fetchText(official, signal);
			const value = parseHexHash(text, "sha256");
			return value ? { algo: "sha256", value, from: official } : null;
		}

		if (/\/android\/repository\/|\/AndroidSDK\//.test(url) || /^commandlinetools-/i.test(fileName)) {
			if (!fileName || !/^[\w.-]+$/.test(fileName)) return null;
			for (const xmlName of ["repository2-3.xml", "repository2-2.xml", "repository2-1.xml"]) {
				const text = await fetchText(`https://dl.google.com/android/repository/${xmlName}`, signal);
				if (!text) continue;
				const info = findAndroidPackageInfo(text, fileName);
				if (info) return { ...info, from: `https://dl.google.com/android/repository/${xmlName}` };
			}
			return null;
		}

		// Adoptium plain binary/latest endpoint -> official assets API digest.
		if (parsed.hostname === "api.adoptium.net" && /\/v3\/binary\/latest\/(\d+)\//.test(parsed.pathname)) {
			const major = RegExp.$1;
			const archParam = parsed.searchParams.get("architecture") ?? parsed.pathname.match(/\/ga\/[^/]+\/([^/]+)\//)?.[1];
			const osParam = parsed.searchParams.get("os") ?? parsed.pathname.match(/\/ga\/([^/]+)\//)?.[1];
			if (archParam && osParam) {
				const info = await queryAdoptiumChecksum(Number(major), { arch: archParam, os: osParam }, signal);
				if (info) return info;
			}
		}
		return null;
	} catch {
		return null;
	}
}

async function queryAdoptiumChecksum(jdkMajor, { os, arch }, signal) {
	const api = `https://api.adoptium.net/v3/assets/latest/${jdkMajor}/hotspot?architecture=${encodeURIComponent(arch)}&image_type=jdk&os=${encodeURIComponent(os)}&vendor=eclipse`;
	const text = await fetchText(api, signal);
	if (!text) return null;
	try {
		const arr = JSON.parse(text);
		const pkg = (Array.isArray(arr) ? arr.find((entry) => entry?.binary?.package) : null)?.binary?.package;
		const value = parseHexHash(pkg?.checksum, "sha256");
		if (!value) return null;
		return { algo: "sha256", value, ...(pkg.size ? { size: Number(pkg.size) } : {}), from: "Adoptium assets API" };
	} catch {
		return null;
	}
}

/**
 * Try each candidate until one downloads and passes verification. Candidates
 * without any trusted digest are skipped (never fetched) unless
 * `opts.allowUnverified` is true. Returns the URL used (string).
 */
export async function tryMirrors(specs, dest, opts = {}) {
	const allowUnverified = opts.allowUnverified === true;
	const resolver = opts.resolveChecksum === false
		? null
		: (opts.resolveChecksum ?? resolveExpectedChecksum);
	let lastErr;
	for (const spec of specs ?? []) {
		if (opts.signal?.aborted) throw opts.signal.reason ?? makeAbortError();
		const { url, expect: provided } = typeof spec === "string" ? { url: spec, expect: null } : spec;
		let expect = provided ?? null;
		if (!expect && resolver) {
			try {
				expect = await resolver(url, opts.signal);
			} catch (err) {
				if (opts.signal?.aborted) throw opts.signal.reason ?? err;
				expect = null;
			}
		}
		if (!expect && !allowUnverified) {
			lastErr = new Error(`no trusted upstream checksum for ${url} (download skipped; allowUnverifiedDownloads is false)`);
			opts.onSkip?.(url, lastErr.message);
			continue;
		}
		try {
			if (!expect && allowUnverified) opts.onUnverified?.(url);
			await downloadFile(url, dest, {
				...opts,
				expect,
				requireChecksum: true,
				allowUnverified
			});
			if (expect && typeof opts.onVerified === "function") opts.onVerified(url, expect);
			return url;
		} catch (err) {
			lastErr = err;
			if (opts?.signal?.aborted || err?.name === "AbortError") throw err;
			opts.onAttemptFailed?.(url, err.message);
		}
	}
	throw new Error(`all download mirrors failed or were skipped: ${lastErr?.message ?? "unknown error"}`);
}

/**
 * Query Adoptium assets API for one feature release on this platform/arch.
 * Returns { spec, fileName, size } | { empty: true } | null.
 */
async function adoptiumAssetQuery(jdkMajor, { os, arch }) {
	const api =
		`https://api.adoptium.net/v3/assets/latest/${jdkMajor}/hotspot` +
		`?architecture=${encodeURIComponent(arch)}&image_type=jdk&os=${encodeURIComponent(os)}&vendor=eclipse`;
	const text = await fetchText(api, undefined, 15_000);
	if (!text) return null;
	let pkg;
	try {
		const arr = JSON.parse(text);
		pkg = (Array.isArray(arr) ? arr.find((entry) => entry?.binary?.package) : null)?.binary?.package;
	} catch {
		return null;
	}
	if (!pkg?.link) return { empty: true };
	const fileName = (() => {
		const raw = String(pkg.link).split("?")[0].split("/").pop() || "";
		try { return decodeURIComponent(raw); } catch { return raw; }
	})();
	if (!pkg.checksum) return { empty: false, spec: { url: pkg.link }, fileName, size: pkg.size ? Number(pkg.size) : undefined };
	const expect = {
		algo: "sha256",
		value: String(pkg.checksum).toLowerCase(),
		...(pkg.size ? { size: Number(pkg.size) } : {}),
		from: "Adoptium assets API"
	};
	return { spec: { url: pkg.link, expect }, fileName, size: pkg.size ? Number(pkg.size) : undefined };
}

/** Pick a Temurin feature release that exists for this platform/arch. */
export async function resolveJdkRelease(jdkMajor) {
	const { os, arch } = jdkTarget();
	const ladder = [...new Set([jdkMajor, ...JDK_FALLBACK_LADDER.filter((v) => v > jdkMajor)])];
	for (const version of ladder) {
		const found = await adoptiumAssetQuery(version, { os, arch });
		if (found === null) break; // API unreachable — keep candidate URLs pinned to requested version
		if (found.spec) return { version, ...found, requested: jdkMajor };
	}
	return { version: jdkMajor, spec: null, fileName: null, requested: jdkMajor };
}

/**
 * Resolve Temurin download candidates. Candidate spec objects carry the
 * official SHA-256; TUNA mirror URLs only get that official digest when the
 * filename matches the API package byte-for-byte.
 */
export async function jdkDownloadPlan(jdkMajor) {
	if (!Number.isInteger(jdkMajor) || jdkMajor < 8 || jdkMajor > 30) {
		throw new Error(`invalid jdkMajor: ${jdkMajor}`);
	}
	const { os, arch, ext } = jdkTarget();
	const release = await resolveJdkRelease(jdkMajor);
	const { version } = release;
	const urls = [];
	const officialExpect = release.spec?.expect ?? null;
	if (release.spec) urls.push(release.spec);
	urls.push(`https://api.adoptium.net/v3/binary/latest/${version}/ga/${os}/${arch}/jdk/hotspot/normal/eclipse?project=jdk`);
	try {
		const dirUrl = `https://mirrors.tuna.tsinghua.edu.cn/Adoptium/${version}/jdk/${arch}/${os}/`;
		const html = await fetchText(dirUrl, undefined, 15_000);
		if (html) {
			const files = [...html.matchAll(/href="(OpenJDK[^"<>/\\]+\.(?:zip|tar\.gz))"/g)].map((m) => m[1]);
			if (release.fileName && files.includes(release.fileName)) {
				urls.push({ url: `${dirUrl}${release.fileName}`, expect: officialExpect });
			} else if (files.length > 0) {
				// Different build number on mirror: only eligible when allowUnverifiedDownloads=true.
				urls.push(`${dirUrl}${files[files.length - 1]}`);
			}
		}
	} catch {
		// mirror listing unavailable — keep official candidates
	}
	return { version, requested: release.requested, urls, checksum: officialExpect };
}

/** Pure string list of candidate JDK URLs (compatibility wrapper). */
export async function jdkDownloadUrls(jdkMajor) {
	return (await jdkDownloadPlan(jdkMajor)).urls.map((s) => (typeof s === "string" ? s : s.url));
}

/** Validate a Gradle distribution version string (blocks path traversal in version). */
export function assertGradleVersion(version) {
	const v = String(version ?? "").trim();
	if (!/^\d+\.\d+(?:\.\d+)?(?:-(?:rc|milestone)-\d+)?$/i.test(v)) {
		throw new Error(`invalid Gradle version: ${JSON.stringify(version)}`);
	}
	return v;
}

/** Candidate Gradle distribution URLs (official + CN mirrors). */
export function gradleDownloadUrls(version) {
	const base = `gradle-${assertGradleVersion(version)}-bin.zip`;
	return [
		`https://services.gradle.org/distributions/${base}`,
		`https://mirrors.cloud.tencent.com/gradle/${base}`,
		`https://mirrors.aliyun.com/macports/distfiles/gradle/${base}`
	];
}

/** Candidate Android commandline-tools URLs for the current platform. */
export function commandlineToolsUrls(revision = "11076708") {
	const rev = String(revision);
	if (!/^\d+$/.test(rev)) throw new Error(`invalid commandline-tools revision: ${JSON.stringify(revision)}`);
	const os = process.platform === "darwin" ? "mac" : process.platform === "linux" ? "linux" : "win";
	const name = `commandlinetools-${os}-${rev}_latest.zip`;
	return [
		`https://dl.google.com/android/repository/${name}`,
		`https://mirrors.cloud.tencent.com/AndroidSDK/${name}`
	];
}
