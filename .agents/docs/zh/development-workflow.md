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

## 回放增量检查

执行 `pnpm run build` 后，在仓库根目录使用[回放工具](../../../packages/limina/integration/incremental/run.ts)。工具使用已构建的 CLI、真实文件和独立的临时工作区。采集期间保持构建产物不变。每次指定一个尚不存在的输出目录，或省略 `--output` 让工具分配目录。[集成测试](../../../packages/limina/integration/tests/incremental.spec.ts)会执行一组代表性场景。

```sh
pnpm run test:incremental --list
pnpm run test:incremental --list --suite routing-check
pnpm run test:incremental inspect ../profiles
pnpm run test:incremental --suite imports-source --suite extends-proof
pnpm run test:incremental --output ../before
pnpm run test:incremental --output ../after
pnpm run test:incremental verify ../after
pnpm run test:incremental compare ../before ../after
pnpm run test:incremental --mode disk --output ../disk
```

先用 `--list --suite 名称` 查看每步命令、是否强制刷新、按顺序执行的文件变更。套件后缀选择 `check`、`graph`、`source` 或 `proof`。`switch` 在同一工作区交替执行不同命令。

| 套件                                             | 核对内容                                                                      |
| ------------------------------------------------ | ----------------------------------------------------------------------------- |
| `main`、`identity`、`declaration`                | 对照未修改时的结果，分别观察修改函数体、原样重写、增加日志和修改声明。        |
| `runtime`                                        | 修改 C，统计 A 的运行时依赖收集次数。破坏并修复 A 的工作区导入，再次修改 C。  |
| `imports`、`chain`、`routing`                    | 追踪查询复用、实际解析目标、多个 `extends` 的优先级、图边变化和传播停止位置。 |
| `extends`、`preset`、`solution`                  | 检查嵌套缺失候选、包内预设、solution 成员关系、目标移除和恢复。               |
| `ownership`、`membership`、`arrival`、`manifest` | 检查根文件归属转移、工作区选择、包边界、导出和依赖声明。                      |
| `policy`、`knip`、`switch`                       | 核对缓存策略、包扫描范围，以及不同命令能否消费先前的结果。                    |
| `typed`                                          | 区分配置依赖与受管源码，检查根项目移除和恢复时的 Proof 覆盖。                 |
| `batch`、`burst`、`malformed`                    | 检查策略不变时的混合变更、一次检查前连续保存、输入无效后的恢复。              |

`verify` 用当前[行为预期](../../../packages/limina/integration/incremental/expectations.ts)复核原始记录，不重跑 CLI，也不改动记录。它逐步核对场景输入，包括中间写入和初始工作区。输入序列变更后需要重新采集。保留原始失败报告，可以区分修订预期和修复实现。

在 `typed-check` 中，同样修改 `shared/policy.ts`，结果取决于它的角色。`limina.config.ts` 仍导入它时，修改会改变治理策略。移除导入后再修改，只有根项目需要新建 Program，所有 Memo 仍可复用。此时删除根 `tsconfig.json`，两个 TypeScript 文件都会失去覆盖。在 `typed-source` 中，移除导入后的修改会提交 Source 检查点。查看 `project-probes.ownership`，可以找到内容未改、归属发生变化的文件。

[磁盘契约](../../../packages/limina/integration/incremental/disk-contract.ts)逐项目检查已解析配置的复用范围和拒绝原因。例如在 `imports-source` 中，把 A 的 `value + 1` 改为 `value + 2` 可以复用 A、B、C 的配置，给 A 新增根文件则只会让 A 的配置失效。跳过查找和核对旧输入后拒绝复用，可能产生相同的解析次数。契约分别检查这两条路径，并单独核对 Program 创建和原生模块解析。

要检查实际编辑，先把 [CLI 报告](../../../docs/zh/cli.md#追踪一次增量检查)保存到单独的目录。把目录或各个 JSON 文件传给 [`inspect`](../../../packages/limina/integration/incremental/inspect.ts)。工具按 Daemon 事件流分组，在组内按序号排列命令。找不到生产者、关联错误或序号不连续都会让该组检查失败。不同事件流和仅有本地事件的报告没有共同的时钟。检查实际报告可以核对证据的完整性，缺少独立的冷启动对照。用 `work.transport` 对照[运行记录器](../../../packages/limina/src/execution/run-recorder.ts)在接收最后一条追踪回复前生成的 CLI 摘要。额外的 IPC 调用属于工作量变化。计时和编码字节数仅供观察。连接失败后转到本地执行时，查看 `work.fallback`。对于完整 CLI 报告，`ipcByMessage` 会按消息类型汇总命令级指标。调用次数只计请求，字节数包括请求帧和回复帧，往返时间可能重叠。与较早生成的 CLI 摘要对账时，单列 `end-command`、`command-ended` 和 `response-timing`。

在记录 `before` 和 `after` 之间重新构建候选版本。`disk` 模式另录一对。默认每条[场景序列](../../../packages/limina/integration/incremental/scenarios.ts)共用一个 Daemon。回放关闭后台预热，让空闲兼容性轮询避开配置临时失效的步骤。[Daemon 集成测试](../../../packages/limina/integration/tests/daemon.spec.ts)单独覆盖后台工作和进程退出。磁盘模式关闭 Daemon，在多个 CLI 进程间保留输入和产物。每步还会在另一个干净目录用相同的最终输入执行一次不带追踪的冷启动对照。`--no-cold` 会省略这项独立检查。

从 `summary.json` 查看每步变更、实际工作、规则目标和实测耗时。`failures.json` 区分回放失败、追踪证据不完整、计划之外的输入和行为断言失败。`input` 表示监听器报告的目录不属于本步新增文件的任一上级目录。先核对变更日志和项目实际动作，再判断额外工作是否由脚本中的改动引起。保留本轮记录，在新工作区复跑。历史中断时，后续步骤标记为未检查。行为断言失败后仍可比较原始记录。查看 `invalid` 中未参与比较的历史、`diffs` 中的结构差异，以及 `variations` 中的通知差异和首次命中前的探测次数。各套件文件保留能取得的两端事件流、规范化的问题明细和 CLI 退出结果。增量构建失败时 TypeScript 可能产出不同的文件，因此单列其底层退出码。即使诊断一致，也要先核对已选、实际存在和激活的成员及其配置，再判断治理覆盖范围。

运行 `arrival-check`、`arrival-graph`、`arrival-source` 和 `arrival-proof`。新增成员缺少 `extends` 目标时应连续两次报告 TS5083，修复后恢复，随后移除该成员，整个过程无需强制重置。核对其他项目的复用和退出的 Memo 目标。`main` 只移除 B 的清单，B 的配置仍由根包管辖。`batch` 同时移除 D 和它的配置，两者都应退出。回放期间关闭空闲预热。用 [Daemon 检查](../../../packages/limina/integration/tests/daemon-check.spec.ts)核对同时编辑已有文件触发的预热。

用 `profile.ipc` 逐请求核对 `client-summary` 的调用次数、主帧字节数、编解码时间和服务端工作时间，包括失败回包。缺少逐请求指标的旧记录仍可用于比较结构。核对 IPC 统计时需重新采集。

在两种模式下分别跑 `knip-check` 和 `knip-source`，核对选包范围。对照摘要里的 `knipPackages`、`knipClient` 和 `knipPublications`。`inspect` 会核对客户端执行的包是否都在待处理名单内，以及发布的包是否都执行过。如果 Daemon 和客户端一致地选错了包，`verify` 会依据场景中的实际改动路径发现错误。两种模式还会核对复用了哪些包。

用 `knip-switch` 检查切换命令后目录导入能否复用结果。候选路径退出图后，Daemon 在复用、报告和发布前都要重新检查缺失路径。新增同名文件遮蔽目录时，相关包必须失效。用 `execution-inputs` 检查大型 Checker 输入列表，覆盖替换文件后列表长度不变的情况。核对 `verify-execution` 的请求总字节数，再按进程和执行目标分别检查路径复制（`execution.inputs.copy`）、与校验范围的比较（`execution.inputs.compare`）及与已验证闭包的比较（`execution.inputs.replay`）。独立命令和磁盘路线不应产生这次通信。

用 `subscription` 连续运行默认检查和三条独立命令。查看 `batch-consumed` 对应的最近一次已提交批次，核对它是否覆盖请求的全部能力。对照无编辑切回、在 Source 下保存后扩大范围、切回时同时保存三种情况。分别比较批次数、输入校验量与下一次编辑的运行时收集范围。两次准备也可能产出正确结果，所以行为契约检查覆盖范围，性能判定另计多做的工作。磁盘路线逐步对照冷算，不要求存在常驻批次。

用 `generated-subscription` 检查 `vue-tsc` 消费方删除和恢复导入的过程。[回放驱动](../../../packages/limina/integration/incremental/replay.ts)从每个被测安装中链接编译器和检查器，并与驱动核对依赖版本。相同版本的两个模块实例仍有不同的身份。核对生成配置中的引用、Graph 回执是否被接受以及下一次独立 Graph 的决策。即使每次回执都被拒，公开结果仍可能与冷算一致。[写入测试](../../../packages/limina/src/__tests__/daemon-prewarm.spec.ts)还会在内容核验后修改文件或移除已核验的文件戳，两种情况都必须拒绝回执。

运行 `runtime-switch`，分别核对 Core、运行时收集与 Knip。连续两次在独立项目中执行 Source 编辑，应保留 Vue 消费方的 Graph 判断。修改消费方本身时应丢弃该判断。如果后台 Graph 已处理这次编辑，默认命令可以直接使用结果。性能总量仍计入被抢占的工作。检查 Proof 时，对照订阅、编辑文件和批次，区分命令进入前由前一次 Source 订阅触发的工作与 Proof 发起的工作。

[历史检查](../../../packages/limina/integration/incremental/trace-contract.ts)要求事件流完整，生产批次、输入和发布关系成立。[比较器](../../../packages/limina/integration/incremental/compare.ts)要求运行环境、场景和编辑历史一致。结构有差异时返回非零退出状态，包括诊断未变但工作重复的情况。即使差异来自有意改进，也需要审阅。耗时、已有文件写入时的通知差异和能独立核对的首次命中顺序仅供观察。对于之前未观察过的新文件，单次通知也可能只报告写入。只有本次唯一的前台批次已提交，且具备下列任一证据，才把这项差异单列在 `variations` 中。一是工作区重置使整个旧日志范围在重建基线前失效。二是增量批次消费了该输入，项目发现也独立记录了文件从无归属到有归属的变化。缺少这些证据时仍区分创建和单独的写入。这些波动不能证明性能改善，也不能作为增加解析器调用的理由。

### 比较增量成本

行为和[性能](../../../packages/limina/integration/incremental/performance-run.ts)分别判定。相同的 Memo 决策可能多做状态戳检查，或返回更多字节。此时 `compare` 可以接受两条历史，`performance` 仍会指出成本增长。审查优化时也要运行结构对比。

先构建两个检出目录。使用同一台机器，从其中一个目录运行同一套回放器，输出到新目录。两份构建都需要提供[工作量和资源证据](./lifecycle.md#增量检查证据)。下面先用同一构建做初筛，再记录两种缓存路线上的全部场景。

```sh
pnpm run test:incremental pair . . --suite batch-graph --output ../screen
pnpm run test:incremental performance ../screen
pnpm run test:incremental pair ../before-build ../after-build --pairs 10 --output ../paired
pnpm run test:incremental compare ../paired/daemon/1/before ../paired/daemon/1/after
pnpm run test:incremental compare ../paired/disk/1/before ../paired/disk/1/after
pnpm run test:incremental performance ../paired --full --confirm
pnpm run test:incremental metrics ../paired/daemon/1/after --suite imports-source
pnpm run test:incremental challenge ../paired/daemon/1/after
pnpm run test:incremental challenge ../paired/disk/1/after
```

[配对采集](../../../packages/limina/integration/incremental/record-history.ts)每轮交换两份构建的先后顺序。每一对都在两个独立工作区分别运行一条完整历史。两侧可使用同一构建，检查本机负载下的误报。回放器对构建产物、包清单、锁文件和采集代码计算指纹，全部完成后才写入 `pairs.json`。判定时重新检查原始步骤、诊断一致性、事件流身份和调用是否重复。缺失样本、追踪不完整或帧统计不符会让比较失效。`--full` 还要求按顺序覆盖全部场景、两种缓存路线和独立冷算。

在 `pair` 上指定 `--mode daemon --prewarm-ms 500` 可启用后台预热，防抖时间为 100 ms，每步最后一次编辑后请求等待 500 ms。传入 0 仍会开启预热，随后立即启动命令。与默认实验分开采集。核对实际的 `batch-start.trigger` 和 `batch-consumed.producer`，等待过一段时间无法证明预热命中。配置变更可能让进程在下一次回包前退出。保留这份不完整的记录，并用连续的前台历史检查该变更。后台失败和前台重试各有工作量。Proof 可能没有后台批次。

[指标命令](../../../packages/limina/integration/incremental/performance-metrics.ts)从原始记录还原绝对值，未变的工作量也会列出。可按场景、步骤、命令、指标名和目标查看。项目候选范围与实际工作量需分开看。同一项目还可按文件、查询哈希和解析模式核对脏文件和模块查询。回调命中已有凭据时可以不调用 TypeScript。`command.wall` 从启动计到进程关闭。发生编辑的步骤还会从最后一次写入或移除开始，分别计到首次输出、首个任务结果（如有）和进程关闭，实际启动前等待只计一次。编辑步骤缺少保存时间时，即使对照双方都缺失，性能分析也会拒绝这组记录。启动信息可能早于有用结果。详细输出回放中，记录列出任务时必须采集首个结果的时间。没有任务的提前退出可以缺少这个时间点。排队时间、并行任务和子进程运行区间的并集需分开看。磁盘缓存大小按退出后普通文件的长度统计。读写量另查快照操作计数。IPC 主统计不含计时帧和最后一次取回追踪数据的通信。分别查看这些开销，以及请求和回包的大小。

[Vue 子进程](../../../packages/limina/src/core/vue-semantic/declaration-candidate.ts)按项目和用途分别记录启动次数、Program 尝试次数、成功创建数和失败数。进程耗时包含 Program 创建时间。复用观测时不会启动进程。旧记录缺少子进程计数时，相应数据流中的子进程工作量未知。子进程报告缺失或无效时，启动次数仍可用，该次 Program 工作量未知。查看 `coverage.unmeasuredSteps` 和 `rows[].unmeasured`。其他指标仍可判为退化，证据不完整时不能判为通过。

在 `runtime` 场景中，对照总量检查 `daemon.runtime.retained.collections`、`daemon.runtime.retained.file-slots` 和 `daemon.runtime.retained.direct-evidence`。按事件流和步骤判定实际工作。`epoch.revisit.calls`、`.visited`、`.checks` 和 `.duration` 统计同一输入集合从第二次开始的非空遍历，包括失败前已经访问的部分。整轮命中仍计入 `epoch.calls`。[再次登记已有键](../../../packages/limina/src/core/analysis-cache/epoch-inputs.ts)会推进修订号，条目数可能不变。因此同一轮遍历也可能改变 `epoch.repeated`、`epoch.repeat-visits` 或 `epoch.repeat-duration`。在 `rows[].sameRevisionChanges` 查看这些差异。给某项设置显式预算后，该项重新参与判定。分别检查总访问量、实际重验次数、`admission.inputs.visited`、检查点访问量以及客户端和 Daemon 的工作，其他位置的减少不能抵消单项增加。较早的 v2 报告可能没有 `command-inputs` 计数，读取时按零处理。如果报告包含准入事件，计数仍须与实际事件数一致。

[预算](../../../packages/limina/integration/incremental/performance.ts)独立约束每项成本，也按具体目标核对。额外工作次数的容差为零。字节数默认容差为 1 KiB 和 5%，结束时的内存为 16 MiB 和 20%，耗时为 50 ms 和 20%（初筛时为 250 ms 和 50%）。必须同时超过两个限值。覆盖范围、复用次数和重叠时间用作解释。只有完整记录中未发生的操作才能按零次处理。用 `--budget FILE` 精确替换限值，例如 `{"version":1,"rules":[{"key":"command.wall","unit":"us","suite":"imports-source","step":"repair","mode":"daemon","absolute":75000,"relative":0.2}]}`。还可指定 `lane`、`target`、`file`、`query` 和 `resolutionMode`，取值见 `metrics` 的输出。字段未知、单位错误、规则未命中或相互重叠都会使比较失败。

每对先求差值，再取中位数。差值中位数的绝对值超过预算且大于差值的两倍中位绝对偏差，并有至少 80% 的样本对同向超限，才判为持续变化。中位数超限却缺乏上述支持时标为不稳定。个别超限会保留为离群项。用 `summary.opposingChanges` 中从零起算的行号和变化序号，查看同一编辑在不同目标、资源、命令或路线上的反向变化，也可追踪同一指标和目标在不同步骤间的反向变化。这些线索不能证明因果，下降项也不能抵消退化。

| 结果            | 退出码 | 含义                                                                                        |
| --------------- | ------ | ------------------------------------------------------------------------------------------- |
| `within-budget` | 0      | 至少十对交替执行且有冷算对照，所测范围内没有持续增长或不稳定的中位数。                      |
| `screened`      | 0      | 初筛未见增长或不稳定的中位数。手工指定的记录目录对、轮数不足或使用 `--no-cold` 都只能初筛。 |
| `inconclusive`  | 2      | 中位数不稳定、初筛发现增长，或指定了 `--confirm` 但证据不足。                               |
| `regression`    | 1      | 满足配对条件，至少一项成本持续增长。                                                        |
| `invalid`       | 1      | 输入、行为、证据或预算校验失败。先检查错误再重新测量。                                      |

[故障注入](../../../packages/limina/integration/incremental/challenge.ts)逐步用原始记录与自身对照，再在副本里改变耗时、工作区发现次数，以及方向相反的内存或磁盘成本。存在 RPC 记录时还会分别检验通信量增长，以及总字节数不变时请求和回包之间的成本转移。合成结果只检验识别能力，不计入独立采样。涉及用户实际等待时间的结论需另做[关闭追踪的测量](./startup-performance.md#常驻增量治理)。

## 验证与交付

工作区所有 Vitest 配置都将 `testTimeout` 和 `hookTimeout` 设为 `0`。Vitest 和 `node:test` 都不为用例、钩子或测试启动的命令设置运行时限，也不传入表示超时的数字参数。这些测试及其 CLI、编译器进程的总运行时间只受 [Actions 作业](../../../.github/workflows/ci.yml)限制。本地运行可能需要手动取消。Windows 上同一条继承 `outFile` 的检查曾在 [11.561 秒内通过](https://github.com/senaoxi/limina/actions/runs/49095442238/job/151023042977)，也曾[触及原先的 30 秒时限](https://github.com/senaoxi/limina/actions/runs/49106741318/job/151058499657)。单凭耗时无法判断安全检查是否失败。

[CLI 运行器](../../../packages/limina/integration/helpers/run-limina.ts)等待进程关闭、启动失败或显式取消。等待 [Checker 监督进程](../../../packages/limina/src/typecheck/process-host-core.ts)发出就绪信号，等待 [Vue 工作进程](../../../packages/limina/src/core/vue-semantic/declaration-candidate.ts)完成。保留退出码、信号和诊断。取消或收到最终结果后的清理、获取锁和刻意触发的协议超时仍保留各自的时限。并发操作通过就绪信号同步。

[Limina 单元测试的全局准备](../../../packages/limina/src/__tests__/helpers/unit-compile-cache.ts)在 Vitest 项目的临时目录中启用 Node 编译缓存。独立的 worker 和子进程可以复用编译后的模块代码，各自加载模块并维护独立的运行时状态。Vitest 关闭项目时清理该目录。保留显式的缓存目录、禁用和只读设置。Vitest 或 V8 收集覆盖率时不自动启用缓存，以免降低覆盖率精度。

[CLI 测试](../../../packages/limina/src/__tests__/cli.spec.ts)保留真实的 `outDir` 嵌套目录链接和末端文件链接。隔离 CLI 必须指出链接、保持外部标记不变并在编译器启动前拒绝构建。`rootDir` 越界和继承的 `outFile` 也须在编译器启动前被拒绝，且不生成输出。编译器不可用时，三个新进程使用同一加载钩子，帮助和已保存问题查询要成功，普通 `check` 要报告编译器缺失。

[嵌套包测试](../../../packages/limina/src/__tests__/full-analysis-cache-graph.spec.ts)分别用独立夹具检查拒绝、新增和移除边界，每例最多启动四个独立进程。拒绝后须保留已恢复的索引。两种有效变更都要核对两项失效原因，并与禁用缓存的结果比较。移除用例先在同一缓存中新增边界。[图配置输入移除用例](../../../packages/limina/src/__tests__/full-analysis-cache-graph.spec.ts)用访问同一缓存的三到四个独立进程区分已不再使用的输入和仍被 `extends` 引用的输入。

[指定源配置的 `checker build` CLI 测试](../../../packages/limina/src/__tests__/cli.spec.ts)和受管输出构建为数值导出设置 `noLib`。检查构建成功以及编译器 shim 收到的生成声明项目或输出配置的确切路径。公开 `checker build -w` 用例要求透传 `--watch` 和 `--preserveWatchOutput`。输出隐藏用例先检查 shim 已启动，再断言退出状态和输出隐藏。内部 build-info 与声明目录中的链接必须在 shim 启动前被拒绝。检查目录内容和外部标记。

[隔离 CLI 缺少 Knip 的用例](../../../packages/limina/src/__tests__/cli.spec.ts)的两次调用使用同一份夹具。`source check` 失败时快照仍为 `not-run`，下一进程须能按调用 ID 查到失败。[CLI 快照写入失败用例](../../../packages/limina/src/__tests__/cli.spec.ts)用目录占用报告路径，断言流程关闭且只报告一次失败。[CLI 工作流合同](../../../packages/limina/src/__tests__/cli-check-contract.spec.ts)为具名选择、内置 graph 检查和缺失 pipeline 拒绝分别创建新夹具，每例调用一次 CLI。保留两个工作流名称、执行标记和精确诊断。

每个[缓存恢复用例](../../../packages/limina/src/__tests__/full-analysis-cache.spec.ts)使用三个独立进程。保留冷启动发布、命中磁盘缓存时解析器调用次数为零，以及等长修改清单并恢复原 mtime 后拒绝复用的断言。托管构建后，下一个进程必须能恢复源项目上下文和两个输出投影，且不重新创建 Program。独立构建两次都必须生成产物，冷启动不创建缓存。全图准备后，源项目必须命中磁盘缓存，快照字节与 mtime 保持不变。仅为入口的输出投影新建一个 Program，因为它的生成配置路径和相对引用与全图不同。

JSDoc 每种损坏变体均使用四个新进程，依次冷启动发布、首次恢复、修复损坏和恢复修复后的快照。断言拒绝损坏的上下文、图语义相等、生成新 revision，并在最终恢复时不创建 Program 或更改快照。

[Generated-graph 声明测试](../../../packages/limina/src/__tests__/generated-graph-declarations.spec.ts)将共享声明的歧义选择、consumer reference 冲突和 owner reference 冲突分成使用新 fixture 的独立用例，每例最多准备两次 graph。保留默认标准库、显式选择成功及实际生成映射的断言。引用顺序选错所有者时拒绝，隐式引用重复所选所有者时允许。

[声明提供方和指令映射](../../../packages/limina/src/__tests__/generated-graph-declarations.spec.ts)的真实构建使用 `skipDefaultLibCheck` 跳过默认库诊断，继续检查项目声明和 Vue 输入。保留源配置与生成配置构建、硬链接所指向的不同路径和实际提供方断言。[模块解析与类型入口](../../../packages/limina/src/__tests__/generated-graph-frameworks.spec.ts)及声明输出用例中，只使用基本类型的项目可以使用 ES5 标准库。测试库替换、目标版本对应的库或检查选项时，保留原有库选择和诊断。

[常驻调度测试](../../../packages/limina/src/__tests__/resident-project-scheduling.spec.ts)仅对双包工作区中只用基本类型的 TypeScript 项目使用 ES5 标准库。修改项目配置时保留这一选择，避免无关的库变更导致暖跑结果失效。Vue 项目保留默认库。

[源码包](../../../packages/limina/fixtures/source-package-incremental/repo/packages/)和[托管输出](../../../packages/limina/fixtures/managed-outputs/repo/packages/library/tsconfig.json)样例也只需 ES5 标准库中的基本类型。保留各自的编译目标、项目引用、声明输出和监听断言。如果用例开始依赖浏览器 API 或更新的内置类型，补回相应标准库。

[受控 Daemon](../../../packages/limina/integration/helpers/controlled-daemon.mjs)由服务本身决定子进程何时可以退出。[测试](../../../packages/limina/integration/tests/daemon-check.spec.ts)请求停服期间保持控制管道打开。等子进程和输出流全部关闭后检查退出状态。如果提前关闭管道，停服命令可能只报归属进程已退出，丢失子进程最初的错误。

[Astro LRU 回放测试](../../../packages/limina/src/__tests__/astro-semantic-toolchain.spec.ts)须在同一管理器中准备五个项目，让首个项目从容量为四的缓存中淘汰。首个项目加载 `lib.es5.d.ts`，以验证跨工具链的 Program 读取回放。其余四个数值导出项目设置 `noLib`。保留运行时依赖、未加载文件拒绝和回放不再物化上下文的断言。

[Generated-graph 场景测试](../../../packages/limina/src/__tests__/generated-graph-scenarios.spec.ts)中的 Astro owner 路由用例将显式 Astro scope 与自动配置推断分成使用新 fixture 的独立用例，每例只准备一次 graph，并为纯文本和布尔导出项目省略默认标准库。每例保留真实的 Astro、Svelte 和 Vue 工具链、全部五条精确的 framework-schedule 与 declaration-provider 关系，以及 Astro 最终 owner；自动推断用例还保留来自配置的 authority 和零推断歧义断言。

[外部库缓存测试](../../../packages/limina/src/__tests__/external-library-checker-qualification.spec.ts)为执行器替换和 Native API 缺失分别使用新夹具。执行器用例先验证暖跑语义事实复用，再确认替换执行器后宿主语义事实继续复用，并保留 tsgo 执行成功和失败的对照。API 缺失用例使用真实 tsgo 二进制文件构建并验证事实复用，期间修改未使用的观察器文件。每例最多启动三个 runner。

真实 HTTP timeout fixture 的客户端预算须容纳首次客户端初始化与进程调度，服务端延迟须大于该预算。[Metadata](../../../packages/limina/fixtures/detectors/release/registry-metadata-timeout/case.mts) 与 [tarball](../../../packages/limina/fixtures/detectors/release/registry-tarball-timeout/case.mts) timeout fixture 保留精确的请求次数与身份断言，以及包含配置预算的类型化 timeout evidence。同步调整两个时序输入时，仍保留刻意超时的条件。

从[根清单](../../../package.json)与所属 package 的 `package.json` 查找可用脚本。按改动运行相关的 `test:unit`、`test:tooling`、`test:integration`、`test:smoke`、`docs:build`、`typecheck`、`check` 和 `lint:packages` 脚本，同时遵循适用的 package 指令。若某项相关窄检查的失败会推翻当前实现路径，应在受影响边界首次可验证时就运行，不要把反馈延迟到 commit 或交付阶段；最终验收仍须对完整改动重新运行所有必需门禁。

- 修改 Limina 测试或路径行为后，运行 `pnpm run test:unit`、`pnpm run typecheck`、`pnpm run lint:check`，并对修改文件运行 `git diff --check`。
- 涉及 governed production source/config 的改动，运行 `pnpm run check`；失败后检查 `pnpm exec limina check --issues --format json`。
- 涉及测试或 executable guard 时，运行必需的 unit、typecheck 与 lint 检查。
- `lint:check` 和 `format:check` 是只读检查，修改须显式使用 `lint:fix` 与 `format:write`。
- 仅修改 PCR 时，检查格式、完整中英文内容一致性、本地链接、标题与源码锚点、相关语义证据及 Git 边界，不自动要求完整 build、package 或 release。遵循[双语维护](./README.md#双语发布与维护)及[写入与隐私复核](./README.md#写入与隐私复核)，包括 `pnpm run docs:privacy --context-records .agents/docs`。

将相互独立的跨进程损坏 gate 分成使用新 fixture 和正向恢复控制的独立用例。[配置模块缓存回归](../../../packages/limina/src/__tests__/config-module-cache.spec.ts)分别覆盖九个 gate。每个 gate 仍断言拒绝原因、不采用旧输入、适用时跳过旧模型 validation，以及冷发布后的再次恢复。

[标准库投影回归](../../../packages/limina/src/__tests__/library-projection.spec.ts)分别覆盖未变化时的恢复、更高优先级替换后的跨进程失效，以及失效后发布的新事实复用。各自使用新 fixture、精确的库选择检查，每例最多启动两个 runner。发布对照在同一个子进程内通过分别 dispose 的 manager 建立和替换绑定，再用新的子进程验证恢复及库选择身份；独立的失效用例仍保留真实进程边界。Teardown 在删除工作目录前终止并等待尚未结束的子进程，避免清理与仍在运行的 Windows 进程竞争。

[Full-analysis-cache 声明测试](../../../packages/limina/src/__tests__/full-analysis-cache-declarations.spec.ts)的声明治理用例省略本地声明输入不使用的默认标准库，同时保留 Coverage、显式选择、独立 types 贡献及 owner 检查选项变更后的重建与恢复断言。保留三到五个独立 runner 及候选 Checker 进程。[Execution-admission](../../../packages/limina/src/__tests__/execution-admission.spec.ts) 中真实 CommonJS 受管刷新用例保留 Node loader 和真实框架生成。[Vue 缓存回归](../../../packages/limina/src/__tests__/vue-analysis-cache.spec.ts) 将 Pending 出现／消失与 output target 恢复／变化分别放入新 fixture，每例两到三次 runner 启动。Adapter 版本拒绝保留冷启动 seed 及重建后的恢复控制；普通未变化恢复已有独立覆盖。

[执行输入交接 fixture](../../../packages/limina/src/__tests__/execution-input-handoff.spec.ts)使用 `noLib: true`，保留既有空 `types` 列表。四个项目只使用基础类型与本地声明；反复发现标准库与受管输出 receipt 合同无关。保留源码漂移及相关输出拒绝控制、无关输出接纳、独立 target 并发与刷新发布屏障。生产输入验证及标准库专项测试保持既有行为。

[Vue 缓存用例](../../../packages/limina/src/__tests__/vue-analysis-cache.spec.ts)为数值源码省略默认标准库。归属迁移保留精确引用和强制冷分析对照。移除最后一条导入使用四个新进程及变更前后两次暖恢复对照。[Astro 导出用例](../../../packages/limina/src/__tests__/full-analysis-cache-graph.spec.ts)检查图并比较两次独立导出，要求只读快照字节不变。

[Vue 缓存失效测试](../../../packages/limina/src/__tests__/vue-analysis-cache-invalidation.spec.ts)在验证源码、环境声明、配置变更和快照损坏时，为只使用本地输入和基本类型的项目设置 `noLib`。保留显式类型包、真实 Vue 转换、独立进程及重建前后的恢复对照。

[Astro 执行作用域用例](../../../packages/limina/src/__tests__/framework-analysis-cache.spec.ts)使用两个独立进程，为纯文本组件和数值 companion 省略默认标准库。保留跨进程 Native 事实复用、当前根文件和配置身份，以及执行作用域漂移拒绝断言。

[Checker 执行测试](../../../packages/limina/src/__tests__/typecheck.spec.ts)中的 Svelte target 排除和物化后重规划用例，为仅含文本的组件使用 `noLib: true` 和空 `types`。这些用例负责 target 选择、局部受管配置移除、package root 变化及 receipt 新鲜度；注入的 runner 不检查标准库诊断。保留真实框架转换、两个 manager、全部 target/cwd 断言及 stale-receipt 负向控制。[缓存回归](../../../packages/limina/src/__tests__/vue-analysis-cache.spec.ts)的 Vue 引用擦除用例先保存合格事实，再从磁盘生成配置擦除引用，部分用例同时擦除根文件。下一次运行重新生成配置，核对实际字节与 provider。每例启动两个独立 runner。

[CI Git 路径 fixture](../../../packages/gates/src/ci/ci.spec.ts)通过 `mktree -z` 和 `commit-tree` 创建包含控制字符的文件名。Git for Windows 即使通过 `update-index --index-info` 也可能拒绝这些路径，输出忽略路径的诊断却以成功状态退出。Tree object 保留真实 NUL 分隔 diff，无须创建 Windows 不允许的工作树路径，也不关闭路径保护。保留 rename 两端、净回退、新目录及格式错误／特殊 entry 拒绝断言。本地 object 协议重放不替代原生 Windows 验收。

[循环具名 wrapper 迁移](../../../packages/migrate/src/__tests__/migration-topology.spec.ts)和 [JSONC 保留用例](../../../packages/migrate/src/__tests__/migration.spec.ts)各运行两次迁移，每次都用独立进程运行 `check` 和 `graph`。循环场景保留两个源码成员和真实 CLI 重跑，仅为数值导出的叶项目（包括独立的正常兄弟项目）设置 `noLib: true` 和空 `types`，省去标准库发现。JSONC 用例保留 CRLF、注释、重复字段和第二次迁移后的逐字节比较。

独立的默认／具名 solution 展开用例保留普通标准库及两次完整迁移，每次均由新的 `check` 与 `graph` 进程验证。保留两项 implicit reference、展开后的 wrapper 成员、schema 接纳、输入消费及文件未变化断言。

fixture 转换 `load` Hook 返回的二进制源码前，先按 UTF-8 解码。Node 22.18.0 和 24.11.0 可能返回 `Uint8Array`；`String(source)` 会生成逗号分隔的字节值，而非 JavaScript 文本，导致配置导出丢失。配置模块缓存回归保留字符串源码，通过 `TextDecoder` 解码二进制源码，并在断言 warm 恢复前确认新发布的源码来源及摘要。旧快照的 complete 状态本身不能证明转换后的配置已发布。将转换开关的两个方向放入使用新 fixture 的独立用例，各自保留变更前后的正向恢复控制。

[实现引用映射回归](../../../packages/limina/src/__tests__/implementation-reference-mapping.spec.ts)仅通过 `skipDefaultLibCheck` 跳过默认库诊断。精确别名归属参数表必须物化图并运行真实的 `tsc -b` 或 `vue-tsc -b`。保留真实 Vue 声明、应用／模板检查、产物独立性和恢复映射拒绝断言。默认库检查继续由 library projection 回归负责；不启用 `skipLibCheck`。

[Checker 执行测试](../../../packages/limina/src/__tests__/typecheck.spec.ts)中的框架工具缺失用例，为只导出数值的项目使用 ES5 标准库和空 `types` 列表。它保留两次真实生产者编译器执行及随后对框架工具缺失的拒绝。

[混合 Svelte 生产者集成用例](../../../packages/limina/integration/tests/mixed-svelte-producers.spec.ts)运行两次真实 CLI。检查退出成功以及图、源码和 Checker 结果。保留八个项目的关系、五个框架目标、严格标准库检查和缺失输出修复。

交付或获授权提交前复核预期 diff。PCR 与保存的审计结果按 [project-context-writing](../../skills/project-context-writing/SKILL.md) 复核两种语言的隐私与技术含义；凭据只报告位置／类别。最后运行 `git diff --check`、检查 Git 状态，并明确列出已执行和未执行的验证，包括失败与剩余不确定性。本地成功不代表满足[迁移与外部门禁](./migration.md)。
