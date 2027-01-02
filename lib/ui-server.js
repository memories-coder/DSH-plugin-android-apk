// Local GUI HTTP API for the Android APK Builder panel.
// All routes are registered on host `ctx.webServer` WITHOUT an `auth` override:
// host WebRoute defaults `auth` to 'required', so unauthenticated requests are
// rejected by the host webserver's admission layer before our handlers run.
import { randomUUID } from "node:crypto";
import { basename, isAbsolute, resolve } from "node:path";
import {
	buildApk,
	defaultToolchainRoot,
	listGradleInstalls,
	listManagedSdk,
	probeProject,
	provisionAndroidSdk,
	provisionGradleVersion,
	removeGradleVersion,
	removeManagedSdk,
	runCommand
} from "./build.js";
import { assertGradleVersion } from "./download.js";

export const ANDROID_UI_API = "/android-apk-api";
const MAX_BODY_BYTES = 64 * 1024;
const MAX_LOG_LINES = 400;
const MAX_RETAINED_JOBS = 60;
const MAX_RUNNING_JOBS = 4;

function httpError(status, message) {
	return Object.assign(new Error(message), { status });
}

function sendJson(res, status, payload) {
	if (res.writableEnded) return;
	const body = JSON.stringify(payload ?? {});
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"cache-control": "no-store",
		"content-length": Buffer.byteLength(body)
	});
	res.end(body);
}

/** Defense-in-depth CSRF/origin check on top of host Peer authentication. */
export function isSameOriginApiRequest(req) {
	const site = req.headers["sec-fetch-site"];
	if (site === "cross-site") return false;
	const origin = req.headers.origin;
	if (origin) {
		try {
			if (!req.headers.host || new URL(origin).host !== req.headers.host) return false;
		} catch {
			return false;
		}
	}
	return true;
}

async function readJsonBody(req) {
	const type = String(req.headers["content-type"] ?? "").toLowerCase();
	if (!type.startsWith("application/json")) throw httpError(415, "Content-Type must be application/json");
	const chunks = [];
	let total = 0;
	for await (const chunk of req) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		total += buf.length;
		if (total > MAX_BODY_BYTES) throw httpError(413, "request body too large");
		chunks.push(buf);
	}
	const raw = Buffer.concat(chunks).toString("utf8").trim();
	let value;
	try { value = raw ? JSON.parse(raw) : {}; } catch { throw httpError(400, "invalid JSON body"); }
	if (!value || typeof value !== "object" || Array.isArray(value)) throw httpError(400, "JSON body must be an object");
	return value;
}

function buildToolArgsFromBody(body) {
	const project = String(body.project ?? "").trim();
	if (!project || !isAbsolute(project)) throw httpError(400, "工程路径 project 必须是绝对路径");
	const args = { project };
	if (body.variant !== undefined && String(body.variant).trim() !== "") {
		const v = String(body.variant).trim();
		if (!/^[a-zA-Z0-9]{1,80}$/.test(v)) throw httpError(400, `非法构建变体 variant: ${v}`);
		args.variant = v;
	}
	if (body.clean !== undefined) args.clean = Boolean(body.clean);
	if (body.compileSdk !== undefined && body.compileSdk !== null && String(body.compileSdk).trim() !== "") {
		const n = Number(body.compileSdk);
		if (!Number.isInteger(n) || n <= 0 || n > 1000) throw httpError(400, `非法 compileSdk: ${body.compileSdk}`);
		args.compileSdk = n;
	}
	if (body.gradleVersion !== undefined && String(body.gradleVersion).trim() !== "") {
		try { args.gradleVersion = assertGradleVersion(String(body.gradleVersion).trim()); }
		catch (e) { throw httpError(400, e.message); }
	}
	if (body.timeoutMs !== undefined && body.timeoutMs !== null && String(body.timeoutMs).trim() !== "") {
		const n = Number(body.timeoutMs);
		if (!Number.isInteger(n) || n < 500 || n > 7_200_000) throw httpError(400, `非法 timeoutMs: ${body.timeoutMs}`);
		args.timeoutMs = n;
	}
	if (body.apkOutputDir !== undefined && String(body.apkOutputDir).trim() !== "") {
		const out = String(body.apkOutputDir).trim();
		if (!isAbsolute(out)) throw httpError(400, "apkOutputDir 若填写必须是绝对路径");
		args.apkOutputDir = out;
	}
	return args;
}

/**
 * Create WebRoute-compatible route descriptors + an in-memory job manager.
 * `runtime.handlers` can override gradle/build functions (used by unit tests).
 */
export function createAndroidUiApi({ ctx, config = {}, runtime = {} } = {}) {
	const handlers = {
		listGradle: listGradleInstalls,
		listSdk: listManagedSdk,
		probeProject,
		provisionGradle: provisionGradleVersion,
		provisionSdk: provisionAndroidSdk,
		removeGradle: removeGradleVersion,
		removeSdk: removeManagedSdk,
		buildApk,
		runCommand,
		...(runtime.handlers || {})
	};
	const hostCtx = runtime.ctx ?? ctx;
	const jobs = new Map();

	function jobLog(job, line) {
		const stamp = new Date().toISOString().slice(11, 19);
		for (const part of String(line ?? "").split(/\r?\n/)) {
			if (part.trim() === "") continue;
			job.logs.push(`[${stamp}] ${part}`);
		}
		if (job.logs.length > MAX_LOG_LINES) job.logs.splice(0, job.logs.length - MAX_LOG_LINES);
	}

	function snapshotJob(job) {
		return {
			id: job.id,
			kind: job.kind,
			label: job.label,
			status: job.status,
			startedAt: job.startedAt,
			finishedAt: job.finishedAt ?? null,
			progress: job.progress ? { ...job.progress } : null,
			logs: [...job.logs],
			result: job.result ?? null,
			error: job.error ?? null
		};
	}

	/** Update a job's monotonic progress bar state ({ percent 0..100, stage, detail }). */
	function jobProgress(job, patch) {
		if (!job || !patch || typeof patch !== "object") return;
		const prev = job.progress || { percent: 0, stage: "", detail: "", updatedAt: 0 };
		const rawPercent = Number(patch.percent);
		const prevPercent = Number.isFinite(prev.percent) ? prev.percent : 0;
		const nextPercent = Number.isFinite(rawPercent)
			? Math.min(100, Math.max(prevPercent, Math.round(rawPercent)))
			: prevPercent;
		job.progress = {
			percent: nextPercent,
			stage: patch.stage !== undefined ? String(patch.stage) : (prev.stage ?? ""),
			detail: patch.detail !== undefined ? String(patch.detail) : (prev.detail ?? ""),
			updatedAt: Date.now()
		};
	}

	function trimJobs() {
		if (jobs.size <= MAX_RETAINED_JOBS) return;
		for (const [id, job] of jobs) {
			if (jobs.size <= MAX_RETAINED_JOBS) break;
			if (job.status !== "running") jobs.delete(id);
		}
	}

	function startJob(kind, label, runner) {
		const running = [...jobs.values()].filter((j) => j.status === "running");
		if (running.length >= MAX_RUNNING_JOBS) {
			throw httpError(429, "后台任务过多，请稍后再试");
		}
		if (kind === "build-apk" && running.some((j) => j.kind === "build-apk")) {
			throw httpError(409, "已有打包任务正在运行，请等待完成或先取消该任务");
		}
		if (kind === "sdk-download" && running.some((j) => j.kind === "sdk-download")) {
			throw httpError(409, "已有 Android SDK 下载任务正在运行，请等待完成或先取消该任务");
		}
		const id = randomUUID().slice(0, 12);
		const job = {
			id,
			kind,
			label,
			status: "running",
			startedAt: Date.now(),
			finishedAt: null,
			progress: { percent: 0, stage: "排队中", detail: "", updatedAt: Date.now() },
			logs: [],
			result: null,
			error: null,
			controller: new AbortController()
		};
		jobs.set(id, job);
		Promise.resolve()
			.then(() => runner(job))
			.then((value) => {
				job.finishedAt = Date.now();
				if (job.controller.signal.aborted) {
					job.status = "cancelled";
					if (!job.error) job.error = "任务已取消";
				} else if (value && value.ok === false) {
					job.status = "error";
				} else {
					job.status = "done";
					jobProgress(job, { percent: 100, stage: "完成", detail: "" });
				}
				job.result = value ?? null;
			})
			.catch((err) => {
				job.finishedAt = Date.now();
				if (job.controller.signal.aborted || err?.name === "AbortError") {
					job.status = "cancelled";
					job.error = job.error ?? "任务已取消或中止";
				} else {
					job.status = "error";
					job.error = err?.message ?? String(err);
					jobLog(job, `ERROR: ${job.error}`);
				}
			})
			.finally(() => trimJobs());
		return job;
	}

	const routes = [
		{
			kind: "exact",
			path: `${ANDROID_UI_API}/overview`,
			handler: async (req, res) => {
				if (!isSameOriginApiRequest(req)) return sendJson(res, 403, { ok: false, error: "cross-origin request rejected" });
				if (req.method !== "GET") return sendJson(res, 405, { ok: false, error: "method-not-allowed" });
				try {
					const root = resolve(config.downloadRoot || defaultToolchainRoot());
					const gradles = await handlers.listGradle(root);
					let androidSdk = null;
					try { androidSdk = await handlers.listSdk(root); } catch { androidSdk = null; }
					let sandboxMode = null;
					try { sandboxMode = hostCtx?.get?.("sandboxPolicy")?.resolve?.({})?.mode ?? null; } catch { sandboxMode = null; }
					sendJson(res, 200, {
						ok: true,
						toolchainRoot: root,
						defaultGradleVersion: String(config.gradleVersion || "8.9"),
						defaultVariant: String(config.defaultVariant || "debug"),
						defaultCompileSdk: Number(config.compileSdk) > 0 ? Number(config.compileSdk) : 34,
						buildTimeoutMs: Number(config.buildTimeoutMs) || 1_800_000,
						sandboxMode,
						gradles,
						androidSdk
					});
				} catch (e) {
					sendJson(res, 500, { ok: false, error: e?.message ?? String(e) });
				}
			}
		},
		{
			kind: "exact",
			path: `${ANDROID_UI_API}/probe`,
			handler: async (req, res) => {
				if (!isSameOriginApiRequest(req)) return sendJson(res, 403, { ok: false, error: "cross-origin request rejected" });
				if (req.method !== "GET") return sendJson(res, 405, { ok: false, error: "method-not-allowed" });
				try {
					const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
					const project = String(url.searchParams.get("project") || "").trim();
					if (!project) throw httpError(400, "缺少 project 参数");
					if (project.length > 4096) throw httpError(400, "project 路径过长");
					if (!isAbsolute(project)) throw httpError(400, "工程路径 project 必须是绝对路径");
					const probeCfg = { ...config };
					const gv = String(url.searchParams.get("gradleVersion") || "").trim();
					if (gv) {
						try { probeCfg.gradleVersion = assertGradleVersion(gv); }
						catch (e) { throw httpError(400, `版本号非法: ${e.message}`); }
					}
					const cs = String(url.searchParams.get("compileSdk") || "").trim();
					if (cs) {
						const n = Number(cs);
						if (!Number.isInteger(n) || n < 1 || n > 1000) throw httpError(400, `非法 compileSdk: ${cs}`);
						probeCfg.compileSdk = n;
					}
					const root = resolve(config.downloadRoot || defaultToolchainRoot());
					const result = await handlers.probeProject(project, { config: probeCfg, downloadRoot: root });
					sendJson(res, 200, { ...result, ok: true });
				} catch (e) {
					sendJson(res, e?.status ?? 500, { ok: false, error: e?.message ?? String(e) });
				}
			}
		},
		{
			kind: "exact",
			path: `${ANDROID_UI_API}/gradle/delete`,
			handler: async (req, res) => {
				if (!isSameOriginApiRequest(req)) return sendJson(res, 403, { ok: false, error: "cross-origin request rejected" });
				if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "method-not-allowed" });
				try {
					const body = await readJsonBody(req);
					const version = String(body.version ?? "").trim();
					let cleanVersion;
					try { cleanVersion = assertGradleVersion(version); } catch (e) { throw httpError(400, `版本号非法: ${e.message}`); }
					const root = resolve(config.downloadRoot || defaultToolchainRoot());
					const out = await handlers.removeGradle(cleanVersion, { downloadRoot: root });
					sendJson(res, 200, { ok: true, ...out });
				} catch (e) {
					sendJson(res, e?.status ?? 400, { ok: false, error: e?.message ?? String(e) });
				}
			}
		},
		{
			kind: "exact",
			path: `${ANDROID_UI_API}/gradle/download`,
			handler: async (req, res) => {
				if (!isSameOriginApiRequest(req)) return sendJson(res, 403, { ok: false, error: "cross-origin request rejected" });
				if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "method-not-allowed" });
				try {
					const body = await readJsonBody(req);
					let version;
					try { version = assertGradleVersion(String(body.version ?? "").trim()); } catch (e) { throw httpError(400, `版本号非法: ${e.message}`); }
					const root = resolve(config.downloadRoot || defaultToolchainRoot());
					const job = startJob("gradle-download", `下载 Gradle ${version}`, async (j) => {
						const out = await handlers.provisionGradle(version, {
							downloadRoot: root,
							signal: j.controller.signal,
							log: (line) => jobLog(j, line),
							onProgress: (patch) => jobProgress(j, patch),
							allowUnverified: config.allowUnverifiedDownloads === true
						});
						j.result = { ...out, ok: true, message: `Gradle ${out.version} 已就绪` };
						jobLog(j, `Gradle ${out.version} 已就绪：${out.gradleHome}`);
						return { ...out, ok: true };
					});
					sendJson(res, 202, { ok: true, jobId: job.id });
				} catch (e) {
					sendJson(res, e?.status ?? 400, { ok: false, error: e?.message ?? String(e) });
				}
			}
		},
		{
			kind: "exact",
			path: `${ANDROID_UI_API}/sdk/download`,
			handler: async (req, res) => {
				if (!isSameOriginApiRequest(req)) return sendJson(res, 403, { ok: false, error: "cross-origin request rejected" });
				if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "method-not-allowed" });
				try {
					const body = await readJsonBody(req);
					const rawApi = body.compileSdk ?? (Number(config.compileSdk) > 0 ? Number(config.compileSdk) : 34);
					const api = Number(rawApi);
					if (!Number.isInteger(api) || api < 1 || api > 1000) throw httpError(400, `非法 compileSdk: ${rawApi}`);
					const root = resolve(config.downloadRoot || defaultToolchainRoot());
					const job = startJob("sdk-download", `下载 Android SDK（API ${api}）`, async (j) => {
						const out = await handlers.provisionSdk({
							compileSdk: api,
							downloadRoot: root,
							signal: j.controller.signal,
							log: (line) => jobLog(j, line),
							onProgress: (patch) => jobProgress(j, patch),
							allowUnverified: config.allowUnverifiedDownloads === true,
							acceptLicenses: config.acceptLicenses !== false,
							commandlineToolsRevision: config.commandlineToolsRevision || "11076708"
						});
						jobLog(j, `Android SDK 已就绪：${out.sdkDir}`);
						return {
							...out,
							ok: true,
							message: out.source === "cached"
								? `Android SDK（API ${out.platform}）已在缓存中`
								: `Android SDK（API ${out.platform}）已就绪：${out.sdkDir}`
						};
					});
					sendJson(res, 202, { ok: true, jobId: job.id });
				} catch (e) {
					sendJson(res, e?.status ?? 400, { ok: false, error: e?.message ?? String(e) });
				}
			}
		},
		{
			kind: "exact",
			path: `${ANDROID_UI_API}/sdk/delete`,
			handler: async (req, res) => {
				if (!isSameOriginApiRequest(req)) return sendJson(res, 403, { ok: false, error: "cross-origin request rejected" });
				if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "method-not-allowed" });
				try {
					await readJsonBody(req);
					const busy = [...jobs.values()].some((j) => j.status === "running" && (j.kind === "build-apk" || j.kind === "sdk-download"));
					if (busy) throw httpError(409, "有打包或 SDK 下载任务正在运行，请完成或取消后再删除 Android SDK");
					const root = resolve(config.downloadRoot || defaultToolchainRoot());
					const out = await handlers.removeSdk({ downloadRoot: root });
					sendJson(res, 200, { ok: true, ...out });
				} catch (e) {
					sendJson(res, e?.status ?? 400, { ok: false, error: e?.message ?? String(e) });
				}
			}
		},
		{
			kind: "exact",
			path: `${ANDROID_UI_API}/build`,
			handler: async (req, res) => {
				if (!isSameOriginApiRequest(req)) return sendJson(res, 403, { ok: false, error: "cross-origin request rejected" });
				if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "method-not-allowed" });
				try {
					const body = await readJsonBody(req);
					const toolArgs = buildToolArgsFromBody(body);
					// For GUI-triggered agentless builds, scope the workspace-write sandbox
					// boundary to the chosen project directory itself (never wider).
					const projectDir = resolve(toolArgs.project);
					const job = startJob("build-apk", `打包 ${basename(projectDir)} (${toolArgs.variant || config.defaultVariant || "debug"})`, async (j) => {
						jobLog(j, `开始构建：project=${toolArgs.project}`);
						const wrappedRun = async (command, cmdArgs, options = {}) => {
							jobLog(j, `$ ${basename(command)} ${Array.isArray(cmdArgs) ? cmdArgs.slice(-4).join(" ") : ""}`.slice(0, 300));
							const upstreamOnOutput = options.onOutput;
							let streamed = false;
							const onOutput = (chunk, stream) => {
								streamed = true;
								for (const line of String(chunk ?? "").split(/\r?\n/)) {
									const trimmed = line.trim();
									if (trimmed) jobLog(j, trimmed.slice(0, 1000));
								}
								if (typeof upstreamOnOutput === "function") {
									try { upstreamOnOutput(chunk, stream); } catch { /* progress observer errors never break runs */ }
								}
							};
							const r = await handlers.runCommand(command, cmdArgs, { ...options, onOutput });
							jobLog(j, `进程退出码 ${r?.code}${r?.timedOut ? " (超时)" : ""}`);
							const tail = String(r?.stderr || r?.stdout || "").trim();
							if (tail && (r?.code !== 0 || !streamed)) jobLog(j, tail.slice(-2500));
							return r;
						};
						const outcome = await handlers.buildApk(toolArgs, { signal: j.controller.signal, callId: j.id }, config, {
							ctx: hostCtx,
							workspaceRoot: projectDir,
							onLog: (line) => jobLog(j, line),
							onProgress: (patch) => jobProgress(j, patch),
							...(runtime.buildRunner ? {} : { execCommand: wrappedRun }),
							...(runtime.buildRuntime || {})
						});
						job.result = outcome;
						return outcome;
					});
					sendJson(res, 202, { ok: true, jobId: job.id });
				} catch (e) {
					sendJson(res, e?.status ?? 400, { ok: false, error: e?.message ?? String(e) });
				}
			}
		},
		{
			kind: "exact",
			path: `${ANDROID_UI_API}/job`,
			handler: (req, res) => {
				if (!isSameOriginApiRequest(req)) return sendJson(res, 403, { ok: false, error: "cross-origin request rejected" });
				if (req.method !== "GET") return sendJson(res, 405, { ok: false, error: "method-not-allowed" });
				const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
				const id = String(url.searchParams.get("id") || "");
				const job = jobs.get(id);
				if (!job) return sendJson(res, 404, { ok: false, error: "任务不存在或已过期清理" });
				sendJson(res, 200, { ok: true, job: snapshotJob(job) });
			}
		},
		{
			kind: "exact",
			path: `${ANDROID_UI_API}/cancel`,
			handler: async (req, res) => {
				if (!isSameOriginApiRequest(req)) return sendJson(res, 403, { ok: false, error: "cross-origin request rejected" });
				if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "method-not-allowed" });
				try {
					const body = await readJsonBody(req);
					const job = jobs.get(String(body.id ?? ""));
					if (!job) return sendJson(res, 404, { ok: false, error: "任务不存在" });
					if (job.status === "running") {
						job.error = "用户手动取消任务";
						job.controller.abort();
					}
					sendJson(res, 200, { ok: true });
				} catch (e) {
					sendJson(res, e?.status ?? 400, { ok: false, error: e?.message ?? String(e) });
				}
			}
		}
	];

	return {
		routes,
		dispose() {
			for (const job of jobs.values()) {
				if (job.status === "running") job.controller.abort();
			}
		}
	};
}

/** Mount routes on host webServer (soft dependency: never blocks tool activation). */
export function applyUiServer(ctx, config = {}, runtime = {}) {
	let activeApi = null;
	let disposeRoutes = null;

	const mountOn = (webServer) => {
		const api = createAndroidUiApi({ ctx, config, runtime });
		activeApi = api;
		const disposers = api.routes.map((route) => webServer.register(route));
		return () => {
			for (const d of disposers.splice(0)) {
				try { d?.(); } catch { /* best effort */ }
			}
			api.dispose();
		};
	};

	let feed = null;
	if (typeof ctx.inject === "function") {
		feed = ctx.inject(["webServer"], (inner) => {
			const ws = (typeof inner.get === "function" ? inner.get("webServer") : inner.webServer) ?? ctx.get?.("webServer");
			if (!ws || typeof ws.register !== "function") return undefined;
			return mountOn(ws);
		});
	} else {
		const ws = ctx.webServer ?? (typeof ctx.get === "function" ? ctx.get("webServer") : undefined);
		if (!ws || typeof ws.register !== "function") return null;
		disposeRoutes = mountOn(ws);
	}

	const cleanup = () => {
		try { feed?.dispose?.(); } catch { /* best effort */ }
		try { disposeRoutes?.(); } catch { /* best effort */ }
		try { activeApi?.dispose?.(); } catch { /* best effort */ }
	};
	if (typeof ctx.effect === "function") ctx.effect(() => cleanup, "android-apk: local GUI routes");
	return cleanup;
}
