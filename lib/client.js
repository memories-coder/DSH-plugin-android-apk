// Browser half of dsh-plugin-android-apk, authored directly as a Lazy-CJS client
// bundle (no build step required). Host serves exports["./client"] via /plugins.
// Only "react" is required (supplied by the host shared module table).
window.__ModuleLoader__.load({
	id: "dsh-plugin-android-apk",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;

		const React = require("react");
		const h = React.createElement;
		const { useState, useEffect, useRef } = React;

		const API_BASE = "/android-apk-api";
		const PANEL_ID = "android-apk";

		/** Pure builder for build_android_apk tool args (no empty or undefined fields). */
		function buildToolArgsFromForm(form = {}) {
			const args = {
				project: String(form.project || "").trim(),
				variant: String(form.variant || "").trim() || "debug",
				clean: Boolean(form.clean)
			};
			const sdkRaw = String(form.compileSdk ?? "").trim();
			if (sdkRaw) {
				const n = Number(sdkRaw);
				if (Number.isInteger(n) && n > 0 && n <= 1000) args.compileSdk = n;
			}
			const gv = String(form.gradleVersion || "").trim();
			if (gv) args.gradleVersion = gv;
			const tRaw = String(form.timeoutMs ?? "").trim();
			if (tRaw) {
				const n = Number(tRaw);
				if (Number.isInteger(n) && n >= 500) args.timeoutMs = n;
			}
			const outDir = String(form.apkOutputDir || "").trim();
			if (outDir) args.apkOutputDir = outDir;
			return args;
		}

		/** Pure prompt formatter for "复制参数给 AI" (for code edits and/or AI-run build). */
		function buildAgentPrompt(form = {}, note = "") {
			const args = buildToolArgsFromForm(form);
			const extra = String(note || "").trim();
			return [
				"请使用本机已安装的 dsh-plugin-android-apk 插件（build_android_apk 工具）帮我处理下面的 Android 构建需求。你可以先检查并按需修改工程代码，确认后再执行构建。",
				"",
				"参数（build_android_apk 工具入参）：",
				"```json",
				JSON.stringify(args, null, 2),
				"```",
				"",
				"补充要求（用于指导代码修改或构建细节）：",
				extra || "默认：检查项目的 build.gradle / local.properties 等配置是否合理，必要时给出修改建议，然后调用 build_android_apk 执行打包，并把 APK 的完整路径告诉我。",
				"",
				"提示：如果构建报 read-only 拒绝或提示需要 sandbox_permissions 升权，请向我解释原因并一次性按提示带 justification 请求升权，不要反复绕过。",
				"如果路径在 workspace-write 下被判越界或中文路径沙箱受限，请说明可以移到 ASCII 工作区，或申请一次 danger-full-access 审批。"
			].join("\n");
		}

		async function apiCall(path, method = "GET", body) {
			const opts = {
				method,
				credentials: "same-origin",
				cache: "no-store",
				headers: { accept: "application/json" }
			};
			if (body !== undefined) {
				opts.headers["content-type"] = "application/json";
				opts.body = JSON.stringify(body);
			}
			const res = await fetch(API_BASE + path, opts);
			let data = null;
			try { data = await res.json(); } catch { /* non-json error */ }
			if (!res.ok || (data && data.ok === false)) {
				throw new Error((data && data.error) || `请求失败 (HTTP ${res.status})`);
			}
			return data;
		}

		async function copyTextToClipboard(text) {
			try {
				if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
					await navigator.clipboard.writeText(text);
					return true;
				}
			} catch { /* fall through to textarea fallback */ }
			const ta = document.createElement("textarea");
			ta.value = text;
			ta.style.position = "fixed";
			ta.style.opacity = "0";
			document.body.appendChild(ta);
			ta.select();
			let ok = false;
			try { ok = document.execCommand("copy"); } catch { ok = false; }
			ta.remove();
			if (!ok) throw new Error("浏览器拒绝了剪贴板写入，请改用下方预览手动复制");
			return true;
		}

		const C = {
			text: "var(--dsw-alias-label-primary, #1f2328)",
			muted: "var(--dsw-alias-label-secondary, #6b7280)",
			card: "var(--dsw-alias-bg-layer-1, #ffffff)",
			subtle: "var(--dsw-alias-bg-layer-2, #f6f7f9)",
			border: "var(--dsw-alias-border-l2, #e5e7eb)",
			brand: "var(--dsw-alias-brand-primary, #2563eb)"
		};

		const S = {
			page: { padding: "24px 28px 48px", maxWidth: 1040, margin: "0 auto", color: C.text, fontSize: 14, lineHeight: 1.55, overflowY: "auto", height: "100%", boxSizing: "border-box" },
			h1: { fontSize: 22, fontWeight: 650, margin: "0 0 4px" },
			sub: { color: C.muted, fontSize: 13, marginBottom: 20 },
			card: { background: C.card, border: `1px solid ${C.border}`, borderRadius: 10, padding: "18px 20px", marginBottom: 18 },
			cardTitle: { fontSize: 16, fontWeight: 600, margin: "0 0 6px" },
			hint: { fontSize: 12.5, color: C.muted, marginBottom: 12 },
			grid2: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))", gap: "12px 18px" },
			label: { display: "block", fontSize: 13, fontWeight: 500, marginBottom: 5 },
			input: { width: "100%", boxSizing: "border-box", padding: "7px 10px", borderRadius: 7, border: `1px solid ${C.border}`, background: "var(--dsw-alias-bg-layer-0, transparent)", color: C.text, fontSize: 13.5, outline: "none" },
			select: { width: "100%", boxSizing: "border-box", padding: "7px 8px", borderRadius: 7, border: `1px solid ${C.border}`, background: C.card, color: C.text, fontSize: 13.5 },
			btn: { padding: "7px 14px", borderRadius: 8, border: `1px solid ${C.border}`, background: C.card, color: C.text, cursor: "pointer", fontSize: 13, fontWeight: 500 },
			primary: { padding: "8px 18px", borderRadius: 8, border: `1px solid ${C.brand}`, background: C.brand, color: "#fff", cursor: "pointer", fontSize: 14, fontWeight: 600 },
			danger: { padding: "4px 10px", borderRadius: 6, border: "1px solid #ef4444", background: "transparent", color: "#dc2626", cursor: "pointer", fontSize: 12.5 },
			chip: { padding: "3px 9px", borderRadius: 6, border: `1px solid ${C.border}`, background: C.subtle, color: C.text, cursor: "pointer", fontSize: 12, marginRight: 6 },
			row: { display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" },
			between: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, padding: "9px 0", borderBottom: `1px solid ${C.border}` },
			mono: { fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace", fontSize: 12, wordBreak: "break-all" },
			pre: { background: C.subtle, border: `1px solid ${C.border}`, borderRadius: 8, padding: "10px 12px", maxHeight: 280, overflow: "auto", fontSize: 12, lineHeight: 1.5, whiteSpace: "pre-wrap", wordBreak: "break-all", margin: "10px 0 0" },
			badge: { display: "inline-block", padding: "1px 8px", borderRadius: 999, fontSize: 12, border: `1px solid ${C.border}`, background: C.subtle }
		};

		function btnDisabled(disabled, base) {
			return disabled ? { ...base, opacity: 0.5, cursor: "not-allowed" } : base;
		}

		function PanelIcon(props = {}) {
			const size = props.size || 16;
			return h("svg", {
				viewBox: "0 0 24 24", width: size, height: size, fill: "none",
				stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round", strokeLinejoin: "round",
				"aria-hidden": true, "data-dsh-panel-entry": PANEL_ID
			},
				h("path", { d: "M7 9V7.5a5 5 0 0 1 10 0V9" }),
				h("line", { x1: 8.5, y1: 2.8, x2: 9.5, y2: 4.5 }),
				h("line", { x1: 15.5, y1: 2.8, x2: 14.5, y2: 4.5 }),
				h("rect", { x: 4, y: 9, width: 16, height: 11, rx: 2 }),
				h("circle", { cx: 9, cy: 13.5, r: 0.7, fill: "currentColor" }),
				h("circle", { cx: 15, cy: 13.5, r: 0.7, fill: "currentColor" })
			);
		}

		function AndroidPanel(props = {}) {
			const [form, setForm] = useState({
				project: "", variant: "debug", clean: false,
				compileSdk: "", gradleVersion: "", apkOutputDir: "", timeoutMs: "1800000"
			});
			const [note, setNote] = useState("");
			const [gradleInput, setGradleInput] = useState("8.9");
			const [overview, setOverview] = useState({ toolchainRoot: "", gradles: [], sandboxMode: null, defaultGradleVersion: "8.9", buildTimeoutMs: 1800000 });
			const [wsOptions, setWsOptions] = useState([]);
			const [job, setJob] = useState(null);
			const [jobId, setJobId] = useState("");
			const [busy, setBusy] = useState(false);
			const [toast, setToast] = useState(null);
			const [showPreview, setShowPreview] = useState(false);
			const [manualCopy, setManualCopy] = useState(null);
			const manualBoxRef = useRef(null);
			const logBoxRef = useRef(null);

			const setField = (key, value) => setForm((prev) => ({ ...prev, [key]: value }));
			const notify = (kind, text) => setToast({ kind, text });
			const promptText = buildAgentPrompt(form, note);

			useEffect(() => {
				if (typeof props.listWorkspaces === "function") {
					try { setWsOptions(props.listWorkspaces() || []); } catch { /* optional */ }
				}
			}, []);

			async function refreshOverview() {
				try {
					const data = await apiCall("/overview");
					setOverview(data);
					if (!gradleInput) setGradleInput(data.defaultGradleVersion || "8.9");
				} catch (e) {
					notify("err", "读取概览失败：" + e.message);
				}
			}

			useEffect(() => {
				refreshOverview();
			}, []);

			useEffect(() => {
				if (!jobId) return undefined;
				let alive = true;
				const tick = async () => {
					try {
						const data = await apiCall("/job?id=" + encodeURIComponent(jobId));
						if (!alive) return;
						setJob(data.job);
						if (data.job.status !== "running") {
							setJobId("");
							refreshOverview();
						}
					} catch { /* keep polling through transient errors */ }
				};
				tick();
				const timer = setInterval(tick, 1500);
				return () => { alive = false; clearInterval(timer); };
			}, [jobId]);

			useEffect(() => {
				if (logBoxRef.current) logBoxRef.current.scrollTop = logBoxRef.current.scrollHeight;
			}, [job && job.logs && job.logs.length]);

			async function handleDownloadGradle() {
				const v = String(gradleInput || "").trim();
				if (!v) return notify("err", "请先输入要下载的 Gradle 版本号");
				try {
					const res = await apiCall("/gradle/download", "POST", { version: v });
					setJobId(res.jobId);
					notify("info", `已开始下载 Gradle ${v}（后台进行，可在下方看实时日志）`);
				} catch (e) { notify("err", e.message); }
			}

			async function handleDeleteGradle(ver) {
				if (!window.confirm(`确定删除缓存目录里的 Gradle ${ver} 吗？（工程自带的 Wrapper 不受影响）`)) return;
				setBusy(true);
				try {
					const r = await apiCall("/gradle/delete", "POST", { version: ver });
					notify(r.removed ? "ok" : "info", r.removed ? `已删除 Gradle ${ver}` : `Gradle ${ver} 本来就不存在`);
					await refreshOverview();
				} catch (e) { notify("err", e.message); } finally { setBusy(false); }
			}

			async function handleBuild() {
				if (!String(form.project || "").trim()) return notify("err", "请先填写 Android 工程目录（绝对路径）");
				try {
					const res = await apiCall("/build", "POST", buildToolArgsFromForm(form));
					setJobId(res.jobId);
					setJob(null);
					notify("info", "打包任务已启动（页面可以直接切走，任务在宿主继续跑）");
				} catch (e) { notify("err", e.message); }
			}

			async function handleCancel() {
				if (!job) return;
				try {
					await apiCall("/cancel", "POST", { id: job.id });
					notify("info", "已发送取消请求");
				} catch (e) { notify("err", e.message); }
			}

			async function handleCopy(kind) {
				const text = kind === "json" ? JSON.stringify(buildToolArgsFromForm(form), null, 2) : promptText;
				try {
					await copyTextToClipboard(text);
					setManualCopy(null);
					notify("ok", kind === "json" ? "已复制参数 JSON" : "已复制提示词和参数！切回会话 Ctrl+V 发给 AI 即可");
				} catch (e) {
					setManualCopy(text);
					setTimeout(() => {
						if (manualBoxRef.current) { manualBoxRef.current.focus(); manualBoxRef.current.select(); }
					}, 50);
					notify("info", "浏览器限制了自动复制，已在下方为你选中全部内容，按 Ctrl+C 即可复制");
				}
			}

			const running = Boolean(job && job.status === "running") || Boolean(jobId);
			const statusText = { running: "运行中…", done: "已完成", error: "失败", cancelled: "已取消" }[(job && job.status) || ""] || (jobId ? "排队中…" : "空闲");
			const statusColor = job && job.status === "done" ? "#16a34a" : job && (job.status === "error" || job.status === "cancelled") ? "#dc2626" : C.brand;

			return h("div", { style: S.page, "data-dsh-android-apk-view": "1" },
				h("div", { style: { ...S.row, justifyContent: "space-between", marginBottom: 4 } },
					h("h2", { style: { ...S.h1, margin: 0 } }, "Android APK 打包"),
					h("div", { style: S.row },
						typeof props.onBackToChat === "function" && h("button", {
							type: "button", style: S.btn,
							onClick: () => { try { props.onBackToChat(); } catch { /* ignore */ } }
						}, "去会话窗口粘贴给 AI →"),
						h("button", { type: "button", style: S.btn, onClick: refreshOverview }, "刷新状态")
					)
				),
				h("div", { style: S.sub }, "管理本机 Gradle 工具链缓存，直接打包工程，或一键复制参数交给 AI 修改代码并构建。"),
				h("div", { style: { fontSize: 12, color: C.muted, marginBottom: 14 }, className: "mono" },
					"工具链缓存目录：", overview.toolchainRoot || "…",
					overview.sandboxMode && h("span", { style: { ...S.badge, marginLeft: 10 } }, `沙箱模式：${overview.sandboxMode}`)
				),

				toast && h("div", {
					style: {
						...S.card, padding: "10px 14px", marginBottom: 14,
						borderColor: toast.kind === "err" ? "#ef4444" : toast.kind === "ok" ? "#16a34a" : C.brand,
						color: toast.kind === "err" ? "#dc2626" : C.text
					}
				}, toast.text),

				overview.sandboxMode === "read-only" && h("div", { style: { ...S.card, borderColor: "#d97706", padding: "10px 14px", fontSize: 13 } },
					"当前宿主沙箱默认模式为 read-only，页面「直接开始打包」会被拒绝。你可以切到「复制参数给 AI」，让 AI 向你申请一次性写权限升权后构建。"),

				// ---- Section 1: Gradle download/delete ----
				h("div", { style: S.card },
					h("h3", { style: S.cardTitle }, "Gradle 下载 / 删除"),
					h("div", { style: S.hint },
						"这里管理的是插件工具链缓存里的 Gradle 发行版。若工程自带可用的 gradle-wrapper，打包时会优先用工程 Wrapper；下方打包参数里的 Gradle 版本用于无 Wrapper 或 Wrapper 与 JDK 不兼容时的下载回退。"),
					h("div", { style: S.row },
						h("input", {
							style: { ...S.input, width: 180 }, value: gradleInput,
							onChange: (e) => setGradleInput(e.target.value), placeholder: "例如 8.9"
						}),
						h("button", { type: "button", style: btnDisabled(busy, S.btn), disabled: busy, onClick: handleDownloadGradle }, "下载所选版本 Gradle"),
						["8.7", "8.9", "8.10.2"].map((v) => h("button", {
							key: v, type: "button", style: S.chip, onClick: () => setGradleInput(v)
						}, v)),
						h("button", {
							type: "button", style: S.btn, onClick: () => setField("gradleVersion", gradleInput.trim()),
							title: "填入下方打包参数中的 Gradle 版本"
						}, "设为打包参数里的 Gradle 版本")
					),
					h("div", { style: { marginTop: 12 } },
						overview.gradles.length === 0
							? h("div", { style: { color: C.muted, fontSize: 13 } }, "当前缓存目录下还没有已下载的 Gradle。")
							: overview.gradles.map((g) => h("div", { key: g.version, style: S.between },
								h("div", { style: { minWidth: 0, flex: 1 } },
									h("div", { style: { fontWeight: 600 } }, `Gradle ${g.version} `,
										h("span", { style: { ...S.badge, color: g.complete ? "#16a34a" : "#d97706", fontWeight: 400 } }, g.complete ? "可用" : "不完整（可删除后重下）")),
									h("div", { style: { ...S.mono, color: C.muted, fontSize: 11.5 } }, g.path)
								),
								h("div", { style: S.row },
									h("button", {
										type: "button", style: S.btn, disabled: busy,
										onClick: () => { setField("gradleVersion", g.version); notify("ok", `打包参数的备用 Gradle 版本已设为 ${g.version}`); }
									}, "用作打包版本"),
									h("button", { type: "button", style: S.danger, disabled: busy, onClick: () => handleDeleteGradle(g.version) }, "删除")
								)
							))
					)
				),

				// ---- Section 2: Build parameters + copy to AI ----
				h("div", { style: S.card },
					h("h3", { style: S.cardTitle }, "打包参数（可直接打包，或复制给 AI）"),
					h("div", { style: S.hint }, "工程路径必须是绝对路径。点「直接开始打包」会在当前沙箱策略下运行（工作区范围限定为该工程目录）；点「复制参数给 AI」则把参数和你的补充说明整理成提示词，粘贴给 AI 让它改代码并调用工具。"),

					wsOptions.length > 0 && h("div", { style: { marginBottom: 10 } },
						h("label", { style: S.label }, "快速从 DSH 工作区填充工程路径（也可在下方手填子目录）"),
						h("select", {
							style: S.select, value: "",
							onChange: (e) => { if (e.target.value) setField("project", e.target.value); }
						},
							h("option", { value: "" }, "选择已打开的工作区…"),
							wsOptions.map((w) => h("option", { key: w.path, value: w.path }, w.label))
						)
					),

					h("div", { style: { marginBottom: 12 } },
						h("label", { style: S.label }, "Android 工程目录（project） *"),
						h("input", {
							style: S.input, value: form.project, onChange: (e) => setField("project", e.target.value),
							placeholder: "例如 D:\\projects\\MyApp 或 /home/me/MyApp"
						})
					),

					h("div", { style: S.grid2 },
						h("div", null,
							h("label", { style: S.label }, "构建变体（variant）"),
							h("select", {
								style: S.select,
								value: form.variant === "debug" || form.variant === "release" ? form.variant : "__custom",
								onChange: (e) => {
									const v = e.target.value;
									if (v === "__custom") {
										if (form.variant === "debug" || form.variant === "release") setField("variant", "");
									} else setField("variant", v);
								}
							},
								h("option", { value: "debug" }, "debug（调试包，默认）"),
								h("option", { value: "release" }, "release（正式包）"),
								h("option", { value: "__custom" }, "自定义变体…")
							),
							form.variant !== "debug" && form.variant !== "release" && h("input", {
								style: { ...S.input, marginTop: 6 }, value: form.variant,
								onChange: (e) => setField("variant", e.target.value),
								placeholder: "输入变体名，例如 stagingDebug"
							}),
							form.variant === "release" && h("div", { style: { fontSize: 11.5, color: C.muted, marginTop: 4 } },
								"提示：工程若未配置签名，release 会产出未签名的 app-release-unsigned.apk（不能直接装机），可复制参数给 AI 让它帮你配置签名。"
							)
						),
						h("div", null,
							h("label", { style: S.label }, "备用 Gradle 版本（可留空默认）"),
							h("input", {
								style: S.input, value: form.gradleVersion, onChange: (e) => setField("gradleVersion", e.target.value),
								placeholder: overview.defaultGradleVersion || "8.9"
							})
						),
						h("div", null,
							h("label", { style: S.label }, "compileSdk（留空自动检测）"),
							h("input", {
								type: "number", min: 1, max: 1000, style: S.input, value: form.compileSdk,
								onChange: (e) => setField("compileSdk", e.target.value), placeholder: "例如 34，或留空"
							})
						),
						h("div", null,
							h("label", { style: S.label }, "超时时间 timeoutMs（毫秒）"),
							h("input", {
								type: "number", min: 500, style: S.input, value: form.timeoutMs,
								onChange: (e) => setField("timeoutMs", e.target.value), placeholder: "1800000"
							})
						),
						h("div", { style: { gridColumn: "1 / -1" } },
							h("label", { style: S.label }, "APK 输出目录（apkOutputDir，可选，留空默认 <工程>/apk）"),
							h("input", {
								style: S.input, value: form.apkOutputDir, onChange: (e) => setField("apkOutputDir", e.target.value),
								placeholder: "留空自动放到工程目录下 apk/（重名文件绝不覆盖）"
							})
						)
					),

					h("label", { style: { display: "flex", alignItems: "center", gap: 8, margin: "14px 0", cursor: "pointer", fontSize: 13.5 } },
						h("input", { type: "checkbox", checked: form.clean, onChange: (e) => setField("clean", e.target.checked) }),
						"打包前先执行 clean（clean: true）"
					),

					h("div", { style: { ...S.row, marginBottom: 10 } },
						h("button", { type: "button", style: btnDisabled(running || busy, S.primary), disabled: running || busy, onClick: handleBuild }, running ? "有任务运行中…" : "直接开始打包"),
						h("button", { type: "button", style: S.btn, onClick: () => handleCopy("prompt") }, "复制参数给 AI"),
						h("button", { type: "button", style: S.btn, onClick: () => handleCopy("json") }, "仅复制参数 JSON")
					),

					manualCopy !== null && h("div", { style: { marginTop: 10 } },
						h("div", { style: { ...S.row, justifyContent: "space-between", marginBottom: 4 } },
							h("span", { style: { fontSize: 12, color: C.muted } }, "内容已为你全选，直接按 Ctrl+C 复制（或手动全选复制）："),
							h("button", { type: "button", style: S.chip, onClick: () => setManualCopy(null) }, "收起")
						),
						h("textarea", {
							ref: manualBoxRef, readOnly: true, rows: 5, value: manualCopy,
							style: { ...S.input, fontFamily: "ui-monospace, monospace", fontSize: 12 }
						})
					),

					h("div", { style: { marginTop: 12 } },
						h("label", { style: S.label }, "给 AI 的补充要求（可选，点「复制参数给 AI」时会一并带上）"),
						h("textarea", {
							rows: 2, style: { ...S.input, resize: "vertical" }, value: note,
							onChange: (e) => setNote(e.target.value),
							placeholder: "例如：帮我把 minSdk 改成 26，顺便检查一下签名配置，然后再打包 release"
						}),
						h("div", { style: { marginTop: 6 } },
							h("button", { type: "button", style: S.chip, onClick: () => setShowPreview((v) => !v) }, showPreview ? "收起提示词预览" : "预览将复制给 AI 的内容")
						),
						showPreview && h("pre", { style: S.pre }, promptText)
					)
				),

				// ---- Section 3: Job status & live logs ----
				h("div", { style: S.card },
					h("div", { style: { ...S.row, justifyContent: "space-between", marginBottom: 8 } },
						h("h3", { style: { ...S.cardTitle, margin: 0 } }, "任务状态与实时日志"),
						h("div", { style: S.row },
							h("span", { style: { ...S.badge, color: statusColor, borderColor: statusColor } }, statusText),
							job && job.status === "running" && h("button", { type: "button", style: S.danger, onClick: handleCancel }, "取消任务")
						)
					),
					job ? h("div", null,
						h("div", { style: { fontSize: 13, marginBottom: 4 } }, job.label),
						(job.error || (job.result && job.result.message)) && h("div", {
							style: { color: job.status === "done" ? "#16a34a" : "#dc2626", fontSize: 13, marginBottom: 6 }
						}, job.error || job.result.message),
						job.result && Array.isArray(job.result.apks) && job.result.apks.length > 0 && h("div", { style: { margin: "8px 0", padding: "8px 10px", background: C.subtle, borderRadius: 8 } },
							job.result.apks.map((a, idx) => {
								const p = a.copiedTo || a.path;
								return h("div", { key: idx, style: { ...S.row, justifyContent: "space-between", padding: "4px 0" } },
									h("span", { style: S.mono }, p + (a.bytes ? ` (${Math.round(a.bytes / 1024)} KB)` : "")),
									h("button", {
										type: "button", style: S.chip,
										onClick: async () => { try { await copyTextToClipboard(p); notify("ok", "已复制 APK 路径"); } catch (e) { notify("err", e.message); } }
									}, "复制路径")
								);
							})
						),
						h("pre", { ref: logBoxRef, style: S.pre }, (job.logs && job.logs.length ? job.logs.join("\n") : "（暂无新日志，任务结束后会输出结果摘要）"))
					) : h("div", { style: { color: C.muted, fontSize: 13 } }, "还没有任务。下载 Gradle 或直接打包后，这里会显示实时进度和产物路径。")
				)
			);
		}

		function apply(ctx) {
			const g = typeof globalThis !== "undefined" ? globalThis : window;
			if (g.__dshAndroidApkUiMounted) return;
			g.__dshAndroidApkUiMounted = true;

			const readWorkspaces = () => {
				try {
					const ws = typeof ctx.get === "function" ? ctx.get("workspaces") : ctx.workspaces;
					const items = ws?.list?.getSnapshot?.()?.items;
					if (!Array.isArray(items)) return [];
					const seen = new Set();
					const out = [];
					for (const item of items) {
						const p = item && typeof item.path === "string" ? item.path : "";
						if (!p || seen.has(p)) continue;
						seen.add(p);
						const title = item.title && item.title !== item.path ? `${item.title} — ` : "";
						out.push({ path: p, label: `${title}${p}` });
					}
					return out;
				} catch { return []; }
			};
			const backToChat = () => {
				const layout = typeof ctx.get === "function" ? ctx.get("layout") : ctx.layout;
				layout?.selectPanel?.(null);
			};

			const disposers = [];
			if (ctx.slots && typeof ctx.slots.inject === "function") {
				disposers.push(ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({
					name: "sidebar.panellist",
					id: PANEL_ID,
					order: 21,
					label: () => "APK 打包"
				}, PanelIcon)));
				disposers.push(ctx.slots.inject("main", () => ctx.slots.register({
					name: "main",
					key: PANEL_ID,
					inject: () => ({ listWorkspaces: readWorkspaces, onBackToChat: backToChat })
				}, AndroidPanel)));
			}

			const disposeAll = () => {
				g.__dshAndroidApkUiMounted = false;
				for (const d of disposers.splice(0)) {
					try { d?.(); } catch { /* best effort */ }
				}
			};
			if (typeof ctx.effect === "function") ctx.effect(() => disposeAll, "android-apk: panel ui");
			return disposeAll;
		}

		exports.apply = apply;
		exports.inject = ["slots"];
		exports.buildToolArgsFromForm = buildToolArgsFromForm;
		exports.buildAgentPrompt = buildAgentPrompt;
		exports.AndroidPanel = AndroidPanel;
		return module.exports;
	}
});
