# dsh-plugin-android-apk

DeepSeek Harness（DSH）组合包（bundle）插件：把一个 Android Gradle 工程目录构建成 APK，自动准备缺失的 JDK / Android SDK / Gradle 工具链，并接入 DSH 宿主自身的**沙箱文件策略**与**一次性审批升权**。

- 当前版本：`0.3.3`
- 声明兼容的 DSH 范围（`package.json` `engines.dsh`）：`>=0.2.1-rc.1 <0.5.0-0`
- 已实测宿主：DSH **`0.4.0-rc.2`**（桌面端内置 CLI + 公开 npm `dsh-tools@0.4.0-rc.2`）；并对照官方 `dsh-v0.4.1-alpha.1` 源码核对了 `tools` / `working-directory` / `sandbox` 接口一致性。

> 完整的安全审计、旧版（`0.2.4`）问题清单与本次修复对照见 [`SECURITY-REVIEW.md`](SECURITY-REVIEW.md)；逐版本变更见 [`CHANGELOG.zh-CN.md`](CHANGELOG.zh-CN.md) / [`CHANGELOG.md`](CHANGELOG.md)。

## 功能概览

- **工程识别与变体**：识别 `settings.gradle` / `settings.gradle.kts` / `build.gradle`；支持 `debug`、`release` 及 `stagingDebug` 等驼峰变体（运行 `assemble<Variant>`，`clean: true` 时先执行 `clean` 任务）。
- **工作目录跟随会话**：相对路径优先基于 DSH `working-directory` 服务返回的会话当前工作目录解析（会话移动过工作目录后也不会再用过期的 `session.header.cwd`），无该服务时回退到会话 `header.cwd`。
- **JDK 自动选择与下载**：
  - 根据 AGP / Gradle 版本推断最低 Java 版本（AGP 8+ / Gradle 8+ 需要 Java 17，其余不低于 11）。
  - 同时考虑 **Gradle 能否在所选 Java 上运行**（按官方 Gradle Java 兼容矩阵，覆盖至 Java 27）：优先复用系统 `JAVA_HOME` / `PATH` 或已下载 JDK 中兼容的版本；都不合适时才下载 Temurin JDK（按平台/架构取 `.zip` 或 `.tar.gz`，含 `ia32 → x86` 等映射与 macOS `Contents/Home` 布局）。
  - 若平台没有请求版本的官方构建（例如 `win32/arm64` 无 JDK 17），经 Adoptium API 确认后沿 LTS 阶梯回退（如 17 → 21），后续 Gradle 会自动选择能在该 JDK 上运行的发行版。
- **Android SDK 处理**：
  - 检查 `local.properties` 的 `sdk.dir`（支持相对工程目录的路径与 Java properties 转义）、`ANDROID_HOME`、`ANDROID_SDK_ROOT`、系统默认 SDK 目录等。
  - 优先使用**已包含目标 `compileSdk` 平台与 build-tools** 的现有 SDK；现有 SDK 只读使用，**不会被插件擅自安装/修改系统目录**。
  - 当现有 SDK 缺少所需平台时，改用插件自管理的 `<downloadDir>/android-sdk`（自动下载官方 commandline-tools、写许可哈希、安装匹配的 platform 与 build-tools），并在非 ASCII staging 的副本里写好 `sdk.dir`。
- **Gradle 启动方式（无 `.bat` / `sh` / `cmd.exe`）**：
  - 以「主要 Gradle 版本」（工具参数 `gradleVersion` / 配置 `gradleVersion`）为准：若工程 `gradle-wrapper.jar` 锁定的版本与该主要版本一致，则直接用 `java -classpath gradle-wrapper.jar org.gradle.wrapper.GradleWrapperMain` 启动（`gradle-wrapper.properties` 配了 `distributionSha256Sum` 时由 Wrapper 原生校验；ASCII staging 下也不丢弃 Wrapper）。
  - 无 Wrapper、Wrapper 版本与主要 Gradle 不一致，或 Wrapper 与 JDK 不兼容时，使用主要 Gradle 发行版（缺失时自动下载并校验官方 SHA-256；版本号严格校验，且自动抬升到当前 Java 所需的最低 Gradle），通过 `java -classpath lib/gradle-launcher-<v>.jar`（附带 `lib/agents/*.jar` 的 `-javaagent`）运行 `org.gradle.launcher.GradleMain`。
  - `sdkmanager` 同样通过 `java -classpath lib/sdkmanager-classpath.jar ... SdkManagerCli` 直接启动，不经过 Windows `cmd.exe`。
- **APK 产物收集与复制**：构建前后对比 APK 快照（路径 + 修改时间 + 大小），优先报告本次新建/变化的产物；任务全部 `UP-TO-DATE` 时报告已有匹配变体产物并标记 `reused: true`。复制到 `apkOutputDir` 时使用排他创建（`COPYFILE_EXCL`），**绝不覆盖已有 APK**（重名自动加 `-2`、`-3` 后缀）。
- **非 ASCII 路径处理**：工程或 SDK 路径含中文等非 ASCII 字符时，把工程复制到独立的 ASCII 临时目录（每次构建唯一目录，结束后自动清理）、按需缓存所选 platform/build-tools 的 ASCII SDK 子集，再把产物复制回 `apkOutputDir`。不会修改原工程的 `gradle.properties`。
- **分阶段百分比进度（`0.3.2` 新增）**：打包任务在页面显示进度条与阶段说明：初始化 → 检查工程 → 下载/准备 JDK → 下载/准备 Android SDK → 准备构建目录 → 下载/准备 Gradle → 实时解析 Gradle 输出 `> Task …` 计数推进 → 收集与复制 APK → 完成 100%。下载 JDK/SDK/Gradle 时显示已下载 MB 数，进度只增不减；下载 Gradle 任务同样有进度。
- **工程预检与「一键修复提示词」（`0.3.2` 新增）**：页面「预检工程」只读检查（不下载、不写盘、不起子进程）：是否为 Gradle 工程、AGP 版本、compileSdk 检测/回退、Wrapper 是否缺失或与所需 Java 不兼容、主要 Gradle 是否需要下载、`local.properties` 的 `sdk.dir` 是否失效、本机/插件管理的 Android SDK 是否缺目标平台、中文路径提示等。发现错误/警告时点「复制修复提示词」，即可把问题清单、修复建议、当前打包参数和 `build_android_apk` 调用要求复制给 AI 一键修复。
- **主要 Gradle 语义与 Android SDK 页面下载（`0.3.3` 新增）**：Gradle 版本从「备用/回退」改称并改行为「主要 Gradle 版本」，工程 Wrapper 仅在锁定同一版本时复用，否则使用主要 Gradle 发行版；预检会采用页面当前选择的主要 Gradle 与 compileSdk，已下载的版本不会再误报需要下载。页面新增「Android SDK 下载 / 删除」卡片，可直接下载/删除插件管理的 Android SDK（commandline-tools + platform-tools + platforms;android-N + build-tools）。

## 安装

推荐使用打包好的 tarball 安装（无需任何构建脚本授权）：

```bash
dsh plugin --profile <profile> add "<插件路径>/dsh-plugin-android-apk-0.3.3.tgz"
```

- `<profile>` 是你实际使用的 profile 名：桌面端通常是 `desktop`，Web 端通常是 `web`。查看已有 profile：
  - Windows：`dir %USERPROFILE%\.dsh\profiles`（或 `%DSH_HOME%\profiles`）
  - POSIX：`ls ~/.dsh/profiles`
- `dsh plugin` 会在 profile 目录执行 `pnpm add`，并把包名追加进 `package.json` 的 `dsh.profile.bundles`，**保留原有 bundle 列表**；桌面端 DSH 自带 pnpm，独立 CLI 需 PATH 上有 `pnpm`。
- 也可以传源码目录（如 `dsh plugin --profile desktop add "<本目录绝对路径>"`，此时依赖为 `link:`，修改源码后重启宿主生效）。**安装或升级后必须重启对应 DSH profile / 桌面端**，因为 bundle 集合在启动时确定。

### peerDependencies 与依赖隔离（重要）

`@deepseek-ai/cordis`、`@deepseek-ai/dsh-tools`、`@deepseek-ai/schemastery` 声明在 `peerDependencies`（并仅用于开发与测试的 `devDependencies`）中，由宿主提供运行时实例与解析拦截。**不要**把它们写进 `dependencies` 或在 profile 里手动 `pnpm add`——否则 profile 里多出的旧 `dsh-tools` 副本可能遮蔽宿主 `tools` 行，造成桌面端无法启动（见历史 issue #2）。npm/pnpm 安装 tarball 时**不会**安装 `devDependencies`。

版本门禁方面，DSH 在 `engines.dsh` 存在时**只按 `engines.dsh`** 判定（使用 `semver.satisfies(..., { includePrerelease: true })`，因此 `0.4.0-rc.2` 这类预发布版本号可以正常匹配）；没有 `engines.dsh` 时才回退检查 `@deepseek-ai/dsh*` 的 peer 范围。

## 沙箱、审批与安全模型（`0.3.0` 新增）

Android Gradle 工程会在 `settings.gradle`、`build.gradle`、`buildSrc`、自定义插件里执行**任意代码**。本插件不再绕过 DSH 权限体系，而是直接复用宿主服务（均通过 `ctx.get(...)` 可选探测，不强制写进 `inject`）：

- **沙箱策略来源**：调用宿主 `ctx.sandboxPolicy.resolve({ session, parent })` 获取当前会话的真实沙箱模式与 `workspaceRoot`（DSH 标准组合包默认是 `workspace-write` + `approval: ask`）。
- **受限模式通过 `ctx.sandbox.confine` 运行**：当有效模式为 `workspace-write` 时，Gradle 的 `java` argv 会先经 `ctx.sandbox.confine` 包装（Windows ACL restricted token、Linux bwrap/Landlock、macOS Seatbelt），文件写入被宿主沙箱约束在允许范围内。沙箱不可用时**失败关闭，绝不静默裸跑**。
- **`read-only` 拒绝构建**：构建必然要写文件。在 `read-only` 下会在任何下载或写盘之前直接拒绝，并返回升权提示。
- **一次性审批升权（与官方 bash 工具同语义）**：新增工具参数 `sandbox_permissions`（`"workspace-write"` 或 `"danger-full-access"`）和 `justification`（两者必须同时提供且理由非空）。请求比当前有效模式更宽的模式时，通过宿主 `ctx.approval.request` 发起**一次性审批**（记录审计事件）：
  - `allowed-once` → 仅本次调用按获批模式执行；
  - `rejected` / `unavailable` → 抛出策略错误（`isError: true`），绝不换路绕过；
  - `cancelled` → 若调用信号已中止则按 `AbortError` 取消处理；
  - 请求的权限不比当前模式更宽时按原模式执行（不会用参数把沙箱“降级”）。
- **工作区路径边界（防符号链接逃逸）**：在非 `danger-full-access` 模式下，`project`、`apkOutputDir` 以及模型显式传入的 `downloadDir` 都必须在解析真实路径后落在 `workspaceRoot` 内。`workspace-write` 下 `GRADLE_USER_HOME` 默认放在 `<workspace>/.android-build/gradle-user-home`，确保沙箱子进程能写依赖与 Wrapper 缓存。
- **中文（非 ASCII）工作区 + Windows `workspace-write` 的已知边界**：
  - 如果**工作区路径本身是纯 ASCII**（只是子工程名或 SDK 路径含中文）：ASCII staging 放在 `<workspace>/.android-build/staging` 内，可直接在 `workspace-write` 沙箱里运行，**无需升权**。
  - 如果**工作区根目录本身就含中文**（例如 `D:\中文工作区\示例工程\...`）：宿主沙箱（Windows ACL、Linux bwrap/Landlock、macOS Seatbelt）在 `workspace-write` 下只保证子进程能写「工作区目录 + 沙箱私有临时目录」，而工作区里的任何路径都非 ASCII，AAPT2 无法读取。此时插件会明确报错并提示：要么把工程移到 ASCII 工作区，要么**申请一次 `danger-full-access` 升权审批**（`sandbox_permissions: "danger-full-access"` + `justification`）。插件不会偷偷绕过沙箱去工作区外构建。
- **环境变量白名单**：传给 Gradle 子进程的环境只保留 `PATH`、系统目录、`TEMP/TMP`、`HOME`/`USERPROFILE`、代理（`HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY`）等必要变量；**不会继承** `DEEPSEEK_API_KEY`、其他 API Token、以及 `JAVA_TOOL_OPTIONS` / `_JAVA_OPTIONS` / `GRADLE_OPTS` 等 JVM 参数注入变量。管理员可通过配置项 `extraEnv` 显式追加变量（仅配置层可设，模型工具参数不可设）。
- **无沙箱服务的极简 profile**：若自定义 profile 没挂 `dsh-sandbox-policy`，插件默认拒绝无沙箱裸跑并给出说明；管理员可在 `cordis.patch.yml` 显式设 `allowUnconfined: true` 开启（仅限你完全信任的独立环境）。直接以脚本调用 `buildApk(args, exec, config)` 时不传 `ctx` 视为脚本调用方自担责任。

> **残留安全边界说明（请务必了解）**：DSH 的沙箱是**文件写效果**沙箱，官方明确不限制网络访问与进程可见性，也不限制读取文件。因此不可信构建脚本仍可能读取宿主上其他可读文件并发起网络请求。**只构建你信任的工程**；需要隔离网络与全盘读取时应在容器 / 虚拟机 / 独立用户账户中运行。

## 使用与参数

安装并重启后，直接告诉 Agent：“把 `xxx` 目录构建成 APK”，或调用工具：

```
build_android_apk(project="myapp", variant="debug", clean=false)
```

| 参数 | 类型 | 说明 | 默认 |
| --- | --- | --- | --- |
| `project` | string（必填） | Android 工程目录；相对路径按会话当前工作目录解析 | 无 |
| `variant` | string | 要 assemble 的变体（1–80 位字母数字，保留驼峰大小写，如 `stagingDebug`） | 配置 `defaultVariant` 或 `debug` |
| `clean` | boolean | 先执行 Gradle `clean` 任务 | `false` |
| `downloadDir` | string | 本次工具链下载目录（`workspace-write` 下须在工作区内） | 配置 `downloadRoot` 或持久缓存目录 |
| `apkOutputDir` | string | APK 复制输出目录（`workspace-write` 下须在工作区内） | `<workspace>/apk` |
| `gradleVersion` | string | 下载 Gradle 时使用的版本（严格数字点分，支持 `-rc-N`；禁止路径字符） | 配置值或 `8.9` |
| `compileSdk` | integer | 覆盖检测到的 `compileSdk`（1–1000） | 自动检测，未知时 `34` |
| `timeoutMs` | integer | 本次构建最长执行毫秒数（500–7200000），超时终止进程树 | 配置 `buildTimeoutMs`（默认 30 分钟） |
| `sandbox_permissions` | enum | 需要升权到的沙箱模式：`workspace-write` / `danger-full-access`，须与 `justification` 同传 | 不传（按当前会话策略） |
| `justification` | string | 升权理由（展示给用户审批并写入审计日志） | 不传 |

返回结构化对象（符合 `output.schema`，且保证可无损 JSON 序列化）：

- `ok`（boolean，模型需检查此字段）、`message`、`durationMs`、`sandboxMode`
- `apks[]`：`path`（构建完成后仍存在的 APK 路径）、`bytes`、`copiedTo`（复制成功时存在）、`buildPath`（非 staging 构建时的原始构建路径）、`staged`、`reused`
- `downloadsDir`、`jdk`、`sdk`、`gradle`、`logTail`（受 `logTailChars` 限制）

`output.render` 返回简洁文本摘要（APK 路径 + 关键日志尾部，失败时最多几千字），**不会**把上百 KB 的原始 JSON 塞进模型上下文。策略/审批拒绝、参数非法（`ToolArgsError`）和取消（`AbortError`）按宿主约定抛出异常（`isError: true` 或 `TOOL_ABORTED`）。

## Web GUI 页面：左侧导航栏「APK 打包」

在支持 Web 界面的 profile（例如桌面端或 `web` profile，DSH `0.4` 结构）安装并重启后，左侧导航栏（`插件`、`自动化任务` 所在那排，紧邻「更多」上方）会出现 **「APK 打包」** 入口（与“任务看板”同样使用 `sidebar.panellist` + `main` 插槽）。纯 `headless` / CLI profile 没有页面，但 `build_android_apk` 工具照常可用。

页面提供四块功能：

1. **Gradle 下载 / 删除**：显示工具链缓存目录与已下载 Gradle 列表，支持输入版本下载（后台任务、进度可见，下载后自动设为主要 Gradle 版本）或点按钮删除（浏览器二次确认；仅允许删除 `<downloadRoot>/gradle/gradle-<严格版本号>` 普通目录，拒绝路径穿越、符号链接和缺少 `lib/` 的异常目录）。列表里的「设为主要 Gradle」可切换打包使用的 Gradle 版本；若已缓存了非默认版本且尚未手动指定，页面会自动采用最新已缓存版本，预检不会误报需要下载默认版本。
2. **Android SDK 下载 / 删除（`0.3.3` 新增）**：可选择 API 级别（compileSdk，例如 34/35/36）在页面直接下载/安装插件管理的 Android SDK（自动准备 JDK、下载官方 commandline-tools、安装 `platform-tools`、`platforms;android-N` 与匹配的 `build-tools`，带进度条和实时日志）；显示插件管理 SDK 的路径、已安装 platforms、build-tools、commandline-tools/platform-tools 状态，并支持删除（浏览器二次确认；只删除 `<downloadRoot>/android-sdk`，不碰系统/用户自带 SDK，且打包或 SDK 下载任务运行中拒绝删除）。系统里已有包含目标 compileSdk 的 SDK 时打包仍优先只读使用系统 SDK。
3. **参数填写后直接打包**：填写工程绝对路径、变体、`clean`、`compileSdk`、主要 Gradle 版本、输出目录与超时时间后，先点 **「预检工程」** 只读检查（传参使用当前主要 Gradle 与 compileSdk），再点 **「直接开始打包」** 在宿主后台执行（页面切走任务也继续跑），下方展示进度条、实时日志、可取消任务、成功后直接复制 APK 路径。
   - **沙箱边界**：直接打包沿用宿主 `sandboxPolicy` 与 `ctx.sandbox.confine`，但因为是页面触发的无会话调用，工作区范围被收敛为**所选工程目录本身**（默认输出到 `<工程>/apk`），不会要求写整个进程 cwd。若宿主默认沙箱为 `read-only`，页面直接打包会按策略拒绝并提示改用「复制参数给 AI」让 AI 走一次性审批升权。
   - **并发保护**：页面同一时间只允许一个打包任务、一个 Android SDK 下载任务运行；下载、删除和构建仍复用跨进程文件锁。工程 Wrapper 与主要 Gradle 版本一致时用 Wrapper 启动，否则使用主要 Gradle 发行版。
4. **复制参数给 AI（改代码再构建）**：可额外填写一句补充要求（例如“把 minSdk 改成 26 后打包 release”），点击 **「复制参数给 AI」** 会生成带参数 JSON 块、补充说明与升权注意事项的提示词，或点 **「仅复制参数 JSON」** 只复制工具参数。若浏览器拦截自动复制权限，页面会自动弹出**已全选文本的兜底框**，按 `Ctrl+C` 即可复制；右上角 **「去会话窗口粘贴给 AI →」** 可切回对话窗口。

**接口安全**：页面的后端接口挂在宿主 `ctx.webServer` 下且使用默认 `auth: 'required'`（未登录请求会被宿主返回 401），并额外校验同源 `Origin` / `Sec-Fetch-Site`、请求体大小上限（64 KB）。

## 插件配置（`cordis.patch.yml` 或 profile 覆盖层）

bundle 自带 `cordis.patch.yml` 插入行 `id: android-apk-builder`，默认只写少量配置，其余由 `Config` schema 填充。注意：**patch 对同一行按 id 整体替换 `config`，不做深合并**；用户覆盖层写自定义字段时，建议把仍需保留的键一并写全（未写的键仍由 schema 默认值补齐）。

```yaml
- insert:
    - id: android-apk-builder
      name: dsh-plugin-android-apk
      config:
        defaultVariant: debug
        jdkMajor: 17
        gradleVersion: "8.9"
        # 可选配置与默认值：
        # downloadRoot: "D:/android-toolchain"     # 默认 <DSH_HOME>/cache/android-apk-toolchain
        # apkOutputDir: ""                        # 默认 <workspace>/apk
        # compileSdk: 0                           # 0 = 自动检测
        # buildTimeoutMs: 1800000                 # 30 分钟总构建超时
        # logTailChars: 40000                     # 结构化 logTail 上限
        # gradleUserHome: ""                      # 自定义 GRADLE_USER_HOME
        # commandlineToolsRevision: "11076708"    # 固定下载的 Android cmdline-tools 版本号
        # acceptLicenses: true                    # 自动写入 SDK 许可哈希（设 false 则须手动先接受）
        # extraEnv: { "CUSTOM_FLAG": "1" }        # 仅配置层可注入的非敏感环境变量
        # allowUnverifiedDownloads: false         # 危险开关：允许无摘要下载可执行文件（切勿开启）
        # allowUnconfined: false                  # 危险开关：profile 无沙箱服务时仍允许裸跑
```

### 工具链默认缓存目录变更（0.2.4 → 0.3.0）

- `0.2.4` 默认放在插件包目录内的 `<plugin>/toolchain`，升级插件时 pnpm 重建包目录会把几百 MB 工具链一起删掉，且包目录可能是只读的。
- `0.3.0` 默认放在 **`<DSH_HOME>/cache/android-apk-toolchain`**（`DSH_HOME` 未设置时为 `~/.dsh`），跨插件版本、跨会话共享，升级插件不再重下工具链。若你之前在 `<旧插件目录>/toolchain` 有缓存，可以手动把里面的 `jdk` / `gradle` / `android-sdk` 子目录拷到新缓存目录复用（或用 `downloadRoot` 指到旧路径）。

## 下载源、镜像与完整性校验

| 组件 | 默认源 | 回退镜像 | 校验依据（只信官方源） |
| --- | --- | --- | --- |
| JDK (Temurin) | `api.adoptium.net`（解析 GitHub release 资产与官方 SHA-256） | 清华 Adoptium 镜像（仅取与官方 API 完全同名文件） | Adoptium assets API 的 `checksum`（SHA-256）+ 文件大小 |
| Gradle | `services.gradle.org` | 腾讯 `mirrors.cloud.tencent.com/gradle`、阿里镜像 | **统一去 `https://services.gradle.org/distributions/<归档>.sha256` 取官方 SHA-256**，绝不取镜像自己的 sha256 文件 |
| Android cmdline-tools | `dl.google.com` | 腾讯 `mirrors.cloud.tencent.com/AndroidSDK` | 官方 `repository2-*.xml` 中该文件名的 `<checksum>`（优先 SHA-256；官方目前对该归档只发布 SHA-1 时用其官方 SHA-1）+ `<size>` 精确字节数 |

安全策略（默认开启，无需配置）：

1. **无摘要即拒绝下载**（在网络请求发出之前就拒绝）：任何候选源拿不到可信官方摘要就直接跳过、不下载。只有显式把配置 `allowUnverifiedDownloads` 改为 `true` 才允许回退到不校验（会在日志中打 `WARNING`）。
2. **HTTPS 防降级**：禁止非 HTTPS URL 和 `https://` → `http://` 重定向降级，限制重定向次数，拒绝内嵌用户名密码的 URL。
3. **超时与大小上限**：下载有总超时（默认 15 分钟）和无数据空闲超时（默认 60 秒），有最大字节上限和官方精确字节数校验；传输用 Node 原生 `pipeline` 写入唯一 `.part` 文件，校验全部通过后才原子改名成正式文件。
4. **响应内容真实性检查**：即使开启 `allowUnverifiedDownloads`，也会检查文件头必须是 ZIP（`PK`）或 gzip（`1F 8B`）魔数，拦截镜像返回 200 状态码的 HTML 错误页/登录页。
5. **镜像网络提示**：如果宿主机网络访问 GitHub Release 有证书拦截/代理问题，清华镜像同名归档会作为带官方 SHA-256 校验的有效回退。Node 24 环境也可通过 `NODE_USE_ENV_PROXY=1` 让内置 `fetch` 使用系统代理环境变量。

## 压缩包安全（防供应链攻击落到磁盘）

下载归档在解压**之前**先做纯 Node 预校验，再解压到独立私有临时目录，解压后做真实路径检查，最后把内部目录原子移动到目标位置（不直接覆盖共享目录）：

- 拒绝路径穿越（`..`）、绝对路径、盘符路径（`C:`）、反斜杠绕过、NUL/控制字符、NTFS 备用数据流冒号（`:`）、Windows 保留设备名（`CON` 等）和尾随点/空格；
- 拒绝 ZIP 内符号链接条目、加密条目、未知压缩方法、重复路径（Windows 下不区分大小写判重）；
- 限制总条目数和最大解压总字节数（默认 6 GiB）、异常压缩比（防 zip bomb）；
- `.tar.gz` 额外解析 ustar/PAX 头，校验符号链接与硬链接目标不会逃出解压根；
- 解压后遍历全部文件/目录，验证 `realpath` 均落在目标临时根目录内，拒绝指向外部的符号链接；合并到目标目录时不覆盖任何已有文件。

## 跨进程并发与原子性

- JDK / Android SDK / 每个 Gradle 版本的准备过程分别持有跨进程文件锁（`withFileLock`）：锁内容带 `pid:UUID` 持有者令牌、定期刷新 mtime 心跳；只有**持有者 PID 确认已死亡**（或锁元数据完全不可读且已过期）时才通过“原子 rename 到墓碑文件”回收，绝不按时间抢占仍存活进程的锁，释放时只删自己令牌的锁。
- 下载、解压、最终目录落位全部先写临时位置再 rename/move；下载失败自动清理半截归档和 `.extract-*` 临时目录，旧版残留的不可用目录会先挪到一边再替换，失败可回滚。
- `build_android_apk` 声明 `isConcurrencySafe: () => false`，模型不会把两次构建放进同一个并行工具组；跨进程并发构建同一中文路径工程时使用各自独立的 staged 工程目录，不会互删文件，结束后自动清理。

## 开发与测试

源码纯 ESM JavaScript（无构建步骤），运行时只依赖 Node 内置模块和上述三个宿主 peer 包。

```bash
# 安装纯开发依赖（不会污染用户安装 tarball 时的运行时依赖）
npm install
npm test
```

- 测试使用 Node 内置 `node:test`（归档安全、下载校验与镜像跳过、锁并发/防误抢、超时/中止、沙箱策略/审批升权、非 ASCII staging 与产物收集），**无需本机预装 JDK 或 Android SDK**（Gradle 子进程用注入的执行器模拟）。
- 宿主契约测试会在本地 `node_modules` 或环境变量 `DSH_PLUGIN_TEST_MODULES`（指向含 `@deepseek-ai/*` 的 `node_modules` 目录）中寻找真实的 `@deepseek-ai/dsh-tools`、`schemastery`、`cordis`，验证 `defineTool` 参数校验、配置 schema、无损 JSON 快照与 `output.schema`；找不到时明确 skip 而不是误报失败。
- 打包检查：`npm run pack:dry`。`package.json` 的 `files` 白名单只发布 `lib/`、`cordis.patch.yml`、`README.md`（外加 npm 自动附带的 `package.json`、`LICENSE`），测试和审计文档不会混进 tarball。

## 目录结构

```
├── package.json          # dsh.bundle.patch 声明、engines.dsh、peerDependencies + devDependencies
├── cordis.patch.yml      # 插入 android-apk-builder 行
├── lib/
│   ├── index.js          # Cordis 入口、Config schema、defineTool 定义、参数/输出渲染
│   ├── build.js          # 沙箱与审批、JDK/SDK/Gradle 准备、纯 java 启动、staging、产物收集
│   ├── download.js       # HTTPS 下载、官方校验和解析、超时/大小/魔数检查、镜像回退
│   ├── archive.js        # ZIP / tar.gz 预校验、隔离解压、realpath 检查、安全合并
│   ├── lock.js           # 跨进程文件锁（令牌所有权、心跳、死 PID 原子回收）
│   ├── ui-server.js      # 本地 Web GUI API（overview / probe / gradle 下载删除 / build 任务 / 进度 / 日志）
│   └── client.js         # 「APK 打包」页面 bundle（预检 + 修复提示词、进度条、参数复制、实时日志）
├── test/                 # node:test 回归测试与契约测试
├── CHANGELOG.md / CHANGELOG.zh-CN.md
├── RELEASES.txt          # 当前打包 tarball 的 SHA-256 台账
├── SECURITY-REVIEW.md    # 本次安全与兼容性审查报告
└── dsh-plugin-android-apk-0.3.3.tgz
```

## 常见问题（FAQ）

- **装完 DSH 起不来 / `1 required plugin did not activate` / `tools failed to import`**：本插件自 `0.2.1` 起用 `peerDependencies`，`0.3.0` 额外用真实桌面端 `dsh plugin add` 和 `web` profile 启动验证过。如果你 profile 里曾手动安装过 `@deepseek-ai/dsh-tools` 副本，先删掉 `<profile>/node_modules/@deepseek-ai/dsh-tools` 并重启。
- **工具不存在**：确认装的是当前会话使用的 profile（桌面端常见 `desktop`，Web 常见 `web`），并且**重启了该 profile / 桌面端**。
- **工具报 `userRender is not a function` 或 `INVALID_TOOL_OUTPUT`**：说明加载的是 `0.2.0` 或更早版本；升级到本版本（`output.render` 和 `output.schema` 已按 `dsh-tools@0.4.0-rc.2` 验证，可选字段不会返回 `undefined`）。
- **提示 `read-only` 拒绝或工程在 `workspaceRoot` 之外**：这是宿主沙箱策略在起作用（不再静默绕过）。确认确实需要后，Agent 应只**一次**携带 `sandbox_permissions` 和 `justification` 重新请求升权，由你在审批弹窗决定是否允许；用户拒绝后不要反复重试。
- **老工程需要 JDK 8**：插件最低按 Java 11 规划（AGP 7+/现代 Gradle 不再支持 JDK 8 运行）。纯老工程请自行配好 `JAVA_HOME` 并在沙箱允许的环境中构建。
- **Gradle 依赖下载慢**：`GRADLE_USER_HOME` 在 `workspace-write` 下默认位于 `<workspace>/.android-build/gradle-user-home`，可复用后续构建缓存；网络受限时可确保 `HTTP_PROXY` / `HTTPS_PROXY` 环境变量已在启动 DSH 前设置（会被白名单传给 Gradle）。

