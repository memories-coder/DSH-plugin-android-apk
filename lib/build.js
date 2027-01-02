// dsh-plugin-android-apk — core build orchestration.
//
// Pipeline: validate paths & sandbox policy -> ensure JDK / Android SDK / Gradle
// (cross-process locked, verified downloads, atomic install) -> optional ASCII
// staging (unique per-run project copy + SKU-keyed cached SDK subset) -> run
// Gradle via `java` (GradleWrapperMain or GradleMain, never .bat/sh scripts),
// confined through host `ctx.sandbox` when the session sandbox requires it ->
// collect new/updated variant APKs and copy them without overwriting existing
// files.
import { chmodSync, constants as fsConstants, existsSync, readdirSync } from "node:fs";
import { chmod, copyFile, cp, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { basename, delimiter, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { extractValidatedToTemp, isPathInside, movePath } from "./archive.js";
import {
	assertGradleVersion,
	commandlineToolsUrls,
	gradleDownloadUrls,
	jdkDownloadPlan,
	tryMirrors
} from "./download.js";
import { withFileLock } from "./lock.js";

const DEFAULT_COMPILE_SDK = 34;
const DEFAULT_GRADLE_VERSION = "8.9";
const MIN_SYSTEM_JAVA_MAJOR = 11;
const MAX_TAIL_CHARS = 200_000;
const DEFAULT_LOG_TAIL_CHARS = 40_000;
const DEFAULT_BUILD_TIMEOUT_MS = 30 * 60_000;

/** Official Gradle compatibility matrix: minimum Gradle to RUN on each Java major. */
const GRADLE_MIN_FOR_JAVA = [
	[11, "5.0"],
	[12, "5.4"],
	[13, "6.0"],
	[14, "6.3"],
	[15, "6.7"],
	[16, "7.0"],
	[17, "7.3"],
	[18, "7.5"],
	[19, "7.6"],
	[20, "8.3"],
	[21, "8.5"],
	[22, "8.8"],
	[23, "8.10"],
	[24, "8.14"],
	[25, "9.1.0"],
	[26, "9.4.0"],
	[27, "9.8.0"]
];

/** Supported download LTS feature releases for JDK selection. */
const DOWNLOAD_JDK_LTSS = [11, 17, 21, 25];
const JAVA_BIN = process.platform === "win32" ? "java.exe" : "java";
const SKM_BIN = process.platform === "win32" ? "sdkmanager.bat" : "sdkmanager";
const SANDBOX_RANK = { "read-only": 0, "workspace-write": 1, "danger-full-access": 2 };
const ESCALATION_TARGETS = ["workspace-write", "danger-full-access"];

function makeAbortError() {
	const err = new Error("operation aborted");
	err.name = "AbortError";
	return err;
}

function throwIfAborted(signal) {
	if (signal?.aborted) throw signal.reason ?? makeAbortError();
}

function codedError(code, message) {
	const err = new Error(message);
	err.code = code;
	if (code.startsWith("SANDBOX_") || code.startsWith("BUILD_ESCALATION") || code === "INVALID_ESCALATION_ARGUMENT") {
		err.policyFailure = true;
	}
	return err;
}

/** Optional Cordis service lookup that never trips strict `inject` access checks. */
function getService(ctx, name) {
	try {
		return typeof ctx?.get === "function" ? ctx.get(name) : undefined;
	} catch {
		return undefined;
	}
}

/** Ring buffer keeping only the last `max` characters. */
class TailBuffer {
	constructor(max) {
		this.max = max;
		this.buf = "";
	}
	push(chunk) {
		this.buf += chunk;
		if (this.buf.length > this.max * 2) this.buf = this.buf.slice(-this.max);
	}
	text() {
		return this.buf.slice(-this.max);
	}
}

/** Kill a process tree asynchronously (never blocks the host event loop). */
function killTree(child) {
	const pid = child?.pid;
	if (!pid || child.exitCode !== null || child.signalCode !== null) return;
	if (process.platform === "win32") {
		try {
			const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
				stdio: "ignore",
				windowsHide: true
			});
			killer.on("error", () => {});
			killer.unref?.();
		} catch {
			// fall back to killing the direct child below
		}
	} else {
		// Child was spawned detached: kill its process group so Gradle/java
		// grandchildren cannot survive caller cancellation.
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			// group already gone — try direct pid below
		}
	}
	try {
		child.kill("SIGKILL");
	} catch {
		// already exited
	}
}

/**
 * Spawn one command with an exact argv array (no shell, ever). Callers wanting
 * to run a .bat build their own explicit `cmd.exe` argv with safe arguments.
 * Returns `{ code, stdout, stderr, aborted, timedOut, error? }` and never settles
 * twice (guards against both `error` and `close` firing).
 */
export function runCommand(command, args, { cwd, env, signal, timeoutMs = DEFAULT_BUILD_TIMEOUT_MS, maxTail = MAX_TAIL_CHARS, onOutput } = {}) {
	return new Promise((settle) => {
		if (signal?.aborted) {
			settle({ code: -1, stdout: "", stderr: "", aborted: true, timedOut: false });
			return;
		}
		let child;
		try {
			child = spawn(command, args, {
				cwd,
				env,
				windowsHide: true,
				detached: process.platform !== "win32",
				stdio: ["ignore", "pipe", "pipe"]
			});
		} catch (err) {
			settle({ code: -1, error: err.message, stdout: "", stderr: err.message, aborted: signal?.aborted ?? false, timedOut: false });
			return;
		}
		const stdout = new TailBuffer(maxTail);
		const stderr = new TailBuffer(maxTail);
		let done = false;
		let timedOut = false;
		let timer = null;

		const finish = (result) => {
			if (done) return;
			done = true;
			if (timer) clearTimeout(timer);
			if (signal) signal.removeEventListener("abort", onAbort);
			settle(result);
		};
		const onAbort = () => killTree(child);
		if (signal) signal.addEventListener("abort", onAbort, { once: true });
		if (timeoutMs > 0) {
			timer = setTimeout(() => {
				timedOut = true;
				killTree(child);
			}, timeoutMs);
			timer.unref?.();
		}

		child.stdout?.on("data", (chunk) => {
			const text = chunk.toString();
			stdout.push(text);
			if (typeof onOutput === "function") {
				try { onOutput(text, "stdout"); } catch { /* observers never break the child process */ }
			}
		});
		child.stderr?.on("data", (chunk) => {
			const text = chunk.toString();
			stderr.push(text);
			if (typeof onOutput === "function") {
				try { onOutput(text, "stderr"); } catch { /* observers never break the child process */ }
			}
		});
		child.on("error", (err) => {
			finish({ code: -1, error: err.message, stdout: stdout.text(), stderr: `${stderr.text()}\n${err.message}`.trim(), aborted: signal?.aborted ?? false, timedOut });
		});
		child.on("close", (code) => {
			finish({ code, stdout: stdout.text(), stderr: stderr.text(), aborted: signal?.aborted ?? false, timedOut });
		});
	});
}

/** Parse `java -version` text into a numeric major version. */
export function parseJavaMajor(text) {
	const m = /version\s+"(?:1\.)?(\d+)/.exec(text ?? "");
	return m ? Number(m[1]) : null;
}

async function runWhere(whichArgs, run, signal) {
	try {
		const r = await run(process.platform === "win32" ? "where" : "which", whichArgs, {
			signal,
			timeoutMs: 5_000,
			maxTail: 16_384
		});
		if (r.code === 0 && r.stdout.trim()) return r.stdout.split(/\r?\n/)[0].trim();
	} catch {
		// lookup best effort
	}
	return null;
}

export function systemJdkSearchDirs(platform = process.platform, home = homedir()) {
	if (platform === "darwin") {
		return [
			"/Library/Java/JavaVirtualMachines",
			join(home, "Library", "Java", "JavaVirtualMachines"),
			"/opt/homebrew/opt",
			"/usr/local/opt"
		];
	}
	if (platform !== "win32") return ["/usr/lib/jvm", "/usr/local/lib/jvm", "/opt/java", "/opt/jdk"];
	return [];
}

/** Expand platform-specific JVM directory conventions into candidate JAVA_HOME paths. */
export async function listPlatformJavaHomes({ platform = process.platform, home = homedir(), fsReaddir = readdir } = {}) {
	const out = [];
	for (const base of systemJdkSearchDirs(platform, home)) {
		const entries = await fsReaddir(base, { withFileTypes: true }).catch(() => []);
		for (const e of entries) {
			const full = join(base, e.name);
			if (platform === "darwin") {
				if (base.endsWith("/opt")) {
					// Homebrew openjdk formula layout: .../openjdk@17/libexec/openjdk.jdk/Contents/Home
					const brewHome = join(full, "libexec", "openjdk.jdk", "Contents", "Home");
					if (existsSync(join(brewHome, "bin", JAVA_BIN))) out.push(brewHome);
				} else {
					const macHome = join(full, "Contents", "Home");
					if (existsSync(join(macHome, "bin", JAVA_BIN))) out.push(macHome);
				}
			} else {
				if (existsSync(join(full, "bin", JAVA_BIN))) out.push(full);
			}
		}
	}
	return out;
}

async function findSystemJavaCandidates({ signal, run }) {
	const homes = [];
	if (process.env.JAVA_HOME) homes.push(process.env.JAVA_HOME);
	const javaOnPath = await runWhere(["java"], run, signal);
	if (process.platform === "darwin") {
		const jh = await run("/usr/libexec/java_home", [], { signal, timeoutMs: 5_000, maxTail: 16_384 }).catch(() => null);
		const h = jh?.code === 0 ? String(jh.stdout || "").trim() : "";
		if (h && !homes.includes(h)) homes.push(h);
	}
	for (const extra of await listPlatformJavaHomes()) {
		if (!homes.includes(extra)) homes.push(extra);
	}
	const probes = [];
	for (const home of homes) {
		const exe = join(home, "bin", JAVA_BIN);
		if (existsSync(exe)) probes.push({ home, exe });
	}
	probes.push({ home: null, exe: "java" });
	const results = [];
	const seenHome = new Set();
	for (const p of probes) {
		const r = await run(p.exe, ["-version"], { signal, timeoutMs: 15_000, maxTail: 16_384 });
		const major = parseJavaMajor(`${r.stdout ?? ""}\n${r.stderr ?? ""}`);
		if (!major) continue;
		let home = p.home;
		if (!home) {
			if (javaOnPath) {
				const realExe = await realpath(javaOnPath).catch(() => javaOnPath);
				home = dirname(dirname(realExe));
			}
		} else {
			home = resolve(home);
		}
		const key = home ?? p.exe;
		if (seenHome.has(key)) continue;
		seenHome.add(key);
		results.push({ home, major, source: "system" });
	}
	return results;
}

async function probeJdk(home, { signal, run } = {}) {
	if (!home) return null;
	const exe = join(home, "bin", JAVA_BIN);
	if (!existsSync(exe)) return null;
	const r = await run(exe, ["-version"], { signal, timeoutMs: 15_000, maxTail: 16_384 });
	return parseJavaMajor(`${r.stdout ?? ""}\n${r.stderr ?? ""}`);
}

async function listDownloadedJdks(root, { signal, run } = {}) {
	const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
	const out = [];
	for (const entry of entries) {
		if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
		const candidate = join(root, entry.name);
		if (!existsSync(join(candidate, "bin", JAVA_BIN))) continue;
		const major = await probeJdk(candidate, { signal, run });
		if (major) out.push({ home: candidate, major, source: "downloaded" });
	}
	return out;
}

/** Throttled download progress logging (~one line per 32 MiB plus one final line). */
export function progressLogger(label, log) {
	let last = -1;
	return (received, total, final) => {
		if (final) {
			if (received === last) return;
		} else if (last >= 0 && received - last < 32 * 1024 * 1024) {
			return;
		}
		last = received;
		const mb = (n) => (n / 1024 / 1024).toFixed(0);
		const of = total > 0 && received <= total ? ` / ${mb(total)}MB` : "";
		log(`[dl] ${label}: ${mb(received)}MB${of}${final ? " — done" : ""}`);
	};
}

function makeMirrorCallbacks(label, log, allowUnverified, onBytes) {
	void allowUnverified;
	const logProgress = progressLogger(label, log);
	return {
		onProgress: (received, total, final) => {
			logProgress(received, total, final);
			if (typeof onBytes === "function") {
				try { onBytes(received, total, final === true); } catch { /* observer errors never break downloads */ }
			}
		},
		onVerified: (u, e) => log(`[dl] ${e.algo} checksum verified for ${u} (source: ${e.from})`),
		onSkip: (u, msg) => log(`[dl] skipped unverified mirror candidate ${u}: ${msg}`),
		onAttemptFailed: (u, msg) => log(`[dl] mirror failed for ${label} (${u}): ${String(msg).slice(0, 300)}`),
		onUnverified: (u) => log(`[dl] WARNING: downloading ${label} without checksum verification (allowUnverifiedDownloads=true): ${u}`)
	};
}

async function downloadAndExtractDir({ specs, zipPath, tempParent, label, signal, allowUnverified, log, limits, onBytes }) {
	const cb = makeMirrorCallbacks(label, log, allowUnverified, onBytes);
	try {
		await tryMirrors(specs, zipPath, {
			...cb,
			signal,
			allowUnverified
		});
		const extracted = await extractValidatedToTemp(zipPath, tempParent, { signal, ...limits });
		return extracted;
	} finally {
		await rm(zipPath, { force: true }).catch(() => {});
	}
}

async function findJavaHomeInExtracted(extractedDir) {
	const directExe = join(extractedDir, "bin", JAVA_BIN);
	if (existsSync(directExe)) return extractedDir;
	const entries = await readdir(extractedDir, { withFileTypes: true });
	for (const e of entries) {
		if (!e.isDirectory()) continue;
		const sub = join(extractedDir, e.name);
		if (existsSync(join(sub, "bin", JAVA_BIN))) return sub;
		const macHome = join(sub, "Contents", "Home");
		if (existsSync(join(macHome, "bin", JAVA_BIN))) return macHome;
	}
	return null;
}

async function ensureDownloadedJdk(downloadDir, { jdkMajor, minMajor, acceptMajor, signal, log, run, allowUnverified, onDownloadProgress }) {
	const jdkRoot = join(downloadDir, "jdk");
	await mkdir(jdkRoot, { recursive: true });
	return withFileLock(join(downloadDir, ".locks", "jdk-download.lock"), { signal, log, timeoutMs: 30 * 60_000 }, async () => {
		const cached = await listDownloadedJdks(jdkRoot, { signal, run });
		const fits = cached.filter((c) => c.major >= minMajor && (!acceptMajor || acceptMajor(c.major)));
		fits.sort((a, b) => Math.abs(a.major - jdkMajor) - Math.abs(b.major - jdkMajor) || b.major - a.major);
		if (fits.length > 0) {
			log(`[jdk] reusing downloaded JDK ${fits[0].major} at ${fits[0].home}`);
			return { ...fits[0] };
		}

		const plan = await jdkDownloadPlan(jdkMajor);
		if (plan.version !== plan.requested) {
			log(`[jdk] Temurin ${plan.requested} has no ${process.platform}/${process.arch} build — falling back to Temurin ${plan.version}`);
		}
		log(`[jdk] downloading Temurin JDK ${plan.version} (${process.platform}/${process.arch}) …`);
		const stamp = `${process.pid}-${randomUUID().slice(0, 8)}`;
		const zipPath = join(downloadDir, `jdk-${stamp}${process.platform === "win32" ? ".zip" : ".tar.gz"}`);
		const tempParent = join(jdkRoot, ".extract-tmp");
		let extractedDir = null;
		try {
			const extracted = await downloadAndExtractDir({
				specs: plan.urls,
				zipPath,
				tempParent,
				label: "jdk",
				signal,
				allowUnverified,
				log,
				onBytes: onDownloadProgress
			});
			extractedDir = extracted.dir;
			const innerHome = await findJavaHomeInExtracted(extracted.dir);
			if (!innerHome) throw new Error("JDK archive extracted but no bin/java launcher found");
			const probedBefore = await probeJdk(innerHome, { signal, run });
			const destHome = join(jdkRoot, `temurin-${probedBefore ?? plan.version}-${randomUUID().slice(0, 6)}`);
			await movePath(innerHome, destHome);
			const major = (await probeJdk(destHome, { signal, run })) ?? probedBefore;
			if (!major || major < minMajor) {
				throw new Error(`installed JDK major ${major ?? "?"} does not satisfy required minimum Java ${minMajor}`);
			}
			log(`[jdk] ready at ${destHome} (Java ${major})`);
			return { home: destHome, major, source: "downloaded" };
		} finally {
			if (extractedDir) await rm(extractedDir, { recursive: true, force: true }).catch(() => {});
		}
	});
}

function isJdkCompatible(major, required, wrapperVersion) {
	if (!Number.isInteger(major) || major < required) return false;
	if (wrapperVersion && !isGradleRunnableOn(wrapperVersion, major)) return false;
	return true;
}

/**
 * Ensure a JDK compatible with BOTH the project's Java floor (AGP/Gradle) and
 * the wrapper's ability to run on that Java version.
 */
async function ensureJdk(downloadDir, { jdkMajor, required, wrapperVersion, signal, log, run, allowUnverified, onDownloadProgress }) {
	const canRunWrapper = (major) => !wrapperVersion || isGradleRunnableOn(wrapperVersion, major);
	const systemCandidates = await findSystemJavaCandidates({ signal, run });
	const cached = await listDownloadedJdks(join(downloadDir, "jdk"), { signal, run });
	const all = [...systemCandidates, ...cached];
	const fitting = all.filter((c) => isJdkCompatible(c.major, required, wrapperVersion));
	fitting.sort((a, b) =>
		Math.abs(a.major - jdkMajor) - Math.abs(b.major - jdkMajor) ||
		(a.source === "system" ? -1 : 1) - (b.source === "system" ? -1 : 1) ||
		b.major - a.major
	);
	if (fitting.length > 0) {
		const chosen = fitting[0];
		log(`[jdk] using ${chosen.source} Java ${chosen.major} at ${chosen.home ?? "PATH"}`);
		return chosen;
	}
	for (const sys of systemCandidates) {
		const why = sys.major < required
			? `too old (need >=${required})`
			: `not supported by wrapper Gradle ${wrapperVersion} to run Gradle`;
		log(`[jdk] system java ${sys.major} at ${sys.home ?? "PATH"} skipped: ${why}`);
	}

	// Prefer maintained LTS JDK majors that satisfy both constraints; fall back
	// to the requested JDK and let Gradle override the wrapper if even LTS cannot fit.
	const ltsCandidates = DOWNLOAD_JDK_LTSS.filter((m) => m >= required && canRunWrapper(m));
	const targetJdkMajor = ltsCandidates.length > 0
		? ltsCandidates.sort((a, b) => Math.abs(a - jdkMajor) - Math.abs(b - jdkMajor) || a - b)[0]
		: Math.max(jdkMajor, required);
	const downloaded = await ensureDownloadedJdk(downloadDir, {
		jdkMajor: targetJdkMajor,
		minMajor: required,
		// When wrapper Gradle and required Java have no overlapping LTS JDK at all,
		// download the JDK and let ensureGradle fall back to a compatible Gradle.
		acceptMajor: ltsCandidates.length > 0 ? canRunWrapper : undefined,
		signal,
		log,
		run,
		allowUnverified,
		onDownloadProgress
	});
	return downloaded;
}

function unescapeJavaProperty(value) {
	return value.replace(/\\(u[0-9a-fA-F]{4}|.)/g, (_m, ch) => {
		if (ch.startsWith("u")) return String.fromCharCode(parseInt(ch.slice(1), 16));
		switch (ch) {
			case "t": return "\t";
			case "n": return "\n";
			case "r": return "\r";
			case "f": return "\f";
			default: return ch;
		}
	});
}

/** Read `sdk.dir` from local.properties, resolved to an absolute path relative to projectDir. */
async function readSdkDirFromLocalProperties(projectDir) {
	try {
		const text = await readFile(join(projectDir, "local.properties"), "utf8");
		const m = /^[ \t]*sdk\.dir[ \t]*[=:][ \t]*(.*)$/m.exec(text);
		if (!m) return null;
		const unescaped = unescapeJavaProperty(m[1].trim()).trim();
		if (!unescaped) return null;
		return isAbsolute(unescaped) ? resolve(unescaped) : resolve(projectDir, unescaped);
	} catch {
		return null;
	}
}

function isGradleBuildFile(name) {
	return name === "build.gradle" || name === "build.gradle.kts";
}

/** Detect compileSdk from module build scripts or version catalogs (bounded walk). */
export async function detectCompileSdk(projectDir) {
	const buildFiles = [];
	const walk = async (dir, depth) => {
		if (depth > 3 || buildFiles.length >= 120) return;
		let entries = [];
		try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
		for (const e of entries) {
			if (e.name.startsWith(".") || ["build", "node_modules", "gradle"].includes(e.name)) continue;
			const full = join(dir, e.name);
			if (e.isDirectory()) await walk(full, depth + 1);
			else if (e.isFile() && isGradleBuildFile(e.name)) buildFiles.push(full);
		}
	};
	await walk(projectDir, 0);
	// Check root build file first, then modules.
	buildFiles.sort((a, b) => a.length - b.length);
	for (const file of buildFiles) {
		const text = await readFile(file, "utf8").catch(() => "");
		const m = /\bcompileSdk(?:Version)?\s*(?:=|\s)\s*["']?(\d{1,3})["']?/.exec(text);
		if (m) return Number(m[1]);
	}
	const toml = await readFile(join(projectDir, "gradle", "libs.versions.toml"), "utf8").catch(() => "");
	const tm = /^\s*compile[-_.]?sdk\s*=\s*["']?(\d{1,3})["']?/im.exec(toml);
	return tm ? Number(tm[1]) : null;
}

function versionParts(v) {
	const m = String(v ?? "").match(/\d+/g);
	return m ? m.map(Number) : [0];
}

/** Compare dotted versions numerically (`a < b`). */
export function versionLt(a, b) {
	const pa = versionParts(a);
	const pb = versionParts(b);
	for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
		const da = pa[i] ?? 0;
		const db = pb[i] ?? 0;
		if (da !== db) return da < db;
	}
	return false;
}

function maxVersion(a, b) {
	return versionLt(a, b) ? b : a;
}

/** Minimum Gradle version that can run on `javaMajor` (per official matrix). */
export function minGradleForJava(javaMajor) {
	for (const [java, min] of GRADLE_MIN_FOR_JAVA) {
		if (javaMajor <= java) return min;
	}
	return "9.8.0";
}

/** True when a Gradle of `gradleVersion` can run on `javaMajor`. */
export function isGradleRunnableOn(gradleVersion, javaMajor) {
	if (!gradleVersion || !javaMajor) return true;
	if (javaMajor > 27 || javaMajor < 8) return false;
	const gMajor = versionParts(gradleVersion)[0] ?? 0;
	if (gMajor >= 9 && javaMajor < 17) return false; // Gradle 9+ requires JVM 17+
	for (const [java, min] of GRADLE_MIN_FOR_JAVA) {
		if (javaMajor >= java && versionLt(gradleVersion, min)) return false;
	}
	return true;
}

/** Minimum Java major required by AGP / Gradle toolchain. */
export function requiredJavaMajor({ agpVersion, gradleVersion } = {}) {
	let required = MIN_SYSTEM_JAVA_MAJOR;
	const agpMajor = agpVersion ? Number(String(agpVersion).split(".")[0]) : NaN;
	if (!Number.isNaN(agpMajor) && agpMajor >= 8) required = 17;
	const gradleMajor = gradleVersion ? Number(String(gradleVersion).split(".")[0]) : NaN;
	if (!Number.isNaN(gradleMajor) && gradleMajor >= 8) required = Math.max(required, 17);
	return required;
}

/** Best-effort AGP version detection (classpath, plugins DSL, or version catalog). */
export async function detectAgpVersion(projectDir) {
	const candidates = [
		"build.gradle",
		"build.gradle.kts",
		"settings.gradle",
		"settings.gradle.kts",
		join("buildSrc", "build.gradle"),
		join("buildSrc", "build.gradle.kts"),
		join("gradle", "libs.versions.toml")
	];
	for (const rel of candidates) {
		const text = await readFile(join(projectDir, rel), "utf8").catch(() => "");
		if (!text) continue;
		const m =
			/com\.android\.tools\.build:gradle:([0-9]+\.[0-9]+(?:\.[0-9]+)?)/.exec(text) ??
			/^\s*agp\s*=\s*["']([0-9]+\.[0-9]+(?:\.[0-9]+)?)["']/m.exec(text) ??
			/com\.android\.(?:application|library|test)\s*['"]?\s*version\s*['"]([0-9]+\.[0-9]+(?:\.[0-9]+)?)['"]/.exec(text);
		if (m?.[1]) return m[1];
	}
	return null;
}

/** Project shape detection including wrapper jar/properties and Gradle version. */
export async function detectProject(projectDir) {
	let names = [];
	try {
		names = await readdir(projectDir);
	} catch {
		throw new Error(`project folder not found or unreadable: ${projectDir}`);
	}
	const lower = names.map((n) => n.toLowerCase());
	const hasSettings = lower.includes("settings.gradle") || lower.includes("settings.gradle.kts");
	const hasRootBuild = lower.includes("build.gradle") || lower.includes("build.gradle.kts");
	if (!hasSettings && !hasRootBuild) {
		throw new Error(`${projectDir} does not look like a Gradle project (no settings.gradle / build.gradle)`);
	}
	let wrapperJar = false;
	let wrapperProperties = false;
	let wrapperVersion = null;
	try {
		const props = await readFile(join(projectDir, "gradle", "wrapper", "gradle-wrapper.properties"), "utf8");
		wrapperProperties = true;
		const m = /gradle-(\d+(?:\.\d+){1,2}(?:-[\w.]+)?)-(?:bin|all)\.zip/i.exec(props)
			?? /gradle-(\d+(?:\.\d+){1,2})/.exec(props);
		wrapperVersion = m ? m[1] : null;
		await stat(join(projectDir, "gradle", "wrapper", "gradle-wrapper.jar"));
		wrapperJar = true;
	} catch {
		// no wrapper metadata
	}
	const hasWrapperScript = lower.includes("gradlew.bat") || lower.includes("gradlew");
	return { hasSettings, hasRootBuild, hasWrapperScript, wrapperJar, wrapperProperties, wrapperVersion };
}

function hasNonAscii(path) {
	// eslint-disable-next-line no-control-regex
	return /[^\x00-\x7F]/.test(path);
}

/** Write the standard SDK license acceptance hashes (only when enabled). */
async function writeSdkLicenses(sdkDir) {
	const licensesDir = join(sdkDir, "licenses");
	await mkdir(licensesDir, { recursive: true });
	await writeFile(join(licensesDir, "android-sdk-license"), [
		"8933bad161af4178b1185d1a37fbf41ea5269c55",
		"d56f5187479451eabf01fb78af6dfcb131a6481e",
		"24333f8a63b6825ea9c5514f83c2829b004d1fee",
		""
	].join("\n"));
	await writeFile(join(licensesDir, "android-sdk-preview-license"), "84831b9409646a918e30573bab4c9c91346d8abd\n");
}

/** Build pure-Java argv for sdkmanager (avoids sdkmanager.bat / cmd.exe entirely). */
export function buildSdkmanagerInvocation(sdkDir, args, { javaExe = JAVA_BIN } = {}) {
	const toolsDir = join(sdkDir, "cmdline-tools", "latest");
	const cleanArgs = args.map((a) => String(a));
	for (const a of cleanArgs) {
		if (!a || a.includes("\0") || /[\r\n]/.test(a)) throw new Error(`unsafe sdkmanager argument: ${JSON.stringify(a)}`);
	}
	const cpJar = join(toolsDir, "lib", "sdkmanager-classpath.jar");
	const classpath = existsSync(cpJar) ? cpJar : join(toolsDir, "lib", "*");
	return {
		command: javaExe,
		args: [
			"-XX:+IgnoreUnrecognizedVMOptions",
			`-Dcom.android.sdklib.toolsdir=${toolsDir}`,
			"-classpath",
			classpath,
			"com.android.sdklib.tool.sdkmanager.SdkManagerCli",
			...cleanArgs
		],
		cwd: toolsDir
	};
}

async function runSdkmanager(sdkDir, args, { javaHome, signal, maxTail = 800_000, timeoutMs = 20 * 60_000, run }) {
	const toolsDir = join(sdkDir, "cmdline-tools", "latest");
	if (!existsSync(join(toolsDir, "lib"))) throw new Error(`sdkmanager lib directory not found in ${toolsDir}`);
	if (process.platform !== "win32") {
		const bin = join(toolsDir, "bin", SKM_BIN);
		try { if (existsSync(bin)) await chmod(bin, 0o755); } catch { /* best effort */ }
	}
	const javaExe = javaHome ? join(javaHome, "bin", JAVA_BIN) : JAVA_BIN;
	const inv = buildSdkmanagerInvocation(sdkDir, args, { javaExe });
	const env = {
		...process.env,
		JAVA_HOME: javaHome ?? process.env.JAVA_HOME ?? "",
		ANDROID_HOME: sdkDir,
		ANDROID_SDK_ROOT: sdkDir
	};
	return run(inv.command, inv.args, {
		cwd: inv.cwd,
		env,
		signal,
		maxTail,
		timeoutMs
	});
}

/** Pick best build-tools and platform versions from `sdkmanager --list` output. */
export function pickSdkPackages(listText, compileSdk) {
	const re = /(?:^|\s|>)(build-tools;[\d.]+|platforms;android-\d+)\s*\|\s*([^\s|]+)/gm;
	const buildTools = [];
	const platforms = [];
	let match;
	while ((match = re.exec(listText)) !== null) {
		const pkg = match[1];
		if (pkg.startsWith("build-tools;")) buildTools.push(pkg.slice("build-tools;".length));
		else platforms.push(Number(pkg.slice("platforms;android-".length)));
	}
	const cmpVersion = (a, b) => {
		const pa = String(a).split(".").map(Number);
		const pb = String(b).split(".").map(Number);
		for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
			const d = (pa[i] ?? 0) - (pb[i] ?? 0);
			if (d !== 0) return d;
		}
		return 0;
	};
	const sameMajor = buildTools.filter((v) => Number(v.split(".")[0]) === compileSdk);
	const pool = sameMajor.length > 0 ? sameMajor : buildTools;
	const buildToolsVersion = pool.length > 0 ? pool.reduce((best, v) => (cmpVersion(v, best) > 0 ? v : best)) : null;
	let platform = null;
	if (platforms.includes(compileSdk)) platform = compileSdk;
	else {
		const usable = platforms.filter((p) => p >= compileSdk);
		platform = usable.length > 0 ? Math.min(...usable) : (platforms.length > 0 ? Math.max(...platforms) : null);
	}
	return { buildToolsVersion, platform };
}

function readdirSafe(dir) {
	try { return readdirSync(dir); } catch { return []; }
}

function sdkHasUsablePackages(sdkDir) {
	if (!sdkDir || !existsSync(sdkDir)) return false;
	return (
		readdirSafe(join(sdkDir, "platforms")).some((n) => /^android-/.test(n)) &&
		readdirSafe(join(sdkDir, "build-tools")).length > 0 &&
		existsSync(join(sdkDir, "platform-tools"))
	);
}

function sdkHasTargetPlatform(sdkDir, compileSdk) {
	return (
		sdkHasUsablePackages(sdkDir) &&
		existsSync(join(sdkDir, "platforms", `android-${compileSdk}`))
	);
}

/** Choose a platform directory actually present in the SDK (prefers exact compileSdk). */
function pickPresentPlatform(sdkDir, compileSdk) {
	const platforms = readdirSafe(join(sdkDir, "platforms"))
		.filter((n) => /^android-\d+$/.test(n))
		.map((n) => Number(n.slice("android-".length)))
		.sort((a, b) => a - b);
	if (platforms.includes(compileSdk)) return compileSdk;
	if (platforms.length === 0) return null;
	const higher = platforms.filter((p) => p >= compileSdk);
	return higher.length > 0 ? higher[0] : platforms[platforms.length - 1];
}

/** Ensure cmdline-tools exist in the plugin-managed SDK folder (locked, atomic). */
async function ensureSdkmanagerInPluginSdk(sdkDir, downloadDir, { signal, log, allowUnverified, commandlineToolsRevision, onDownloadProgress }) {
	const latestDir = join(sdkDir, "cmdline-tools", "latest");
	const binPath = join(latestDir, "bin", SKM_BIN);
	if (existsSync(binPath)) return;
	await mkdir(sdkDir, { recursive: true });
	log(`[sdk] downloading Android commandline-tools rev ${commandlineToolsRevision} into ${sdkDir} …`);
	const stamp = `${process.pid}-${randomUUID().slice(0, 8)}`;
	const zipPath = join(downloadDir, `cmdline-tools-${stamp}.zip`);
	const tempParent = join(downloadDir, ".extract-tmp");
	let extractedDir = null;
	try {
		const extracted = await downloadAndExtractDir({
			specs: commandlineToolsUrls(commandlineToolsRevision),
			zipPath,
			tempParent,
			label: "commandline-tools",
			signal,
			allowUnverified,
			log,
			onBytes: onDownloadProgress
		});
		extractedDir = extracted.dir;
		const inner = existsSync(join(extracted.dir, "cmdline-tools", "bin", SKM_BIN))
			? join(extracted.dir, "cmdline-tools")
			: existsSync(join(extracted.dir, "bin", SKM_BIN)) ? extracted.dir : null;
		if (!inner) throw new Error("commandline-tools archive did not contain sdkmanager");
		await mkdir(dirname(latestDir), { recursive: true });
		if (existsSync(latestDir)) {
			const aside = `${latestDir}.old-${randomUUID().slice(0, 6)}`;
			await rename(latestDir, aside);
			await movePath(inner, latestDir).catch(async (err) => {
				await rename(aside, latestDir).catch(() => {});
				throw err;
			});
			await rm(aside, { recursive: true, force: true }).catch(() => {});
		} else {
			await movePath(inner, latestDir);
		}
	} finally {
		if (extractedDir) await rm(extractedDir, { recursive: true, force: true }).catch(() => {});
	}
	if (!existsSync(binPath)) throw new Error("sdkmanager missing after commandline-tools installation");
}

/**
 * Ensure an Android SDK containing the requested platform + build-tools.
 * Existing system/user SDKs are used READ-ONLY (never mutated); when they lack
 * the required platform, the plugin-managed SDK under `downloadDir` is used or
 * provisioned instead so system-wide SDK state is never altered unexpectedly.
 */
/** Candidate local Android SDK directories for the given platform (pure path helper). */
export function defaultAndroidSdkDirs({ platform = process.platform, home = homedir(), env = process.env, downloadDir } = {}) {
	return [
		env.ANDROID_HOME,
		env.ANDROID_SDK_ROOT,
		env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "Android", "Sdk") : null,
		platform === "darwin"
			? join(home, "Library", "Android", "sdk")
			: platform === "win32"
				? null
				: join(home, "Android", "Sdk"),
		platform === "darwin" ? "/opt/homebrew/share/android-sdk" : null,
		platform === "darwin" ? "/usr/local/share/android-sdk" : null,
		downloadDir ? join(downloadDir, "android-sdk") : null
	].filter(Boolean);
}

async function ensureAndroidSdk(projectDir, downloadDir, options) {
	const {
		compileSdk, javaHome, signal, log, run, allowUnverified, acceptLicenses, commandlineToolsRevision,
		onDownloadProgress, onStage
	} = options;
	const localSdk = await readSdkDirFromLocalProperties(projectDir);
	const candidates = [
		localSdk,
		...defaultAndroidSdkDirs({ downloadDir })
	];
	const seen = new Set();
	const uniqueCandidates = [];
	for (const dir of candidates) {
		if (!dir) continue;
		const abs = resolve(dir);
		if (seen.has(abs)) continue;
		seen.add(abs);
		uniqueCandidates.push(abs);
	}
	// 1) Prefer an existing SDK that already has the exact requested platform.
	const exact = uniqueCandidates.find((dir) => sdkHasTargetPlatform(dir, compileSdk));
	if (exact) {
		log(`[sdk] using existing Android SDK with android-${compileSdk} at ${exact}`);
		return { sdkDir: exact, source: "found", platform: compileSdk };
	}

	// 2) Provision/install inside the plugin-owned SDK only (never mutate system SDK).
	return provisionManagedSdk(downloadDir, {
		compileSdk, javaHome, signal, log, run, allowUnverified, acceptLicenses, commandlineToolsRevision,
		onDownloadProgress, onStage, externalCandidates: uniqueCandidates
	});
}

/** Provision `<downloadDir>/android-sdk` with cmdline-tools + target platform/build-tools via sdkmanager. */
async function provisionManagedSdk(downloadDir, options) {
	const {
		compileSdk, javaHome, signal, log, run, allowUnverified, acceptLicenses, commandlineToolsRevision,
		onDownloadProgress, onStage, externalCandidates = []
	} = options;
	const notifyStage = (stage, detail) => {
		if (typeof onStage !== "function") return;
		try { onStage(stage, detail); } catch { /* observer errors never break SDK setup */ }
	};
	const sdkDir = join(downloadDir, "android-sdk");
	return withFileLock(join(downloadDir, ".locks", "android-sdk.lock"), { signal, log, timeoutMs: 30 * 60_000 }, async () => {
		await mkdir(sdkDir, { recursive: true });
		await ensureSdkmanagerInPluginSdk(sdkDir, downloadDir, { signal, log, allowUnverified, commandlineToolsRevision, onDownloadProgress });

		const licensesReady = existsSync(join(sdkDir, "licenses", "android-sdk-license"));
		if (acceptLicenses === false && !licensesReady) {
			throw new Error(`Android SDK licenses are not accepted in ${sdkDir} and acceptLicenses=false; run sdkmanager --licenses manually first`);
		}
		if (acceptLicenses !== false) await writeSdkLicenses(sdkDir);

		// Re-check inside lock in case another process just installed it.
		if (!sdkHasTargetPlatform(sdkDir, compileSdk) || readdirSafe(join(sdkDir, "build-tools")).length === 0) {
			const externalMissing = externalCandidates.find((d) => d !== sdkDir && sdkHasUsablePackages(d));
			if (externalMissing) log(`[sdk] existing SDK at ${externalMissing} lacks android-${compileSdk}; using plugin-managed SDK at ${sdkDir} instead of modifying system SDK`);
			notifyStage("查询 Android SDK 可用包", `compileSdk=${compileSdk}`);
			log("[sdk] querying available packages via sdkmanager --list …");
			const list = await runSdkmanager(sdkDir, ["--list"], { javaHome, signal, maxTail: 8_000_000, run });
			if (list.aborted) throwIfAborted(signal);
			if (list.timedOut) throw new Error("sdkmanager --list timed out");
			if (list.code !== 0) throw new Error(`sdkmanager --list failed: ${(list.stderr || list.stdout).slice(-1500)}`);
			const { buildToolsVersion, platform } = pickSdkPackages(list.stdout + list.stderr, compileSdk);
			if (platform === null) {
				throw new Error(`sdkmanager --list offered no Android platform for compileSdk ${compileSdk} — pass an explicit compileSdk`);
			}
			if (platform !== compileSdk) {
				log(`[sdk] warning: platforms;android-${compileSdk} not available — installing android-${platform} instead`);
			}
			const packages = ["platform-tools", `platforms;android-${platform}`];
			if (buildToolsVersion !== null) packages.push(`build-tools;${buildToolsVersion}`);
			notifyStage("安装 Android SDK 组件", packages.join(", "));
			log(`[sdk] installing ${packages.join(", ")} …`);
			const install = await runSdkmanager(sdkDir, packages, { javaHome, signal, maxTail: 800_000, run });
			if (install.aborted) throwIfAborted(signal);
			if (install.timedOut) throw new Error("sdkmanager package install timed out");
			if (install.code !== 0) throw new Error(`sdkmanager install failed (${(install.stderr.slice(-1500) || install.stdout.slice(-1500))})`);
			if (!existsSync(join(sdkDir, "platforms", `android-${platform}`)) || readdirSafe(join(sdkDir, "build-tools")).length === 0) {
				throw new Error("sdkmanager reported success but platform/build-tools directories are incomplete");
			}
		}
		const actualPlatform = pickPresentPlatform(sdkDir, compileSdk);
		if (actualPlatform === null || readdirSafe(join(sdkDir, "build-tools")).length === 0) {
			throw new Error(`plugin-managed SDK at ${sdkDir} has no usable platform/build-tools after setup`);
		}
		log(`[sdk] ready at ${sdkDir} (platform android-${actualPlatform})`);
		return { sdkDir, source: "downloaded", platform: actualPlatform };
	});
}

async function atomicWriteFile(filePath, content) {
	const tmp = `${filePath}.tmp-${process.pid}-${randomUUID().slice(0, 6)}`;
	try {
		await writeFile(tmp, content, "utf8");
		await rename(tmp, filePath);
	} finally {
		await rm(tmp, { force: true }).catch(() => {});
	}
}

/** Repair a missing/stale `local.properties` sdk.dir (leaves valid entries untouched). */
async function ensureLocalPropertiesSdk(projectDir, sdkDir, { log, source }) {
	const current = await readSdkDirFromLocalProperties(projectDir);
	if (current && resolve(current) === resolve(sdkDir)) return;
	if (current === null && source !== "downloaded") return;
	const filePath = join(projectDir, "local.properties");
	let existing = "";
	try { existing = await readFile(filePath, "utf8"); } catch { /* new file */ }
	const newline = existing.includes("\r\n") ? "\r\n" : "\n";
	const encoded = sdkDir.replace(/\\/g, "\\\\").replace(/:/g, "\\:");
	const line = `sdk.dir=${encoded}`;
	const lines = existing ? existing.split(/\r?\n/) : [];
	const idx = lines.findIndex((l) => /^[ \t]*sdk\.dir[ \t]*[=:]/.test(l));
	if (idx >= 0) lines[idx] = line;
	else lines.push(line);
	const body = lines.join(newline).replace(new RegExp(`${newline}+$`), "") + newline;
	await atomicWriteFile(filePath, body);
	log(current ? `[sdk] updated stale local.properties sdk.dir (${current} -> ${sdkDir})` : `[sdk] recorded sdk.dir in local.properties`);
}

/** Ensure a Gradle launch spec (java classpath + main class), never a script wrapper. */
async function ensureGradle(projectDir, downloadDir, det, { gradleVersion, javaMajor, signal, log, run, allowUnverified, forceDownload = false, onDownloadProgress }) {
	const preferred = assertGradleVersion(gradleVersion || DEFAULT_GRADLE_VERSION);
	const version = assertGradleVersion(maxVersion(preferred, minGradleForJava(javaMajor)));
	if (version !== preferred) log(`[gradle] raising Gradle ${preferred} -> ${version} so it can run on Java ${javaMajor}`);

	// The configured Gradle version is the PRIMARY Gradle. The project wrapper
	// jar is used only when it pins the same version; otherwise the primary
	// Gradle distribution (downloaded/verified by the plugin) is used.
	if (!forceDownload && det.wrapperJar && det.wrapperProperties) {
		if (isGradleRunnableOn(det.wrapperVersion, javaMajor)) {
			if (!det.wrapperVersion || det.wrapperVersion === version) {
				const wrapperJar = join(projectDir, "gradle", "wrapper", "gradle-wrapper.jar");
				log(`[gradle] using project wrapper jar${det.wrapperVersion ? ` (Gradle ${det.wrapperVersion})` : ""} via GradleWrapperMain`);
				return {
					javaArgs: ["-Xmx64m", "-Xms64m", "-Dfile.encoding=UTF-8", "-Dorg.gradle.appname=gradlew"],
					classpath: wrapperJar,
					mainClass: "org.gradle.wrapper.GradleWrapperMain",
					source: "wrapper",
					version: det.wrapperVersion ?? null
				};
			}
			log(`[gradle] project wrapper is Gradle ${det.wrapperVersion}, but primary Gradle is ${version} — using Gradle ${version} distribution instead`);
		} else {
			log(`[gradle] wrapper Gradle ${det.wrapperVersion} cannot run on Java ${javaMajor} — using Gradle ${version} distribution instead`);
		}
	}

	const gradleHome = join(downloadDir, "gradle", `gradle-${version}`);
	const findLauncherJar = (home) => {
		const libDir = join(home, "lib");
		const exact = join(libDir, `gradle-launcher-${version}.jar`);
		if (existsSync(exact)) return exact;
		const found = readdirSafe(libDir).find((n) => /^gradle-launcher-[\w.-]+\.jar$/.test(n));
		return found ? join(libDir, found) : null;
	};

	if (!findLauncherJar(gradleHome)) {
		await withFileLock(join(downloadDir, ".locks", `gradle-${version}.lock`), { signal, log, timeoutMs: 30 * 60_000 }, async () => {
			if (findLauncherJar(gradleHome)) return;
			log(`[gradle] downloading Gradle ${version} distribution …`);
			const stamp = `${process.pid}-${randomUUID().slice(0, 8)}`;
			const zipPath = join(downloadDir, `gradle-${stamp}.zip`);
			const tempParent = join(downloadDir, ".extract-tmp");
			let extractedDir = null;
			try {
				const extracted = await downloadAndExtractDir({
					specs: gradleDownloadUrls(version),
					zipPath,
					tempParent,
					label: `gradle ${version}`,
					signal,
					allowUnverified,
					log,
					onBytes: onDownloadProgress
				});
				extractedDir = extracted.dir;
				let inner = join(extracted.dir, `gradle-${version}`);
				if (!existsSync(join(inner, "lib"))) {
					const names = await readdir(extracted.dir);
					const foundName = names.find((n) => existsSync(join(extracted.dir, n, "lib")));
					if (!foundName) throw new Error(`Gradle ${version} archive missing inner distribution folder`);
					inner = join(extracted.dir, foundName);
				}
				await mkdir(dirname(gradleHome), { recursive: true });
				if (existsSync(gradleHome)) {
					const aside = `${gradleHome}.incomplete-${randomUUID().slice(0, 6)}`;
					await rename(gradleHome, aside);
					await movePath(inner, gradleHome).catch(async (err) => {
						await rename(aside, gradleHome).catch(() => {});
						throw err;
					});
					await rm(aside, { recursive: true, force: true }).catch(() => {});
				} else {
					await movePath(inner, gradleHome);
				}
			} finally {
				if (extractedDir) await rm(extractedDir, { recursive: true, force: true }).catch(() => {});
			}
		});
	}

	const launcherJar = findLauncherJar(gradleHome);
	if (!launcherJar) throw new Error(`Gradle ${version} distribution is incomplete (gradle-launcher jar missing in ${gradleHome})`);
	if (process.platform !== "win32") {
		try { await chmod(join(gradleHome, "bin", "gradle"), 0o755); } catch { /* optional */ }
	}
	const javaArgs = ["-Xmx64m", "-Xms64m", "-Dfile.encoding=UTF-8"];
	const agentsDir = join(gradleHome, "lib", "agents");
	for (const name of readdirSafe(agentsDir).filter((n) => n.endsWith(".jar")).sort()) {
		javaArgs.push(`-javaagent:${join(agentsDir, name)}`);
	}
	javaArgs.push("-Dorg.gradle.appname=gradle");
	log(`[gradle] using downloaded Gradle ${version} via GradleMain`);
	return {
		javaArgs,
		classpath: launcherJar,
		mainClass: "org.gradle.launcher.GradleMain",
		source: "downloaded",
		version
	};
}

/** Normalize alphanumeric-only lowercase string for variant/file comparison. */
function compactToken(s) {
	return String(s).toLowerCase().replace(/[^a-z0-9]/g, "");
}

function apkMatchesVariant(fullPath, projectDir, variant) {
	if (!/[\\/]build[\\/]outputs[\\/]apk[\\/]/.test(fullPath.slice(projectDir.length))) return false;
	if (!variant) return true;
	const needle = compactToken(variant);
	if (!needle) return true;
	const fileName = compactToken(basename(fullPath, ".apk"));
	const relDir = compactToken(relative(projectDir, dirname(fullPath)));
	return fileName.includes(needle) || relDir.includes(needle);
}

async function listApkRecords(projectDir, { variant } = {}) {
	const out = [];
	const walk = async (dir, depth) => {
		if (depth > 10) return;
		const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
		for (const e of entries) {
			if (e.isDirectory()) {
				if ([".gradle", "node_modules", ".git"].includes(e.name)) continue;
				await walk(join(dir, e.name), depth + 1);
			} else if (e.isFile() && e.name.endsWith(".apk")) {
				const full = join(dir, e.name);
				if (!apkMatchesVariant(full, projectDir, variant)) continue;
				try {
					const info = await stat(full);
					out.push({ path: full, bytes: info.size, mtimeMs: info.mtimeMs });
				} catch {
					// skip unreadable file
				}
			}
		}
	};
	await walk(projectDir, 0);
	return out;
}

function apkSignature(apk) {
	return `${Math.round(apk.mtimeMs)}:${apk.bytes}`;
}

/** Copy APKs without overwriting pre-existing files (atomic exclusive create). */
async function copyApks(apks, apkOutputDir, { log }) {
	await mkdir(apkOutputDir, { recursive: true });
	const copied = [];
	for (const apk of apks) {
		const base = basename(apk.path);
		const stem = base.replace(/\.apk$/i, "");
		let dest = null;
		for (let n = 0; n < 1000; n++) {
			const candidate = join(apkOutputDir, n === 0 ? base : `${stem}-${n + 1}.apk`);
			if (!isPathInside(apkOutputDir, candidate)) continue;
			try {
				await copyFile(apk.path, candidate, fsConstants.COPYFILE_EXCL);
				dest = candidate;
				break;
			} catch (err) {
				if (err?.code === "EEXIST") continue;
				log(`[apk] copy failed for ${apk.path}: ${err.message}`);
				break;
			}
		}
		if (dest) copied.push({ src: apk.path, dest });
	}
	return copied;
}

const STAGE_SKIP = new Set(["build", ".gradle", ".idea", ".git", "node_modules", ".cxx", "captures", ".kotlin"]);

function stageCopyFilter(projectDir, extraSkipPaths = []) {
	const normalizedProject = resolve(projectDir);
	return (src) => {
		const abs = resolve(src);
		if (abs === normalizedProject) return true;
		const base = basename(abs);
		if (base.toLowerCase() === "local.properties") return false;
		if (base.startsWith(".extract-")) return false;
		if (extraSkipPaths.some((skip) => isPathInside(skip, abs))) return false;
		return !relative(normalizedProject, abs).split(sep).some((seg) => STAGE_SKIP.has(seg.toLowerCase()));
	};
}

/** Copy a subset of paths into a staged SDK tree, verifying required pieces exist. */
async function ensureStagedSdk(asciiRoot, sdkDir, { platform, buildToolsVersion, signal, log }) {
	const platformsDir = join(sdkDir, "platforms");
	const platformName = existsSync(join(platformsDir, `android-${platform}`))
		? `android-${platform}`
		: (() => {
			const present = pickPresentPlatform(sdkDir, platform);
			return present === null ? null : `android-${present}`;
		})();
	if (!platformName) throw new Error(`SDK at ${sdkDir} has no platform directory to stage`);

	const btEntries = readdirSafe(join(sdkDir, "build-tools"));
	const selectedBuildTools = buildToolsVersion && btEntries.includes(buildToolsVersion)
		? [buildToolsVersion]
		: btEntries;
	const sku = JSON.stringify({
		source: resolve(sdkDir),
		platformName,
		buildTools: [...selectedBuildTools].sort(),
		platformsListing: readdirSafe(platformsDir).sort(),
		buildToolsListing: btEntries.sort()
	});
	const skuHash = createHash("sha256").update(sku).digest("hex").slice(0, 16);
	const stagedSdk = join(asciiRoot, `android-sdk-${skuHash}`);
	const marker = join(stagedSdk, ".dsh-staged-sku");

	const isComplete = async () => {
		try {
			if ((await readFile(marker, "utf8")) !== sku) return false;
		} catch {
			return false;
		}
		return (
			existsSync(join(stagedSdk, "platforms", platformName)) &&
			readdirSafe(join(stagedSdk, "build-tools")).length > 0 &&
			existsSync(join(stagedSdk, "platform-tools"))
		);
	};

	if (await isComplete()) {
		log(`[stage] reusing cached ASCII SDK subset at ${stagedSdk}`);
		return stagedSdk;
	}

	return withFileLock(join(asciiRoot, ".locks", `stage-sdk-${skuHash}.lock`), { signal, log, timeoutMs: 20 * 60_000 }, async () => {
		if (await isComplete()) {
			log(`[stage] reusing cached ASCII SDK subset at ${stagedSdk}`);
			return stagedSdk;
		}
		log("[stage] preparing ASCII SDK subset (selected platform + build-tools, not whole SDK)");
		const workDir = join(asciiRoot, `.sdk-work-${skuHash}-${randomUUID().slice(0, 8)}`);
		await rm(workDir, { recursive: true, force: true }).catch(() => {});
		await mkdir(workDir, { recursive: true });
		try {
			const copySub = async (relSrc, relDst) => {
				const src = join(sdkDir, relSrc);
				if (!existsSync(src)) return;
				throwIfAborted(signal);
				const dst = join(workDir, relDst);
				await mkdir(dirname(dst), { recursive: true });
				await cp(src, dst, { recursive: true, force: true });
			};
			await copySub(join("platforms", platformName), join("platforms", platformName));
			for (const bt of selectedBuildTools) {
				await copySub(join("build-tools", bt), join("build-tools", bt));
			}
			await copySub("platform-tools", "platform-tools");
			await copySub("licenses", "licenses");

			if (!existsSync(join(workDir, "platforms", platformName)) ||
				readdirSafe(join(workDir, "build-tools")).length === 0 ||
				!existsSync(join(workDir, "platform-tools"))) {
				throw new Error("staged SDK subset is incomplete (missing platform/build-tools/platform-tools) — refusing to cache");
			}
			await writeFile(join(workDir, ".dsh-staged-sku"), sku);
			await mkdir(dirname(stagedSdk), { recursive: true });
			if (existsSync(stagedSdk)) {
				const aside = `${stagedSdk}.old-${randomUUID().slice(0, 6)}`;
				await rename(stagedSdk, aside);
				await movePath(workDir, stagedSdk).catch(async (err) => {
					await rename(aside, stagedSdk).catch(() => {});
					throw err;
				});
				await rm(aside, { recursive: true, force: true }).catch(() => {});
			} else {
				await movePath(workDir, stagedSdk);
			}
			return stagedSdk;
		} finally {
			await rm(workDir, { recursive: true, force: true }).catch(() => {});
		}
	});
}

/** Copy project into a UNIQUE per-invocation ASCII folder; cleaned up after build. */
async function stageProject(asciiRoot, projectDir, stagedSdk, { downloadDir, apkOutputDir, signal }) {
	throwIfAborted(signal);
	const slug = basename(resolve(projectDir)).replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "") || "project";
	const pathHash = createHash("sha256").update(resolve(projectDir).toLowerCase()).digest("hex").slice(0, 8);
	const dst = join(asciiRoot, "projects", `${slug}-${pathHash}-${process.pid}-${randomUUID().slice(0, 8)}`);
	await mkdir(dirname(dst), { recursive: true });
	const skipPaths = [downloadDir, apkOutputDir].filter(Boolean).map((p) => resolve(p)).filter((p) => p !== resolve(projectDir) && isPathInside(projectDir, p));
	try {
		await cp(projectDir, dst, {
			recursive: true,
			force: true,
			filter: stageCopyFilter(projectDir, skipPaths)
		});
		const sdkProp = stagedSdk.replace(/\\/g, "\\\\").replace(/:/g, "\\:");
		await writeFile(join(dst, "local.properties"), `sdk.dir=${sdkProp}\n`);
		return dst;
	} catch (err) {
		await rm(dst, { recursive: true, force: true }).catch(() => {});
		throw err;
	}
}

/** Real path that also works for non-existent leaf paths by resolving nearest existing ancestor. */
async function realPathAllowMissing(targetPath) {
	let current = resolve(targetPath);
	const suffix = [];
	for (;;) {
		try {
			const base = await realpath(current);
			return resolve(base, ...suffix.reverse());
		} catch (err) {
			if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") throw err;
			const parent = dirname(current);
			if (parent === current) return resolve(targetPath);
			suffix.push(basename(current));
			current = parent;
		}
	}
}

function pickAsciiStagingRoot(downloadDir, workspace, policy) {
	const confinedToWorkspace = policy?.mode === "workspace-write" && policy.workspaceRoot;
	if (confinedToWorkspace && !hasNonAscii(policy.workspaceRoot)) {
		return join(policy.workspaceRoot, ".android-build", "staging");
	}
	const tmp = tmpdir();
	if (!hasNonAscii(tmp)) return join(tmp, "dsh-android-build");
	if (!hasNonAscii(workspace)) return join(workspace, ".android-build", "staging");
	return join(downloadDir, "ascii-staging");
}

async function resolveBuildContext({ project, sdk, downloadDir, apkOutputDir, workspace, policy, signal, log }) {
	const needs = hasNonAscii(project) || hasNonAscii(sdk.sdkDir);
	if (!needs) {
		return { project, sdkDir: sdk.sdkDir, usedStaging: false, cleanup: null };
	}
	const asciiRoot = pickAsciiStagingRoot(downloadDir, workspace, policy);
	// Under workspace-write sandboxes (Windows ACL, Linux bwrap/Landlock, macOS Seatbelt),
	// child processes are primarily confined to workspaceRoot (+ private runner temp).
	// Refuse before downloading/running instead of failing mid-build with a clear hint.
	if (policy?.mode === "workspace-write" && !isPathInside(policy.workspaceRoot, asciiRoot)) {
		throw codedError(
			"SANDBOX_STAGING_OUTSIDE_WORKSPACE",
			`non-ASCII project/SDK path (${project}) requires ASCII staging at ${asciiRoot}, which lies outside the sandbox workspace root ${policy.workspaceRoot} ` +
				`and the workspace-write sandbox would deny Gradle writes there. Re-run once with sandbox_permissions="danger-full-access" and a justification, or move the project/workspace to an ASCII path. ` +
				`[sandbox: escalation available]`
		);
	}
	await mkdir(asciiRoot, { recursive: true });
	const stagedSdk = await ensureStagedSdk(asciiRoot, sdk.sdkDir, {
		platform: sdk.platform ?? DEFAULT_COMPILE_SDK,
		signal,
		log
	});
	const stagedProject = await stageProject(asciiRoot, project, stagedSdk, {
		downloadDir,
		apkOutputDir,
		signal
	});
	log(`[stage] staged project -> ${stagedProject}`);
	log(`[stage] staged SDK -> ${stagedSdk}`);
	let cleaned = false;
	return {
		project: stagedProject,
		sdkDir: stagedSdk,
		usedStaging: true,
		cleanup: async () => {
			if (cleaned) return;
			cleaned = true;
			await rm(stagedProject, { recursive: true, force: true });
		}
	};
}

async function isWritableDir(dir) {
	try {
		await mkdir(dir, { recursive: true });
		const probe = join(dir, `.write-probe-${process.pid}-${randomUUID().slice(0, 6)}`);
		await writeFile(probe, "");
		await rm(probe, { force: true });
		return true;
	} catch {
		return false;
	}
}

/** Resolve session workspace via DSH working-directory service, with fallbacks. */
function resolveWorkspace(ctx, exec) {
	const session = exec?.agent?.session;
	const wd = getService(ctx, "workingDirectory");
	if (wd && session) {
		try {
			const cwd = wd.get(session);
			if (typeof cwd === "string" && isAbsolute(cwd)) return resolve(cwd);
		} catch {
			// fall through to session header cwd
		}
	}
	const headerCwd = session?.header?.cwd;
	if (typeof headerCwd === "string" && isAbsolute(headerCwd)) return resolve(headerCwd);
	return resolve(process.cwd());
}

/** Whitelist-based child environment: no API keys/tokens, no JAVA_TOOL_OPTIONS hooks. */
const SAFE_ENV_NAMES = new Set([
	"PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP", "TMPDIR",
	"HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA",
	"PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "COMMONPROGRAMFILES", "COMMONPROGRAMFILES(X86)",
	"OS", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "PROCESSOR_IDENTIFIER", "PROCESSOR_LEVEL", "PROCESSOR_REVISION",
	"LANG", "LC_ALL", "LC_CTYPE", "TZ", "USER", "LOGNAME", "SHELL",
	"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR"
]);

export function buildGradleEnv({ baseEnv = process.env, jdkHome, sdkDir, gradleUserHome, extraEnv }) {
	const env = {};
	for (const [key, value] of Object.entries(baseEnv ?? {})) {
		if (typeof value !== "string") continue;
		if (SAFE_ENV_NAMES.has(key.toUpperCase())) env[key.toUpperCase()] = value;
	}
	if (extraEnv && typeof extraEnv === "object") {
		for (const [k, v] of Object.entries(extraEnv)) {
			if (typeof v === "string" && /^[A-Z_][A-Z0-9_]*$/i.test(k)) env[k.toUpperCase()] = v;
		}
	}
	if (jdkHome) {
		env.JAVA_HOME = jdkHome;
		env.PATH = `${join(jdkHome, "bin")}${delimiter}${join(sdkDir, "platform-tools")}${delimiter}${env.PATH ?? ""}`;
	} else {
		env.PATH = `${join(sdkDir, "platform-tools")}${delimiter}${env.PATH ?? ""}`;
	}
	env.ANDROID_HOME = sdkDir;
	env.ANDROID_SDK_ROOT = sdkDir;
	env.GRADLE_USER_HOME = gradleUserHome;
	return env;
}

/** Default persistent toolchain cache: $DSH_HOME/cache/android-apk-toolchain (survives plugin upgrades). */
export function defaultToolchainRoot() {
	const dshHome = process.env.DSH_HOME && process.env.DSH_HOME.trim()
		? resolve(process.env.DSH_HOME.trim())
		: join(homedir(), ".dsh");
	return join(dshHome, "cache", "android-apk-toolchain");
}

/** List downloaded Gradle distributions inside <downloadRoot>/gradle (non-recursive, plugin-managed names only). */
export async function listGradleInstalls(downloadRoot = defaultToolchainRoot()) {
	const root = resolve(downloadRoot);
	const gradleRoot = join(root, "gradle");
	const entries = await readdir(gradleRoot, { withFileTypes: true }).catch(() => []);
	const out = [];
	for (const entry of entries) {
		if (!entry.isDirectory() || entry.isSymbolicLink?.()) continue;
		const match = /^gradle-([0-9].*)$/.exec(entry.name);
		if (!match) continue;
		let version;
		try { version = assertGradleVersion(match[1]); } catch { continue; }
		const path = join(gradleRoot, entry.name);
		const libDir = join(path, "lib");
		const jars = readdirSafe(libDir).filter((n) => /^gradle-launcher-[\w.-]+\.jar$/.test(n));
		out.push({ version, path, complete: jars.length > 0 });
	}
	out.sort((a, b) => (versionLt(a.version, b.version) ? 1 : versionLt(b.version, a.version) ? -1 : 0));
	return out;
}

/**
 * Read-only preflight ("预检") for an Android project: no downloads, no writes,
 * no child processes. Reuses the same detection helpers as buildApk so the
 * report matches what the build will actually do, and returns actionable
 * `issues` (level: "error" | "warning" | "info") for the GUI fix-my-project prompt.
 */
export async function probeProject(projectPath, { config = {}, downloadRoot } = {}) {
	const cfg = config ?? {};
	const abs = resolve(String(projectPath ?? ""));
	const issues = [];
	const addIssue = (code, level, message, suggestion) => {
		issues.push({ code, level, message, ...(suggestion ? { suggestion } : {}) });
	};
	const wrapUp = (extra = {}) => ({
		ok: true,
		project: abs,
		projectName: basename(abs),
		issues,
		needsFix: issues.some((it) => it.level === "error" || it.level === "warning"),
		...extra
	});

	const st = await stat(abs).catch(() => null);
	if (!st || !st.isDirectory()) {
		addIssue(
			"PROJECT_NOT_FOUND",
			"error",
			`工程目录不存在或不是文件夹：${abs}`,
			"确认路径填写正确（需为绝对路径，例如 D:\\projects\\MyApp 或 /home/me/MyApp），并且当前用户有读取权限。"
		);
		return wrapUp({ exists: false, isGradleProject: false });
	}

	let det = null;
	try {
		det = await detectProject(abs);
	} catch (err) {
		addIssue(
			"NOT_GRADLE_PROJECT",
			"error",
			err?.message ?? `不是 Gradle 工程：${abs}`,
			"确认选择的是工程根目录（包含 settings.gradle(.kts) 或 build.gradle(.kts)），而不是上级文件夹或某个子模块。"
		);
		return wrapUp({ exists: true, isGradleProject: false });
	}

	const agpVersion = await detectAgpVersion(abs);
	const detectedCompileSdk = await detectCompileSdk(abs);
	const configCompileSdk = Number(cfg.compileSdk) > 0 ? Number(cfg.compileSdk) : 0;
	const compileSdk = configCompileSdk || detectedCompileSdk || DEFAULT_COMPILE_SDK;
	const compileSdkSource = configCompileSdk ? "config" : detectedCompileSdk ? "detected" : "fallback";
	const gradleCfgRaw = String(cfg.gradleVersion || "").trim();
	let gradleCfg = DEFAULT_GRADLE_VERSION;
	if (gradleCfgRaw) {
		try { gradleCfg = assertGradleVersion(gradleCfgRaw); } catch { gradleCfg = DEFAULT_GRADLE_VERSION; }
	}
	const wrapperVersion = det.wrapperVersion ?? null;
	const requiredJava = requiredJavaMajor({ agpVersion, gradleVersion: gradleCfg });
	const wrapperRunnable = Boolean(det.wrapperJar && det.wrapperProperties && (!wrapperVersion || isGradleRunnableOn(wrapperVersion, requiredJava)));
	// Primary Gradle version (configured/selected). A wrapper is only used when it pins the same version.
	const primaryGradleVersion = maxVersion(gradleCfg, minGradleForJava(requiredJava));
	const wrapperMatchesPrimary = Boolean(wrapperVersion && !versionLt(wrapperVersion, primaryGradleVersion) && !versionLt(primaryGradleVersion, wrapperVersion));
	const wrapperUsable = Boolean(wrapperRunnable && (!wrapperVersion || wrapperMatchesPrimary));
	const fallbackGradleVersion = primaryGradleVersion;
	const effectiveGradleVersion = wrapperUsable ? wrapperVersion : primaryGradleVersion;
	let cachedGradles = [];
	try {
		const root = resolve(downloadRoot || cfg.downloadRoot || defaultToolchainRoot());
		cachedGradles = (await listGradleInstalls(root)).filter((g) => g.complete).map((g) => g.version);
	} catch { cachedGradles = []; }
	const localSdk = await readSdkDirFromLocalProperties(abs);
	const localPropertiesExists = existsSync(join(abs, "local.properties"));
	const localSdkValid = localSdk ? existsSync(localSdk) : null;

	if (!agpVersion) {
		addIssue(
			"AGP_NOT_DETECTED",
			"warning",
			"未从 build.gradle / settings.gradle / libs.versions.toml 检测到 Android Gradle Plugin（AGP）版本",
			"确认根目录或 settings.gradle(.kts) 正确配置了 com.android.application / com.android.library 插件（带版本号），否则 Gradle 可能无法识别 Android 工程。"
		);
	}
	if (compileSdkSource === "fallback") {
		addIssue(
			"COMPILE_SDK_NOT_DETECTED",
			"warning",
			`未检测到 compileSdk，打包时将回退使用默认值 ${DEFAULT_COMPILE_SDK}`,
			`在打包参数的「compileSdk」里手动填写，或让 AI 在模块 build.gradle 的 android { compileSdk } 中补上实际需要的 SDK 版本。`
		);
	}
	if (det.wrapperProperties && !det.wrapperJar) {
		addIssue(
			"WRAPPER_JAR_MISSING",
			"warning",
			"存在 gradle-wrapper.properties 但缺少 gradle-wrapper.jar，工程自带的 Gradle Wrapper 不可用",
			`打包时会自动改用主要 Gradle ${primaryGradleVersion}（首次可能需要网络下载）；也可以让 AI 帮你补齐 gradle/wrapper/gradle-wrapper.jar 或重新生成 Wrapper。`
		);
	} else if (det.wrapperProperties && !wrapperVersion) {
		addIssue(
			"WRAPPER_VERSION_UNKNOWN",
			"warning",
			"无法从 gradle-wrapper.properties 解析 Gradle 版本",
			"检查 distributionUrl 是否形如 https://services.gradle.org/distributions/gradle-8.9-bin.zip（包含 gradle-<版本>-bin.zip）。"
		);
	} else if (wrapperVersion && wrapperRunnable && !wrapperMatchesPrimary) {
		addIssue(
			"WRAPPER_VERSION_DIFFERS",
			"info",
			`工程 Wrapper 锁定 Gradle ${wrapperVersion}，与当前主要 Gradle ${primaryGradleVersion} 不一致；打包将使用主要 Gradle ${primaryGradleVersion}`,
			`如需使用工程 Wrapper，可把「主要 Gradle 版本」改为 ${wrapperVersion}；或让 AI 把 gradle-wrapper.properties 升级到 gradle-${primaryGradleVersion}-bin.zip。`
		);
	} else if (wrapperVersion && !isGradleRunnableOn(wrapperVersion, requiredJava)) {
		addIssue(
			"WRAPPER_JAVA_INCOMPATIBLE",
			"warning",
			`工程 Wrapper 的 Gradle ${wrapperVersion} 无法在所需的 Java ${requiredJava}+ 上运行（AGP ${agpVersion ?? "未知"} 要求 Java ${requiredJava}+）`,
			`打包时会自动改用主要 Gradle ${primaryGradleVersion}；也可让 AI 把 gradle/wrapper/gradle-wrapper.properties 里的 distributionUrl 升级到 gradle-${primaryGradleVersion}-bin.zip。`
		);
	}
	if (!wrapperUsable && !cachedGradles.includes(primaryGradleVersion)) {
		addIssue(
			"GRADLE_DOWNLOAD_NEEDED",
			"info",
			`将使用主要 Gradle ${primaryGradleVersion}，但当前工具链缓存里还没有它（首次打包会自动下载）`,
			`可以提前在页面「Gradle 下载 / 删除」里下载 ${primaryGradleVersion}，或直接开始打包由插件自动下载并校验官方 SHA-256。`
		);
	}
	if (localSdk && !localSdkValid) {
		addIssue(
			"LOCAL_PROPERTIES_SDK_STALE",
			"warning",
			`local.properties 里的 sdk.dir 指向不存在的目录：${localSdk}`,
			"打包时插件会探测已有 SDK / 下载 SDK 并按需更新该配置（ASCII 临时副本构建时不会改动原工程）；也可以让 AI 把 local.properties 里的 sdk.dir 改成你本机 Android SDK 的真实路径。"
		);
	} else if (!localSdk) {
		addIssue(
			"LOCAL_PROPERTIES_SDK_MISSING",
			"info",
			"local.properties 未配置 sdk.dir",
			`打包时会自动查找本机 Android SDK 或下载到插件工具链目录；也可以在页面「Android SDK 下载 / 删除」里提前下载 API ${compileSdk}；如本机已装 SDK，可让 AI 帮你在 local.properties 里补上 sdk.dir。`
		);
	}
	const sdkLookupRoot = resolve(downloadRoot || cfg.downloadRoot || defaultToolchainRoot());
	const sdkCandidates = [localSdk, ...defaultAndroidSdkDirs({ downloadDir: sdkLookupRoot })].filter(Boolean).map((d) => resolve(d));
	const hasTargetSdk = [...new Set(sdkCandidates)].some((d) => sdkHasTargetPlatform(d, compileSdk));
	const managedSdk = await listManagedSdk(sdkLookupRoot);
	if (!hasTargetSdk) {
		addIssue(
			"ANDROID_SDK_NOT_FOUND",
			"info",
			`本机未找到包含 android-${compileSdk} 的 Android SDK（首次打包会自动下载）`,
			`可以在页面「Android SDK 下载 / 删除」里提前下载 API ${compileSdk} 的 SDK，或直接开始打包由插件自动下载。`
		);
	}
	if (hasNonAscii(abs)) {
		addIssue(
			"NON_ASCII_PROJECT_PATH",
			"info",
			"工程路径包含中文或其它非 ASCII 字符",
			"打包时会自动复制到临时 ASCII 目录编译（不修改原工程）；如想避免额外复制，可把工程移到纯英文路径。"
		);
	}

	return wrapUp({
		exists: true,
		isGradleProject: true,
		hasSettings: det.hasSettings,
		hasRootBuild: det.hasRootBuild,
		hasWrapperScript: det.hasWrapperScript,
		agpVersion: agpVersion ?? null,
		compileSdk,
		compileSdkSource,
		detectedCompileSdk: detectedCompileSdk ?? null,
		requiredJava,
		wrapperVersion: wrapperVersion ?? null,
		wrapperUsable,
		wrapperMatchesPrimary,
		primaryGradleVersion,
		fallbackGradleVersion,
		effectiveGradleVersion: effectiveGradleVersion ?? null,
		cachedGradles,
		managedSdk: { sdkDir: managedSdk.sdkDir, exists: managedSdk.exists, platforms: managedSdk.platforms, buildTools: managedSdk.buildTools },
		hasTargetSdk,
		localProperties: {
			exists: localPropertiesExists,
			sdkDir: localSdk ?? null,
			sdkDirValid: localSdkValid
		},
		nonAsciiPath: hasNonAscii(abs)
	});
}

/** Download/provision a Gradle distribution into <downloadRoot>/gradle with official SHA-256 + safe extraction. */
export async function provisionGradleVersion(version, {
	downloadRoot = defaultToolchainRoot(),
	javaMajor = 17,
	signal,
	log = () => {},
	run,
	allowUnverified = false,
	onProgress
} = {}) {
	const v = assertGradleVersion(version);
	const report = (percent, stage, detail = "") => {
		if (typeof onProgress !== "function") return;
		try { onProgress({ percent, stage, detail, at: Date.now() }); } catch { /* observer errors never break downloads */ }
	};
	const fmtMb = (n) => (n / 1024 / 1024).toFixed(1);
	report(2, "准备下载", `Gradle ${v}`);
	const root = resolve(downloadRoot);
	await mkdir(root, { recursive: true });
	const spec = await ensureGradle(root, root, { wrapperJar: null, wrapperProperties: null }, {
		gradleVersion: v,
		javaMajor: Number(javaMajor) > 0 ? Number(javaMajor) : 17,
		signal,
		log,
		run: run || runCommand,
		allowUnverified: allowUnverified === true,
		forceDownload: false,
		onDownloadProgress: (received, total) => {
			const ratio = total > 0 && received <= total ? Math.min(1, received / total) : null;
			const percent = ratio === null ? 10 : 5 + Math.round(75 * ratio);
			const detail = total > 0 && received <= total
				? `${fmtMb(received)} / ${fmtMb(total)} MB`
				: `${fmtMb(received)} MB`;
			report(percent, `下载 Gradle ${v}`, detail);
		}
	});
	const actual = String(spec.version || v);
	report(92, "校验并安装", `Gradle ${actual}`);
	const gradleHome = join(root, "gradle", `gradle-${actual}`);
	report(98, "安装完成", gradleHome);
	return {
		version: actual,
		requestedVersion: v,
		gradleHome,
		classpath: spec.classpath,
		mainClass: spec.mainClass
	};
}

/** Remove one exact Gradle cache folder with strict path, containment, and symlink guards. */
export async function removeGradleVersion(version, { downloadRoot = defaultToolchainRoot() } = {}) {
	const v = assertGradleVersion(version);
	const root = resolve(downloadRoot);
	const gradleRoot = join(root, "gradle");
	const target = resolve(gradleRoot, `gradle-${v}`);
	if (target === gradleRoot || !isPathInside(gradleRoot, target) || basename(target) !== `gradle-${v}`) {
		throw new Error(`refusing unsafe Gradle deletion path: ${target}`);
	}
	const st = await lstat(target).catch(() => null);
	if (!st) return { removed: false, version: v, path: target };
	if (st.isSymbolicLink()) throw new Error(`refusing to delete symlink Gradle directory: ${target}`);
	const parentReal = await realpath(gradleRoot).catch(() => gradleRoot);
	const targetReal = await realpath(target);
	if (!isPathInside(parentReal, targetReal) || parentReal === targetReal || basename(targetReal) !== `gradle-${v}`) {
		throw new Error(`refusing Gradle directory whose realpath escapes cache root: ${targetReal}`);
	}
	if (!existsSync(join(target, "lib"))) {
		throw new Error(`refusing to remove non-Gradle directory (missing lib/): ${target}`);
	}
	await rm(target, { recursive: true, force: false });
	return { removed: true, version: v, path: target };
}

/** Inspect the plugin-managed Android SDK under `<downloadRoot>/android-sdk` (read-only). */
export async function listManagedSdk(downloadRoot = defaultToolchainRoot()) {
	const root = resolve(downloadRoot);
	const sdkDir = join(root, "android-sdk");
	const exists = existsSync(sdkDir);
	const platforms = readdirSafe(join(sdkDir, "platforms"))
		.map((n) => /^android-(\d+)$/.exec(n))
		.filter(Boolean)
		.map((m) => Number(m[1]))
		.sort((a, b) => a - b);
	const buildTools = readdirSafe(join(sdkDir, "build-tools")).filter((n) => !n.startsWith(".")).sort();
	const cmdlineTools = existsSync(join(sdkDir, "cmdline-tools", "latest", "bin", SKM_BIN));
	const platformTools = existsSync(join(sdkDir, "platform-tools"));
	return {
		sdkDir,
		exists,
		complete: exists && platforms.length > 0 && buildTools.length > 0 && platformTools,
		cmdlineTools,
		platformTools,
		platforms,
		buildTools
	};
}

/** Remove the plugin-managed Android SDK folder with strict containment/symlink guards. */
export async function removeManagedSdk({ downloadRoot = defaultToolchainRoot() } = {}) {
	const root = resolve(downloadRoot);
	const target = resolve(root, "android-sdk");
	if (!isPathInside(root, target) || basename(target) !== "android-sdk") {
		throw new Error(`refusing unsafe Android SDK deletion path: ${target}`);
	}
	const st = await lstat(target).catch(() => null);
	if (!st) return { removed: false, path: target };
	if (st.isSymbolicLink()) throw new Error(`refusing to delete symlink Android SDK directory: ${target}`);
	const parentReal = await realpath(root).catch(() => root);
	const targetReal = await realpath(target);
	if (!isPathInside(parentReal, targetReal) || parentReal === targetReal || basename(targetReal) !== "android-sdk") {
		throw new Error(`refusing Android SDK directory whose realpath escapes cache root: ${targetReal}`);
	}
	await rm(target, { recursive: true, force: false });
	return { removed: true, path: target };
}

/**
 * Download/install the plugin-managed Android SDK for a compileSdk API level:
 * ensures a JDK, downloads Android commandline-tools, queries available packages
 * via sdkmanager, then installs platform-tools + platforms;android-N + build-tools.
 */
export async function provisionAndroidSdk({
	compileSdk = DEFAULT_COMPILE_SDK,
	downloadRoot = defaultToolchainRoot(),
	javaHome,
	javaMajor = 17,
	signal,
	log = () => {},
	run,
	allowUnverified = false,
	acceptLicenses = true,
	commandlineToolsRevision = "11076708",
	onProgress
} = {}) {
	const api = Number(compileSdk);
	if (!Number.isInteger(api) || api < 1 || api > 1000) {
		throw new Error(`invalid compileSdk/API level: ${String(compileSdk)}`);
	}
	const exec = run || runCommand;
	const root = resolve(downloadRoot);
	const fmtMb = (n) => (n / 1024 / 1024).toFixed(1);
	const report = (percent, stage, detail = "", force = false) => {
		if (typeof onProgress !== "function") return;
		try { onProgress({ percent, stage, detail, at: Date.now(), ...(force ? { force: true } : {}) }); } catch { /* observer errors never break downloads */ }
	};
	report(2, "准备 Android SDK", `API ${api}`);
	await mkdir(root, { recursive: true });
	const existing = await listManagedSdk(root);
	if (existing.platforms.includes(api) && existing.buildTools.length > 0 && existing.platformTools) {
		log(`[sdk] plugin-managed Android SDK already has android-${api} at ${existing.sdkDir}`);
		report(100, "完成", `Android SDK API ${api} 已在缓存中`, true);
		return { ok: true, compileSdk: api, platform: api, sdkDir: existing.sdkDir, source: "cached" };
	}
	let resolvedJavaHome = javaHome;
	if (!resolvedJavaHome) {
		report(5, "准备 JDK", "sdkmanager 需要 Java 17+");
		const jdk = await ensureJdk(root, {
			jdkMajor: Number(javaMajor) > 0 ? Number(javaMajor) : 17,
			required: 17,
			wrapperVersion: null,
			signal,
			log,
			run: exec,
			allowUnverified: allowUnverified === true,
			onDownloadProgress: (received, total) => {
				const ratio = total > 0 && received <= total ? Math.min(1, received / total) : null;
				const pct = ratio === null ? 10 : 5 + Math.round(20 * ratio);
				const detail = total > 0 && received <= total
					? `${fmtMb(received)} / ${fmtMb(total)} MB`
					: `${fmtMb(received)} MB`;
				report(pct, "下载 JDK", detail);
			}
		});
		throwIfAborted(signal);
		resolvedJavaHome = jdk.home;
		report(28, "准备 JDK", jdk.home ? `使用 Java ${jdk.major ?? 17}（${jdk.source ?? "system"}）` : "使用系统 Java");
	}
	report(30, "下载 Android 命令行工具", "Android SDK commandline-tools");
	const result = await provisionManagedSdk(root, {
		compileSdk: api,
		javaHome: resolvedJavaHome,
		signal,
		log,
		run: exec,
		allowUnverified: allowUnverified === true,
		acceptLicenses: acceptLicenses !== false,
		commandlineToolsRevision: commandlineToolsRevision || "11076708",
		onDownloadProgress: (received, total) => {
			const ratio = total > 0 && received <= total ? Math.min(1, received / total) : null;
			const pct = ratio === null ? 32 : 30 + Math.round(12 * ratio);
			const detail = total > 0 && received <= total
				? `${fmtMb(received)} / ${fmtMb(total)} MB`
				: `${fmtMb(received)} MB`;
			report(pct, "下载 Android 命令行工具", detail);
		},
		onStage: (stage, detail) => {
			const s = String(stage ?? "");
			if (s.includes("安装")) report(62, "安装 Android SDK 组件", detail);
			else if (s.includes("查询")) report(52, "查询 Android SDK 可用包", detail);
			else report(45, s || "准备 Android SDK", detail);
		}
	});
	report(98, "安装完成", result.sdkDir);
	report(100, "完成", `Android SDK API ${result.platform} 已就绪`, true);
	return { ok: true, compileSdk: api, platform: result.platform, sdkDir: result.sdkDir, source: result.source };
}

async function resolveSandboxPolicyForCall(ctx, exec, args, config, workspace, workspaceOverride) {
	const hasPerm = args.sandbox_permissions !== undefined && args.sandbox_permissions !== null;
	const hasJust = args.justification !== undefined && args.justification !== null;
	if (hasPerm !== hasJust || (hasJust && String(args.justification).trim() === "")) {
		throw codedError("INVALID_ESCALATION_ARGUMENT", "sandbox_permissions and a non-empty justification must be supplied together");
	}
	const sandboxPolicy = getService(ctx, "sandboxPolicy");
	let standing = null;
	if (sandboxPolicy && typeof sandboxPolicy.resolve === "function") {
		standing = sandboxPolicy.resolve({
			...(exec?.agent?.session ? { session: exec.agent.session } : {}),
			...(exec?.parent?.token ? { parent: exec.parent.token } : {})
		});
	}
	if (!standing) {
		if (config.allowUnconfined !== true) {
			throw codedError(
				"SANDBOX_POLICY_UNAVAILABLE",
				"DSH sandbox-policy service is not mounted in this profile; refusing to run Gradle builds unconfined. " +
					"Keep @deepseek-ai/dsh-sandbox-policy + dsh-sandbox-local enabled (standard DSH bundles include them), " +
					"or explicitly set `allowUnconfined: true` in this plugin's profile config for a trusted standalone profile."
			);
		}
		standing = { mode: "danger-full-access", workspaceRoot: workspace };
	}

	let effectiveMode = standing.mode;
	if (hasPerm) {
		const requested = String(args.sandbox_permissions);
		if (!ESCALATION_TARGETS.includes(requested)) {
			throw codedError("INVALID_ESCALATION_ARGUMENT", `unsupported sandbox_permissions: ${requested}`);
		}
		if ((SANDBOX_RANK[requested] ?? 99) <= (SANDBOX_RANK[effectiveMode] ?? 0)) {
			// Never narrow a call (matches official bash escalation semantics).
		} else {
			const approval = getService(ctx, "approval");
			if (!approval || typeof approval.request !== "function" || !exec?.agent) {
				throw codedError("SANDBOX_ESCALATION_UNAVAILABLE", `sandbox escalation to "${requested}" requires approval, but no approval service/agent is available`);
			}
			const outcome = await approval.request({
				agent: exec.agent,
				toolName: "build_android_apk",
				...(exec.callId !== undefined ? { callId: exec.callId } : {}),
				reason: `escalate sandbox to ${requested} for Android Gradle build: ${String(args.justification).trim()}`,
				displayReason: {
					en: `Escalate Android build sandbox from ${effectiveMode} to ${requested}`,
					zh: `将 Android 构建沙箱权限从 ${effectiveMode} 提升到 ${requested}`
				},
				...(exec.signal ? { signal: exec.signal } : {})
			});
			switch (outcome) {
				case "allowed-once":
					effectiveMode = requested;
					break;
				case "rejected":
					throw codedError("SANDBOX_ESCALATION_REJECTED", `the user rejected escalating build_android_apk to "${requested}"; stop and explain instead of working around it`);
				case "cancelled":
					throwIfAborted(exec?.signal);
					throw codedError("SANDBOX_ESCALATION_CANCELLED", `approval for escalating to "${requested}" was cancelled`);
				default:
					throw codedError("SANDBOX_ESCALATION_UNAVAILABLE", `sandbox escalation to "${requested}" is unavailable (no approval channel granted it)`);
			}
		}
	}

	return {
		policy: { ...standing, ...(workspaceOverride ? { workspaceRoot: workspaceOverride } : {}), mode: effectiveMode },
		sandboxProvider: getService(ctx, "sandbox"),
		confined: effectiveMode !== "danger-full-access"
	};
}

/**
 * Build entry point used by the tool's `execute` (and usable directly by scripts).
 * `runtime` optional services/embedding hooks:
 *   { ctx, execCommand?, toolchain? }
 * Cancellation (`exec.signal` abort) rejects with the signal's reason (AbortError);
 * ordinary build/toolchain failures return `{ ok: false, message, logTail, ... }`.
 */
export async function buildApk(args, exec, config = {}, runtime = {}) {
	const started = Date.now();
	const cfg = config ?? {};
	const callerSignal = exec?.signal;
	throwIfAborted(callerSignal);
	const logLines = [];
	const log = (msg) => {
		const text = String(msg);
		logLines.push(text);
		if (typeof runtime.onLog === "function") {
			try { runtime.onLog(text); } catch { /* observer errors never break builds */ }
		}
	};
	const run = runtime.execCommand ?? runCommand;
	const ctx = runtime.ctx;

	// Monotonic progress reporter for embedding callers (the GUI job runner uses
	// runtime.onProgress to render a percentage/stage bar). Observer errors are
	// swallowed so a faulty listener can never break a build.
	let progressPercent = 0;
	let progressEmittedPercent = -1;
	let progressEmittedKey = "";
	let progressEmittedAt = 0;
	const reportProgress = (percent, stage, detail = "", force = false) => {
		const p = Math.max(progressPercent, Math.min(100, Math.max(0, Math.round(Number(percent) || 0))));
		progressPercent = p;
		const s = String(stage ?? "");
		const d = String(detail ?? "");
		const key = `${p}\u0000${s}\u0000${d}`;
		const now = Date.now();
		if (!force) {
			if (key === progressEmittedKey) return p;
			if (now - progressEmittedAt < 200 && p === progressEmittedPercent) return p;
		}
		progressEmittedKey = key;
		progressEmittedPercent = p;
		progressEmittedAt = now;
		if (typeof runtime.onProgress === "function") {
			try { runtime.onProgress({ percent: p, stage: s, detail: d, at: now }); } catch { /* observers never break builds */ }
		}
		return p;
	};
	const formatMb = (n) => (n / 1024 / 1024).toFixed(1);

	const overallCtrl = new AbortController();
	let overallTimedOut = false;
	const onCallerAbort = () => overallCtrl.abort(callerSignal?.reason ?? makeAbortError());
	if (callerSignal?.aborted) onCallerAbort();
	else callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
	const budgetMs = Number(args.timeoutMs ?? cfg.buildTimeoutMs ?? DEFAULT_BUILD_TIMEOUT_MS);
	const overallTimer = Number.isFinite(budgetMs) && budgetMs > 0
		? setTimeout(() => {
			overallTimedOut = true;
			overallCtrl.abort(makeAbortError());
		}, budgetMs)
		: null;
	overallTimer?.unref?.();
	const buildSignal = overallCtrl.signal;

	const maxLogChars = Number.isFinite(Number(cfg.logTailChars)) && Number(cfg.logTailChars) >= 4_000
		? Math.min(200_000, Number(cfg.logTailChars))
		: DEFAULT_LOG_TAIL_CHARS;

	const outcome = {
		ok: false,
		message: "",
		apks: [],
		downloadsDir: "",
		jdk: "",
		sdk: "",
		gradle: "",
		logTail: "",
		durationMs: 0
	};

	let buildCtx = null;
	let preserveStage = false;

	try {
		reportProgress(2, "初始化", "校验参数与沙箱策略", true);
		if (!args || typeof args.project !== "string" || args.project.trim() === "") {
			throw new Error("project must be a non-empty path string");
		}
		if (args.variant !== undefined && !/^[a-zA-Z0-9]{1,80}$/.test(String(args.variant))) {
			throw new Error(`invalid variant: ${String(args.variant)}`);
		}
		if (args.gradleVersion !== undefined) assertGradleVersion(args.gradleVersion);
		if (args.compileSdk !== undefined && (!Number.isInteger(Number(args.compileSdk)) || Number(args.compileSdk) <= 0 || Number(args.compileSdk) > 1000)) {
			throw new Error(`invalid compileSdk: ${args.compileSdk}`);
		}

		// runtime.workspaceRoot is only honored for agentless callers (such as the local GUI
		// panel) so interactive tool calls always keep the session's real sandbox boundary.
		const workspaceOverride = runtime.workspaceRoot && !exec?.agent?.session ? resolve(String(runtime.workspaceRoot)) : undefined;
		const workspace = workspaceOverride ?? resolveWorkspace(ctx, exec);
		const sandbox = await resolveSandboxPolicyForCall(ctx, exec, args, cfg, workspace, workspaceOverride);
		const { policy } = sandbox;
		outcome.sandboxMode = policy.mode;

		if (policy.mode === "read-only") {
			throw codedError(
				"SANDBOX_READ_ONLY",
				`current DSH sandbox policy is read-only, and Android builds write build outputs, caches and APK files. ` +
					`Re-run once with sandbox_permissions="workspace-write" (or "danger-full-access") and a justification to request user approval. ` +
					`[sandbox: escalation available]`
			);
		}

		reportProgress(5, "检查工程", "解析工程路径与 Gradle/AGP 配置");
		const rawProject = isAbsolute(args.project) ? resolve(args.project) : resolve(workspace, args.project);
		const projectReal = await realPathAllowMissing(rawProject);
		if (policy.mode !== "danger-full-access") {
			const workspaceReal = await realPathAllowMissing(policy.workspaceRoot);
			if (!isPathInside(workspaceReal, projectReal)) {
				throw codedError(
					"SANDBOX_PROJECT_OUTSIDE_WORKSPACE",
					`project ${rawProject} resolves to ${projectReal}, which is outside the sandbox workspace root ${workspaceReal}. ` +
						`Under workspace-write, move/pass a project inside the workspace or request one-time escalation with ` +
						`sandbox_permissions="danger-full-access" and justification. [sandbox: escalation available]`
				);
			}
		}
		const project = projectReal;

		const s = (v, fb) => (v !== undefined && v !== null && v !== "" ? v : fb);
		const downloadOverride = s(args.downloadDir, cfg.downloadRoot);
		let downloadDir = downloadOverride
			? (isAbsolute(String(downloadOverride)) ? resolve(String(downloadOverride)) : resolve(workspace, String(downloadOverride)))
			: defaultToolchainRoot();
		if (!downloadOverride && !(await isWritableDir(downloadDir))) {
			downloadDir = resolve(workspace, ".android-build", "toolchain");
			log(`[dl] default toolchain cache is not writable — falling back to ${downloadDir}`);
		}
		const fsRoot = parse(downloadDir).root;
		if (resolve(downloadDir) === resolve(fsRoot) || resolve(downloadDir) === resolve(project)) {
			throw new Error(`unsafe downloadDir target: ${downloadDir}`);
		}
		if (args.downloadDir !== undefined && policy.mode !== "danger-full-access") {
			const dlReal = await realPathAllowMissing(downloadDir);
			const workspaceReal = await realPathAllowMissing(policy.workspaceRoot);
			if (!isPathInside(workspaceReal, dlReal)) {
				throw codedError("SANDBOX_DOWNLOAD_DIR_OUTSIDE_WORKSPACE", `downloadDir ${downloadDir} is outside workspace under sandbox mode ${policy.mode}`);
			}
		}

		const apkOutputDir = isAbsolute(String(s(args.apkOutputDir, cfg.apkOutputDir || "apk")))
			? resolve(String(s(args.apkOutputDir, cfg.apkOutputDir || "apk")))
			: resolve(workspace, String(s(args.apkOutputDir, cfg.apkOutputDir || "apk")));
		if (policy.mode !== "danger-full-access") {
			const outReal = await realPathAllowMissing(apkOutputDir);
			const workspaceReal = await realPathAllowMissing(policy.workspaceRoot);
			if (!isPathInside(workspaceReal, outReal)) {
				throw codedError(
					"SANDBOX_OUTPUT_DIR_OUTSIDE_WORKSPACE",
					`apkOutputDir ${apkOutputDir} resolves outside workspace root ${workspaceReal} under sandbox mode ${policy.mode}`
				);
			}
		}

		outcome.downloadsDir = downloadDir;
		log(`[project] ${project}`);
		log(`[sandbox] effective policy mode=${policy.mode} workspaceRoot=${policy.workspaceRoot}`);

		const det = await detectProject(project);
		const compileSdk = Number(args.compileSdk) > 0
			? Number(args.compileSdk)
			: (Number(cfg.compileSdk) > 0 ? Number(cfg.compileSdk) : (await detectCompileSdk(project) ?? DEFAULT_COMPILE_SDK));
		const agpVersion = await detectAgpVersion(project);
		const gradleVersionCfg = s(args.gradleVersion, s(cfg.gradleVersion, DEFAULT_GRADLE_VERSION));
		const effectiveGradleForJdk = gradleVersionCfg;
		const wrapperPinsPrimary = s(det.wrapperVersion, "") === gradleVersionCfg;
		const requiredJava = requiredJavaMajor({ agpVersion, gradleVersion: effectiveGradleForJdk });
		log(`[project] compileSdk=${compileSdk}${agpVersion ? ` AGP=${agpVersion}` : ""} requiredJava>=${requiredJava}`);
		reportProgress(10, "准备 JDK", `需要 Java ${requiredJava}+`);

		// Test/embedding hook: pre-provisioned toolchain skips downloads & probes.
		const pre = runtime.toolchain;
		const jdkMajorCfg = Number(cfg.jdkMajor) || 17;
		const jdk = pre?.jdk
			? pre.jdk
			: await ensureJdk(downloadDir, {
				jdkMajor: jdkMajorCfg,
				required: requiredJava,
				wrapperVersion: wrapperPinsPrimary ? det.wrapperVersion : null,
				signal: buildSignal,
				log,
				run,
				allowUnverified: cfg.allowUnverifiedDownloads === true,
				onDownloadProgress: (received, total) => {
					const ratio = total > 0 && received <= total ? Math.min(1, received / total) : null;
					const pct = ratio === null ? 11 : 10 + Math.round(10 * ratio);
					const detail = total > 0 && received <= total
						? `${formatMb(received)} / ${formatMb(total)} MB`
						: `${formatMb(received)} MB`;
					reportProgress(pct, "下载 JDK", detail);
				}
			});
		throwIfAborted(buildSignal);
		outcome.jdk = `${jdk.source ?? "preconfigured"}:${jdk.home ?? "PATH"}`;
		reportProgress(20, "准备 JDK", jdk.home ? `使用 Java ${jdk.major ?? "?"}（${jdk.source ?? "preconfigured"}）` : "使用系统 PATH 中的 Java");

		reportProgress(22, "准备 Android SDK", `compileSdk=${compileSdk}`);
		const sdk = pre?.sdk
			? { platform: compileSdk, ...pre.sdk }
			: await ensureAndroidSdk(project, downloadDir, {
				compileSdk,
				javaHome: jdk.home,
				signal: buildSignal,
				log,
				run,
				allowUnverified: cfg.allowUnverifiedDownloads === true,
				acceptLicenses: cfg.acceptLicenses !== false,
				commandlineToolsRevision: cfg.commandlineToolsRevision || "11076708",
				onDownloadProgress: (received, total) => {
					const ratio = total > 0 && received <= total ? Math.min(1, received / total) : null;
					const pct = ratio === null ? 24 : 22 + Math.round(8 * ratio);
					const detail = total > 0 && received <= total
						? `${formatMb(received)} / ${formatMb(total)} MB`
						: `${formatMb(received)} MB`;
					reportProgress(pct, "下载 Android 命令行工具", detail);
				},
				onStage: (stage, detail) => {
					const pct = String(stage).includes("安装") ? 36 : String(stage).includes("查询") ? 33 : 30;
					reportProgress(pct, stage, detail);
				}
			});
		outcome.sdk = `${sdk.source ?? "preconfigured"}:${sdk.sdkDir}`;
		throwIfAborted(buildSignal);
		reportProgress(42, "准备 Android SDK", `${sdk.source === "found" ? "使用已有 SDK" : "SDK 就绪"}（android-${sdk.platform ?? compileSdk}）`);

		const needsAsciiStage = hasNonAscii(project) || hasNonAscii(sdk.sdkDir);
		// Under ASCII staging the staged copy gets its own local.properties;
		// never mutate the caller's original project files in that case.
		if (!needsAsciiStage) {
			await ensureLocalPropertiesSdk(project, sdk.sdkDir, { log, source: sdk.source });
		}

		reportProgress(45, "准备构建目录", needsAsciiStage ? "复制工程到临时 ASCII 目录编译" : "准备 Gradle 缓存目录");
		buildCtx = await resolveBuildContext({
			project,
			sdk,
			downloadDir,
			apkOutputDir,
			workspace,
			policy,
			signal: buildSignal,
			log
		});
		const buildProject = buildCtx.project;
		const buildSdk = buildCtx.sdkDir;
		reportProgress(50, "准备 Gradle", buildCtx.usedStaging ? "已启用 ASCII 临时副本，查找/准备 Gradle" : "查找/准备 Gradle");

		const detBuild = buildCtx.usedStaging ? await detectProject(buildProject) : det;
		const gradle = pre?.gradle
			? pre.gradle
			: await ensureGradle(buildProject, downloadDir, detBuild, {
				gradleVersion: gradleVersionCfg,
				javaMajor: jdk.major,
				signal: buildSignal,
				log,
				run,
				allowUnverified: cfg.allowUnverifiedDownloads === true,
				onDownloadProgress: (received, total) => {
					const ratio = total > 0 && received <= total ? Math.min(1, received / total) : null;
					const pct = ratio === null ? 52 : 50 + Math.round(10 * ratio);
					const detail = total > 0 && received <= total
						? `${formatMb(received)} / ${formatMb(total)} MB`
						: `${formatMb(received)} MB`;
					reportProgress(pct, "下载 Gradle", detail);
				}
			});
		outcome.gradle = gradle.source === "wrapper" ? `wrapper:${gradle.version ?? "custom"}` : `downloaded:${gradle.version ?? ""}`;
		reportProgress(60, "准备 Gradle", gradle.source === "wrapper"
			? `使用工程 Wrapper${gradle.version ? `（Gradle ${gradle.version}）` : ""}`
			: `使用 Gradle ${gradle.version ?? ""}`);

		const variant = String(args.variant ?? cfg.defaultVariant ?? "debug").trim();
		if (!/^[a-zA-Z0-9]{1,80}$/.test(variant)) throw new Error(`invalid variant: ${variant}`);
		const task = `assemble${variant[0].toUpperCase()}${variant.slice(1)}`;
		const gradleArgs = [
			...(args.clean === true ? ["clean"] : []),
			task,
			"--no-daemon",
			"--console=plain"
		];
		if (hasNonAscii(project) || hasNonAscii(sdk.sdkDir)) gradleArgs.push("-Pandroid.overridePathCheck=true");

		// GRADLE_USER_HOME must be writable inside the sandbox. Under workspace-write
		// place it inside the workspace so Gradle caches/wrapper dists can be written.
		const gradleUserHome = policy.mode === "workspace-write"
			? (cfg.gradleUserHome ? resolve(String(cfg.gradleUserHome)) : resolve(workspace, ".android-build", "gradle-user-home"))
			: (cfg.gradleUserHome ? resolve(String(cfg.gradleUserHome)) : join(downloadDir, "gradle-user-home"));
		if (policy.mode === "workspace-write") {
			const guhReal = await realPathAllowMissing(gradleUserHome);
			const workspaceReal = await realPathAllowMissing(policy.workspaceRoot);
			if (!isPathInside(workspaceReal, guhReal)) {
				throw new Error(`gradleUserHome ${gradleUserHome} must lie inside workspace root under workspace-write sandbox`);
			}
		}
		await mkdir(gradleUserHome, { recursive: true });
		await mkdir(apkOutputDir, { recursive: true });

		const javaExe = jdk.home ? join(jdk.home, "bin", JAVA_BIN) : JAVA_BIN;
		const fullArgs = [...gradle.javaArgs, "-classpath", gradle.classpath, gradle.mainClass, ...gradleArgs];
		const env = buildGradleEnv({
			baseEnv: process.env,
			jdkHome: jdk.home,
			sdkDir: buildSdk,
			gradleUserHome,
			extraEnv: cfg.extraEnv
		});

		let spawnCommand = javaExe;
		let spawnArgs = fullArgs;
		if (sandbox.confined) {
			if (!sandbox.sandboxProvider || typeof sandbox.sandboxProvider.confine !== "function") {
				throw codedError("SANDBOX_UNAVAILABLE", `sandbox mode "${policy.mode}" requires the DSH sandbox provider (ctx.sandbox), which is not available; refusing to run unconfined`);
			}
			const confined = await sandbox.sandboxProvider.confine([javaExe, ...fullArgs], policy, buildSignal);
			spawnCommand = confined.argv[0];
			spawnArgs = confined.argv.slice(1);
			log(`[sandbox] Gradle command confined via ${policy.mode} (enforcement=${confined.enforcement ?? "unknown"})`);
		}

		const beforeRecords = await listApkRecords(buildProject, { variant });
		const beforeMap = new Map(beforeRecords.map((r) => [r.path, apkSignature(r)]));

		log(`[build] running java ${fullArgs.filter((a) => !a.startsWith("-javaagent:")).join(" ")} (cwd ${buildProject})`);
		// Stream Gradle plain-console output to derive a live task-based progress hint.
		let gradleTaskCount = 0;
		let gradleLineBuf = "";
		const handleGradleOutput = (chunk) => {
			if (typeof runtime.onProgress !== "function") return;
			gradleLineBuf += String(chunk ?? "");
			if (gradleLineBuf.length > 16_384) gradleLineBuf = gradleLineBuf.slice(-8192);
			const lines = gradleLineBuf.split(/\r?\n/);
			gradleLineBuf = lines.pop() ?? "";
			for (const raw of lines) {
				// eslint-disable-next-line no-control-regex
				const line = raw.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").trim();
				if (!line) continue;
				const taskMatch = /^> Task (\S+)/.exec(line);
				if (taskMatch) {
					gradleTaskCount += 1;
					const pct = 60 + Math.min(30, Math.round(30 * (1 - Math.exp(-gradleTaskCount / 35))));
					reportProgress(pct, "Gradle 构建中", `已完成 ${gradleTaskCount} 个任务 · 当前 ${taskMatch[1]}`);
				} else if (line.startsWith("> Configure project ")) {
					reportProgress(61, "配置 Gradle 工程", line.slice("> Configure project ".length).slice(0, 120));
				}
			}
		};
		reportProgress(60, "启动 Gradle 构建", `执行 ${task}${args.clean === true ? "（先执行 clean）" : ""}`);
		const result = await run(spawnCommand, spawnArgs, {
			cwd: buildProject,
			env,
			signal: buildSignal,
			timeoutMs: Number.isFinite(budgetMs) && budgetMs > 0 ? budgetMs : 0,
			maxTail: MAX_TAIL_CHARS,
			onOutput: handleGradleOutput
		});
		if (callerSignal?.aborted) throwIfAborted(callerSignal);
		if (overallTimedOut || result.timedOut) {
			throw new Error(`gradle build timed out after ${Math.round(budgetMs / 1000)}s and was terminated`);
		}
		throwIfAborted(buildSignal);
		const combined = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim();
		log(`[build] gradle exit code: ${result.code}`);
		if (result.code !== 0) {
			const detail = combined ? `\n${combined.slice(-3500)}` : "";
			throw new Error(`gradle build failed with exit code ${result.code}${detail}`);
		}

		reportProgress(92, "收集 APK 产物", `variant=${variant}`);
		let afterRecords = await listApkRecords(buildProject, { variant });
		let apks = afterRecords.filter((r) => beforeMap.get(r.path) !== apkSignature(r));
		let reused = false;
		if (apks.length === 0 && afterRecords.length > 0) {
			// Gradle considered all tasks UP-TO-DATE: report existing outputs honestly as reused.
			apks = afterRecords;
			reused = true;
			log(`[apk] no APK content changed during this run (tasks up-to-date) — reporting existing "${variant}" APK(s)`);
		}
		if (apks.length === 0) {
			throw new Error(`build succeeded but no APK matching variant "${variant}" found under ${buildProject} (**/build/outputs/apk/**)`);
		}
		reportProgress(96, "复制 APK 到输出目录", apkOutputDir);
		const copied = await copyApks(apks, apkOutputDir, { log });
		const copyBySrc = new Map(copied.map((c) => [c.src, c.dest]));

		outcome.apks = [];
		for (const apk of apks) {
			const dest = copyBySrc.get(apk.path);
			if (!dest) preserveStage = true; // keep staged copy so a failed copy's APK is never lost
			outcome.apks.push({
				path: dest ?? apk.path,
				bytes: apk.bytes,
				...(dest ? { copiedTo: dest } : {}),
				...(!buildCtx.usedStaging ? { buildPath: apk.path } : {}),
				staged: buildCtx.usedStaging,
				reused
			});
		}
		outcome.ok = true;
		outcome.message = `built ${apks.length} APK(s)${reused ? " (up-to-date, reused existing output)" : ""}` +
			`${copied.length > 0 ? `, available at ${apkOutputDir}` : ""}` +
			`${buildCtx.usedStaging ? " (compiled in ASCII staging because project/SDK path is non-ASCII)" : ""}`;
		reportProgress(100, "完成", `已生成 ${apks.length} 个 APK${reused ? "（复用已有产物）" : ""}`, true);
	} catch (err) {
		if (callerSignal?.aborted) {
			throw callerSignal.reason ?? makeAbortError();
		}
		// Policy/escalation denials and host HarnessErrors must surface as isError
		// (preserving error identity/code), unlike domain build failures.
		if (err?.policyFailure || (err?.name && err.name !== "Error" && err.code)) throw err;
		if (overallTimedOut && (err?.name === "AbortError" || buildSignal.aborted)) {
			outcome.message = `build timed out after ${Math.round(budgetMs / 1000)}s`;
		} else {
			outcome.message = err?.message ?? String(err);
		}
		log(`[error] ${outcome.message}`);
	} finally {
		callerSignal?.removeEventListener("abort", onCallerAbort);
		if (overallTimer) clearTimeout(overallTimer);
		if (buildCtx?.cleanup && !preserveStage) {
			try {
				await buildCtx.cleanup();
			} catch (cleanErr) {
				log(`[stage] warning: could not clean staged project directory: ${cleanErr.message}`);
			}
		} else if (preserveStage && buildCtx?.usedStaging) {
			log(`[stage] kept staged project directory because an APK copy failed: ${buildCtx.project}`);
		}
	}

	outcome.durationMs = Date.now() - started;
	outcome.logTail = logLines.join("\n").slice(-maxLogChars);
	return outcome;
}
