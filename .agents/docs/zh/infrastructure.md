# 仓库基建

[English](../infrastructure.md) | [简体中文](./infrastructure.md)

本记录负责独立仓库依赖自动化、协作、安全、CI 报告及外部工作流集成。源码建立行为事实；本地结果不证明远程启用或平台验收。

本记录的提交引用指向脱敏后的历史。CI 与审计结果仍属于原有执行；重写提交不会重新运行检查，也不会转移原有 CI 状态。

## 依赖与安全

安全 catalog 在既有 override 范围内选择 `ws` 8.23.4 与 `js-yaml` 4.3.3。这两个 MIT 补丁版本替换 Vercel sandbox 依赖路径中受影响的 `ws` 8.23.1，以及 commitlint／cosmiconfig 与部署工具中的 `js-yaml` 4.3.2。它们不增加安装钩子或运行时依赖，并保持仓库的 Node 下限。参见 [ws 发布说明](https://github.com/websockets/ws/releases/tag/8.23.4)与 [js-yaml 公告](https://github.com/advisories/GHSA-2xrw-5p2q-h55j)。未新增 audit、trust、release-age、peer 或脚本例外；其他返回的 low／moderate 告警和继承的排除项仍是独立限制。父依赖能直接选择安全版本后，重新审查这些覆盖。

[Astro 测试基线与兼容性下限策略](./technology-stack.md#astro-测试基线与兼容性下限)负责基线升级与冻结的最低版本 fixture。Checker 分组匹配依赖名，使 npm 别名继续遵循预期的自动化策略。

[Renovate](../../../.github/renovate.json)提出需审查的 catalog／lockfile 更新，不 automerge。排除 peer／engine 契约和独立 fixtures。Checker 家族、package-manager 变化及 major 更新需 dashboard approval；VitePress 的覆盖版本限定在 Vite 6，以满足 Vue 插件的 peer 范围。不引入第二套更新 bot 或旧 postinstall 自举。

提交校验使用 `@commitlint/cli` 与 `@commitlint/config-conventional` 21.2.3 提供共享解析器、规则引擎、配置和诊断，使用 Husky 9.1.7 安装与执行钩子。仓库特有的排版规则保留在 [commitlint 配置](../../../commitlint.config.mjs)中。这些私有门禁包与根钩子安装开发依赖归属 [catalogs](../../../pnpm-workspace.yaml)，不进入两个产品产物。2026-10-04 的[准入审查](./dependency-admission.md)发现 registry metadata、带标签源码与分发包中的 MIT 许可证一致，所选版本均未废弃，维护者与受维护的发布来源可识别，Node 下限兼容仓库要求（commitlint 为 `>=22.12.0`，Husky 为 `>=18`）。npm 在 9 月 27 日至 10 月 3 日的下载量为两个 commitlint 包各约 1290 万、Husky 约 4410 万，近期七天窗口总量呈上升趋势。来源为 [CLI registry](https://registry.npmjs.org/@commitlint/cli)、[conventional-config registry](https://registry.npmjs.org/@commitlint/config-conventional)、[Husky registry](https://registry.npmjs.org/husky)及其 npm 下载 API。未新增依赖准入、release-age、trust 或 audit 例外。

私有 [pnpm ESLint 适配器](../../../packages/gates/src/eslint/plugins/pnpm-plugin/index.ts)识别限定父包／版本的 overrides 中的 catalog 引用。上游 eslint-plugin-pnpm 1.9.1 错误地将整个 selector 当作包名；适配器只消除这类 unused-item 误报，保留真正未使用的条目报告。根 duplicate-catalog 规则在既有 Vite 允许项之外增加 `path-to-regexp`，因为部署依赖图需要 major 6 和 8 两套 API。这是具名 lint 允许项，不是 audit、trust 或依赖准入例外。ESLint 归属边界的回归测试使用真实临时 workspaces，包含 scoped、限定版本的 selector，并同时展示上游失败及适配后的结果。

[依赖审查](../../../.github/workflows/dependency-review.yml)以 high 为门禁，覆盖 runtime／development／unknown scope。允许列表在[配置](../../../.github/dependency-review-config.yml)中维护，与 [bundled-license 策略](../../../packages/gates/src/license-policy.ts)配套；[仓库门禁](./gates.md)在 pre-commit 与 CI 中拒绝配置漂移，不改写任何一侧。Action 不穷尽拒绝未知 license metadata；构建插件另行拒绝缺失／冲突／禁止的 bundle 证据。未打包依赖仍需准入审查。

[安全 CI](../../../.github/workflows/security.yml)沿用 docs-islands 的 workflow 组织方式，在 PR／main／每周／手动事件集成依赖审计、许可证报告、目录级 SBOM 和可达历史 secret scan。Bash／jq 步骤直接解析 pnpm advisory JSON，进程／registry／schema 异常时失败；high／critical 按既有排除之后返回的 advisory 明细判断。报告作为 workflow artifacts 保留，Security Summary 拒绝失败／取消／skipped 状态。Gitleaks CLI 8.30.1 保留官方 Linux archive 校验值与脱敏报告。不增加自动 issue／PR 消息或 audit／trust 排除。

首次采用 `security-patches` catalog 时，保留了 undici 和 minimatch 10 brace-expansion 的覆盖范围。fast-uri 覆盖限定于 Ajv 8，moment 覆盖限定于 rollup-plugin-license。2026-09-30 的本地全类别审计在当时生效的 18 项 GHSA 排除下未返回告警。[Workspace 配置](../../../pnpm-workspace.yaml)

Workspace 为请求 glob 13 的 `@vercel/nft` 固定 `glob` 14.0.6，并通过 `security-patches` 将 `minimatch` 10 与 11 请求覆盖到 `11.0.11`，同时保留面向 minimatch 11 的 `brace-expansion` 5.0.12 覆盖（`@ts-morph/common` 保留不受影响的 `minimatch` 3.1.5）。随着锁文件中不再存在受影响的 minimatch 10 或 11 版本，已移除 `GHSA-g3hv-75wg-m249` 审计排除项；`11.0.11` 同时修复 `GHSA-c859-jr93-m5j4` 与 `GHSA-3924-r96c-gp9w`。当受影响的消费者（`eslint`、`@eslint/config-array`、`@typescript-eslint/typescript-estree`、`@vercel/python-analysis`、`glob`）无需覆盖即可解析到已修复版本时，移除对应的覆盖。[Glob 公告](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4) · [Minimatch globparts 公告](https://github.com/advisories/GHSA-g3hv-75wg-m249) · [Minimatch escape 公告](https://github.com/advisories/GHSA-c859-jr93-m5j4) · [Minimatch 缓存键公告](https://github.com/advisories/GHSA-3924-r96c-gp9w)

[工作区审计策略](../../../pnpm-workspace.yaml)排除了九条 Astro 公告和七条 Svelte 公告。在当前依赖图中，七条 Astro 公告只影响 7.0.0 兼容性夹具。[动态标签](https://github.com/advisories/GHSA-mh32-jxcr-mh9f)和[图片端点](https://github.com/advisories/GHSA-r3h5-4585-7x3w)两条公告也影响 Checker 测试和私有示例使用的 Astro 7.3.3。七条 Svelte 公告均命中 4.0.0 兼容性夹具。版本或用途变化时，依赖维护者应逐条复审排除项，并在受影响版本全部移除后删除对应条目。即使审计通过，`metadata.vulnerabilities` 仍会统计已排除的告警。

2026-10-01，registry 审计针对 Astro 宿主依赖返回了六项 devalue advisory。`astro@^7.0.0>devalue` override 从该 catalog 选择 [5.9.3 安全补丁](https://github.com/sveltejs/devalue/releases/tag/v5.9.3)，满足两个已安装 Astro 版本声明的 `^5.8.1` 范围。Astro 7.0.0、7.3.2 和独立兼容性夹具工作区保留各自版本与边界。所选补丁使用 MIT 许可证，未被 deprecated，发布于 2026-09-18。冻结安装和本地全类别审计通过，在相同 18 个排除项下返回零项 advisory；未增加策略例外。

2026-10-03，对 main `eb6ae0715203650b9c393eb284e5aa0cfdbe0de7` 的本地与远程审计在未变更的排除项下返回两项新的 high advisory：经 Astro 引入的 [http-cache-semantics](https://github.com/advisories/GHSA-ch52-4w7c-c8xp)和经清理／部署开发工具引入的 [braces](https://github.com/advisories/GHSA-vfj7-8cjw-p6xm)。当时 registry 的最新版本分别为 4.2.0 和 3.0.3，两项 advisory 均未列出已修复发布版。两个实际 bundle inventory 中均未出现这些包。但全 workspace 的 Security 门禁仍失败；这项观察不授权新增排除或越过失败门禁发布。

docs 隐私审查从远程 main `8f8892f6a491adc2933bee1e438d19d166ad064b` 开始，该基线在此前 18 项之外已经排除这两项 advisory。它的 Security workflow 和采用相同政策的本地审计通过。仅移除这两项排除的独立 manifest／lockfile 控制审计再次返回两项 high advisory；截至 2026-10-03，上游公告仍未列出修复版本。继承的排除是现有门禁的限制，不证明有漏洞的依赖已得到修复。隐私守卫独立于安全排除项和依赖版本；通过该守卫不授权 npm 发布或手动部署。

2026-10-06 的审计返回了一项高危 [sharp advisory](https://github.com/advisories/GHSA-wq5f-xc86-pv6w) 和一项严重 [shell-quote advisory](https://github.com/advisories/GHSA-pqg4-j6r4-53mv)。Workspace 现在在 dev catalog 固定 shell-quote 1.11.0，并从 `security-patches` 将 sharp 0.35.5 限定用于 Astro 7 宿主。最低／当前 Astro 版本与独立夹具工作区保留各自版本和边界。Sharp 补丁将平台包更新到 0.35.5、libvips 包更新到 1.3.4，提供 librsvg 2.63.2。当两个 Astro 宿主无需 override 即可选择安全的 sharp 版本时，移除此限定 override。未增加 audit、release-age、trust、peer 或脚本审批例外。

所选发布包和对应 tag 源码保留 shell-quote 的 MIT 与 sharp 的 Apache-2.0 许可证、兼容的 Node 下限，且没有安装脚本；所选版本均未被 deprecated。Tarball integrity 与 registry 签名校验通过；sharp 的 npm／SLSA attestation 与其 tarball 及 `lovell/sharp` 在 `v0.35.5` 的发布 workflow 匹配。[Quote 入口回归](../../../packages/limina/src/__tests__/standalone-invocation-command.spec.ts)拒绝 comment token 后的 LF、CR 和两种 Unicode 换行符：四项在 1.10.0 上均失败，在 1.11.0 上均通过。Limina 传入字符串 token，既有真实 shell 的 argv 回放仍通过。两个 Astro 宿主在 Linux 上均加载 sharp 0.35.5 与 librsvg 2.63.2，并将小型 SVG 转为 PNG。仅应用依赖补丁时，可比的构建 `dist` 总体积中，Limina 从 3,310,673 增至 3,310,974 字节（+301 字节，0.0091%），migrate 保持 2,065,819 字节；两个 bundle inventory 均不包含 sharp。冻结安装和本地全类别审计通过，在相同 20 个排除项下返回零项 advisory。本地证据不证明原生 Windows／macOS 或远程 CI 验收。

2026-12-09 的审计在四个传递依赖上返回 29 条公告：`cross-spawn` 7.0.6 的三条（[严重命令注入](https://github.com/advisories/GHSA-ghv9-86vm-4v8m)、[参数注入](https://github.com/advisories/GHSA-m6qr-m48x-3xhh)与[命令解析注入](https://github.com/advisories/GHSA-w3gc-668g-rf8f)）、`ws` 8.22.0 的一条（[无界 pong DoS](https://github.com/advisories/GHSA-37g9-w4hg-h9qr)）、`minimatch` 10.2.6／11.0.9 的两条（`GHSA-c859-jr93-m5j4` 与 `GHSA-3924-r96c-gp9w`）以及 `tar` 7.5.22 的 23 条（`<8.0.2`）。`security-patches` catalog 现固定 `cross-spawn` 7.1.2（MIT，Node `>= 8`，发布于 2026-11-29）、`ws` 8.23.1（MIT，Node `>= 10.0.0`，发布于 2026-11-27）、`minimatch` 11.0.11（BlueOak-1.0.0，Node `20 || >= 22`，发布于 2026-12-07 并带 provenance attestation，复用既有的 `@isaacs/nonrecursive-glob-match` 1.1.0 与 `brace-expansion` 5.0.12）和 `tar` 8.1.5（BlueOak-1.0.0，Node `>= 22`，无运行时依赖，发布于 2026-12-07 并带 provenance attestation）。四个选定版本均未被弃用且不含安装脚本；锁文件未引入新的传递依赖，并移除了五个过时的 `tar` 7 传递依赖。这四个包均未出现在已构建的 `limina` 或 `limina-migrate` 清单及 `LICENSE.md` 中。

四个 `minimatch` major 10 消费者（`eslint`、`@eslint/config-array`、`@typescript-eslint/typescript-estree`、`@vercel/python-analysis`）仅调用保留的公开 `Minimatch`、`minimatch` 与 `match` 接口，已通过直接 CJS／ESM 调用与仓库 ESLint 套件验证。`tar` 8.1.5 覆盖属于部署依赖图边界，而非 `tar` 7 的等价 API 替代：`tar` 8 移除了 v7 的 `sync: true` 选项、回调参数以及 `extract()` 返回 Node Writable 流的行为，因此 `@vercel/container`、`@vercel/fun` 与 `@mapbox/node-pre-gyp` 安装／打包命令中未使用的 v7 调用点在此覆盖下不具备行为等价性。`@vercel/nft` 仅加载 `@mapbox/node-pre-gyp` 的二进制定位辅助模块而不加载 `tar`，静态 VitePress 文档部署（`vercel.json`）也不执行容器构建或本地 Lambda 运行时。上游消费者无需覆盖即可选择修复版本后，移除对应覆盖项。冻结安装与 `pnpm audit --json` 在 25 个排除项下返回零项公告（移除了 `GHSA-g3hv-75wg-m249`，仅保留 VitePress／Vite 5 及 Astro／Svelte 兼容性下限排除项），未新增任何 audit、release-age、trust、peer 或脚本审批例外。本地 macOS 验证不证明原生 Linux／Windows 或远程 Vercel 部署验收。

[CodeQL](../../../.github/workflows/codeql.yml)显式加载[范围](../../../.github/codeql-config.yml)，无需产品构建即可分析 JavaScript／TypeScript，覆盖两个产品／私有工具／脚本，排除生成产物／fixtures／测试。静态扫描不代表穷尽运行时／文件系统证明。

[工作区](../../../pnpm-workspace.yaml)分别升级两条开发工具链以修复 [GHSA-p4f5-76q4-ffq7](https://github.com/advisories/GHSA-p4f5-76q4-ffq7)。Vite 5 没有修复版本。仅将 VitePress 1.6.4 请求的 Vite 5 覆盖为 6.4.6，符合 `@vitejs/plugin-vue` 5.2.4 对 Vite 6 的 peer 范围。两个语言版本的配置均以 JSON 导入属性加载外部 Limina 清单。由此可以移除 Vite 5 补丁、信任例外和九条 Vite／esbuild 审计豁免。升级 VitePress 时应重新评估该覆盖。开发 catalog 要求 Vite ^8.3.7，测试和示例锁定 8.4.4。

两个 Vite 版本均为提供来源证明的 npm 构建，采用 MIT 许可，支持工作区的 Node 版本。文档使用 esbuild 0.25.12，Vite 8 使用 Rolldown 1.5.0 及其平台绑定，并可选安装 Windows 进程时间辅助包。锁文件跨平台净增五个包版本。安装脚本授权、发布的 CLI 依赖和公共类型保持不变。本地冻结安装、`pnpm run docs:build` 和 `pnpm audit --audit-level high` 均通过。

[工作区](../../../pnpm-workspace.yaml)在三个主版本内分别修复了 [semver 范围解析问题](https://github.com/advisories/GHSA-rfgr-cjwv-66j6)。dev catalog 将打包进产品的版本范围提高到 `^7.8.6`。只有 `@vercel/fun` 指定的 7.5.4 和 `@vercel/redwood` 指定的 6.3.1 需要覆盖，分别解析到 7.8.6 和 6.3.2。旧版清单读取工具的版本范围已允许 5.7.3。

Astro 使用的 SVGO 4.1.0 要求旧版选择器依赖。仅为该版本的 SVGO 覆盖 `css-select` 至 7.0.0、[`css-what` 至 8.1.0](https://github.com/advisories/GHSA-4x64-245j-54h4)。新版选择器引擎直接允许 [`domutils` 4.1.2](https://github.com/advisories/GHSA-42h4-gpjh-8xhf)。两个 Astro 版本均通过 ESM 加载 SVGO。CommonJS 调用方依赖 Node 默认启用的 `require()` 加载 ESM 能力。Vercel 或 SVGO 的父包能自行解析到修复版本后，逐项移除对应覆盖。

2026-12-24，[锁文件](../../../pnpm-lock.yaml)还在现有版本范围内选用了 `http-cache-semantics` 4.3.0、`es-toolkit` 1.54.0 和 Axios 1.23.0。将 `hast-util-from-html` 更新至 2.1.0 后，rehype 和 jsdom 可以共用 `parse5` 8.1.1。新解析的 17 个包版本均采用 MIT、ISC 或 BSD-2-Clause 许可，未增加安装钩子。本地冻结安装、`pnpm audit signatures` 和 `pnpm audit --json` 均通过。原有 16 条排除项保持不变，审计报告的另 16 条告警已消除。用 `pnpm run build` 重新构建后，两个产品的 `dist` 文件总大小各增加 16,553 字节，Limina 增加 0.29%，migrate 增加 0.53%。

## CI 与制品

每次 `docs:build` 都在构建前后运行 `docs:privacy`，覆盖 CI 的 Build Validation 和另行设有门禁的部署构建。[扫描器](../../../packages/gates/src/privacy/index.ts)检查中英文源码、演示数据、public 资源和所有构建文件，包括 HTML、JavaScript、搜索数据及存在的 source map。它解码常见 JSON／URL／HTML 转义、内联文本／source-map 数据、压缩产物和 PNG 文本元数据，拒绝个人／机器路径、本地文件链接、私有主机、终端身份及凭证特征；错误只报告相对位置与类别。仅源码扫描排除依赖目录和不公开的构建／缓存目录；构建目标被独立要求并扫描。这是有边界的模式防护，由 Gitleaks 和人工图片／链接审查补充，不是穷尽的密钥检测或图片 OCR。 PCR 与保存的审计文字通过显式 `--context-records` 使用同一扫描器，增加窄范围的对话归因与私有运行标识检查。仓库相对源码路径、技术证据日期和产品用户概念仍然有效；模式检查仍需语义复核。

[终端录制](../../../scripts/docs/capture-command-transcripts.ts)移除绝对 cwd 元数据，并在终端渲染前替换工作区、CLI 和运行时路径，涵盖被 PTY 读取分块切开的路径。公开查询示例保留可运行的工作区相对命令与交互帧；输出 hash 描述该公开流。写入前再次检查录制输出。录制工作区必须在 docs 的物理目录之外，包括经父目录别名访问的情形，从而避免原始日志和本地链接成为文档输入。[隐私控制测试](../../../scripts/docs/privacy.spec.ts)覆盖录制进程边界、终端渲染、编码输入、嵌套公开文件、压缩图片元数据和不回显隐私的失败报告。2026-10-03 的源码基线因录制个人路径未通过新防护；重新生成的 Linux 录制通过。产品 authority 不变量和安全豁免均未变更。

发布集成 fixture 使用子进程内的时钟推进元数据轮询等待，不实际休眠，同时保留对本地测试 registry 的真实 npm 请求。这移除导致 main 在 2026-10-03 Windows 进程超时的四次五秒等待。既有断言仍要求两个版本的 integrity 可见后才提升渠道，并拒绝已过截止时间的情况；生产轮询、超时限制和手动 workflow dispatch 保持原状。

仓库检查通过 `limina check` 使用 Limina 的[内置默认工作流](../../../packages/limina/src/pipeline/steps.ts)，通过 `limina check <pipeline>` 执行 [limina.config.ts](../../../limina.config.ts)中的命名 pipelines。根脚本、文档构建和发布编排将固定工作流交给这些入口。根配置不再重复定义 `pipelines.check`，默认流程保留 graph、source、proof 与 checker 验证。自定义 pipeline 按检查用途命名：`typecheck`、`format`、`lint`、`packages`、`privacy`、`gates`、`release-tag` 与 `release`。`typecheck` 运行受管理的 `checker:build` 任务，由任务选择并落盘当前 TypeScript 与 Vue 图入口。外部命令输入固定在配置中，遵循 [CLI 工作流边界](./system-model.md#pipeline-与-phase-contracts)。`docs:privacy` 脚本直接调用扫描器，通过其专用输入契约接收目标路径、`--built` 和 `--context-records`；固定的 `privacy` pipeline 仍可执行默认扫描。提交消息文件使用独立集成入口。未使用的 `graph`、`lib`、`vue`、`package` 与 `publish` 别名已移除：前三者手动选择生成的 checker 路径，`lib` 与 `graph` 使用同一 tsgo 入口，包／发布检查现在由实际入口调用。[根配置集成守卫](../../../packages/limina/integration/tests/root-config.spec.ts)在小型 workspace 中执行两个配置的编译器范围，分别拒绝 TypeScript 与 Vue 源码错误。产品不变量 I01–I12 不变。

根配置启用可选的 Knip 分析；Graph 和 Proof 无需空声明即可加入固定默认工作流。共享 build-and-check action 执行一次 `pnpm run check`，移除重复的 `pnpm run typecheck`，后者的流水线只包含同一 Checker Build。独立 typecheck 脚本及流水线、产品构建和框架生产者依赖仍保留。根配置及 CI 工作流测试保护治理覆盖和执行次数。

共享 build action 调用根 `format:check` 与 `lint:check` 别名，分别通过 `limina check format` 和 `limina check lint` 执行只读 Prettier 和 ESLint 校验（`pipelines.lint` 启用 `--concurrency auto`）。[CI 守卫](../../../packages/limina/src/__tests__/ci-workflow.spec.ts)解析实际配置的命令步骤，保护只读参数。两命令覆盖整个仓库；修改仍显式通过 `format:write` 与 `lint:fix` 执行，复用当前 `format` 和 `lint` 脚本。

[CI](../../../.github/workflows/ci.yml)保留单一工作流。[CI 控制器](../../../packages/gates/src/ci/cli.ts)属于仓库治理，通过 Node 直接运行，不依赖工具 Bootstrap，也不增加 Limina 产品 API。`LIMINA_AFFECTED_CI` 默认为 `shadow`：生成影响计划，但所有领域仍执行；`enabled` 才允许 PR/main 增量调度。`disabled`、schedule 和手动运行保持全量，新合同首次运行也全量。远程 shadow/canary 验收之前不得启用增量模式。

冻结计划逐项列出必需 Job、原生 tuple、shard 和 Step。Plan 完成后，Repository Gates 和三个原生构建矩阵可以并行启动。Repository Gates 在 Linux 22 上构建私有工具，执行一次 gates、format 和 lint。包括 Linux 22 在内的每个原生构建作业都自行构建工具。Linux 和 Windows 共用一个构建矩阵。Intel 和 Arm64 Mac 各用独立矩阵，等待某一类 Mac 构建时不阻塞其他平台。全量运行时，较早就绪的 Linux 和 Windows 作业最多同时执行六个单测分片、一个冒烟测试和一个 Windows 行为验证作业。四个冒烟测试依次运行，为耗时较长的 Mac 作业留出更多并发名额，但某个冒烟测试变慢时也会拖延后面的测试。增量计划保留这些矩阵原有的并发上限。Intel 单测分片在 Intel 构建成功后才申请 runner。两个耗时较长的 Intel 验证作业可以在构建期间并行检出代码、安装依赖。选择制品前，它们先检查本次尝试中的对应生产者，随后照常重新校验成功的生产来源和制品。仅这两个作业会在等待构建时占用 runner。它们按逐渐延长的间隔重新请求 Jobs API，每个作业最多轮询 60 次。生产者缺失、不唯一、未成功或一直没有结果时，制品选择失败。Arm64 构建只有冒烟测试一个消费者。为避免再次排队，计划选中冒烟测试时，构建作业在同一台 runner 上复用自己上传的制品。上传成功后，运行的制品列表可能尚未更新。API 请求使用当前工作流的仓库名，计划指向其他仓库时在请求前失败。制品未出现时最多读取六次，过期、身份不符或有歧义时立即失败。生产者按确切 ID 下载并校验清单，然后替换构建文件。暂存和恢复时都从已打开的文件读取内容，与清单核对后才写入目标。汇总要求冒烟测试步骤成功，且制品来自该作业的同一次执行。取消必需构建时，汇总仍会因缺少证据而失败。独立运行的消费者等待所属的矩阵完成，并要求与自身精确匹配的生产者成功。仓库检查尚未完成或其他 tuple 失败时，消费者仍可执行。`CI Status` 仍要求 Repository Gates 成功。

为缩短耗时最长的作业，Windows 和 macOS 上的 Validation 分两组并行调度。`checks` 组运行根 Checker、产物检查和 Tooling，Windows 在此组中也运行 Migrate Unit。Intel macOS 将 Migrate Unit 作为独立步骤放在第三个 Limina 单测分片里，避免再排队申请一台 Mac。若只选中 Migrate Unit，单测矩阵只启动这一个分片，跳过 Limina 单测并保留迁移测试自己的执行凭据。`integration` 组运行两套集成测试。Linux 每个 Node 版本只用一个 `all` 组。只有选中 Step 的组才运行。仅选择冒烟测试时，Windows 行为矩阵只调度 Node 22 的打包检查，省去空的 Node 24 行为作业。每组恢复对应 tuple 的原生制品并单独上传收据。每个 Step 独立检查取消状态、环境准备、准入和制品恢复结果。单个领域失败不阻断其他独立 Step。精确相同的 OS/Node tuple 去重。Core 只有在规定的所有原生构建、Checker 和产物检查成功后才能推进。

冻结计划与 Workflow 回退矩阵都为 Node 22 的原生构建、Validation 和三个单测分片使用 `macos-15-intel`。Node 24 的原生构建与冒烟测试使用 `macos-15` Arm64。Node 22 的构建迁到 `macos-15` 后，仍有一个单测分片[未获分配 Arm64 托管 runner](https://github.com/senaoxi/limina/actions/runs/48818403608/job/150105639383)。每个 producer 和它的消费者必须使用相同架构，才能恢复制品。

Migrate Unit 步骤使用 Vitest 的 `--silent=passed-only`，防止通过的负向用例将预期诊断输出给 `setup-node` 的问题匹配器并生成 TypeScript 错误标注。失败用例仍输出控制台诊断，步骤仍发布 JUnit 结果。

`ci/migrate_unit` 将 `NODE_COMPILE_CACHE` 设为 `runner.temp` 下的目录，让该步骤的 Node 进程复用已编译的模块。工作流不上传或恢复此目录。在 Linux 上使用 [Node 22.22.3](https://github.com/senaoxi/limina/actions/runs/51896950715/job/160451247989) 和 [Node 24.15.0](https://github.com/senaoxi/limina/actions/runs/51899357295/job/160458936256) 的配对试验中，启用初始为空的缓存缩短了同一组 175 个测试的运行时间。

[Filter](../../../.github/ci/filters.yml)按领域基线分类最终 Git 文件树差异，[Policy 与执行清单](../../../packages/gates/src/ci/contract.ts)决定验证影响。dorny/paths-filter v4.0.3 固定为 `ceb8a2b8f2d89434be7ff52d3de7ec3738c5cc9d`，使用 Node 24、本地 Git（`token: ''`）、显式 base SHA、JSON 列表和 `some-with-excludes`。其 MIT 许可的发布入口只负责分类，不负责 Checkpoint。哈希、历史和证据复用 Node 内建能力、Git 与既有 GitHub REST API，不新增 npm 依赖、数据库、Tag 或共享 Checkpoint 文件。独立 NUL parser 对照 `git diff --no-renames --name-status -z` 审计 Action 输出。未知路径、基线树中的新目录、特殊 Git 条目、无效 UTF-8、输出缺失、控制合同变化或预算超限一律全量。本地 Node 24 发布入口实验发现：含 LF 的路径可能被较窄 Filter 匹配，却被 `all_files: '**'` 漏掉；独立集合审计拒绝该差异，不丢弃路径。

[Checkpoint Resolver](../../../packages/gates/src/ci/history.ts)分别查询 Repository Gates、Core、Limina Unit、Migrate Unit、Tooling、Integration、Smoke、Windows、Checker Compatibility 和 Docs 的 main push 执行历史。[git.ts](../../../packages/gates/src/ci/git.ts)中的控制文件哈希用 `git cat-file --batch-check` 查询去重后的控制文件对象大小，按包含协议头和换行的总字节数分批读取内容。大型 Git 树可以分多次调用 `--batch`，路径顺序和 SHA-256 摘要保持不变。单个大对象仍须能放入 Git 输出缓冲区。成功证据最多 30 天，解析预算为 60 秒和 1,000 条 Run；分页不完整、来源不明或证据缺失退回全量。发现候选后，通过单次拓扑 `git rev-list` 建立祖先索引，按从新到旧的有界批次查询祖先提交，并在所有领域均获得已验证的近期 Checkpoint 后立即停止。[GitHub 客户端](../../../packages/gates/src/ci/github.ts)对运行记录、各次尝试和制品读取共用一个并发上限，覆盖响应体读取。排队时间计入同一截止时间。同 SHA 查询仍不附加创建时间或 success 过滤，覆盖窗口前创建但后来 rerun 的记录。最近实际失败使旧成功失效；unaffected 跳过不推进或替换证据。Checkpoint 之后的失败会强制执行，即使后续恢复让净 Diff 为空。部分 rerun 只有在 API 时间戳、Step 状态、原始 attempt 和收据能唯一证明来源时才复用 Job，禁止跨 Run 拼接成功。

main push 验证事件 SHA；普通提交首次执行已过期时不能产生成功 Status 或收据。目标 commit message 以 `release:` 开头时（不区分大小写，不裁剪前导空白），强制执行全部验证领域，绕过 Checkpoint／路径过滤和 stale-head 优化，并使用独立的 `CI-release-<run-id>` 并发组，关闭自动取消。Planner 读取实际目标 commit，Workflow 并发条件读取 push 事件的 head message。该例外保留全部必需结果、Artifact 检查及发布收据门禁，不在验证完成前授予成功。PR 验证事件对应的精确 merge SHA，对照事件核对两个父节点，Checkpoint 必须属于第一父节点的 Base 历史。Base 身份无法证明时全量验证固定目标；目标不可取得或 checkout 不符时失败。Checkout 获取完整历史。普通 main push 与 PR 分组取消旧运行，schedule、manual 和恢复运行隔离。attempt 大于一且重新执行 Planner 时强制全量并绕过 stale 优化。过期、取消或来源无法追溯的恢复入口是对发布门禁所选 main push Run 执行 **Rerun all jobs**。

Artifact 绑定仓库、Run、producer attempt、plan/contract hash、目标 SHA、OS、架构、精确 Node、pnpm、lockfile 和文件摘要。消费者写入下载记录或步骤输出前，要求 API 返回的 ID 为正的安全整数、明确标为未过期，且制品名称匹配生产者和 64 位十六进制清单摘要。本地记录用哈希把 ID 与完整的上传名称绑定。恢复时先校验清单摘要，从清单还原上传名称并核对绑定关系，再恢复明确列出的 dist 文件及 producer 权限模式；不共享 node_modules、`.limina`、`.tsbuild` 或测试缓存。构建与测试产物保留 30 天，计划和审计收据保留 90 天，受仓库保留策略约束；缺失或过期时恢复失败。`CI Status` 用 Jobs API 与收据逐项核对完整计划，保留独立 Step 的成功和失败结果，并重新核实 unaffected 证明。缺失、取消、失败和非法跳过均失败。候选收据只有在 Status 与对应 Run attempt 最终成功后有效，上传后被取消不能准入发布。Planner 无法查询 API 时可以冻结数字 Workflow ID 未解析的 Full Plan，但 Status 必须再绑定当前仓库、CI workflow 路径与 Run 才能接受。

[CI Status](../../../packages/gates/src/ci/status.ts) 每批并行读取最多四份执行收据压缩包，以限制缓冲区占用。所有批次共用当前 Run 的 180 秒 API 预算。每批读取全部结束后才会开始下一批。即使下载完成的顺序不同，Status 仍按计划顺序处理收据并报告首个读取错误。

[发布](../../../.github/workflows/publish-npm.yml)保留最新精确 SHA 的 main push CI/Security/CodeQL 查询，只增加 CI 收据校验。所选 Run、当前 attempt、SHA、合同、完整执行清单和 unaffected 历史证明必须一致；收据缺失、过期或出现较新实际失败时拒绝。手动 CI 不替代 push 证据。本地控制器、真实 Git 与固定 Action 测试不证明 GitHub Matrix 取消、rerun 分组、排队时间或原生 Windows/Linux 行为。远程 canary、shadow/full 对照及 wall-clock/runner 时间测量仍是启用增量模式的验收条件，不预设性能收益已实现。

既有 Windows focused job 还选择路径 helper、框架配置收集和 运行时导入回归，随后执行两个 Svelte 执行准入用例，覆盖已消费输入及受管刷新间的实时 CommonJS 证明。[`ci-workflow.spec.ts`](../../../packages/limina/src/__tests__/ci-workflow.spec.ts)保护这一选择。快速 job 补充完整平台 matrix；macOS 或 Linux 上的合成 Windows 路径不能替代原生 Windows loader、文件系统和进程验收。

[Daemon 集成测试](../../../packages/limina/integration/helpers/daemon-workspace.ts)按服务生命周期、检查、Source、Knip 和策略分到五个文件。每个用例单独创建工作区并登记清理动作，测试结束时先停止对应的 Daemon，再删除工作区。Limina 集成测试、Tooling 和迁移单测各用 runner 临时目录中的独立 Node 编译缓存，互不共享运行时状态。

Limina 的[集成测试配置](../../../packages/limina/vitest.integration.config.ts)默认使用两个 worker。CI 在同一台 runner 上并行运行 daemon、配置套件和其他集成测试。Intel macOS 使用四个 worker，Linux 和 Windows 使用三个。可用 `pnpm --filter limina run test:integration --maxWorkers=4` 复现 Intel 配置。每个 worker 都可能启动真实编译器进程，因此显式限制并发。测试选择和单次命令内部的 Checker 并发保持不变。隔离 CLI 夹具与多进程缓存／迁移／故障注入套件通过 Rolldown 在各套件初始化时将当前 TypeScript 源码预打包一次到包内 `.smoke/test-runners/` 目录，使子进程直接以普通 Node 运行而避免重复 `tsx` 冷启动；隔离 CLI 夹具仍将预打包运行时复制到夹具拥有的包根目录，依赖链接、编译器 shim 和仓库边界仍由夹具自身持有。CLI 测试把包内启动器复制到预打包产物旁。[具名 graph 工作流](../../../packages/limina/src/__tests__/cli-check-contract.spec.ts)还会运行源码启动器，覆盖它通过 tsx 分发命令的路径。故障注入启动器目录删除失败时，测试会收到错误，并保留该目录以便重试。

集成夹具遵循生产者优先的默认计划，以及命名 pipeline 的步骤内准备。[故障 launcher](../../../packages/limina/integration/helpers/fault-injection-launcher.ts)通过真实默认计划覆盖默认物化；命名步骤故障不要求存在该独立支撑任务。[默认工作流授权夹具](../../../packages/limina/integration/tests/default-check-workflow.spec.ts)提供物理可解析但未声明的包，防止编译器失败遮蔽 Source 权限拒绝。[构建缓存夹具](../../../packages/limina/integration/tests/config-process-cache.spec.ts)区分已恢复的完整图与生产者阶段的新 Program，并在 force 和禁用分析缓存时保留精确的 build-info 字节及 mtime 检查。

[Vue 跨项目矩阵夹具](../../../packages/limina/fixtures/vue-semantic-matrix/cross-project.mjs)在临时源码 owner 的开发依赖中声明 `vue`，版本取自已安装的 tuple。即使手写 SFC 没有 bare import，Vue 编译器生成的类型导入也需要这项声明。仅有物理 package link 不授予 Source import authority；保留完整默认检查及所有精确 checker tuple。

Linux 的每个 Node 版本运行两份 Limina Unit 分片，Intel macOS 运行三份，Windows 运行四份。Intel 分片数减少后，单测与两组 Validation 对托管 Mac 的竞争随之减少。Intel 上的 Limina 单测每片使用四个 Vitest worker，在同一台 Mac 上并行运行编译器子进程。Linux 和 Windows 分片、本地单测和迁移单测仍限制为两个 worker。分片器根据各文件在三个平台上占 Node 22 JUnit 总耗时的比例取中位数作为权重，新文件按大小估算。Intel CI 三个分片计算分组时，都要给最后一片预留同样的迁移测试权重，保证每个文件恰好执行一次。[单测子进程诊断](../../../packages/limina/src/__tests__/helpers/unit-fork-diagnostics.ts)只在 CI 单测作业使用，记录父进程未主动终止的 IPC 子进程退出信息。Vitest 仍独立决定成败，即使 JUnit 已写入全部用例也不能忽略异常退出。详见 [packages/limina/vitest.config.ts](../../../packages/limina/vitest.config.ts)中的确定性分片器（由 [vitest-sequencer.spec.ts](../../../packages/limina/src/__tests__/vitest-sequencer.spec.ts)守卫）。[控制器测试](../../../packages/gates/src/ci/ci.spec.ts)与 [Workflow 清单守卫](../../../packages/gates/src/ci/workflow.spec.ts)保护覆盖完整性以及缺失／取消拒绝。Migrate、Tooling 和 Integration 在每个验证环境只执行一次，不再随 Limina 分片重复。原生验收分别测量排队、依赖等待、Step 执行和 Runner 总消耗。

Limina Unit 与 Validation Job 用各自的 90 分钟期限限制整个作业。成功及失败运行均保留可用测试报告和执行收据；[开发工作流](./development-workflow.md#验证与交付)说明 Vitest 和 CLI、编译器子进程的等待与取消方式。

六个使用真实 Astro 声明图的跨领域用例覆盖 package imports、核心治理域、两类跨配置边、Proof 的观察集合以及 Build 目标选择。[Windows / Node 22.22.3 日志](https://github.com/senaoxi/limina/actions/runs/40097787173/job/120883562891)记录了 31.713–93.150 秒耗时。保留原断言、Svelte 对照和两个 worker 的上限。Windows 性能仍须以原生 CI 为准。

[License plugin](../../../packages/build-tools/src/license.ts)校验 bundler 提供的依赖记录，包含实际打包的开发依赖，并生成各产品的 `LICENSE.md`。它拒绝这些记录中缺失／冲突／禁止的 metadata，不再生成或发布 `bundled-dependencies.json`。这保留 bundle license 门禁与 notices，同时移除独立的机器可读版本清单；其他报告并未因此等价于逐产物 bundle inventory。安全工作流为 `pnpm licenses list --prod --json` 显式选择 limina 和 limina-migrate；这份基于源码 manifest 的依赖报告不替代 bundle license 门禁。构建两个产品后，固定版本的 Anchore／Syft Action 扫描工作目录，在 .reports/sbom 生成 CycloneDX SBOM。扫描范围是目录，不是逐 tarball 依赖 inventory，也不保证消费者最终解析结果。原始审计数据与 Markdown 报告位于 .reports/security，许可证数据与报告位于 .reports/licenses。自制的包体积、SHA-512 和逐包 SBOM 报告已移除。

仓库报告与管理的 .limina namespace 分开。产品不变量 I01–I12 及 guards 不变，不将 I10／I11 推广到任意报告／外部服务。Audit／license／SBOM 报告失败会使 Security 工作流失败。发布和部署分别要求原生依赖审计通过。发布还直接核对 tagged SHA 的完整 CI、Security 和 CodeQL workflows；合并时的 required checks 仍由仓库管理负责。

### CodSpeed 基准

[CodSpeed 工作流](../../../.github/workflows/codspeed.yml)仅运行 CPU 仿真，在推送到 main、同仓以 main 为目标的 PR 涉及相关路径及手动触发时执行。仿真作业复用[仓库 Node 设置](../../../.github/actions/setup-env/action.yml)，通过 OIDC 获取上传凭证。它按 [Vitest 基准配置](../../../packages/limina/vitest.bench.config.ts)运行 `pnpm run bench`。在分支保护中将 GitHub App 检查设为仅供参考，并在 CodSpeed 仓库设置中启用 [Informational Checks on Failure](https://codspeed.io/docs/features/customization#informational-status-check-on-failure)。CLI 耗时与下游兼容性结果均不上传到 CodSpeed。

**依赖准入（2026-11-29）。** 本地 Tinybench 测量耗时。Limina 使用 `@codspeed/vitest-plugin@6.1.1` 标记 Vitest 回调的 CPU 仿真区间，省去自建适配器的维护。Limina 包通过 test catalog 将插件及其 Tinybench peer 声明为开发依赖。Tinybench 2.9.0 复用 Vitest 4.1.12 已安装的版本。插件及其传递依赖 `@codspeed/core@6.1.1` 的 npm 发布版本声明 Apache-2.0，均列有 [CodSpeed Node 项目](https://github.com/CodSpeedHQ/codspeed-node)的 SLSA v1 来源证明。[Tinybench 2.9.0](https://registry.npmjs.org/tinybench/2.9.0) 声明 MIT，未列出来源证明。核查时三个选定版本均未弃用。两个 CodSpeed 包均为上游当时的最新版，发布于 11 月 6 日。Tinybench 上游维护更新的主版本，因此应随 Vitest 一起复查已锁定的 peer。

工作区锁文件新增 23 个包版本条目，其中 21 个声明 MIT。Core 引入 axios 1.21.1、form-data 4.0.6 和 stack-trace 1.0.0-pre2。VitePress 1.6.4 通过 @vueuse/integrations 12.8.2 新绑定了可选的 axios peer。`pnpm run docs:build` 通过。基线与候选的 `pnpm audit` 报告列出相同的安全公告编号。[Dependency Review](https://github.com/senaoxi/limina/actions/runs/46231067952/job/141246747617) 通过漏洞和许可证策略。Limina 未压缩构建产物从 4,428,115 增至 4,428,181 字节（+66 字节，0.0015%），增量全部来自清单中的开发依赖。发布的 JavaScript、声明和许可证文件逐字节一致。

Core 随包提供 linux-x64、linux-arm64、darwin-arm64 的原生预编译产物。缺少兼容绑定时返回 `isBound: false`。现有 pnpm 策略无需授予安装脚本执行许可。Linux、macOS 和 Windows 冻结安装均通过。Linux ARM64 仿真及 [GitHub 托管 x64 上的 OIDC 上传](https://github.com/senaoxi/limina/actions/runs/46226602516/job/141232959539)均已成功。Windows 只验证了安装。维护者升级 Vitest、其 Tinybench peer 或任一 CodSpeed 包时，应复查 peer 锁定版本、原生二进制、许可、冻结安装、发布清单、文档构建和 Vue 矩阵锁文件。停用时删除工作流、基准及配置、脚本和开发依赖，然后重新生成锁文件。

### Ecosystem CI

[Ecosystem CI](../../../.github/workflows/ecosystem-ci.yml)在 pnpm、Astro、xyflow 和 TypeScript 中测试安装后的 Limina 候选包。推送到 main 或通过 PR 评论触发时，使用[项目清单](../../../packages/ecosystem-ci/src/projects.ts)中固定的夹具提交和场景。定时任务解析各仓库 `benchmark/limina` 分支的最新提交。手动触发时可选一个或全部四个项目，也可开启分支跟踪。更新固定版本前，先核对下游提交、包清单和锁文件。

PR 按需运行。拥有 Triage 或更高权限的成员可以在开放 PR 的讨论区新发一条评论，首行写 `/ecosystem-ci run` 或 `/ecosystem-ci`。草稿和来自 fork 的 PR 也适用。在 `/ecosystem-ci run` 后加一个项目名可只运行该项目，例如 `/ecosystem-ci run astro`。[评论工作流](../../../.github/workflows/ecosystem-ci-trigger.yml)检查当前权限。若 PR 的更新时间或最新提交的提交时间晚于评论，则拒绝运行。其他评论也可能使 PR 的更新时间发生变化，此时请审阅最新提交后重新发出命令。

GitHub 从默认分支运行 [issue_comment](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#issue_comment) 工作流。工作流读取 PR 的 head SHA，传给现有测试矩阵。只有测试矩阵检出候选代码，权限限于只读仓库内容，不继承 secrets。独立作业负责响应命令，并在同一条回复中更新所测 SHA 和各作业链接。[工作流测试](../../../packages/ecosystem-ci/src/workflow.spec.ts)使用受控 API 响应覆盖命令处理。

执行 `pnpm run build` 后运行 `pnpm run ecosystem-ci --project xyflow`。用 `--fixture LOCAL_GIT_REPO` 从本地仓库获取固定提交，用 `--output OUTPUT` 指定检出目录外尚不存在的结果目录。[执行脚本](../../../packages/ecosystem-ci/src/run.ts)在临时检出的副本中运行。指定 `--track` 时，脚本获取分支最新提交，并记录实际解析到的提交。

各下游仓库在 `benchmark/limina` 分支维护自己的配置。为使用 `regions` 配置，夹具固定到提交 `0545466` 的 [Limina 预览包](https://pkg.pr.new/senaoxi/limina@0545466)。预览包和 npm 发布版的版本号均为 `0.6.0`，用预览包的精确地址和锁文件中的完整性摘要区分二者。

脚本打包 `packages/limina/dist`。[安装程序](../../../packages/ecosystem-ci/src/install.ts)仅替换夹具中 Limina 的依赖声明和锁文件条目，再用夹具锁定的包管理器安装，禁用生命周期脚本。它核对压缩包完整性、安装文件、包入口和可执行文件。图准备直接调用安装后的命令。检查和构建先核对下游包脚本的命令，再执行这些脚本。

仅当候选包安装或套件运行失败时，脚本才重新检出同一下游提交，用夹具锁定的 Limina 包复查。基线包通过，只能说明候选包这次运行失败，无法据此判定原因。两者都失败时，兼容性结论未定。两种情况都会使作业失败。`result.json` 记录两个提交 ID、候选包的 SHA-256、Node 版本和结果。Actions 将结果及可用的诊断保留 14 天。

项目清单定义 24 个外部场景，实际完成的场景以每次运行的制品为准。[共用检查](../../../packages/limina/bench/walltime-harness.ts)比较冷、热 `graph prepare` 生成的图是否逐字节相同、缓存修订号是否保持不变。`check` 成功时须至少有一个任务通过。[夹具驱动](../../../packages/limina/bench/fixture-runner.ts)在下一个场景使用文件前恢复编辑。

- pnpm 运行冷、热图准备、检查与构建，另测叶子文件编辑。[产物合规测试](../../../packages/limina/integration/tests/pnpm-output-compliance.spec.ts)复用已安装候选包的构建结果。使用 `--config.enable-global-virtual-store=false` 将虚拟存储留在夹具内。配对驱动把夹具复制到更深的目录时，指向全局存储的相对链接可能失效。
- xyflow 构建 `@xyflow/system`，并为 `@xyflow/svelte` 运行 `svelte-kit sync`。场景覆盖冷、热图准备和检查，以及 Svelte 叶子文件和共享生产者编辑。Ecosystem CI 还运行 `@xyflow/system` 的测试，在生产者中[引入类型错误](../../../packages/ecosystem-ci/src/xyflow.ts)，要求新报告显示 tsc 失败，恢复文件后检查必须通过且没有问题。
- TypeScript 运行冷、热图准备，分别用 `tsc` 和 `tsgo` 运行冷、热检查与叶子编辑后的检查。其 npm 夹具锁定了 Knip 5，而 Limina 0.6.0 声明可选的 Knip 6 支持，因此用 `--legacy-peer-deps` 安装。编译器检查不调用 Knip。仓库自身的冻结安装仍执行严格的 peer 校验。
- Astro 使用 Node 24.15.0，运行 `build:ci`，再按拓扑顺序执行 `tsc -b tsconfig.build.json`。[Astro 驱动](../../../packages/limina/bench/astro/run.ts)隔离夹具的包管理器，设置 `--max-old-space-size=8192`。冷启动、热启动与叶子编辑后均运行 `check astro-pilot`，允许警告。[受管声明交付](../../../packages/limina/src/preflight/manager.ts)可能刷新执行视图，使检查结束时没有可发布的缓存。此时驱动将修订号记为 `null`。

### 手动比较 CLI 耗时

[CLI 性能工作流](../../../.github/workflows/performance.yml)仅手动触发，可选择 Vue、任一外部项目或全部五个套件。[配对作业](../../../.github/actions/paired-walltime/action.yml)对外部夹具默认使用提交 `0545466` 作为 BASE，Vue 沿用 Limina 0.6.0 发布提交，可通过 `baseline` 传入完整提交 SHA。HEAD 为选定的工作流提交。两个版本分别冻结安装并构建。

对外部项目，`--prepare` 安装夹具锁定的基线包，保留夹具原有的依赖声明。HEAD 的驱动在同一台机器上直接调用两个版本构建出的 CLI。不同机器的 CPU 型号与负载可能不同。评估 CLI 耗时应使用[配对测量](./startup-performance.md#cli-配对测量)。耗时变化只供参考。驱动错误、不可比较的样本和正确性检查失败都会使作业失败。启用 `profile` 会另行运行 `cli-baseline` 作业。Actions 将 `comparison.json`、环境、样本、可用的失败诊断及按需采集的 profile 保留 14 天。

### 包预览发布

在 `senaoxi/limina`，CI 每次运行都会调用预览工作流，覆盖 `main` 推送、面向 `main` 的 PR、定时运行和手动运行。预览与校验并行启动。`CI Status` 等预览和校验作业结束后再汇总。预览失败只作提示。[CI 工作流](../../../.github/workflows/ci.yml)

预览作业检出 PR 的 head 或触发运行的提交，执行工作区构建，从 `packages/limina/dist` 和 `packages/migrate/dist` 一次上传两个公开发布产物。上传前要求两份清单都存在。压缩包保留构建内嵌的版本。pkg.pr.new 在 PR 评论中提供按提交定位的安装链接。[预览工作流](../../../.github/workflows/preview-packages.yml)

作业具有仓库内容的只读权限。托管发布需要 pkg.pr.new GitHub App 获得仓库访问权限。托管运行成功且安装链接可用后，才能验收服务。[GitHub App 安装说明](https://github.com/stackblitz-labs/pkg.pr.new#install-the-github-app)

**依赖准入（2026-11-30）。** 根工作区的 dev catalog 锁定 `pkg-pr-new` 0.0.95。上游 CLI 负责打包并向应用上传，仓库无需维护发布器。该 npm 发布版本声明 MIT，无需安装传递依赖，也没有安装钩子，审查时未被弃用。其 CLI 源码与注册表记录的上游修订一致。注册表签名通过验证，独立的 npm 审计未报告安全公告。升级 CLI 时，重新检查冻结安装、两份上传压缩包及工作区外的安装。[注册表元数据](https://registry.npmjs.org/pkg-pr-new/0.0.95)

## Vercel CLI 准入

文档工作区固定 Vercel CLI 65.4.0。[部署 workflow](../../../.github/workflows/deploy-docs.yml) 继续通过 `VERCEL_CLI_USE_NATIVE_BINARY=0` 选择 Node 24.22.1 上的 JavaScript CLI，使用 workspace 冻结依赖图。它在 Vercel 命令前用 Bash `unset` 清除 HTTP、HTTPS、ALL 的六个大小写代理变量。GitHub 会在创建 job 前拒绝仅大小写不同的重复 YAML `env` 键。[Workflow 回归](../../../scripts/release/workflow.spec.ts)检查该执行边界，并以无外部操作的 pnpm 替身执行实际 Bash 步骤，验证三次 Vercel 调用均不接收代理变量。发布包代理 chunk 内嵌 Undici 5.29.0；这些变量会绕过 workspace override 激活它。此路径要求 runner 可以直连网络；用于依赖代理的环境前必须重新评估。[Workspace 配置](../../../pnpm-workspace.yaml)已不再排除 `@vercel/vc-native-*` 可选分发包，因此锁文件中包含平台二进制，安装时也可能引入它们。其内嵌依赖无法继承 JavaScript 补丁或依赖 overrides；二进制、运行时、内嵌依赖与平台审查仍独立于 workflow 的 JavaScript 选择。产品 Node 支持范围保持不变。

Vercel 65.4.0 保持未打补丁状态。已删除内嵌 Zod 版本及超限容器提前拒绝的专项测试，以及仅服务于它的私有 chunk 加载代码与测试 schema 类型。该检查依赖带 hash 的内部产物，而非稳定公开接口。新增第三方 CI 门禁应优先采用受支持的公开接口与实际使用行为。删除后会失去对 Vercel 内嵌副本的专项预警，但不改变产品或部署执行逻辑；此前实验未证明实际部署路径存在可利用漏洞。[Gates 测试池](../../../packages/gates/vitest.config.ts)将 worker 限制为两个，避免 lockfile／准入检查放大并发 ESLint project-service 启动；默认 timeout 保持不变，[根配置冷启动用例](./gates.md#回归归属)单独持有其限定预算。

[Smoke 测试池](../../../smoke/vitest.config.ts)也将 worker 限为两个，约束并发消费者安装和语义 checker 进程。其 pnpm launcher 同时识别点号与连字符形式的原生可执行文件名，使临时消费者在尚无清单时仍沿用调用方固定的版本。消费者 workspace 使用 `packageImportMethod: copy`：其他安装或清理可能在内容与 `mtime` 不变时修改共享硬链接的 `ctime`，使物理身份证据失效。夹具使用独立 inode，避免这种跨测试变更，同时保留 inode、时间戳及同 mtime 篡改检查。

当前 `zod` override 将 registry 声明的依赖解析为 4.6.7；依赖图中已没有 Zod 3，也没有 `GHSA-mrhx-c7xc-m3w5` audit 排除项。[依赖守卫](../../../packages/gates/src/__tests__/dependency-admission.spec.ts)拒绝低于经过审阅的 4.6.7 下限的任何 Zod 版本，包括重新引入的 Zod 3，不再要求存在旧版本或维护 builder 专属消费者例外。依赖图也可以完全移除 Zod，无须保留过时例外。该守卫覆盖解析后的依赖图，不检查 Vercel 内嵌副本，也不证明所有消费者的兼容性。依赖维护者在 Vercel／Zod 变更及 advisory 更新时重新评估该边界。

当前 Vercel 相关 `trustPolicyExclude` selector 为 `vercel` 和 `@vercel/*`，覆盖所有匹配包的版本，而非精确版本列表。它们豁免这些包的 `no-downgrade` 检查，不豁免完整性或签名校验；安装成功不代表每个匹配包及版本的 provenance 都已经审阅。Registry 签名、分发许可证及相关内嵌代码分别审阅。Release-age、严格 peer 和脚本审批策略继续生效。安全覆盖选择 tar 8.1.5（受上文 `tar` 8 兼容性边界约束）、ws 8.23.1、Ajv 的 fast-uri 3.1.9 和 Undici 7.30.1。产品 bundle 许可门禁和独立消费者检查继续适用；CLI 安装成本不能替代交付产物测量。

[Workspace 配置](../../../pnpm-workspace.yaml)中当前的 `path-to-regexp` overrides 使用独立 security catalogs，仅将 6.1.0 替换为 6.3.0、8.3.0 替换为 8.4.2。Vercel 65.4.0 的 Node 和 Remix builders 同时声明旧 major 6 API 与指向 6.3.0 的 `path-to-regexp-updated` 别名；Backends、Express 和 Hono builders 声明 8.3.0，Fun 已声明 8.4.2。发布的 Remix wrapper 对比原名 `path-to-regexp` import 与安全别名，但返回原名 import 生成的结果，因此仅有安全别名不能保护这条路径。保留两套 API major：major 6 返回 `RegExp` 并填充 keys 参数，major 8 返回包含 `regexp` 和 `keys` 的对象。安全更新会刻意改变歧义路由：6.3.0 将 `/:a-:b` 匹配 `/a-b-c` 的结果拆分为 `a-b` 与 `c`，并拒绝 `/:a:b` 等相邻参数；8.4.2 将可选组和数组的路由组合总数限制为 256。这些属于兼容性边界，不保证所有旧路由行为等价。

这些 overrides 处理 registry 声明的依赖图，以及 `pnpm audit --json` 报告的 [major 6 回溯](https://github.com/advisories/GHSA-9wv6-86v2-598j)、[major 8 可选组](https://github.com/advisories/GHSA-j3q9-mxjg-w52f)和 [major 8 wildcard](https://github.com/advisories/GHSA-27v5-c462-wpq7)告警。验收要求冻结安装、没有残留 `path-to-regexp` audit 告警，以及两套 major 的路由对照，包括对歧义参数和过多可选组展开的刻意拒绝。它们不改写 CLI JavaScript 或原生分发中的内嵌解析器；依赖 audit 清零不能证明所有内嵌路由代码都已修复。其他包的告警保持独立处理。

带父包限定的 `@vercel/static-config>ajv` override 从 security catalog 为 `@vercel/static-config@3.4.4` 选择 Ajv 8.20.0，替换 8.6.3，同时保留独立的 Ajv 6.14.0 消费者。既有 Ajv 8 override 继续使用 fast-uri 3.1.9。已移除 [Ajv advisory](https://github.com/advisories/GHSA-2g4f-4pwh-qvx6) 的忽略项；验收要求冻结安装、不排除此告警的 audit，以及通过已发布配置提取器和验证器的正反例，包括 URI 引用。该验证器使用默认 `new Ajv()`、`compile()` 和 `errorsText()`，没有启用 `$data`。启用 `$data` 属于独立兼容性边界：无效的动态正则表达式在 8.6.3 中抛错，在 8.20.0 中返回验证失败。该 override 覆盖声明依赖，不覆盖 CLI 内嵌副本，也不保证任意恶意正则的安全性。

历史 Vercel 65.2.0 基线于 2026-10-24 使用 macOS arm64、pnpm 12.10.1 和 Node 24.22.1，另有 Node 22.22.3 兼容性夹具。这些结果不代表 Vercel 65.4.0 已通过验收。旧版 56.3.1 输出、有界解析器回归、显式工作目录选择和双语静态 HTTP 交付仍是独立的验证边界。本地证据不证明 Linux／Windows 执行、远程配置或凭据、`vercel pull`、部署上传、CDN 行为或生产网关。手动部署和发布门禁继续生效。

## 外部门禁与协作

[发布](../../../.github/workflows/publish-npm.yml)保持手动，限制为 senaoxi/limina 和 Release environment。仓库通过 dev catalog 消费 registry Logaria，因此本地 release CLI 和 workflow 均不再要求迁移启用变量。[Release CLI](../../../packages/gates/src/release/release.ts)执行通常的 Git、版本、认证和包检查。本地 release 准备仍将 provenance 发布交给手动 dispatch 的工作流；移除启用变量不会触发工作流，也不授权 npm 上传。发布与部署 runner 均在 tag 检查前执行 `pnpm run build:tools`：发布检查入口使用门禁包已编译的导出，而全新依赖安装不会构建这些产物。[Tag 检查](../../../scripts/release/check-tag-cli.ts)拒绝导入标签，要求两个公开源码包的名称／版本完整且一致、checkout 精确对应 tag 且位于 origin/main 历史中。发布前，实际 Bash workflow 按 Git 解析的 checkout SHA 查询 CI、Security 和 CodeQL 最近一次 main push run，拒绝缺失／pending／失败／取消／skipped 或身份不符的响应，并保留响应与 SHA。其他分支或提交的绿色 run 不能满足此门禁。Checkout 还必须等于 npm provenance 使用的 dispatch 事件 `GITHUB_SHA`；应以 release tag dispatch，或在 main 仍指向同一提交时使用 main。仅改变 checkout 不会改变证明中的事件提交。发布 jobs 串行执行；Vitest 保留 CI 的两个 worker 限制。发布与部署使用原生 `pnpm audit --audit-level high` 在外部操作前执行审计。

[版本规划](../../../packages/gates/src/release/shared.ts)在未指定 preid 时沿用已有预发布标识，稳定版默认使用 alpha；显式标识参与 SemVer 递增，降级仍会拒绝。交互提示显示当前标识；完整版本号需使用 `--version`。默认 npm 渠道根据最终版本的首个预发布标识选择；数字或 SemVer range 形状的标识使用 `next`。显式 `--npm-tag` 可覆盖渠道，但空值、编码字符、选项形状及版本范围会在规划阶段拒绝。[双包边界](../../../packages/gates/src/release/publication.ts)再次检查渠道，确保非法标签在打包或上传前失败。

[整仓检查](../../../packages/gates/src/release/release.ts)按发布组执行一次 build、unit、tooling、integration 和所需 smoke，然后分别检查两包的版本、产物、发布一致性与 pack。直接运行 test:\* 脚本避免 test／smoke 包装器再次构建。`--skip-tests` 只跳过测试；`--skip-build` 复用既有产物并跳过构建及逐包检查，不再隐式重建；未跳过的测试仍执行，上传边界校验仍生效。这些是外部发布编排契约，不改变 I01–I12 的产品 authority／generation／namespace 规则。

发布 runner 安装 npm 11.21.0，获准入口拒绝 `^11.21.0 || >=12.2.0` 之外的版本，与 [npm 的可信 dist-tag 要求](https://docs.npmjs.com/trusted-publishers/#managing-dist-tags-with-trusted-publishing)一致。两个包均需已有获准的 publisher，并允许 publish 和 dist-tag 操作；dist-tag 能力默认单独关闭。新包必须先存在，才可配置 publisher。这些账户前置条件不会因 workflow 修改、公开包 metadata 或 `npm whoami` 成功而启用。

[双包发布](../../../packages/gates/src/release/publication.ts)先打包两个产品，在上传前比对 registry 的不可变 integrity，用 candidate tag 发布这些精确 tarball，然后才将两个包推进到请求的渠道。流程回读渠道，并遵守 [latest 保留及包命名空间自举规则](./migration.md)。npm 操作仍不具原子性：第二包上传失败时第一包的 candidate 已可用；第二包渠道推进失败时两个版本已存在，但渠道可能暂时不一致。获准 CI attempt 在 `.reports/release/npm` 保留实际 tarball、预期／观测 integrity、渠道快照与失败阶段；客户端失败后回读 registry integrity 核实实际上传情况。对未变更产物重试时跳过匹配的上传、修复渠道，并拒绝不同的不可变内容。失败 attempt 不会报告为双包成功。这些证据由 publisher 负责，不恢复已移除的通用包体积／逐包 SBOM 报告流程。

两个包均使用 `candidate-${version}`，直接保留共享 Release Version 的原始字符串。Publisher 在打包前拒绝将该 tag 用作目标渠道。只有两包均完成晋升且整组渠道检查全部成功后，才逐包清理 candidate：读取当前指向、拒绝不同版本、执行 `npm dist-tag rm <package> <candidate-tag>`，然后回读确认已不存在。既有发布 receipt 记录每包的 `candidateCleanup` 状态（`pending`、`removed`、`absent` 或 `failed`）及失败信息。清理失败时警告并继续处理另一包；发布保持完成，不回滚，也不新增发布阶段。重跑沿用既有流程重新核对不可变 integrity 与渠道，再跳过已不存在的 candidate、重试剩余清理。其他 candidate 名称及无关 tag 保持不变。Registry 读取和删除是独立操作，因此版本守卫无法原子排除外部在读取与删除之间改写指向。[发布回归](../../../scripts/release/publication.spec.ts)用真实 npm 与受控 HTTP registry 覆盖失败或误导性的清理响应及重试恢复，不证明生产 registry 授权。

元数据可见性默认使用每包三十分钟的单调时钟期限，以容纳上传后的 registry 处理。两个发布命令均接受 `--metadata-timeout <ms>` 和 `--registry-query-timeout <ms>`；`LIMINA_RELEASE_METADATA_TIMEOUT_MS` 与 `LIMINA_RELEASE_REGISTRY_QUERY_TIMEOUT_MS` 为获准 CI 入口配置相同预算。显式选项优先于环境变量，环境变量优先于默认值。输入必须是子进程超时范围内的正整数毫秒，并在发布工作前完成准入。发布中的每次元数据或渠道查询默认使用三十秒进程超时；轮询时按剩余可见性预算缩短查询超时，并拒绝在期限后观测到的结果。E404 仍按五秒间隔轮询；上传及晋升期间的其他读取失败、查询超时及完整性不匹配立即失败。发布 receipt 保留实际生效的预算。既有完整性、双包渠道提升和恢复规则保持不变。实现复用共享 npm executor 与 Node 子进程超时能力，不新增依赖。

[手动发布表单](../../../.github/workflows/publish-npm.yml)提供数字类型的 `metadata_timeout_ms` 与 `registry_query_timeout_ms` 输入，默认分别为 `1800000` 和 `30000`。工作流仅在 npm 发布步骤通过上述环境变量传递输入，因此覆盖值不影响之前的构建、测试或质量步骤。零及其他非法值会进入既有准入检查，不会静默改用默认值。这些预算约束发布读取，不设置整个 Actions job 的期限。dispatch 与 checkout 都必须使用包含超时实现及工作流输入的获准发布提交；仅更新 main 不会更新旧 tag。

两个 npm 包完成核对与渠道更新后，发布工作流直接创建指向两包共享 changelog 的 GitHub release，链接使用 Git 解析的已 checkout 获准提交，而非 dispatch 事件 SHA。本地 release 预览明确说明，GitHub release 由这个手动触发的工作流负责创建。同一 tag 已存在的完整 release 可接受；draft 和查询错误时失败。SBOM 和许可证报告作为 workflow artifacts 保留，不再维护自制 GitHub release 附件流程。发布模块负责的导入标签名称守卫不依赖已删除的迁移 metadata；移动导入标签也不会使其名称可发布。

[文档部署](../../../.github/workflows/deploy-docs.yml)保持单独手动，由 LIMINA_DOCS_DEPLOY_ENABLED=1 和 Production 控制。要求新的获准 tag、HTTPS DOCS_ORIGIN 和独立 Vercel 凭据／project。工作流从既有私有 docs workspace 执行 Vercel CLI，同时将仓库根目录保留为项目 cwd。既有 CLI 版本由 dev catalog 和冻结 lockfile 负责，保留相同的部署安全 overrides；已移除的部署 workspace 继续保持删除。CLI 是 docs 开发依赖，不进入两个发布包。两个工作流保留[迁移前置条件](./migration.md)，本地集成不执行外部操作。

Git 自动触发预览和生产部署时，[Vercel](../../../vercel.json) 独立于 GitHub Actions 运行[构建过滤脚本](../../../scripts/docs/ignore-build.sh)。脚本将当前检出的提交与[该分支上次成功部署的提交](https://vercel.com/docs/environment-variables/system-environment-variables#vercel_git_previous_sha)比较，避免最后一次提交只改代码时漏掉先前的文档变更。分支首次部署或无法比较时继续构建。站点输入未变时，[Vercel 取消构建](https://vercel.com/docs/project-configuration/project-settings#ignored-build-step)，页脚保留已部署的提交号。修改 `docs/` 以外的构建输入时，需同步维护过滤范围，包括站点展示的包版本、冻结依赖安装和隐私检查所需的文件。[回归测试](../../../scripts/docs/vercel.spec.ts)用真实 Git 提交执行配置中的命令。

当 `VERCEL_ENV=preview` 时，[VitePress](../../../docs/.vitepress/config.ts) 使用 `/` 作为 base，各 PR 可直接从各自的部署域名根路径打开。即使设置了 `DOCS_ORIGIN`，预览构建也不生成 sitemap。生产和本地构建使用 `/repos/limina/`，设置 `DOCS_ORIGIN` 后在该路径下生成 sitemap。Senao 将 `https://senao.me/repos/limina/` 转发到 Limina 的 `main` 分支生产部署的根路径。[Vercel](../../../vercel.json) 在生产和预览环境中都支持无扩展名的页面 URL，直接刷新深层页面也能正常加载。

[PR 标题检查](../../../.github/workflows/pr-metadata.yml)使用 `pull_request`，仅授予 `pull-requests: read`，不检出 PR 代码。启用 [GitHub 默认事件策略](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target)的公开仓库会阻止 `pull_request_target`。验证迁移时须按事件区分新检查和目标分支上仍配置的旧触发器。模板收集包／命令／cwd／checker／复现／实际检查。提供英文贡献／安全政策及仅涉及项目的编辑器设置，不自动格式化 fixtures。

跟踪的 [pre-commit 钩子](../../../.husky/pre-commit)在消息校验前调用[暂存区仓库门禁](./gates.md#提交与-ci-入口)。它独立于未暂存修复，检查预期暂存区，阻止许可证策略与配置不一致的提交。

本地提交通过跟踪的 [Husky commit-msg 钩子](../../../.husky/commit-msg)，以 `node packages/gates/src/commit/message.ts "$1"` 直接调用专用的[消息文件入口](../../../packages/gates/src/commit/message.ts)。该入口按共享配置调用 commitlint，执行[提交约定](../../../.github/commit-convention.md)。根 `prepare` 和 `hooks:install` 直接调用 Husky CLI，由其将本地 `core.hooksPath` 配置为 `.husky/_` 并提供 hook 执行层。在 Husky 可用时，安装与执行遵循原生的 `HUSKY=0` 禁用机制。生成的 Husky 文件不受 Git 跟踪。根 `commit:check` 别名通过 `pnpm run commit:check <message-file>` 调用同一入口，支持按 Git cleanup 语义直接检查消息文件。运行时消息文件名归该集成入口所有；仓库没有 `commit` pipeline 或通用流水线参数转发。机械检查保留独立的 50 字符 subject 上限、小写开头、连续正文项目、精确分隔空行、breaking footer、revert 正文及生成的同版本发布消息；禁用冲突的 conventional 行长默认值，以及 merge／fixup／squash 自动忽略。文案语义仍由审查负责，消息文件不会被改写。[工具测试](../../../scripts/git/hooks.spec.ts)覆盖共享 commitlint 配置、CLI 接受／拒绝、Git cleanup、真实提交拒绝时保留 HEAD／index、幂等安装、显式禁用及关联 worktree 中的提交校验，通过 `test:tooling` 进入既有 CI 矩阵；本地执行不证明远程平台验收。产品不变量 I01–I12 不受影响。

管理操作需单独启用 Renovate、受支持的 dependency review／code scanning、私有安全报告、labels、受保护 environments 和 required checks。建议检查：CI Status、Dependency Review、Dependency Audit、Secret Scan、CodeQL、PR Title。本地文件不启用设置，也不证明功能可用。

## 验证归属

基建参照 docs-islands 直接集成到 workflow，不另维护一层基建脚本。根 test:tooling 执行私有门禁包测试，并在[发布边界](../../../scripts/release/publication.spec.ts)保留 bundle license 与历史标签守卫，以及双包 npm integrity／重试覆盖。已移除的 TypeScript 审计解析器与逐包 SBOM 测试随其生产接口退役。安全命令与报告行为归 workflow 所有；本地 shell 实验必须执行实际步骤，不另写一套解析器。报告与外部服务仍在 .limina 权威之外，因此产品不变量 I01–I12 不受影响。Build／tooling／unit／integration／smoke／typecheck／check／package／lint／format／docs 门禁仍适用；本地结果不证明 Actions 上的 Syft／Gitleaks 执行、远程平台验收、发布或部署。

[Release CLI 回归](../../../scripts/release/cli.spec.ts)覆盖正式版与预发布计划在没有启用变量时进入正常预检，并保留本地 provenance 要求。Workflow 配置回归保留手动 dispatch、仓库范围和 Release environment。这些属于外部发布契约，产品不变量 I01–I12 不变。

[Tag CLI 回归](../../../scripts/release/check-tag-cli.spec.ts)在缺少迁移 metadata 时使用真实 Git 标签，覆盖完整公开源码发布组、checkout 身份与 main 祖先关系。[发布 workflow 回归](../../../scripts/release/workflow.spec.ts)在受控 GitHub CLI 响应下执行实际 Bash 步骤，检查共享 changelog 存在于链接提交；Windows 跳过该 Bash 路径，因为此 Ubuntu 发布任务不在 Windows 上运行。[Changelog 覆盖](../../../scripts/release/shared.spec.ts)保护非空内容渲染及历史链接保留。

发布回归还用成功、错误 SHA／branch／event、provenance 事件 SHA 不符、pending、失败／取消／skipped、缺失及查询失败响应执行实际精确 SHA Bash 门禁；获准 CLI 在包操作前拒绝不支持可信 dist-tag 的 npm 版本。本地 HTTP registry 覆盖部分上传／渠道推进后的恢复、tarball 证据保留、上传已被接受但客户端收到失败响应、收到成功响应但渠道缺失、不可变内容不一致，以及 beta 推进时保持 `latest`。这个夹具证明编排行为，不证明 npm 账户授权或真实 registry 发布。

每个 [registry 恢复用例](../../../scripts/release/publication.spec.ts)都使用独立的最小 workspace，两个包保持同一版本。Intel macOS 验证作业最多同时运行四个独立的 registry 用例，其他环境最多同时运行两个。每个用例使用独立的端口、npm 缓存、发布时钟和证据目录。模拟请求挂起的用例单独串行运行，以隔离时限检查。用例通过真实 npm 打包并上传到本地 HTTP registry，检查 tarball 完整性、渠道状态和重试行为。Windows 上的[恢复用例](https://github.com/senaoxi/limina/actions/runs/37103605023/job/111147752777)和[上传命令](https://github.com/senaoxi/limina/actions/runs/48781131340/job/149973015260)都曾因运行时限而中断。遵循[测试运行时限规则](./development-workflow.md#验证与交付)，由发布器执行自身的 registry 请求和可见性时限。[打包消费者测试](../../../smoke/helpers.ts)使用实际构建的产品 tarball。
