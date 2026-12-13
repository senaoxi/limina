# 开发与验收工作流

[English](../development-workflow.md) | [简体中文](./development-workflow.md)

本页负责仓库设置、编辑边界、路径测试约定与本地验收。修改文件或运行仓库命令前读取适用章节。[架构 workflow](./architecture-workflow.md)负责 invariant impact 与语义 review；[迁移记录](./migration.md)负责本地迁移范围与外部验收门禁。

## 设置与构建

使用 [`packageManager`](../../../package.json) 固定的 pnpm 版本；版本与兼容策略由[工具链记录](./technology-stack.md)负责。显式运行 `pnpm install --frozen-lockfile` 安装，禁止复制旧 `node_modules`。`verifyDepsBeforeRun: error` 会拒绝不同步的安装状态，因此依赖同步须显式执行。

[根脚本](../../../package.json)定义构建顺序。`pnpm run build:tools` 先编译私有门禁包，再编译构建工具；`pnpm run build` 构建这些工具与两个产品。`test` 在单元、工具和 integration 测试前构建；`smoke` 在打包消费者测试前构建。`docs:build` 使用本地构建和提交信息构建双语文档。各环境的 base URL 见[基建记录](./infrastructure.md#外部门禁与协作)。

`@limina/gates` 的 ESLint 与 release 导出加载编译产物。共享配置或规则变化后，先从当前源码重建工具，再检查 ESLint 生效配置；产品验收还需要后续产品构建。对代表性的生产、声明、测试和脚本文件使用实际根配置。最终配置检查仅证明组合结果；直接 lint 样例与底层工具检查补充 Limina 自身检查编排，并帮助发现旧构建产物。

## 实现前发现约束

机器检查是可执行约束的权威判定，但会实质缩小有效设计空间的约束必须在实现前可见。选择架构或实现路径前，读取适用的 Agent 指令与项目上下文，并识别会影响 ownership、依赖方向、public/internal 边界、生成源码 authority、兼容性或必需 workflow 的约束。

- 精确 predicate、阈值与拒绝逻辑保留在类型、测试、lint、脚本或 CI 中，不在 prose 中复制实现细节。
- 若遗漏某个机器约束会导致实质不同的实现或大量返工，同时在其所属 Agent 指令或 PCR 中保留该约束的持久设计意图。每项 prose 规则只保留一个 owner，通过路由引用，不跨文件复制。
- 纯机械、局部且失败后修复成本很低的约束可以只由 check 持有。
- 若门禁暴露了此前未记录的设计约束，先修复当前改动；当该约束具有持久价值时，在同一改动中更新对应 prose owner。Prose 用于提前指导决策，但不能替代 executable guard；若 prose 与 enforcement 不一致，判断哪一侧过期并修正。

## 编辑边界

编辑前检查 Git 状态，保留无关的 staged、unstaged 与 untracked 工作。记录目标文件基线，写入前复核，避免覆盖并行修改。不得手工编辑生成的 `dist`、`.limina`、声明或缓存。保留受管理标记与生成内容。

依赖版本放在 [workspace catalog](../../../pnpm-workspace.yaml) 中，lockfile 通过 pnpm 生成。新增或替换第三方包前遵循[依赖准入](./dependency-admission.md)。不得新增 reason-field 治理例外；报告具体 issue 与替代方案，由用户决定。

按[职责与生命周期](./architecture.md#实现内聚与边界)审查结构，不设文件数量或行数目标。合并或移动实现前，追踪静态／类型／动态导入、包映射、构建与进程入口、相对资源路径、测试发现及文档消费者。保持运行时初始化、模块状态、错误／Promise 身份以及自有／借用资源清理。独立能力边界即使文件很小也应保留；仅在转发层不提供合同时移除。行为保持的移动不能成为改变失败状态、权限、缓存身份或失效条件的理由。

修改测试时使用 [test-audit](../../skills/test-audit/SKILL.md)。保留 fixture 的仓库边界与刻意无效的内容；lint 或格式修复不能消除 fixture 所验证的条件。

## 测试中的 portable path

Limina 绝对路径值是 canonical portable path，在所有平台使用 `/` 分隔符。文件系统和进程输入需要平台原生行为时保留 `node:path`。

规范化物理输入时保留 `C:/` 等 Windows 绝对盘符根目录。Resolver 的祖先查询可能到达另一卷的盘符根目录；将其重写为 `/C:` 会检查另一条路径，并错误报告 analysis input drift。[路径回归](../../../packages/limina/src/__tests__/path.spec.ts)覆盖直接和经父目录遍历到达的盘符根目录，同时保留 POSIX 路径。

fixture 需要将预期路径与 resolver realpath 比较时，应先通过 `realpathSync.native()` 规范化临时根目录，再创建 fixture path resolver。Windows 短文件名别名可能保留在 `realpathSync()` 的结果中，而 resolver 使用原生长路径。[Analysis-cache 回归](../../../packages/limina/src/__tests__/analysis-cache.spec.ts)在 exports 条件顺序变化前后保留目标路径精确相等断言。

[语义修复 fixture](../../../packages/limina/src/__tests__/helpers/semantic-repair.ts)、[type-evidence fixture](../../../packages/limina/src/__tests__/type-evidence.spec.ts)和[打包消费者](../../../smoke/helpers.ts)也使用原生 realpath。直接构造 fixture project descriptor 时，须在创建编译器 Program 前将配置路径和 root 文件名规范化为 portable path；否则即使解析到同一源码，Windows 反斜杠仍会使精确 root membership 比较失效。保留请求的已证明 absence 断言，不接受 unknown evidence 来替代。

生产文件候选进入以路径为键的 Set 或 Map 前，必须具有一致的 portable 表示。[`eslint.config.mjs`](../../../eslint.config.mjs) 中限定范围的 `no-restricted-imports` 防止框架配置发现使用原生路径构造器；[配置测试](../../../packages/limina/src/__tests__/framework-config-inputs.spec.ts)通过真实 collector 验证混合分隔符。与宿主无关的词法回归应显式使用 `path.win32`／`path.posix` 输入及编译器 Host 大小写策略。Type-evidence suite 对两种路径形式和大小写策略构造真实 Program：root 保留已证明的 absence，已解析但缺少 composite scope 的非 root 仍为 unknown。这些测试不证明 Windows 文件系统、loader 或子进程行为。OS 边界的原生路径、模块标识符／file URL、词法比较键及物理身份证据是不同契约，不应统一 lowercase、realpath 或交给同一个 normalize 函数。

将本地 CLI 入口传给子进程前，用 Node 的 `fileURLToPath()` 转换 file URL。URL 的 `pathname` 会保留 Windows 盘符 URL 的前导斜杠及百分号编码字符，因此不是原生文件系统路径。[配置模块缓存测试](../../../packages/limina/src/__tests__/config-module-cache.spec.ts)在发布 incomplete 快照后，保留真实 JSON／NDJSON 查询子进程。

将本地 ESM preload 传给 `--import` 时，使用 `pathToFileURL(path).href`。否则 Windows 盘符路径会在 CLI 执行前触发 Node 不支持 URL scheme 的错误。[进程缓存 integration 回归](../../../packages/limina/integration/tests/config-process-cache.spec.ts)保留 `--require` 的原生路径与裸包 import，并断言配置求值或快照替换前的启动准入拒绝。

- 不得将 Limina 路径值与原始 `node:path` 的 `join`、`resolve`、`relative`、`normalize`、`dirname` 或 `format` 结果直接比较。
- fixture 所属的绝对路径使用 `fixture.path(...)`；其他比较通过[路径 helper](../../../packages/limina/src/__tests__/helpers/path.ts)规范化。
- 相对路径断言使用 `toPortableRelativePath()` 或 `toPortableRelativePaths()`。
- 暴露 `rootDir` 的新测试 fixture 应同时暴露由 `createFixturePathResolver()` 创建的 `path(...segments)` resolver。

[Portable-path comparison ESLint 规则](../../../packages/gates/src/eslint/plugins/portable-path-plugin/rules/portable-path-comparison-rule.ts)是有意设置的 guardrail。不得为使路径断言通过而禁用规则，应规范化比较值。[Helper 测试](../../../packages/limina/src/__tests__/helpers/path.spec.ts)与[规则测试](../../../packages/gates/src/eslint/plugins/portable-path-plugin/__tests__/portable-path-comparison-rule.spec.ts)覆盖这一可执行边界。

[仓库门禁](./gates.md)包负责可执行的仓库检查。提交前，跟踪的 pre-commit 钩子通过 `gates:staged` 审查实际暂存区；`gates:check` 审查工作区，并由 CI 必需执行。注释不能确立配置一致性。

## 验证与交付

[CLI 测试](../../../packages/limina/src/__tests__/cli.spec.ts)为 `rootDir` 越界、继承 `outFile` 和编译器不可用三组用例各预留每例 60 秒。前两组的受管构建在 [Intel macOS](https://github.com/senaoxi/limina/actions/runs/49068091146/job/150936605392) 上超过 30 秒。保留隔离 CLI，并检查编译器未启动、未生成输出且外部标记文件未变。第三组在 [Windows](https://github.com/senaoxi/limina/actions/runs/49068091146/job/150936605399) 上超过 30 秒。三个新进程须使用相同的加载钩子，帮助和已保存的问题查询要成功，普通 `check` 要报告编译器不可用。

[嵌套包测试](../../../packages/limina/src/__tests__/full-analysis-cache.spec.ts)分别用独立夹具验证拒绝、新增和移除边界。原先合并七次进程启动的用例在 [Intel macOS 和 Node 22](https://github.com/senaoxi/limina/actions/runs/49017882605/job/150774323147) 上耗时 83.7 秒。每例最多启动四个独立进程，时限 60 秒。拒绝后须保留已恢复的索引。两种有效变更都要核对两项失效原因，并与禁用缓存的运行结果比较。移除用例须先在同一缓存中新增边界。

[指定源配置的 `checker build` CLI 测试](../../../packages/limina/src/__tests__/cli.spec.ts)在同一作业中超过 30 秒，因此为数值导出设置 `noLib`，时限为 60 秒。保留隔离 CLI、构建成功断言和编译器 shim 收到的生成声明项目路径。

每个[图配置输入移除用例](../../../packages/limina/src/__tests__/full-analysis-cache.spec.ts)的时限为 60 秒。在 [Intel macOS 和 Node 22](https://github.com/senaoxi/limina/actions/runs/48991721924/job/150689670323) 上，移除 `extends` 祖先的用例耗时 32 秒，重新纳入叶项目的用例耗时 45 秒。保留访问同一缓存的三到四个独立进程，区分已不再使用的输入和仍被 `extends` 引用的输入。

[隔离 CLI 缺少 Knip 的用例](../../../packages/limina/src/__tests__/cli.spec.ts)在 [Windows 和 Node 22](https://github.com/senaoxi/limina/actions/runs/48991721924/job/150689670355) 上超过 40 秒，时限改为 60 秒。两次调用必须使用同一份 fixture：`source check` 失败时 Source 快照仍为 `not-run`，下一进程必须能按调用 ID 查到该失败。

[CLI 快照写入失败用例](../../../packages/limina/src/__tests__/cli.spec.ts)在 [Intel macOS 和 Node 22](https://github.com/senaoxi/limina/actions/runs/48955299591/job/150573562478) 上超过 15 秒后，改用测试套件默认的 30 秒时限。保留真实 CLI、占用报告路径的目录，以及流程关闭且失败只报告一次的断言。

三个[缓存恢复用例](../../../packages/limina/src/__tests__/full-analysis-cache.spec.ts)各为三个独立进程留出 60 秒。在 Intel macOS 上，[模块解析用例超过 30 秒，托管产物构建用例耗时 28 秒](https://github.com/senaoxi/limina/actions/runs/48955299591/job/150573562478)，[独立构建用例超过 30 秒](https://github.com/senaoxi/limina/actions/runs/48960189143/job/150589260436)。保留冷启动发布、命中磁盘缓存时解析器调用次数为零，以及等长修改清单并恢复原 mtime 后拒绝复用的断言。托管构建后，下一个进程必须能恢复源项目上下文和两个输出投影，且不重新创建 Program。独立构建两次都必须生成产物，冷启动不创建缓存，复用已准备的快照时不改变其字节或 mtime。这些时限只适用于测试。

同一缓存套件中的 JSDoc 损坏矩阵为四个新进程预留 60 秒：冷启动发布、首次恢复、存储损坏后的修复，以及修复快照的再次恢复。其中两个用例在 [Intel macOS / Node 22](https://github.com/senaoxi/limina/actions/runs/48966632248/job/150609588223) 上超过了 30 秒。保留所有损坏变体、首次恢复的正向对照、损坏上下文拒绝、图语义相等、新 revision，以及不创建 Program 或改变快照的最终恢复。[CLI 工作流合同](../../../packages/limina/src/__tests__/cli-check-contract.spec.ts)将具名选择、内置 graph 检查和缺失 pipeline 拒绝拆为使用新 fixture 的独立用例，每例只调用一次 CLI。原来合并五次调用的用例在 [Windows / Node 22](https://github.com/senaoxi/limina/actions/runs/48966632248/job/150609588297) 上超过了 30 秒。保留两个工作流名称、命令执行标记及精确的缺失 pipeline 诊断；每例与子进程的时限保持不变。

[Generated-graph 测试](../../../packages/limina/src/__tests__/generated-graph.spec.ts)将共享声明的歧义选择、consumer reference 冲突和 owner reference 冲突分成使用新 fixture 的独立用例，每例最多准备两次 graph。原组合用例在 macOS CI 超过 30 秒。保留默认标准库、显式选择成功及实际生成映射的断言。引用顺序选错所有者时拒绝，隐式引用重复所选所有者时允许。保持原有单例时限。

[CLI 测试](../../../packages/limina/src/__tests__/cli.spec.ts)中的输出隐藏用例为数值导出 fixture 省略默认标准库。其编译器 shim 用于观察进程报告。断言退出状态和输出隐藏之前，检查 shim 的启动标记，防止较早的准备失败让测试误通过。保留真实的隔离 CLI 和编译器进程。精简后的 fixture 在 [Windows CI](https://github.com/senaoxi/limina/actions/runs/48818403608/job/150105639366) 仍超过 30 秒，因此该用例的时限为 60 秒。

[CLI 测试](../../../packages/limina/src/__tests__/cli.spec.ts)的内部运行目录用例也为数值导出设置 `noLib`。它们通过真实 CLI 检查 build-info 和声明目录中的链接在编译器 shim 启动前被拒绝。保留外部标记文件、目录内容断言及 30 秒时限。

同一 CLI 套件中的受管输出构建成功用例为数值导出设置 `noLib`，并给隔离的 CLI 和编译器 shim 预留 60 秒。[Windows CI](https://github.com/senaoxi/limina/actions/runs/44591937530/job/135804859785)曾触发原先的 30 秒时限。用例仍验证构建成功及 shim 收到的确切生成输出配置参数。公开 `checker build -w` 参数透传用例在 Windows CI 同样超过 30 秒后，也使用相同的 `noLib` fixture 和 60 秒预算；它仍要求 shim 收到 `--watch` 和 `--preserveWatchOutput`。

[Astro LRU 回放测试](../../../packages/limina/src/__tests__/astro-semantic-toolchain.spec.ts)须在同一管理器中准备五个项目，让首个项目从容量为四的缓存中淘汰。首个项目加载 `lib.es5.d.ts`，以验证跨工具链的 Program 读取回放。其余四个数值导出项目设置 `noLib`。该用例在 [Intel macOS](https://github.com/senaoxi/limina/actions/runs/49079705417/job/150973178974) 上耗时 33.3 秒，时限为 60 秒。保留运行时依赖、未加载文件拒绝和回放不再物化上下文的断言。

[Generated-graph 测试](../../../packages/limina/src/__tests__/generated-graph.spec.ts)中的 Astro owner 路由用例将显式 Astro scope 与自动配置推断分成使用新 fixture 的独立用例，每例只准备一次 graph，并为纯文本和布尔导出项目省略默认标准库。原组合用例在 Windows CI 超过其 120 秒时限。每例保持 120 秒预算、真实的 Astro、Svelte 和 Vue 工具链、全部五条精确的 framework-schedule 与 declaration-provider 关系，以及 Astro 最终 owner；自动推断用例还保留来自配置的 authority 和零推断歧义断言。

[外部库缓存测试](../../../packages/limina/src/__tests__/external-library-checker-qualification.spec.ts)为执行器替换和 Native API 缺失分别使用新夹具。执行器用例先验证暖跑语义事实复用，再要求替换执行器后重新收集事实，并保留 tsgo 执行成功和失败的对照。API 缺失用例使用真实 tsgo 二进制文件构建并验证事实复用，期间修改未使用的观察器文件。每例最多启动三个 runner，时限为 60 秒，因为成功的执行器替换用例和 API 缺失用例在 [Windows CI](https://github.com/senaoxi/limina/actions/runs/48807667657/job/150073137459) 上超过了 30 秒。每个子进程仍受 20 秒超时限制。

真实 HTTP timeout fixture 的客户端预算须容纳首次客户端初始化与进程调度，服务端延迟须大于该预算。[Metadata](../../../packages/limina/fixtures/detectors/release/registry-metadata-timeout/case.mts) 与 [tarball](../../../packages/limina/fixtures/detectors/release/registry-tarball-timeout/case.mts) timeout fixture 保留精确的请求次数与身份断言，以及包含配置预算的类型化 timeout evidence。同步调整两个时序输入时，仍保留刻意超时的条件；生产时限与 test runner deadline 保持独立。

从[根清单](../../../package.json)与所属 package 的 `package.json` 查找可用脚本。按改动运行相关的 `test:unit`、`test:tooling`、`test:integration`、`test:smoke`、`docs:build`、`typecheck`、`check` 和 `lint:packages` 脚本，同时遵循适用的 package 指令。若某项相关窄检查的失败会推翻当前实现路径，应在受影响边界首次可验证时就运行，不要把反馈延迟到 commit 或交付阶段；最终验收仍须对完整改动重新运行所有必需门禁。

- 修改 Limina 测试或路径行为后，运行 `pnpm run test:unit`、`pnpm run typecheck`、`pnpm run lint:check`，并对修改文件运行 `git diff --check`。
- 涉及 governed production source/config 的改动，运行 `pnpm run check`；失败后检查 `pnpm exec limina check --issues --format json`。
- 涉及测试或 executable guard 时，运行必需的 unit、typecheck 与 lint 检查。
- `lint:check` 和 `format:check` 是只读检查，修改须显式使用 `lint:fix` 与 `format:write`。
- 仅修改 PCR 时，检查格式、完整中英文内容一致性、本地链接、标题与源码锚点、相关语义证据及 Git 边界，不自动要求完整 build、package 或 release。遵循[双语维护](./README.md#双语发布与维护)及[写入与隐私复核](./README.md#写入与隐私复核)，包括 `pnpm run docs:privacy --context-records .agents/docs`。

将相互独立的跨进程损坏 gate 分成使用新 fixture 和正向恢复控制的独立用例。[配置模块缓存回归](../../../packages/limina/src/__tests__/config-module-cache.spec.ts)此前把九个 gate 与二十次 runner 启动放入同一个用例，在 Linux、macOS 和 Windows CI 超过未调整的单例时限。每个 gate 仍断言拒绝原因、不采用旧输入、适用时跳过旧模型 validation，以及冷发布后的再次恢复。

[标准库投影回归](../../../packages/limina/src/__tests__/library-projection.spec.ts)分别覆盖未变化时的恢复、更高优先级替换后的跨进程失效，以及失效后发布的新事实复用。各自使用新 fixture、精确的库选择检查，每例最多启动两个 runner。发布对照在同一个子进程内通过分别 dispose 的 manager 建立和替换绑定，再用新的子进程验证恢复及库选择身份；独立的失效用例仍保留真实进程边界。这三个用例使用 60 秒预算，因为 Windows CI 中即使只有两次真实 Node／TypeScript 启动也超过了 30 秒。全局测试时限保持不变。Teardown 在删除工作目录前终止并等待尚未结束的子进程，避免超时清理与仍在运行的 Windows 进程竞争。

[Full-analysis-cache](../../../packages/limina/src/__tests__/full-analysis-cache.spec.ts) 的声明治理用例省略本地声明输入不使用的默认标准库，同时保留 Coverage、显式选择、独立 types 贡献及 owner 检查选项变更后的重建与恢复断言。每例三到五次新 runner 启动及候选 Checker 进程使用 60 秒预算。[Execution-admission](../../../packages/limina/src/__tests__/execution-admission.spec.ts) 中真实 CommonJS 受管刷新用例也为 Node loader 与框架 generation 使用 60 秒，其余用例保留既有预算。[Vue 缓存回归](../../../packages/limina/src/__tests__/vue-analysis-cache.spec.ts) 将 Pending 出现／消失与 output target 恢复／变化分别放入新 fixture，每例两到三次 runner 启动，继续使用既有 60 秒预算。Adapter 版本拒绝保留冷启动 seed 及重建后的恢复控制；普通未变化恢复已有独立覆盖。这些 fixture 调整保留真实进程边界与语义拒绝控制，不改变生产执行时限。

[执行输入交接 fixture](../../../packages/limina/src/__tests__/execution-input-handoff.spec.ts)使用 `noLib: true`，保留既有空 `types` 列表。四个项目只使用基础类型与本地声明；反复发现标准库与受管输出 receipt 合同无关，且已在 Windows CI 超过 30 秒。保留相同的每例时限、源码漂移及相关输出拒绝控制、无关输出接纳、独立 target 并发与刷新发布屏障。生产输入验证及标准库专项测试保持既有行为。

[Windows / Node 22 分片 4](https://github.com/senaoxi/limina/actions/runs/44685298583/job/136120001962)中的两个 [Vue 缓存用例](../../../packages/limina/src/__tests__/vue-analysis-cache.spec.ts)和 [Astro 导出用例](../../../packages/limina/src/__tests__/full-analysis-cache.spec.ts)超过了 60 秒。Vue 归属迁移和最后一条导入移除的 fixture 为数值源码项目省略默认标准库。归属迁移保留 60 秒时限、精确引用断言和强制冷分析对照。导入移除用例为四次新进程和变更前后两次 warm 恢复预留 90 秒。Astro 导出用例为图检查和两次独立导出预留 120 秒，保留导出相等及只读快照字节不变的断言。

[Windows / Node 22 分片 2](https://github.com/senaoxi/limina/actions/runs/44685298583/job/136120001968)中的 [Astro 执行作用域用例](../../../packages/limina/src/__tests__/framework-analysis-cache.spec.ts)超过了 30 秒。纯文本组件和数值 companion 省略默认标准库，两次独立进程使用 60 秒时限。保留跨进程 Native 事实复用、当前根文件和配置身份，以及执行作用域漂移拒绝断言。Svelte 与全局测试时限沿用既有配置。

[Checker 执行测试](../../../packages/limina/src/__tests__/typecheck.spec.ts)中的 Svelte target 排除和物化后重规划用例，为仅含文本的组件使用 `noLib: true` 和空 `types`。这些用例负责 target 选择、局部受管配置移除、package root 变化及 receipt 新鲜度；注入的 runner 不检查标准库诊断。排除和 add-replan 用例曾在 macOS CI 超过 30 秒；省去无关的默认标准库发现可减少多轮真实 Svelte generation 的工作量，同时保留原时限。保留真实框架转换、两个 manager、全部 target/cwd 断言及 stale-receipt 负向控制。[缓存回归](../../../packages/limina/src/__tests__/vue-analysis-cache.spec.ts)的 Vue 引用擦除用例先保存合格事实，再从磁盘生成配置擦除引用，部分用例同时擦除根文件。下一次运行重新生成配置，核对实际字节与 provider。每例在 60 秒内启动两个独立 runner。

[CI Git 路径 fixture](../../../packages/gates/src/ci/ci.spec.ts)通过 `mktree -z` 和 `commit-tree` 创建包含控制字符的文件名。Git for Windows 即使通过 `update-index --index-info` 也可能拒绝这些路径，输出忽略路径的诊断却以成功状态退出。Tree object 保留真实 NUL 分隔 diff，无须创建 Windows 不允许的工作树路径，也不关闭路径保护。保留 rename 两端、净回退、新目录及格式错误／特殊 entry 拒绝断言。本地 object 协议重放不替代原生 Windows 验收。

[循环具名 wrapper 迁移](../../../packages/migrate/src/__tests__/migration-topology.spec.ts)和 [JSONC 保留用例](../../../packages/migrate/src/__tests__/migration.spec.ts)各为两次迁移留出 60 秒，每次迁移都用独立进程运行 `check` 和 `graph`。两例在 [Intel macOS 和 Node 22](https://github.com/senaoxi/limina/actions/runs/48991721924/job/150689670226) 上均超过 30 秒。循环场景保留两个源码成员和真实 CLI 重跑，仅为数值导出的叶项目（包括独立的正常兄弟项目）设置 `noLib: true` 和空 `types`，省去标准库发现。JSONC 用例保留 CRLF、注释、重复字段和第二次迁移后的逐字节比较。

独立的默认／具名 solution 展开用例保留普通标准库及两次完整迁移，每次均由新的 `check` 与 `graph` 进程验证。该用例使用 60 秒预算以容纳四进程合同：[Windows CI](https://github.com/senaoxi/limina/actions/runs/41019655628/job/123943833401)完成首次迁移，但在 30.014 秒时中断了幂等重跑。保留两项 implicit reference、展开后的 wrapper 成员、schema 接纳、输入消费及文件未变化断言。全局测试时限与生产 verifier 行为不变。

fixture 转换 `load` Hook 返回的二进制源码前，先按 UTF-8 解码。Node 22.18.0 和 24.11.0 可能返回 `Uint8Array`；`String(source)` 会生成逗号分隔的字节值，而非 JavaScript 文本，导致配置导出丢失。配置模块缓存回归保留字符串源码，通过 `TextDecoder` 解码二进制源码，并在断言 warm 恢复前确认新发布的源码来源及摘要。旧快照的 complete 状态本身不能证明转换后的配置已发布。将转换开关的两个方向放入使用新 fixture 的独立用例，各自保留变更前后的正向恢复控制，使四次 runner 启动能在未调整的单例时限内完成。

[实现引用映射回归](../../../packages/limina/src/__tests__/implementation-reference-mapping.spec.ts)仅通过 `skipDefaultLibCheck` 跳过默认库诊断。只有精确别名归属参数表为图物化和真实的 `tsc -b` 或 `vue-tsc -b` 构建留出 60 秒。显式指定 Vue 的用例在 [Intel macOS 和 Node 22](https://github.com/senaoxi/limina/actions/runs/48991721924/job/150689670323) 上超过 30 秒。保留真实 Vue 声明、应用／模板检查、产物独立性和恢复映射拒绝断言。其他映射用例仍限时 30 秒。默认库检查继续由 library projection 回归负责；不启用 `skipLibCheck`。

[Checker 执行测试](../../../packages/limina/src/__tests__/typecheck.spec.ts)中的框架工具缺失用例，为只导出数值的项目使用 ES5 标准库和空 `types` 列表。它保留两次真实生产者编译器执行及随后对框架工具缺失的拒绝，沿用每例 30 秒时限。超出这些输入所需范围的默认标准库发现与该合同无关；缺失工具控制和生产时限均未放宽。

[混合 Svelte 生产者集成用例](../../../packages/limina/integration/tests/mixed-svelte-producers.spec.ts)为每次真实 CLI 调用设置 180 秒 watchdog，整个用例使用 420 秒以容纳两次调用、setup 和 cleanup。[Windows / Node 22 CI 日志](https://github.com/senaoxi/limina/actions/runs/41402156307/job/125136109626)中，全部五个 Svelte 检查及 Source 检查均已通过，但在原有 120 秒子进程预算下于 122.318 秒停止。先检查 `timedOut`，再检查退出码：Windows 进程树终止可能返回退出码 1，却没有 checker 诊断。保留八个项目的关系、全部五个框架 target、严格标准库检查、缺失输出修复和新的 invocation。这些夹具预算不改变生产时限或其他用例；本地受控终止与计时不证明原生 Windows 验收。

交付或获授权提交前复核预期 diff。PCR 与保存的审计结果按 [project-context-writing](../../skills/project-context-writing/SKILL.md) 复核两种语言的隐私与技术含义；凭据只报告位置／类别。最后运行 `git diff --check`、检查 Git 状态，并明确列出已执行和未执行的验证，包括失败与剩余不确定性。本地成功不代表满足[迁移与外部门禁](./migration.md)。
