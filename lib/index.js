// dsh-plugin-android-apk — Cordis plugin entry.
//
// Registers `build_android_apk`: builds an Android Gradle project into APK(s)
// using host-aware working-directory resolution, DSH sandbox confinement and
// approval-based escalation, and fail-closed verified toolchain downloads.
import z from "@deepseek-ai/schemastery";
import { defineTool, ToolArgsError } from "@deepseek-ai/dsh-tools";
import { buildApk } from "./build.js";
import { assertGradleVersion } from "./download.js";
import { applyUiServer } from "./ui-server.js";
export { assertGradleVersion };

export const name = "android-apk-builder";
export const inject = ["tools"];

/** Runtime configuration schema (editable in the profile's cordis layer). */
export const Config = z.object({
	/** Default Gradle variant when the tool call does not pass one. */
	defaultVariant: z.string().default("debug"),
	/** Persistent toolchain cache directory; defaults to <DSH_HOME>/cache/android-apk-toolchain. */
	downloadRoot: z.string().default(""),
	/** Folder for copied APKs; defaults to <workspace>/apk. */
	apkOutputDir: z.string().default(""),
	/** Preferred JDK feature version to download when no suitable JDK exists. */
	jdkMajor: z.number().default(17),
	/** Primary Gradle version to use (wrapper only reused when it pins the same version; validated format). */
	gradleVersion: z.string().default("8.9"),
	/** compileSdk override; 0 = auto-detect (fallback 34). */
	compileSdk: z.number().default(0),
	/** Overall Gradle build budget in ms (default 30 min). */
	buildTimeoutMs: z.number().default(1_800_000),
	/** Maximum characters returned in the structured logTail field. */
	logTailChars: z.number().default(40_000),
	/** DANGEROUS opt-in: allow downloading executables without a trusted checksum. */
	allowUnverifiedDownloads: z.boolean().default(false),
	/** DANGEROUS opt-in: run unconfined when sandboxPolicy is absent in a custom profile. */
	allowUnconfined: z.boolean().default(false),
	/** Automatically write SDK license acceptance hashes into plugin-managed SDKs. */
	acceptLicenses: z.boolean().default(true),
	/** Android commandline-tools build revision to download (digits only). */
	commandlineToolsRevision: z.string().default("11076708"),
	/** Optional custom GRADLE_USER_HOME (must stay inside workspace under workspace-write). */
	gradleUserHome: z.string().default(""),
	/** Extra non-secret environment variables passed to Gradle (operator config only). */
	extraEnv: z.dict(z.string()).default({})
});

const outputSchema = {
	type: "object",
	additionalProperties: false,
	properties: {
		ok: { type: "boolean", required: true },
		message: { type: "string" },
		apks: {
			type: "array",
			items: {
				type: "object",
				additionalProperties: false,
				properties: {
					path: { type: "string", required: true },
					bytes: { type: "integer" },
					copiedTo: { type: "string" },
					buildPath: { type: "string" },
					staged: { type: "boolean" },
					reused: { type: "boolean" }
				}
			}
		},
		downloadsDir: { type: "string" },
		jdk: { type: "string" },
		sdk: { type: "string" },
		gradle: { type: "string" },
		logTail: { type: "string" },
		durationMs: { type: "integer" },
		sandboxMode: { type: "string" }
	}
};

const ESCALATION_TARGETS = ["workspace-write", "danger-full-access"];

/** Cross-field semantic checks not expressible in ParameterSchemaSpec. */
export function validateToolArgs(args) {
	const violations = [];
	if (typeof args.project !== "string" || args.project.trim() === "" || args.project.length > 4096) {
		violations.push('"project" must be a non-empty path string of at most 4096 characters');
	}
	for (const key of ["downloadDir", "apkOutputDir"]) {
		if (args[key] !== undefined && (typeof args[key] !== "string" || args[key].trim() === "")) {
			violations.push(`"${key}" must be a non-empty string when provided`);
		}
	}
	if (args.variant !== undefined && !/^[a-zA-Z0-9]{1,80}$/.test(String(args.variant))) {
		violations.push('"variant" must be 1-80 alphanumeric characters');
	}
	if (args.gradleVersion !== undefined) {
		try { assertGradleVersion(args.gradleVersion); } catch { violations.push(`invalid "gradleVersion": ${args.gradleVersion}`); }
	}
	if (args.compileSdk !== undefined && (!Number.isInteger(args.compileSdk) || args.compileSdk < 1 || args.compileSdk > 1000)) {
		violations.push('"compileSdk" must be an integer between 1 and 1000');
	}
	if (args.timeoutMs !== undefined && (!Number.isInteger(args.timeoutMs) || args.timeoutMs < 500 || args.timeoutMs > 7_200_000)) {
		violations.push('"timeoutMs" must be an integer between 500 and 7200000 ms');
	}
	const hasPerm = args.sandbox_permissions !== undefined && args.sandbox_permissions !== null;
	const hasJust = args.justification !== undefined && args.justification !== null;
	if (hasPerm !== hasJust) {
		violations.push('"sandbox_permissions" and "justification" must be supplied together');
	} else if (hasJust && String(args.justification).trim() === "") {
		violations.push('"justification" must not be blank when sandbox_permissions is set');
	}
	if (violations.length > 0) throw new ToolArgsError(violations);
}

/** Pure, bounded model-facing rendering (never dumps hundreds of KB of raw JSON). */
export function renderToolResult(value) {
	const lines = [
		value.ok ? "build_android_apk: OK" : "build_android_apk: FAILED",
		`message: ${String(value.message ?? "").slice(0, 4000)}`
	];
	if (Array.isArray(value.apks) && value.apks.length > 0) {
		lines.push("APKs:");
		for (const apk of value.apks.slice(0, 50)) {
			lines.push(`- ${apk.path}${apk.bytes !== undefined ? ` (${apk.bytes} bytes)` : ""}${apk.reused ? " [up-to-date/reused]" : ""}${apk.staged ? " [ASCII-staged]" : ""}`);
		}
	}
	lines.push(`durationMs: ${value.durationMs ?? 0} | sandbox: ${value.sandboxMode ?? "unknown"}`);
	if (!value.ok && value.logTail) {
		const tail = String(value.logTail).slice(-6000).trim();
		if (tail && !String(value.message).includes(tail)) {
			lines.push("Recent plugin log:", tail);
		}
	}
	return [{ type: "text", text: lines.join("\n") }];
}

/** Pure pending card showing all non-default arguments that affect execution. */
export function presentToolCall(args) {
	const variant = String(args.variant || "debug");
	const cap = variant[0].toUpperCase() + variant.slice(1);
	const parts = [`assemble${cap}${args.clean === true ? " (clean)" : ""}`];
	if (args.downloadDir) parts.push(`downloadDir=${args.downloadDir}`);
	if (args.apkOutputDir) parts.push(`apkOutputDir=${args.apkOutputDir}`);
	if (args.gradleVersion) parts.push(`gradle=${args.gradleVersion}`);
	if (args.compileSdk) parts.push(`compileSdk=${args.compileSdk}`);
	if (args.sandbox_permissions) parts.push(`sandbox_permissions=${args.sandbox_permissions}`);
	return {
		card: "generic",
		title: `build_android_apk ${args.project}${args.variant ? ` (${args.variant})` : ""}`,
		kind: "execute",
		rawInput: parts.join(", "),
		locations: [{ path: args.project }]
	};
}

export function apply(ctx, config = {}) {
	const cfg = Config(config ?? {});
	ctx.tools.register(createToolDefinition(ctx, cfg));
	// Optional Web GUI panel ("APK 打包"): routes mount only when host webServer
	// exists (web/desktop profiles); headless/CLI profiles simply skip the UI.
	try {
		applyUiServer(ctx, cfg);
	} catch (error) {
		console.error("[dsh-plugin-android-apk] GUI panel route mount skipped:", error?.message ?? error);
	}
}

/** Construct the `build_android_apk` tool definition (also used by tests with injected runtime). */
export function createToolDefinition(ctx, config = {}, runtime = {}) {
	return defineTool({
		name: "build_android_apk",
			description: [
				"Build a local Android Gradle project folder into an APK (debug by default) on the local host.",
				"Checks `ok` in the result (and APK paths in `apks[].path`): Gradle exits with non-zero or other domain build failures return `ok:false` with a concise `message`;",
				"caller cancellation and policy/approval denials reject as tool errors.",
				"Uses the session's current working directory (DSH working-directory service), ensures a compatible JDK (AGP/Gradle aware), Android SDK platform (system SDKs used read-only) and Gradle wrapper/distribution.",
				"Gradle runs via java (GradleWrapperMain / GradleMain) under the session's DSH sandbox policy through ctx.sandbox.confine.",
				"When sandbox mode is `read-only` or writes fall outside workspace under `workspace-write`, the call fails closed with an escalation hint;",
				"retry ONCE with `sandbox_permissions` (wider mode) and `justification` to request one-time user approval — never work around a rejection.",
				"Toolchain downloads go to a persistent cache (<DSH_HOME>/cache/android-apk-toolchain by default, config `downloadRoot` / `downloadDir` override) and require official checksums by default.",
				"Non-ASCII project or SDK paths are compiled in a temporary ASCII staging copy that is cleaned up afterwards (APKs are copied back to `apkOutputDir`, default `<workspace>/apk`).",
				"Project Gradle scripts execute arbitrary code — only build projects you trust."
			].join(" "),
			parameters: {
				project: {
					type: "string",
					required: true,
					description: "Path to the Android Gradle project folder (must contain settings.gradle / settings.gradle.kts / build.gradle). Relative paths resolve against the session's current working directory. Under workspace-write sandbox it must stay inside the workspace."
				},
				variant: {
					type: "string",
					description: "Gradle variant to assemble, e.g. \"debug\" or \"release\" (camelCase like stagingDebug preserved). Default: config defaultVariant or \"debug\"."
				},
				clean: {
					type: "boolean",
					description: "Run the Gradle `clean` task before assemble (full rebuild). Default: false."
				},
				downloadDir: {
					type: "string",
					description: "Folder for downloaded toolchain pieces. Default: config downloadRoot or <DSH_HOME>/cache/android-apk-toolchain. Relative paths resolve against session workspace; must stay inside workspace under workspace-write."
				},
				apkOutputDir: {
					type: "string",
					description: "Folder to copy built APKs into (existing files are never overwritten). Default: <workspace>/apk. Must stay inside workspace under workspace-write."
				},
				gradleVersion: {
					type: "string",
					description: "Primary Gradle distribution version to use (e.g. \"8.9\"). A project wrapper is only reused when it pins the same version; otherwise this Gradle version is downloaded/used. Default: config gradleVersion or \"8.9\"."
				},
				compileSdk: {
					type: "integer",
					description: "Override compileSdk used to select Android SDK platform/build-tools. Default: auto-detect, fallback 34."
				},
				timeoutMs: {
					type: "integer",
					description: "Maximum milliseconds for the build execution (default: config buildTimeoutMs, 30 minutes; range 500..7200000). On timeout Gradle and its child tree are terminated."
				},
				sandbox_permissions: {
					type: "string",
					enum: ESCALATION_TARGETS,
					description: "Wider DSH sandbox mode for this build (requires justification and user approval when widening beyond current session mode). Use once after a sandbox denial."
				},
				justification: {
					type: "string",
					description: "Required with sandbox_permissions: one concise sentence for the user explaining why this build needs wider sandbox access."
				}
			},
			output: {
				schema: outputSchema,
				render: (_args, value) => renderToolResult(value)
			},
		isConcurrencySafe: () => false,
		execute: (args, exec) => {
			validateToolArgs(args);
			return buildApk(args, exec, config, { ...runtime, ctx });
		},
		presentCall: presentToolCall
	});
}
