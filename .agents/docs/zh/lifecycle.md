# Limina 生命周期与发布

[English](../lifecycle.md) | [简体中文](./lifecycle.md)

本页拥有 generation、cache、dispose、artifact mutation、migration 与 issue freshness 的完整解释。它们分别保护分析有效期、写入权限、发布完整性和结果新鲜度，不能合并成“所有状态都属于一个 generation”。

## Run、provider generation 与异步发布

[preflight manager](../../../packages/limina/src/preflight/manager.ts) 有 `#generation` 和 `#providerGeneration`。通常 command boundary 推进二者；materialization 因 base revision drift 触发 replan 时，只刷新 providers/namespace/cache，analysis task generation 保持不变。snapshot token 编入 root、每个 manager 独立的实例 UUID（`#instanceId`）与两种 generation，确保同 root 在 `0:0` 代际的独立 manager 不会发生 token 冲突；数字本身不是物理文件版本。`ResolvedLiminaConfig.governanceRoot` 属于配置解析：最近 manifest 读取并验证一次，然后由根分类与根包构造共享。provider 刷新不产生第二份根 manifest fact，新的配置解析才建立新的根快照。该有界快照不冻结子包 manifest、整个文件系统或第三方工具的读取。

```mermaid
flowchart TB
  Active["analysis G / provider P"] -->|"command settled，join running"| Advance["analysis G+1 / provider P+1"]
  Active -->|"materialization revision drift"| Refresh["analysis G / provider P+1"]
  Advance --> New["新 namespace、providers、cache、AnalysisRun"]
  Refresh --> New
  New --> Slot["receipt 只提交给当前 slot 与 in-flight promise"]
  Active -->|"CLI session finally / owner release"| Dispose["dispose providers / semantic hosts"]
```

[executor](../../../packages/limina/src/execution/executor.ts) 是当前生产 generation controller 创建入口；[scheduler-loop](../../../packages/limina/src/execution/scheduler-loop.ts) 在 command settlement 标记推进后先 join running，再 startNextGeneration。manager 的 [materialization slot](../../../packages/limina/src/preflight/materialization.ts) 检查当前 slot 和 promise identity，防止旧异步结果覆盖新 receipt，失败后允许新尝试。命令可以改变 filesystem，因此不能只清一个查询结果继续复用旧 providers。

manager 保留 generated artifact application 的所有权。它的 `ensureGraphMaterialized()` 委托给 [materialization](../../../packages/limina/src/preflight/materialization.ts) 中的 `ensurePreflightGraphMaterialized()`，该模块拥有 `materializeGeneratedArtifactPlan()` 的生产调用，包括生产者声明镜像的发布。[架构边界守卫](../../../packages/limina/src/__tests__/architecture-boundaries.spec.ts)检查两条调用边：helper 承担实现，但只有 manager 可以调用该 helper。这次提取不改变 generation 推进、replan authority、slot identity 或 receipt publication。

注入 custom providers 的 manager 只支持 generation zero；advance/replan 的检查发生在 dispose 和 replacement 之前，失败不会静默换成默认 providers。`dispose()` 幂等；但 manager 多数 `ensure*` 方法没有统一 disposed guard，不能宣称所有事后 API 调用都会被拒绝。生产调用方负责在 run 生命周期结束后不继续使用它；是否将该限制机械化是[审计风险](./architecture-audit.md#findings)。

[直接成员](../../../packages/limina/src/core/build-graph/direct-members.ts)使用当前项目配置缓存和冻结的检查器权威。混用解析代次可能使合法 Vue 项目与自身语义身份不一致。独立 Proof 校验直接项目和声明上下文后即可停止。它的[解析历史](../../../packages/limina/src/governance/proof-inputs.ts)可以重放已有配置读取，角色、归属、直接输入和检查器选择仍以当前治理树为准。已准备好的完整图提供相同的直属根文件。禁止将这段历史提升为语义快照。

[CLI check-run](../../../packages/limina/src/cli/check-run.ts) 和 [standalone](../../../packages/limina/src/cli/standalone.ts) 在 `finally` 释放 session。[图导出](../../../packages/limina/src/graph-check/runner.ts)和 [pipeline 执行](../../../packages/limina/src/pipeline/execution.ts)负责释放自建的 preflight，计划被拒绝也不例外。调用方负责释放注入的 manager。

Source、Graph 和 Proof 各自借用一份 [TaskReadView](../../../packages/limina/src/preflight/task-read-view.ts)。整个任务内，图、路由、工作区和配置的惰性查询均使用该视图捕获的提供者、命名空间和收据。发布时快照令牌必须仍有效。[Manager](../../../packages/limina/src/preflight/manager.ts)在物化成功后接管暂存的提供者，等借用结束后才释放被替换的提供者。并发准备消费者时，同一生产者收据可以共用准备过程，不同收据不能加入。[Knip](../../../packages/limina/src/source-check/knip/phase.ts)在子进程执行前后核对输入稳定性，随后 Source 才请求运行时事实。资源未命中的观测须保留到缓存发布。Checker 准入仍会刷新提供者并在写入前复核收据。[任务回归](../../../packages/limina/src/__tests__/active-task-read-view.spec.ts)

Svelte 生产者的编译器视图可能比原提供者存活更久。应对[既有清单的字节](../../../packages/limina/src/core/build-graph/artifact-file-bytes.ts)分块压缩并计入预算。所有读取者都不再持有页后，垃圾回收器在清理这些不可达页时释放缓冲区额度。完整图发布可以替换磁盘上的清单。冻结视图仍须返回原始字节。[物化器](../../../packages/limina/src/core/build-graph/materializer.ts)在写租约内独立核对磁盘上的既有清单。[回归测试](../../../packages/limina/src/__tests__/manifest-stream.spec.ts)覆盖合法替换及意外漂移。

[Pool](../../../packages/limina/src/execution/pool.ts)在 runner、recovery 或 observer 发生致命错误后停止分配新工作，等待所有已启动 worker 结束，再抛出首个错误。只有 runner 错误进入可选 recovery 回调；result observer 失败不能重跑已经完成的工作。[Checker component scheduler](../../../packages/limina/src/typecheck/build/component-execution.ts)在前置 component 结束后激活当前 component，不等待同一拓扑层内无关 component。Component 完成包含全部选定 target 及必要复制。普通调度边仍不传播失败；显式 delivery prerequisite 保留传递阻塞的根因身份。[Pool 回归](../../../packages/limina/src/__tests__/execution.spec.ts)与[目标调度回归](../../../packages/limina/src/__tests__/target-scheduler.spec.ts)覆盖排空、observer 失败、并发上限、SCC、delivery 失败和 watch 行为。

### 任务计时与执行 Trace

[任务执行](../../../packages/limina/src/execution/task-execution.ts)在被等待的 runner 边界捕获单调时钟起止时间，最终任务时间戳从 `performance.timeOrigin` 投射同一边界，保持与 elapsed 一致，不跟随后续墙钟调整。Runner 计时排除 dispatch observer 和延迟 settlement。Runner wall time 包含内部建图、准入和进程工作。名为 `graph:materialize` 的任务可能复用 `checker:build` 内已经准备的图，因此它的耗时不等于完整图启动延迟。[Run recorder](../../../packages/limina/src/execution/run-recorder.ts)以单调时钟测量首次生命周期 dispatch 到分析缓存发布完成的区间；最终 issue 快照和 CLI 启动／收尾不在该 run 区间内。并发任务耗时及父子区间不能相加作为 Pipeline wall time。

[实时检查摘要](../../../packages/limina/src/check-reporting/summary/run-human.ts)用独立的单调时钟计量 `Duration`。[命令分发](../../../packages/limina/src/cli.ts)在参数校验完成后开始计时。CLI 等待命令完成结果发布、资源清理和可能的 Daemon 会话关闭后再渲染摘要。前台等待冷启动或增量分析的时间只计一次。再加上 Daemon 的统计值会重复计算重叠区间。快照的 `run.durationMs` 和性能报告的 `runUs` 保留运行记录器的计时范围。

[分组计时](../../../packages/limina/src/check-reporting/summary/task-aggregation.ts)在合并或隐藏任务之前，取组内首个 runner 开始到最后一个 runner 完成的区间。通过和失败的检查都计入，包括命名流水线的命令步骤。禁用和未启动的任务不计入。只有一个 runner 时保留实测的亚毫秒精度。[独立检查](../../../packages/limina/src/cli/standalone.ts)在发布前结束 runner 计时，发布后再判定结果。`Finalize` 显示时报告分析缓存的发布耗时。

对调度任务，[任务计时](../../../packages/limina/src/execution/trace.ts)分别记录调度器启动至派发、依赖与执行代次全部就绪至派发的时间。前者包括等待前置任务的时间。派发至 runner 入口的区间覆盖进入任务体之前的工作。检查结果中的 runner 耗时也使用任务体入口和完成时间戳。阻塞任务可以结束而没有进入 runner。[计时回归](../../../packages/limina/src/__tests__/execution-timing.spec.ts)覆盖依赖顺序、代次变化、观测器延迟及未启动的任务。

[检查摘要](../../../packages/limina/src/check-reporting/summary/task-stats.ts)默认只列出失败的内部阶段。传入 `--verbose` 可查看其他阶段。[摘要测试](../../../packages/limina/src/__tests__/check-summary.spec.ts)覆盖单个长阶段和多个短阶段，确保摘要不会随阶段耗时的波动增减行数。实时进度、任务耗时和阶段记录不受影响。

[独立产物构建](../../../packages/limina/src/cli/register/build.ts)与 Graph、Source、Proof 检查共用单次请求的 Flow 任务树和单任务汇总。界面显示 `build`，问题仍归属 `checker:build`。一个检查器入口代表对选中配置的一次调用，包含传递依赖的输出项目。检查器实际运行后才计入入口数。[输出图准备](../../../packages/limina/src/typecheck/build/runner.ts)、前置检查、输入校验和声明发布分别记为计时阶段。短阶段可能在两次屏幕刷新之间就已完成，因此默认汇总保留本次构建记录的所有阶段。延后汇总时仍需显示编译器诊断。交互终端中，前台进程收集托管进程或直接启动的子进程的标准输出与错误输出，在 Flow 关闭后、汇总前回放，防止光标重绘擦除诊断。[构建回归测试](../../../packages/limina/integration/tests/daemon-build.spec.ts)覆盖这两条路径。

Flow 的 `default check` 和命名流水线行计量从执行已准备的计划到结果发布完成的区间，启用持久化分析缓存时包含 `publish analysis cache` 行。任务行使用 runner 墙钟。[进度子项](../../../packages/limina/src/execution/progress.ts)计量其描述的操作，包括其中等待输入或准入的时间，并把阶段条目记录给检查摘要。`outside reported phases` 显示直接子阶段的区间并集以外的显著 runner 耗时。[物化进度](../../../packages/limina/src/execution/graph-materialization-progress.ts)从实际凭据槽区分发起物化、等待正在执行的物化和复用已完成的凭据。复用行只显示状态。禁用的框架任务显示原因，目标发现保留自己的耗时。跳过和阻塞行显示状态与原因。耗时不足一毫秒时，Flow 和检查摘要仅在整项治理检查复用缓存结果时显示 `cached`。部分命中、实际执行的检查和其他计时仍显示 `<1ms`。每行按各自的实测耗时判断。Daemon 处于热状态或任务级命中数都不能证明某一项命中。[运行记录器](../../../packages/limina/src/execution/run-recorder.ts)仅在内存中传递显示标记，快照保留数值耗时和原始状态。

进程外计时覆盖模块加载、性能报告写入、摘要输出和进程退出。[运行时身份](../../../packages/limina/src/profiling/identity.ts)区分精确源码入口的 source/bin/manifest 清单与已安装二进制的完整包清单。两者均保留 canonical containment 和预期身份检查；源码身份不为 workspace 配置或依赖内容建立指纹。[Profiling 回归](../../../packages/limina/src/__tests__/profiling.spec.ts)保护入口、符号链接和内容检查。

开启性能报告后，`check` 的 [CLI 工作区间](../../../packages/limina/src/cli/check-run.ts)分别记录执行模块加载、配置加载、订阅、预检、计划、资源释放和摘要渲染。预检包含工具身份计算和首次打开缓存。`snapshot.restore` 记录快照头与配置通过准入后的恢复尝试，是否采用要看采用决策。检查尝试的发布和最终问题快照写入都在运行记录器的计时范围外。构建写租约区间只记录获取过程。目标复用已有初始变更证明时会跳过对应的准备区间。[集成用例](../../../packages/limina/integration/tests/analysis-observation.spec.ts)覆盖冷启动、热启动和构建准入前失败的检查。

[调用观测器](../../../packages/limina/src/application/analysis/observability.ts)在主进程内用单调时钟记录时间点和区间，以微秒表示。启用性能报告期间，每 50 ms 采样一次主进程 RSS。[摘要](../../../packages/limina/src/application/analysis/observability-summary.ts)区分建图请求交付、Core 和 Preflight 就绪、工件应用，以及完整凭据提交。每次成功请求都有自己的交付时间，共享生产者的调用也各自计时。首次就绪取决于生产者通过的准备阶段。工件应用计时覆盖准备或重新规划完成后实际应用选定计划的区间。后续物化失败时，报告仍保留已就绪的时间点，完整凭据可以缺失。

终端 Profile 同时展示分析缓存状态和图准备结果。在完整图建立之前，缺少旧快照即可说明从冷状态启动。JSON 的图复用分类依赖已完成图自身的证据。图准备失败时，终端显示实测阶段和耗时，并在 stderr 输出可用的诊断。JSON 工作记录保留阶段和原因代码。工件应用失败代码对应选定计划后的应用区间。Inline profile overhead 仅统计显式计时的 `profile.*` 区间并集。逐条观测记账和最终报告生成及输出都在该计量范围之外。

项目工作取区间并集，重叠区间只计一次。项目的缓存原因来自其语义上下文。部分恢复的项目可以同时显示恢复来源与重建原因。Vue 输出投影按源码项目和投影角色报告，语义缓存身份仍包含生成配置。缺少必要证据时，摘要会将相应值标记为不可用。语法、已解析配置、源码权威和解析器查询等高频缓存决定共用有限的明细采样额度。计数包含省略的查询。授权读取归到对应源码项目。实时解析、solution 角色探测和框架 Coverage 枚举各有工作记录。投影命中记为授权读取中的采用决定。每次建图独立报告采用的事实。如果采用了历史磁盘语义上下文，且未创建建图分析 Program，本次推导归为暖跑。复用个别磁盘事实，或在恢复事实的同时创建建图分析 Program，归为增量。标准库选择和声明候选校验各自计量。如果调用内复用掩盖了事实的原始来源，或缺少所需的采用证据，图的复用分类可能显示为不可用。

指标修订版本 3 分别记录实际操作和逻辑结果。[包作用域比较](../../../packages/limina/src/core/analysis-cache/package-scopes.ts)将失效归到具体配置，并记录配置绑定、作用域清单或包含边界变化的原因。[有界解析缓存](../../../packages/limina/src/core/analysis-cache/resolution-queries.ts)在实际执行解析器时计数。复用整个上下文可能完全不调用解析器。[引用事实投影](../../../packages/limina/src/core/project-dependencies/reference-facts.ts)区分成功投影、返回已有投影和调用适配器收集。由此可识别复用事实后重新生成图的暖跑。

[快照 I/O](../../../packages/limina/src/preflight/profile-metrics.ts)区分恢复读取、发布前核对读取、临时文件写入，以及发布当前代次的索引替换。字节数取自缓冲区或文件句柄报告的已完成操作。临时写入成功后，索引发布仍可能失败。[框架消费](../../../packages/limina/src/core/analysis-cache/framework-execution-inputs.ts)计入用于观察执行输入的 Program。[Vue 声明候选](../../../packages/limina/src/core/vue-semantic/declaration-candidate.ts)单独报告子进程实际编译器调用，父进程观察启动至返回的时间。子进程观测缺失或工作明细达到上限时，读者能推得的总量受限。

[序列化边界](../../../packages/limina/src/profiling/report-schema.ts)先筛选并验证字段，再写入报告。报告保留项目相对路径，外部路径使用观测器分配的调用内标识符。报告省略用户命令、环境变量值和绝对运行时路径。[工件写入器](../../../packages/limina/src/profiling/report-storage.ts)使用调用 UUID，发布完整报告并避免替换其他调用的工件。默认写入专用的工件目录，并清理可识别的七天前的默认报告。显式指定的位置可以是专用报告目录或治理输入根目录以外的路径，其文件由使用者负责保留。程序在运行结果确定后生成报告，诊断报告写入失败不会令检查失败。执行 `check` 时，`LIMINA_PROFILE=1` 写入同一种报告并省略终端摘要。

[Svelte 路由预检](../../../packages/limina/src/core/build-graph/svelte-route-precheck.ts)复用入口、作用域、solution references、ownership 和显式需求的解析规则，仅证明不存在 Svelte seed。它使用独立的短期配置解析缓存，路由发现不能把旧文件成员预填到正式建图缓存。存在 seed、所有权冲突或无法完成预检时，仍调用完整 Core 查询；不能把 unknown 当作无 Svelte。完整 Core 查询保留语义观测，完整建图和 Checker 准入保留各自的输入观测与资格校验。

[Preflight manager](../../../packages/limina/src/preflight/manager.ts)已经返回的 negative 路由决定属于 analysis generation，因为调用者已经选择 producer／consumer 分支。Provider 替换和后续 positive 路由查询不能撤销这个决定。分析重试或 producer-plan 查询结束后、物化之前，manager 拒绝与它冲突的最终 Svelte 图。Pending managed refresh 继承此约束；推进 analysis generation 才解除。该冲突是要求新调用的普通失败，不是能自动重试并丢失调用者分支选择的 input error。当前有效的 analysis DTO 仍可发布，但不授予执行许可。[路由回归](../../../packages/limina/src/__tests__/core-svelte-routing.spec.ts)覆盖作用域冲突、解析缓存隔离、epoch retry、两种 preparation purpose、managed refresh、决定保留及新 generation 恢复。

### 增量检查证据

每条检查命令单独选择是否[开启追踪](../../../packages/limina/src/application/analysis/incremental-trace.ts)。[CLI 性能报告](../../../packages/limina/src/cli/profiling.ts)在已有报告中增加可选的 `incremental` 字段，内部版本为 1。[服务端](../../../packages/limina/src/daemon/server.ts)在连续开启追踪的命令及其间的空闲预热中共用一条事件流。命令申请执行时携带调用 ID，结束响应带回并清空本段事件。没有追踪或连接中断都会结束这段连续历史。各事件流独立计时和编号。每次取回最多 32,768 行，行编码合计最多 8 MiB，路径列表另有上限，取回后重置外部路径别名。明细截断、响应缺失、未观察到生产批次都表示证据不完整。

沿[调度器](../../../packages/limina/src/daemon/prewarm.ts)从变更日志版本追到每次尝试和上次提交结果的批次。失败或被抢占的尝试不推进消费版本。[变更日志](../../../packages/limina/src/daemon/change-journal.ts)用 `viaExtends` 标出父配置触发的依赖配置更新。日志完整时，下一批必须包括所有待处理路径，目录变更也不能遗漏。批次内对照[项目计划](../../../packages/limina/src/core/analysis-cache/project-batch.ts)、快照对象身份、实际采集、Program 创建和[编译器回调](../../../packages/limina/src/core/typescript-semantic/native-program-host.ts)。回调可直接复用收据，省去新的解析器调用。计算图差异需要可比较的图。Source 可以只提交检查点，无须发布新图。探测退回完整分析时，单列放弃的探测所创建的 Program，与最终提交的计数分别核对。

[治理决策](../../../packages/limina/src/daemon/compute-service.ts)记录规则、目标、输入提交版本、策略比较、交付方式和待发布结果。按请求 ID 关联[客户端](../../../packages/limina/src/preflight/daemon-bridge.ts)。跳过规则要能追溯到已发布的成功结果，执行规则仍可复用本地记录。`governance-validation` 记录读取投影或校验收据时在哪一步作出判断，遇到过期戳时附上第一个失败路径。读取通过本身不能授权写入。目标离开投影后，`governance-retirement` 记录相应 Memo 的移除。命令通过结束检查后还要核对实际发布，包括 Knip 的包级结果。客户端重放 Daemon 遥测时不能重复记录服务端的工作。RPC、查表和回调的计时范围不同，可能重叠。用[行为契约](../../../packages/limina/integration/incremental/expectations.ts)核对决策，另按[增量成本比较](./development-workflow.md#比较增量成本)判定工作量和耗时变化。

[工作事件](../../../packages/limina/src/profiling/incremental-work.ts)也统计复用项目中的实际操作。`runtime-collection` 区分依赖缓存命中和重新遍历，文件循环中断时只计已经进入的部分。`epoch-validation` 携带事件流内的输入集合 ID、回放 ID 和修订号。整轮复用可跳过遍历，逐项命中仍会访问条目。`command-inputs` 记录绑定时核对的输入路径数、比对目录清单的次数和新发现的变更候选数。一个路径可能需要多次系统调用，候选也可能被后续事件过滤。`checkpoint-validation` 记录执行检查点校验到首个失败为止实际访问的状态戳数。`workspace-discovery` 测量通配符展开和成员选择。`managed-writes` 分别记录请求处理的输出数和已完成的登记数。两者都不能证明发布成功。事件流先递增 `workCounts`，再检查行数限制，丢行时仍可发现工作量缺口。

按进程和执行目标记录 `execution-input-list`。复制计入所有长度的执行输入列表，区分校验范围与完整闭包。比较按实际访问的路径项计数，包含首次不匹配的位置。若长度或元数据先不匹配，访问数为零。再次使用闭包编号前的比较单独计数。各项均不含构造 Set、序列化和文件系统访问。

[资源采样](../../../packages/limina/src/profiling/incremental-resources.ts)分开统计 CLI 和 Daemon 进程。后台尝试跨过命令准入时，仍将整段计入后台。上次取回事件后到下一次准入之间的其余时间归入 `ambient`，包括等待下次命令的时间。CPU 涵盖本进程全部线程，不包含子工具。结束时的内存读数与[常驻缓存计数](../../../packages/limina/src/utils/resident-analysis.ts)口径不同，两者都不是峰值。缺少资源读数或工作明细不完整时，无法作出性能判定。治理请求在 Memo 前取消时，必须有匹配的取消记录、失败的交付、未执行的回调和中止且未发布的命令。这可以解释失败报告，但不能让脚本回放通过。

[Knip](../../../packages/limina/src/daemon/knip-governance-state.ts) 独立于 Memo 决策选包。项目变化、日志记录和文件状态比对都可能让同一个包失效。先保留每次失效的输入，再按包统计执行次数。`missing` 表示探测未找到文件或路径不可读，`untracked` 表示状态表中没有这一项。仅凭两者之间的切换无法判断文件是否删除。包有诊断时，仍可刷新缓存，但可能没有可复用的成功结果。

## Cache identity 与能力范围

| Cache / context                                                            | Key / lifetime owner                                                                                                                                                                          | Invalidation 与限制                                                                                                                                                                                                                 |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Workspace、checker config、lookup、graph、route                            | [AnalysisProviderSet](../../../packages/limina/src/core/index.ts) 与 preflight promise/cache                                                                                                  | provider replacement 创建新集合；不能把一个 path-keyed map 作为全进程文件监控缓存                                                                                                                                                   |
| Region trie、canonical projection、exact classification、source config Set | [WorkspaceRegionPathIndex](../../../packages/limina/src/core/workspace/validated/path-index.ts) instance，由 workspace provider 的 getPathIndex Promise 共享                                  | provider-only replan 同样更换整个 index；不能只清 classification 而保留旧 trie/projection。[preflight regression](../../../packages/limina/src/__tests__/preflight.spec.ts) 在 analysis generation 不变时重绑 alias 并新增 boundary |
| Project dependency collection / preparation                                | [cache](../../../packages/limina/src/core/project-dependencies/cache.ts)：adapter、family、config/options/raw refs/roots、generation、package/resolver/framework identity、workspace boundary | final collection 再含 workspace export policy identity；有 callback 却无 identity 时禁用 final cache；返回 clones 防调用方污染缓存                                                                                                  |
| Native facts snapshot                                                      | [identity](../../../packages/limina/src/core/typescript-semantic/identity.ts)：config/options/roots/raw references/admission boundary                                                         | dispose 前复制完整 occurrence、resolution、closure 和 requirement facts。持久化复用另行验证文件版本及查询观察；仅有 context identity 不代表结果仍有效。                                                                             |
| Native dependency context                                                  | [入口](../../../packages/limina/src/core/typescript-semantic/index.ts) → Coverage-bounded Program                                                                                             | 冷采集后释放 Program；已验证 DTO 恢复无需 Program。源码分析、诊断及框架委派各有独立用途和身份。                                                                                                                                     |
| Vue                                                                        | [manager](../../../packages/limina/src/core/vue-semantic/context-manager.ts) 与 process-wide active context slot                                                                              | 同 identity 可共享 owners；切到不同 identity 会替换并 dispose 旧 slot；last owner release 回收。不是每个 provider 独占一份长期 Vue Program                                                                                          |
| Astro                                                                      | [context](../../../packages/limina/src/core/astro-semantic/context.ts) 按 project seed/toolchain 管理，Program lazy                                                                           | snapshot 结合当前 source text；manager dispose 回收 context。外部文件变化仍受整体 provider lifetime 限定                                                                                                                            |
| Svelte                                                                     | [context](../../../packages/limina/src/core/svelte-semantic/context.ts) 单 active project，project identity 含 adapter/options/config closure/package/files/generation/profile                | leaf-owned toolchain；per-file sourceText 缓存与 managed lookup identity 分开；不是通用增量 watcher                                                                                                                                 |

每个 [Provider 集合](../../../packages/limina/src/core/index.ts)创建一个[导入分析上下文](../../../packages/limina/src/core/import-analysis/context.ts)，供归属分析、建图准备和 Source 共用。替换集合后，导入记录和解析缓存从空状态开始。上下文借用集合持有的 Vue、Astro 和 Svelte 管理器，由集合负责释放。独立创建的上下文只释放自己创建的管理器。

Native 建图通过有界 Program 取得编译器的完整请求清单。每份成功准备的 TypeScript 源配置有一个锁定源码上下文，其中可以有多轮有界采集。构建染色保留已冻结语义。编译器对象在依赖采集构造完成后释放；返回的复制数据保留历史，不授予新 epoch 资格。完整 DTO 恢复、冷采集和最终 Checker build 必须分别计数。[Native 增量回归](../../../packages/limina/src/__tests__/native-context-incremental.spec.ts)和[独立进程缓存回归](../../../packages/limina/src/__tests__/full-analysis-cache.spec.ts)保护删除入口、负候选出现和恢复边界。

[建图准备](../../../packages/limina/src/core/build-graph/prepare.ts)在异步 Checker 发现之后，从锁定归属到引用投影共用同一同步只读阶段内的依赖集合。私有集合以完整语义身份为键，在暂存配置和检查暂存回执前销毁，失败时也销毁。首次收集读取当前根文件并查询合格 provider，后续执行与发布重新观测输入。返回集合保留防御性副本。

运行期 project dependency identity 包含 compiler options/conditions、源码文件、authority、extensions、package roots、workspace boundary 与 generation。Native fact cache 也以该 project identity 为键。证据快照在收集与缓存边界复制并冻结，不保留 live framework profile。只有已经观察到的 runtime evidence 才会被复制，克隆不会解析模块。[Project dependency 回归](../../../packages/limina/src/__tests__/project-dependencies.spec.ts)覆盖上下文变化、修改尝试、原生 resource 及框架生成 observation。

性能报告按项目、上下文和操作归属已观测到的构造尝试和成功次数。即使源上下文完全命中，候选验证仍可能需要额外的 Program。

订阅需要 runtime-only 依赖时，[Core](../../../packages/limina/src/core/facts/governance.ts) 按管辖源单元发布事实，使用已锁定的 checker、有效编译选项、根文件、引用、虚拟文件、工作区边界和代次。有执行配置投影的单元使用该配置提供的解析 host 输入。Graph 和 Source 在规则判断前读取这些观测。声明项目有独立的编译事实。[Source 准备阶段](../../../packages/limina/src/core/facts/source-projects.ts) 在每个 preflight 代次收集订阅的物理资源观测。Native 增量观测通过校验后，其有界 Program 可为本轮实际采集到导入事实的文件提供运行时回执。对于其余导入文件，Core 复用通过校验的回执，首次缺失时按项目的全部根文件创建有界 Program。runtime-only 观测不会产生编译义务或项目引用。[CoreOwnershipProvider](../../../packages/limina/src/core/facts/ownership.ts) 拥有 Stage B1 归属投影（`getOwnershipProjection()`），在 Stage B1 完成时即向 `CoreFactSession` 发布 `WorkspaceSourceBoundary`，并由 [BuildGraphCore](../../../packages/limina/src/core/build-graph.ts) 在 Stage B2（`getGraph()`）与 `hasSvelteCheckProjects()` 中作为下游消费。包检查与发布检查通过 [PackageArtifactProvider](../../../packages/limina/src/core/facts/package-artifacts.ts) 在代际内共享打包产物，不触碰语义 Core 或语义缓存块。[Core 事实与订阅回归](../../../packages/limina/src/__tests__/core-facts-and-subscriptions.spec.ts)、[架构边界守卫](../../../packages/limina/src/__tests__/architecture-boundaries.spec.ts)与[依赖回归](../../../packages/limina/src/__tests__/project-dependencies.spec.ts)共同保护上述边界。

[流式声明检查](../../../packages/limina/src/core/facts/graph-projects.ts)在消费物理声明作用域后释放 Native 视图。生成配置、解析配置、语义缓存身份及归档证据共同确定该作用域。已完成的锁定 TypeScript 源码证明与声明证明各自可和所属缓存页及观测登记表共用一份单次调用内的[归档](../../../packages/limina/src/core/build-graph/native-analysis-payload.ts)。主路径的图只提供冻结的上下文和采集状态句柄。[局部查询](../../../packages/limina/src/core/build-graph/native-evidence-queries.ts)在借页期间提取归属、声明和诊断事实。完整快照仅供编译器、归档和缓存内部处理。旧路径保留快照对象身份。共用的冻结证据值与原始执行收据继续绑定到归档。发布时按作用域写出 v6 块布局。[证明归档回归](../../../packages/limina/src/__tests__/native-output-evidence.spec.ts)覆盖嵌套别名、快照公开及拒绝不匹配的权限。

主路径通过[内部通知](../../../packages/limina/src/utils/workflow-notifications.ts)发送冻结的标量元数据。输入绑定后发出 `configResolved`。`buildStart` 和 `analysisStart` 分别标识实际建图和归属采集请求及其代际。从持久存储恢复的 Native 或 [Vue](../../../packages/limina/src/core/analysis-cache/vue-records.ts) 上下文通过校验并被采纳后，`projectCacheResolved` 用配置路径和上下文 ID 标识该上下文。语法命中和进程内复用不触发该通知。[Vue 缓存策略回归](../../../packages/limina/src/__tests__/vue-analysis-cache.spec.ts)候选绑定和引用校验完成后发出 `buildEnd`，不授予文件写入或 Checker 启动权限。[冷暖回归](../../../packages/limina/src/__tests__/native-output-evidence.spec.ts)

[源码完整性检查](../../../packages/limina/src/core/build-graph/source-completeness-seal.ts)在确定最终归属之前封存已调度工作。每份源码的上下文、计数、有序页摘要和收据绑定到[私有采集登记](../../../packages/limina/src/core/build-graph/collection-generation.ts)，其中包括新的运行令牌、输入代际 G、提供者代际 P、覆盖版本和工具链指纹。引用重放可以追加上下文或重签等价证据，不能补签缺失的锁定工作。生产者和完整图各有独立的采集令牌，共用提供者生命周期。提供者退役即撤销准入，已有读者可完成借读。[候选完整性检查](../../../packages/limina/src/core/build-graph/candidate-completeness-seal.ts)依据暂存端点核对必要工作，包括源码采集后新增的声明交接和输出观测。执行前，准入流程复核本次调用的引用闭包及必要输入证据。发现工作区确实为空时可以签发空计划。缺失的清单、复制的计划或未绑定的页都不能授予权限。[准入回归](../../../packages/limina/src/__tests__/active-completeness.spec.ts)

框架源码收据用冻结对象的身份绑定上下文、计数和摘要。候选准入核对全部已签发收据。执行准入核对本次调用闭包中的源码，包括只读取输入而无需启动另一个 Checker 的项目。Svelte 的[每个被引用检查配置](../../../packages/limina/src/__tests__/svelte-handoff-admission.spec.ts)都将自身观测到的输入纳入核对范围。缺失或替换必要收据都会阻止授权。[启动回归](../../../packages/limina/src/__tests__/execution-admission.spec.ts) [Native 输出等价](../../../packages/limina/src/__tests__/native-output-evidence.spec.ts)要求候选准入、物化和执行均核对同一次分析登记的原始收据及其摘要。

[物化器](../../../packages/limina/src/core/build-graph/materializer.ts)取得写租约、选定计划并完成安全校验后，复核已签发图对应的计划。当前候选、源码证据、暂存端点和收据必须一致，才能写入事务标记或目标产物。preflight 接管同一组仍有效且 G、P 均未变化的 Core providers 时，[保留已签发的图](../../../packages/limina/src/__tests__/core.spec.ts)。根计划重新规划时使用新签发的图，辅助计划重新规划时保留原图与目标修订号。[写入回归](../../../packages/limina/src/__tests__/active-completeness.spec.ts)

图查询使用的每一页 Native 证据都须经[证据读取器](../../../packages/limina/src/core/build-graph/evidence-reader.ts)异步预约。同步回调只能按预约用途读取所选页，单条查询不能另开租约。候选阶段核对请求归属、执行阶段复核编译义务并生成诊断，均在各自的验证回调内完成。嵌套预约和过期视图会被拒绝。采集代际退役后不再接受新读取或预约，已取得的租约可以在原作用域内完成读取。[作用域测试](../../../packages/limina/src/__tests__/native-evidence-contract.spec.ts)

同步图推导和 Checker 规划使用[签发时生成的索引](../../../packages/limina/src/core/build-graph/native-analysis-index.ts)，保留评估潜在义务所需的请求及选定的执行输入。读取器将延迟加载的引用索引绑定到签发条目，在解码期间借用相应分片。恢复的本地归属记录保持原序，Coverage 和义务数据是独立的不可变副本。[归属与生命周期测试](../../../packages/limina/src/__tests__/active-completeness.spec.ts)

[投影流程](../../../packages/limina/src/core/build-graph/projection-evidence.ts)在解码之前选定相关源码上下文。[源码](../../../packages/limina/src/core/build-graph/archive-source-analysis.ts)和[输出](../../../packages/limina/src/core/build-graph/output-projection.ts)可按各自的上下文和收据归档合格的 Native 证据。归档通过弱引用绑定 Coverage 和共享别名，既保留仍被使用的对象身份，又无需保留整份已解码快照。

即使禁用持久缓存，[私有暂存区](../../../packages/limina/src/core/analysis-cache/evidence-spool.ts)仍可在工作区之外暂存压缩证据。正常清理须等最后一个[作用域持有者](../../../packages/limina/src/core/analysis-cache/evidence-scope.ts)退出且借用结束。[崩溃回收](../../../packages/limina/src/core/analysis-cache/evidence-spool-domain.ts)在暂存区所属的物理域内取得排他锁，隔离归档后再次核对已登记的持有者和归档身份。对异机、仍存活或无法核实的持有者保留其归档。禁止持读锁升级写锁，也禁止持写锁等待借用者。[回收测试](../../../packages/limina/src/__tests__/evidence-spool.spec.ts)

暂存区在获取、回收和释放写锁时均会重试访问与共享错误（`EACCES`、`EPERM`、`EBUSY`）。在 Windows 上，竞争进程可能在目录检查、回收 `rmdir`、重命名或释放 `unlink`/`rmdir` 之间释放或删除写锁，产生短暂的待删除目录或共享错误。获取或回收期间持续到期限的访问错误会将原始错误返回给调用者；自有释放重试会校验目录物理身份，避免误删已被替换的新写锁目录，并且仅在目录仍属当前释放者且不含外来条目时重试短暂的 `ENOTEMPTY`/`EEXIST`。清理回归在重命名、空槽位回收与释放阶段（含写锁被替换场景）注入短暂与持续的 `EPERM`/`EBUSY`/`ENOTEMPTY`，验证归档、暂存目录与写锁均得到正确处理。[写锁获取](../../../packages/limina/src/core/analysis-cache/evidence-spool-io.ts)、[暂存区测试](../../../packages/limina/src/__tests__/evidence-spool.spec.ts)

[字节预算](../../../packages/limina/src/utils/evidence-budget.ts)覆盖 Program、借用、编解码、归并、诊断、缓冲区和子进程。[Knip 与 Checker 的预约额度](../../../packages/limina/src/utils/process-budget.ts)随 POSIX 进程组的 RSS 采样峰值增长（使用可移植的 `ps -eo pgid=,rss=`，并忽略非有限或负值 RSS 行）。Windows 使用固定额度。命名流水线中的自定义命令不在此预算内。采样可能漏掉峰值，预约额度也无法界定实际 RSS。暂存域最多预约 1 GiB 磁盘空间。不可分割的 Program 超出预算时必须失败，不能丢弃输入。[预算测试](../../../packages/limina/src/__tests__/evidence-budget.spec.ts)

[v6 快照](../../../packages/limina/src/core/analysis-cache/snapshot-paged-reader.ts)打开后自行持有校验过的压缩二进制分片字节，以免并发发布者回收原始块。已接收的事实块超过磁盘预算的四分之三时，读者可在限额内把部分块留在内存中。按底层缓冲区的实际容量计费，直到最后一个作用域持有者退出或打开失败。后续读取仍核对存储摘要与作用域。[二进制分片容器](../../../packages/limina/src/core/analysis-cache/shard-container.ts)在 Node zstd 编解码（支持 Brotli／无压缩回退）周围预约字节预算。在 active 工作流中，[证据编码器](../../../packages/limina/src/core/analysis-cache/evidence-encoding.ts)在 V8 序列化前检查预算。完整压缩块和一份未压缩缓冲区仍须装得进预算。[回归测试](../../../packages/limina/src/__tests__/evidence-encoding.spec.ts)覆盖字节兼容性和预约失败。

查询表和导入者表较大时，[存储索引](../../../packages/limina/src/core/analysis-cache/stored-key-index.ts)只保存一份完整摘要，查找时比较全部字节。[本轮采用的记录](../../../packages/limina/src/core/analysis-cache/prior-row-bindings.ts)保留各自的顺序和项目绑定。这样可以减少暖跑中重复持有的键，磁盘格式不变。[顺序与身份测试](../../../packages/limina/src/__tests__/scoped-analysis-records.spec.ts)

所有检查任务结束后，[CLI 自建的 manager](../../../packages/limina/src/preflight/manager.ts) 在没有读取者借用时可以释放任务图、提供者和派生的缓存表。报告仍可使用 Checker 列表和框架诊断。发布流程保留证据持有者、代次令牌和输入、输出观测，直到最终复核。注入的 manager 仍可复用。[发布对照测试](../../../packages/limina/src/__tests__/analysis-cache-lifecycle.spec.ts)

[内部工作流开关](../../../packages/limina/src/utils/workflow-mode.ts)默认为 `active`，保留 `legacy` 和 `shadow`。大仓验收尚未完成。移除回退路径前，`--max-old-space-size=1024` 下冷暖跑的完整输出须与大堆基准一致，须记录 512 和 1024 MiB 下各阶段峰值，暖跑耗时回退不得超过 15%，私有暂存不得超过 1 GiB，故障回收对照也须通过。

[WorkspaceSourceBoundary](../../../packages/limina/src/core/typescript-semantic/workspace-source-boundary.ts) 将规范化的成员归属、覆盖范围与路径清单以流式定长分隔 SHA-256 直接哈希为定长身份（`workspace-source-boundary-v3:<hex>`），occurrence 快照亦以不可变 boundary 对象为键在 WeakMap 中记忆其摘要。此前将原始路径清单直接写入每个上下文、分片或缓存副本会使体量随工作区规模与项目／导入数量乘积增长；成员集合不同仍会同时改变 boundary 摘要和 project identity，且 WeakMap 不会延长已释放 boundary 的生命周期。[预算测试](../../../packages/limina/src/__tests__/evidence-budget.spec.ts)与[存储回归](../../../packages/limina/src/__tests__/analysis-cache-shards.spec.ts)覆盖定长摘要确定性、分隔符防碰撞及成员／覆盖变化敏感性。

[FileOwnerLookup](../../../packages/limina/src/core/build-graph/file-owner-lookup.ts)在当前 analysis/provider 生命周期内持有 compiler-key 索引。新 generation 与 replan 从实际输入拼写重新建立索引。它只提供成员关系，不提供物理 freshness 或文件系统监听；绑定与版本证据独立校验，包括 symlink retarget。

**Derived**：仅限运行期的缓存适合受控 run/provider 生命周期。若外部调用者跨文件编辑复用同一 cache/request generation，source content 不在 key 中就可能复用旧结果；这不是现有 CLI 必然 stale 的证据。要支持长期 daemon，必须先定义 mutation/version contract，不能简单扩大缓存寿命。

Vue compiler request 回执属于单个语义 context/generation。面向 Program 的 module/type 回调在 bounded masking 前记录真实 SourceFile 与 redirect 生效选项；support preparation 不能填充这些回执。SourceFile 身份阻止同路径替换文件继承旧回执，context 销毁时释放回执。合格持久化重放只保存可序列化的请求身份与证明，不保存 Host 回调或编译器对象。[缓存回归](../../../packages/limina/src/__tests__/vue-analysis-cache.spec.ts)覆盖同一 SFC 的两个不同合成请求、编辑、adapter 失效及不新建 Program 的恢复。

## 工作区 Daemon

[客户端](../../../packages/limina/src/daemon/client.ts) 按用户、物理根目录和[协议版本](../../../packages/limina/src/daemon/endpoint.ts)（`protocol = 26`）定位本机私有端点。[路由策略](../../../packages/limina/src/cli/daemon-policy.ts) 允许第一条符合条件的本地命令自动启动缺失的服务。CI 和 CODEX_CI 默认独立运行。加载器兼容时，显式设置 true 或 false 优先于环境默认值。[CLI 入口](../../../packages/limina/src/cli.ts) 应避免提前加载终端渲染器。CLI 前台进程直接拥有终端渲染：交互式 TTY 在本地加载[终端渲染器](../../../packages/limina/src/flow/terminal-renderer.ts)，管道和结构化调用输出纯文本或结构化结果，不再通过 IPC 传输 Flow 帧。对于非 `acquire` 的请求/应答 RPC，[prepareReply](../../../packages/limina/src/daemon/ipc-profile.ts) 直接在响应帧上附加轻量级 `serverTiming: { decodeUs, workUs }`（在 [snapshot-wire.ts](../../../packages/limina/src/daemon/snapshot-wire.ts) 大帧投影/还原中保持透传，未启用 `--profile` 时不追加额外 `response-timing` 帧），`bind-workspace` 返回本次解析模式、耗时与项目数摘要，冷态 `prepare` 返回 `computeSummary`。客户端 [DaemonTelemetryCollector](../../../packages/limina/src/daemon/telemetry.ts) 在发起 RPC 时捕获当前 `AsyncLocalStorage` 任务上下文，通过 `intervalUnionUs(intervals) - serverWorkUs` 计算并发去重后的 IPC 通讯开销并排除 `acquire` 排队等待（单独计入 `queueDurationMs`），最终将运行级与任务级指标写入 `last-run.json`。用同一构建和等价磁盘缓存进行[命令配对计时](../../../packages/limina/bench/daemon.ts)，覆盖进程启动、IPC 和客户端退出。复用分析引擎仍需承担所选 Checker 的成本。

端点保留 `protocol = 26`。握手摘要覆盖执行范围、构建入口、Knip 批量读取和快照路径索引。任一端变更需要对端理解的请求或编码时，都要同步更新[运行时契约](../../../packages/limina/src/daemon/endpoint.ts)。即使在同一路径覆盖安装同一版本，摘要不同也会在命令获准前触发 `env` 不兼容退出。后续命令需要重新预热。这样可以沿用同一个工作区端点，避免两个进程同时监听和预热。

[端点运行时校验](../../../packages/limina/src/daemon/endpoint.ts)与[运行时监视器](../../../packages/limina/src/daemon/runtime-monitor.ts)将进程级兼容性与当前绑定配置状态分离。客户端握手（`clientRuntimeHello`）发送缓存的 Limina 版本与规范入口路径、Node 版本、可执行文件路径及其 `bigint` `stat` 戳、执行参数（运行 `.ts` 源码入口时为 `'source'`），以及覆盖运行时契约版本和指定环境变量（`NODE_ENV`、`NODE_OPTIONS`、`NODE_EXTRA_CA_CERTS`、`TZ`、`NAPI_RS_NATIVE_LIBRARY_PATH`、`NAPI_RS_FORCE_WASI`、`OXC_RESOLVER_YARN_PNP`、`LIMINA_WORKFLOW`、`LIMINA_DAEMON_PREWARM`、`LIMINA_DAEMON_PREWARM_DEBOUNCE_MS`、`LIMINA_DAEMON_IDLE_TIMEOUT_MS`、`LIMINA_DAEMON_IDLE_CHECK_MS`，Windows 上含 `SystemRoot`）的摘要。无关的终端或会话环境变量不会触发 Daemon 重启。Daemon 启动时仅解析一次并以 `toolchain` 类别记录已安装的 `limina`（`<root>/node_modules/limina` 的 `lstatSync` 入口与 `limina/package.json`，不监控 Daemon 入口脚本）与根/宿主 `typescript` 的 `bigint` 元数据戳；锁文件以及可选的 `@typescript/native-preview`（`tsgo` 仅在前台 `checker:build` 中执行，不参与管辖文件解析）均有意识地忽略。当 Vue、Astro 或 Svelte 工具链通过[工具链观测通道](../../../packages/limina/src/utils/toolchain-observation.ts)按需解析时，其规范物理文件按路径去重（`statSync`），同时记录各叶包 `node_modules` 链接入口（`lstatSync`），使后续校验无需重复 `require.resolve` 或读取文件内容。握手与出队仅核对进程级兼容性（`checkClientHello` 与 `checkProcessRuntime`），失配时关闭旧进程并由前台重建（配置与运行环境同时变更时同样优先重启）；仅配置变更则不重开进程，继续进入 `bind-workspace`。独立的调用方摘要对完整排序后的 `process.env` 与 `cwd` 计算哈希，使可执行框架配置或 Vue 插件（包括首个环境匹配的客户端，在 [vue-semantic-overlay.ts](../../../packages/limina/src/checker/vue-semantic-overlay.ts) 中持续追踪）在需要不同环境时于加载前交回前台并跳过不匹配的缓存复用，而不销毁共享 Daemon。`resolution` 仅比较 `NODE_PATH` 与是否越过工作区根目录的 `cwd`；`PATH` 仅保留在完整调用方环境摘要中，因为 Checker 与 Knip 均在前台执行且 Daemon 内部辅助子进程均使用绝对路径启动。只有显式传入绝对配置路径的图导出，才允许在同一工作区内切换目录且解析一致时共用服务。调用方负责配置求值、相对输出路径和渲染。Daemon 不改写自己的进程环境。

[监听服务](../../../packages/limina/src/daemon/server.ts)从发布归属记录到释放记录一直持有跨进程租约。记录缺失时可创建。替换已有记录必须证明进程已退出，并在租约内复核物理版本。竞争启动者在同一握手期限内重新查找已启动的服务。记录损坏、无权读取或进程可能仍存活时保留原记录，活跃 PID 的连接地址不可达也一样。状态查询不启动、修复或删除服务。[管理命令的诊断](../../../packages/limina/src/daemon/client.ts)说明失败阶段和原因，避免泄露端点或调用方数据。

[CLI](../../../packages/limina/src/cli/factory.ts) 和 [MCP](../../../packages/limina/src/mcp/worker.ts) 在配置求值前选定执行路径，连接前再复核运行时限制。MCP 每次计算仍须校验物理根目录和配置路径。CLI 在修饰终端输出前读取 CAC 解析后的位置参数和选项。帮助保留交互显示，机器标准输出只承载 JSON、NDJSON 或 MCP 协议帧。CLI 图导出负责写标准输出或指定文件，只有嵌入式调用方请求结构化返回值。见 [CLI 生命周期测试](../../../packages/limina/src/__tests__/cli-lifecycle.spec.ts)。

[连接过程](../../../packages/limina/src/daemon/connection.ts)从读取归属、派生进程、竞争后重查到兼容性重试共用同一截止时间。通用握手时限为 10 秒。带有单独连接预算的路径在确认配置可传输后、准备端点前开始计时。[启动 IPC](../../../packages/limina/src/daemon/startup.ts) 的成功回复只允许重查归属。工作区连接上的 `hello` 收到 `ready` 后才结束等待。排队、绑定和发布保留各自的约束。取消时关闭本次连接，不在本地重跑。超时不会授予终止子进程或删除归属的权限。无法识别的启动回复仍按 `startup/unavailable` 处理。归一化的启动细分阶段只出现在详细人类报告中。[连接测试](../../../packages/limina/src/__tests__/daemon-connection.spec.ts)分别验证迟到回复与长时间排队。

[服务端](../../../packages/limina/src/daemon/server.ts)发布归属后启动一次性宽限期，取通用握手时限的两倍与空闲期限中更短的一项。到期时若还有已接受的连接、客户端、队列或活跃命令，保留归属并在连接或客户端离开时重判。状态查询不能延长宽限期。`admitCommand()` 成功后、回复 `admitted` 前永久取消启动期回收，后续绑定失败或客户端断开也不恢复。请求计数增加更早，不能证明已放行。退出沿用普通空闲关闭与版本复核释放流程。[进程测试](../../../packages/limina/integration/tests/daemon-startup.spec.ts)覆盖半帧、等待执行权、断连和归属替换。

只有计算客户端会启动缺失的 Daemon。服务停止时，`status`、`stop` 和 `restart` 只返回引导。重启要求原进程空闲、环境兼容且绑定可交接。原进程复核调用方和配置闭包，关闭服务后交还纯数据绑定。新进程再次核对闭包后才使用该绑定。闭包发生变化时须由常规客户端重新加载。

[服务端](../../../packages/limina/src/daemon/server.ts) 先确认握手兼容，再让命令进入工作区队列。前台收到 `admitted` 取得队列执行权，绑定配置并等待兼容的解析结果后才开始执行命令。同一时刻只有一条命令持有执行权，覆盖重新规划、Checker 执行、发布和清理。收到 `end-command` 或连接断开后，先释放快照，再放行下一条命令。排队客户端断开时不占用执行次数。运行时不兼容时等已有请求结束。最后一个客户端离开后，停止计算并释放端点所有权。等服务端套接字全部关闭后再清理目录监听器，避免清理耗时阻塞停止或更换服务的响应。首次放行后默认空闲三小时退出（`10_800_000 ms`，可通过 `LIMINA_DAEMON_IDLE_TIMEOUT_MS` 覆盖）。空闲期间（`state.clients === 0`），`60_000 ms` 周期定时器（`LIMINA_DAEMON_IDLE_CHECK_MS`，`.unref()`）执行 `checkIdle()` 同时核对进程级戳与当前绑定的配置依赖闭包；若存在不一致，Daemon 以 `reason: 'incompatible'` 及零敏感信息的纯枚举 `trigger`（`'node' | 'toolchain' | 'config' | 'env'`）直接停用，不在后台自重启。[协议](../../../packages/limina/src/daemon/protocol.ts) 先发四字节长度，再发 V8 负载。分配内存前拒绝空帧和超过 128 MiB 的帧。完整负载直接解码，分片负载的每段只复制一次到目标位置。[协议测试](../../../packages/limina/src/__tests__/daemon-protocol.spec.ts)覆盖分片、截断和取消队列中间的请求。

CLI 在每次调用中求值一次配置，MCP [预热一个备用线程](../../../packages/limina/src/mcp/worker-pool.ts)。每次治理调用独占一个新线程，用完即终止。即使配置只返回数据，Node 仍可能在同一线程的多次调用间保留旧的模块解析结果。[配置传输](../../../packages/limina/src/config/transfer.ts)仅发送瘦身后的纯数据切片（`configPath`、`governanceRoot`、`rootDir`、`regions`、禁用时的 `cache: false`、`package` 以及 `source.knip` 的启用状态或各消费包的非空 `dependencies` 路径列表），连同预计算的 `ConfigModuleSnapshot`（不包含 `ConfigModuleEvidence`、原始文件字节，以及 `graph`、`proof`、`release`、`pipelines`、`concurrency`、`plugins` 等仅客户端字段）、有效配置版本（忽略 `concurrency` 并剥离 `plugins` 中的函数值），以及由 [prepareDaemonConfigTransfer](../../../packages/limina/src/preflight/config-observation.ts) 计算的单槽 `configHash`（排除纯 `mtimeMs`；快照不完整或缺少有效版本时使用 `unqualified:<uuid>`）。`plugins` 之外无法无损传输的配置仍在本地执行。收到 `admitted` 后，客户端重新核对求值配置时记录的输入。排队期间配置失效时，以 `configuration-changed` 中止本轮。通过后发送 `bind-workspace`。若 `configHash` 与 Daemon 当前绑定的单槽不一致，或命令要求强制分析，[服务](../../../packages/limina/src/daemon/compute-service.ts)取消预热、释放全部活跃快照句柄，清空治理任务备忘、缓存的治理数据、监听角色、反向 `extends` 索引和常驻缓存，再绑定新切片。Daemon 从不加载或求值 `limina.config.*`，也不对其导入闭包或 `cache.dependencies` 挂载目录监听器。客户端在每次调用时重新计算 `configHash`。

哈希有效且相同时，新传输仍须匹配有效版本、配置值、模块身份与来源种类。刷新元数据戳时，[服务](../../../packages/limina/src/daemon/compute-service.ts)暂停正在执行的预热，更新绑定缓冲区，并同步更新仍使用旧字节的[调度器](../../../packages/limina/src/daemon/prewarm.ts)绑定。监视器刷新观察值。刷新元数据戳不计入配置重置。

[Preflight 接口](../../../packages/limina/src/preflight/daemon-bridge.ts)通过 `readGovernanceData` 取数，通过 `requestGovernanceRule` 请求一次治理判断。每个[请求](../../../packages/limina/src/daemon/protocol.ts)声明任务、一个治理点、所需依赖及缓存开关。按项目或配置检查时还要指定目标。同一检查的请求通过 `checkId` 共享读取，用各自的 `requestId` 配对应答和可选的执行回执。单纯取数不会登记治理成功。

[订阅规则](../../../packages/limina/src/governance/subscriptions.ts)拒绝依赖缺失、重复或无关的请求。对于可缓存请求，Daemon 取出该治理点和目标最近一次发布的成功记录，逐一比对全部依赖的种类、作用域和内存版本号。顺序不影响命中。集合或版本变化都要重新执行。命中时返回统计和已有的 Source 策略警告。执行回执必须与原请求和交付版本匹配。登记成功前核对活跃快照、变更日志和所观测输入的状态。目录的设备号、inode 和纳秒时间戳一致时复用目录项摘要。时间戳变化时，比较排除 `.git`、`.limina`、`.tsbuild`、`node_modules` 后的有序目录项，避免 Knip 临时目录的创建和删除使计划失效。

硬边界——工作区拓扑与 B-2 用户侧 tsconfig 图（由 [core/tsconfig/user-graph-validation.ts](../../../packages/limina/src/core/tsconfig/user-graph-validation.ts) 共享 `validateUserTsconfigGraph`），以及推导出的声明引用 SCC 无环性（[reference-validation.ts](../../../packages/limina/src/core/build-graph/reference-validation.ts)）——直接在 Daemon 内执行（`LIMINA_DAEMON=false` 时调用同一 Core 校验器）。一旦违反，Daemon 以 `LiminaStructuredError` 拒绝 `validate-workspace`、`prepare`、`prepare-consumer`、空闲预热、`read-governance-data` 及 `request-governance-task`，不交付任何中间图或含环图（已移除 `cycleDiagnosticGraph` 回退与 `user-tsconfig-graph` 治理数据类型）。

使用默认 provider 时（包括固定传入 `preflight.providers` 的情况），[Graph 执行器](../../../packages/limina/src/graph-check/runner.ts)复用已绑定的会话，无须调用 `prepare` 或 `openFacts`。[客户端](../../../packages/limina/src/graph-check/derived-graph-check.ts)分别发送三次 `graph:check` 请求。每次请求声明一个 `subtaskId`、独立的 `cache` 开关和唯一依赖，即完整的 `derived-reference-graph` 投影。`graph:routes` 检查路由诊断并统计项目数。`graph:project-references` 即使没有边也会校验 `graph.rules`，再检查引用。`graph:reference-completeness` 检查引用边要求的包依赖声明。绑定的配置哈希已覆盖规则。投影保留供规则匹配的源码配置路径、Checker、solution、引用边、包元数据和路由诊断。引用边两端还会携带生成的声明项目路径。结合目标包的 `private` 标记，两种执行方式可以[报告相同的问题](../../../packages/limina/src/graph-check/workspace-reference-findings.ts)。投影省去项目文件清单、产物计划和完整的 manifest。

[服务端](../../../packages/limina/src/daemon/compute-service.ts)用 `checkId` 让三个请求共享同一次读取及其输入检查。首次需要执行时按需传图，后续执行可复用客户端持有的副本。前台准备、空闲预热和增量路径共用实例内递增的 `commitId`，仅在首次创建投影或已有的 `dataVersion` 改变时取新号。只推进变更日志进度时沿用原版本。用活跃快照生成新投影前，必须核对快照原有的输入证据。回执绑定本次读取、治理点和实际交付的版本。强制重查失败并正常发布结果后，撤销该治理点在相同版本上的成功记录。禁用缓存时不会新增成功记录。绑定的配置发生变化或实例重启时，内存记录清空。

Graph 的各项请求独立判断，治理点在当前版本上已有成功记录且满足复用条件时，可单独收到 `governance-task-skip`。全部命中时只传三项统计，无须传图。[工作流测试](../../../packages/limina/src/__tests__/daemon-governance-workflow.spec.ts)覆盖混合缓存开关、旧候选、日志缺口和过期回执。[CLI 测试](../../../packages/limina/integration/tests/daemon-check.spec.ts)检查仅有一项违规时，下次只重跑这一项。

Daemon 在结束解析等待时记录[变更日志](../../../packages/limina/src/daemon/change-journal.ts)序号。服务端批准 `begin-finish` 之前，若观察到[已激活的源码区域](../../../packages/limina/src/core/workspace/validated/path-index.ts)内的相关变更或已登记的域外输入变化，则中止本轮治理。首次建立区域索引时补查自命令开始执行起仍保留的事件。走 Daemon 的 [Checker 构建](../../../packages/limina/src/typecheck/checker/build-selection.ts)会把[受管声明](../../../packages/limina/src/core/build-graph/generated-configs.ts)写入工作区私有的 `.limina` 目录。面向用户输出目录的构建在本地执行。私有产物由发布和执行输入校验保护。向私有目录外[导出图](../../../packages/limina/src/graph-check/runner.ts)时，保留上次成功导出的文件及本次新建的首层目录（若有）的元数据。在 Windows 上，先将递归调用 `mkdir` 返回的命名空间路径与导出目标的各级父目录精确匹配，再按监听器使用的路径记录该目录。仅在对应元数据一致时忽略延迟通知。再次编辑仍需按输入角色判断是否中止治理。每份数据保留上次有效的分析进度，晚到或混入新输入的候选不能覆盖它。中止治理不会撤销已完成的分析或已写入的产物。

[计算客户端](../../../packages/limina/src/daemon/compute-client.ts)在匹配响应 ID 前处理 `workspace-changed`，取消治理并保持控制连接。[调度器](../../../packages/limina/src/execution/scheduler-loop.ts)停止启动新任务，等待在途任务退出。明确中止时不得回退到本地重跑。CLI 以非零状态退出并指出首个变更路径，结构化结果携带中止原因。完整检查获得执行权后，即使在绑定阶段中止也记录 `aborted`。独立命令中止不产生规则违规记录。

[客户端统计](../../../packages/limina/src/daemon/telemetry.ts)在解释成功、失败或回退之前记录匹配的主回包。没有主回包时只计请求。`client-summary` 不计 `response-timing` 辅助帧，生成汇总后才发送的 `end-command` 也不计入。按[逐请求指标](../../../packages/limina/src/daemon/ipc-profile.ts)核对时，`acquire` 不带主回包服务端计时。`daemon.ipc.<kind>.reply.work` 来自主回包，`daemon.ipc.<kind>.server.work` 来自稍后取样的辅助帧，两者不能相加。

显式指定 `--profile`、`--profile-output` 或 `--trace-incremental` 时，计算连接通过 `hello.governanceProfile` 请求 [Daemon Flow 报告](../../../packages/limina/src/profiling/report-daemon.ts)。普通命令和静默的 `LIMINA_PROFILE=1` 跳过采集器与逐目标统计。[客户端](../../../packages/limina/src/daemon/client.ts)和[服务端](../../../packages/limina/src/daemon/server.ts)保持业务请求不变，在 `command-ended` 中附带可选的 `daemonProfile`。[采集器](../../../packages/limina/src/application/analysis/daemon-governance-profile.ts)同步抛错时丢弃不完整的报告。发送任何字节前若编码失败，服务端移除报告再编码。缺失的观测标为不可用。面板独立于 schema v2 JSON 和命令结果。每份采集列表最多保留 256 项并标出省略数量。外部路径使用本次命令内的别名，Daemon 失败字段使用固定代码。

按四层读取本次命令。Regions 先比较项目和文件归属，另列变更日志。Source 分别展示配置解析与缓存决策、项目全量或增量分析。触发路径说明失效原因；文件级依赖准备按配置保留完整的解析总数（命中、未命中与累计耗时），不再逐条展开全部文件，而是按耗时从大到小仅展开最慢的前 5 项并附总计摘要（受影响配置内联展示，复用配置合并汇总）；交互式终端启用颜色时对关键阶段、高耗时与未命中状态进行语义高亮。同一时钟上的嵌套区间按并集计时。订阅部分逐个展示切片的变更状态，标明清单或检查点的共享耗时。Source 事实按目标对探测与分页去重，接收已有结果只计入一次复用。Knip 选择单列。每个治理项展示 RPC 区间并集、字节数、服务端工作、估算的通信等开销及客户端求值。请求与回执和任务遥测共用标识及区间。租约汇总还包含其他命令级 RPC。并发耗时不能相加推算 CLI 墙钟时间。

独立 Proof 取走追踪事件后，[预热调度器](../../../packages/limina/src/daemon/prewarm.ts)仍保留待消费的后台工作，直至批次被消费或重置。只有连续、完整的增量追踪才能归因到文件。追踪中断或超出采集上限时标记为 `unobserved`。后台耗时不计入本次命令墙钟时间。参见[采集器](../../../packages/limina/src/__tests__/daemon-governance-profile.spec.ts)、[协议](../../../packages/limina/src/__tests__/daemon-protocol.spec.ts)、[预热](../../../packages/limina/src/__tests__/daemon-prewarm.spec.ts)和 [CLI](../../../packages/limina/integration/tests/daemon-profile-ui.spec.ts) 测试。

[执行器](../../../packages/limina/src/execution/executor.ts)在处理分析缓存后、结束本轮执行前统一申请一次收尾。[独立命令](../../../packages/limina/src/cli/standalone.ts)获准后才展示治理结果。获准后即使在写入 Source 和完整检查结果之间观察到变更，也可继续发布本轮结果，新变更留给下一轮。只有获准后收到携带 `published: true` 的 `end-command` 才合并暂存的成功和撤销记录。其他规则违规不影响已通过的请求。中止、断线、其他轮次抢先发布或发布失败均丢弃暂存记录。[Source 和 Proof 磁盘候选](../../../packages/limina/src/governance/verdict-cache.ts)保留序列化数据和原始磁盘版本，结果发布后再复用现有写租约落盘。Source 和 Proof 部分通过的记录只留在内存中。

单独运行 `source check` 或在流水线里只订阅 Source 和可选的 Proof 时，使用[源码视图](../../../packages/limina/src/core/build-graph/finish-prepared-graph.ts)。它要求源码证据完整，检查器路由明确，项目引用绑定通过校验。请求完整图时，才计算输出、校验声明上下文并判断能否构建。[Daemon](../../../packages/limina/src/daemon/compute-service.ts) 在内部保留该视图，构建不能将其当作已准备好的工程图。组合工作流可以向 Source 提供完整图。

[Source 客户端](../../../packages/limina/src/source-check/daemon-source-check.ts)读取带版本的项目目录。之后的读取由 Daemon 同时核对目录身份和版本，防止目录更新后混入另一版的数据。路由和策略各校验一次，即使没有项目也要校验策略。按源码配置检查作用域，再按项目各自的检查器上下文检查归属和导入事实。同代且已准入的项目复用[冻结的源码配置](../../../packages/limina/src/core/facts/source-entries.ts)确定直接成员、资源解析和别名，生成的声明配置仍充当路由键。共享[归属输入](../../../packages/limina/src/source-check/source-projects.ts)使 Daemon 丢失内存记录后仍能复用磁盘中通过的项目结果。Core 已拒绝实现文件归属冲突。

导入授权使用共享策略、解析上下文、导入及资源事实和[相关包读取项](../../../packages/limina/src/governance/source-package-reads.ts)。批量准备版本，每页最多请求八个判定或缺失的项目明细。策略命中后仍可按需读取一次匹配输入。修改策略时比较每个项目实际适用的禁止项。修改清单时比较相关依赖键、作用域、提供方及命中的导入或导出分支。使用方正文未变也可能失效。

[Proof](../../../packages/limina/src/proof/runner.ts)请求覆盖事实，只在启用时请求入口祖先事实。Daemon 根据已验证的目录清单、检查器可达的配置和直接纳入的文件维护[覆盖计数和缺口](../../../packages/limina/src/governance/proof-membership.ts)。目录结构变化后，独立 Proof 可复用设备号、inode、修改时间和状态变更时间都一致的[目录清单](../../../packages/limina/src/core/workspace/validated/descriptors/listing.ts)。边界描述文件为链接或缺少可靠身份时重新读取所在目录。变更历史缺失时重建清单。即使复用了文件名，仍按当前包边界、输出排除和检查器选择重新筛选。通往产物项目的最后一条路径消失后，原先隐藏的文件即使内容未变也可能重新可见。[工作区摘要](../../../packages/limina/src/governance/digests.ts)必须包含当前输出根。正文编辑可以保留两组事实。新增未管辖的候选文件只改变覆盖。扩展直接成员则可能只改变公共目录。客户端仅对缺口匹配精确和 glob 例外，并按每份配置自己的关联入口执行祖先检查，不搜索最近的配置。策略重新绑定后可以保留旧成员集作为比较基线。比较前须重新发现当前配置并校验解析观察。即使部分路径失败，正常完成的命令仍可保留成员索引、已放行的缺口和通过的入口判定。仅当所有缺口均获放行时才发布覆盖成功记录。[增量用例](../../../packages/limina/integration/tests/daemon.spec.ts)覆盖策略修改、连续失败和同时修改文件选择器。

在 [execution-tasks.ts](../../../packages/limina/src/pipeline/execution-tasks.ts) 中，Daemon 模式下 `workspace:validate` 在 `validate-workspace` 成功后立即返回，不再通过 `ensureWorkspaceValidated()` 提前触发 `prepare('auto')`，而是将 `prepare` 延迟到 `core:analyze`（或命名流水线的 `checker:build`）。独立执行的非 `--watch` `limina checker build` 同样路由到 Daemon（共享绑定槽位与硬边界，并传入 `enforceReferencePolicy: false`，避免软性 `graph.rules` 拒绝阻塞独立构建）。在 `prepare` 与 `prepare-consumer` 期间，[serializePreparedGraph](../../../packages/limina/src/daemon/compute-snapshot.ts) 剥离 `artifactPlan.changes`（标记 `remote: true`，消除 `Buffer.concat` 产物字节传输）、仅复制非惰性 `manifest` 字段（绝不触发 `dependencyEdges` / `declarationBindings` 惰性 getter），并在未订阅 `source:check` 时省略 Knip 负载。`prepare`、`prepare-consumer`、空闲预热与只读治理检查均保持纯计算零写盘；当前台命令需要将生成产物落盘时，显式发起前台专用 RPC `materialize-artifacts`（`snapshotId`），由 Daemon 通过 [materializePreparedGraphArtifacts](../../../packages/limina/src/preflight/materialization.ts) 在跨进程写租约与崩溃标记保护下直接将原始 `ArtifactPlan`（`byteSource.chunks()`）流式写入磁盘（基线漂移或存在恢复标记时返回 `needs-replan`，客户端刷新后最多重试一次，同时驱逐持有该 `preflight` 的缓存快照）。对于已绑定且具备合格 `configHash` 的配置（未设置 `cache: false`、非 `--force`、监听器未降级，且配置字节与规范化能力订阅一致），[DaemonComputeService](../../../packages/limina/src/daemon/compute-service.ts) 通过引用计数保留 `LiminaPreflightManager` 实例，维护按 `producer-build` / `complete` 分槽的准备快照缓存与单槽 Svelte 消费者快照缓存（按 `receiptIdentity` 与 `producerDesiredRevision` 匹配），并在跨越 `releaseSnapshot` 复用预序列化响应模板前校验：`session.cache.generation`、`index.liminainfo` 物理修订（`readPhysicalRevision`）、`canPublish` 发布状态（`publishedStoreRevision`；仅在当前物理修订已提交或暂存为 `unchanged` 时省略 `cachePublication`，使前台 `publishAnalysisCache` 直接返回而无需再次校验）、覆盖全部观测路径（含 `node_modules` 符号链接、祖先目录，以及 Svelte 消费者的 `baseline.inputs` 与产出声明文件）的 `bigint` 纳秒级戳，以及主/辅产物命名空间的 `readMaterializationStateSnapshot` 一致且无恢复标记。缓存的 `producer-build` 快照不会在并发活跃句柄间共享，且在 `prepare-consumer` 未命中并原地修改 `preflight` 前会被驱逐；每个 `LiminaPreflightManager` 拥有独立的 `AbortController`，仅在快照计算期间转发调用方的 `AbortSignal`，避免已完成客户端断开连接时中止缓存快照；`bind-workspace` 重置与 `close()` 会释放全部缓存引用。在同一活跃句柄内，重复的 `validate-inputs`（无活跃 fact 集时的 `mode: 'graph'`，以及 [selected-execution-inputs.ts](../../../packages/limina/src/daemon/selected-execution-inputs.ts) 中 `SelectedExecutionInputs` 的 `mode: 'selected'`）可复用同一句柄或范围的检查点。严格检查点和带例外的检查点都要求观测输入的修订号不变。先核对严格检查点，再按例外路径的原始拼写精确匹配。戳失配或出现检查点以外的变更时，回到完整的 `assertStable`，区分实际漂移和等价触碰。前台继续负责全部软性治理规则执行、外部工具、问题记录与分析缓存发布。纯计算准备、校验或治理任务 RPC 在副作用开始前断线可在本地重算；`materialize-artifacts` 期间或前台产生副作用后断线禁止静默重放。

工作区校验可以把目录清单和已解析输入交给同一命令内的一次准备。交接要求绑定与日志版本一致且监听正常。准备阶段重新核对目录戳和文件文本，并自行构建路径索引。独立的 Svelte Graph 请求在绑定时仍走生产者阶段。完整分析留给前台任务，以便记录消费者错误并控制用户配置的执行时机。

Daemon 把完整图写入单个产物目录后，[准备快照](../../../packages/limina/src/daemon/compute-service.ts)可以沿用这份计划实际写入的版本。复用前仍需核对磁盘缓存、观测输入和恢复标记。下一条命令以已写入的文件集合为基线，不再报告待写入的变更。[物化器](../../../packages/limina/src/core/build-graph/materializer.ts)在写租约下再次核对版本、目标路径和编译证据。匹配时不写盘，版本漂移时重新规划。Svelte 生产者与消费者交接、含辅助产物的计划保留各自的版本检查。[复用与漂移测试](../../../packages/limina/src/__tests__/daemon-governance-workflow.spec.ts)

大型[准备响应](../../../packages/limina/src/daemon/snapshot-wire.ts)只在本帧内为重复的输入路径编制索引。[源码路径采集器](../../../packages/limina/src/core/analysis-cache/execution-inputs.ts)在每次响应内只提取一次工作区拓扑，仍要求每个配置已有观测，再分别加入其锁定上下文和等价输出的输入路径。发送方核对路径和内容均相同后，生成文件才可引用同帧产物。索引表绑定请求、快照、代次、用途和版本。在还原命名空间路径前拒绝无效引用。生产者和消费者的响应均可独立解码，丢失前一条响应不影响后一条解码。生成文件较少时，也要考虑生成配置和 Vue 共享的执行路径。只为引用量大且重复占比高的路径表启用这项优化，输入顺序和每个配置的选择保持不变。

[治理命令入口](../../../packages/limina/src/cli/governance-actions.ts) 与仅供独立执行的命令注册分开加载。请求内创建的文件监听器可能在整个服务生命周期内保留请求的异步上下文。用工作区上下文创建监听器，便可在保留监听的同时释放请求资源。

框架工具可能长期保留首次调用的异步上下文。[读取观察器](../../../packages/limina/src/utils/analysis-input.ts)在操作及其等待的异步工作期间收集嵌套读取和批量发布。同步返回、抛出异常或异步完成、失败时解除观察器链。工具之后触发的回调不能通过观察器保留已结束的分析代次或追加输入。

[服务端](../../../packages/limina/src/daemon/server.ts)按需报告 RSS、堆内存和外部内存。请求结束后，临时分配和分配器保留的内存仍可能占用 RSS，单看 RSS 无法判断哪些分析数据已经失效。RSS 不触发淘汰、限流、退出或延迟重启。状态查询不会延长空闲期限。[进程退出记录](../../../packages/limina/src/daemon/exit.ts)只用于诊断（保留 `reason`，在 `incompatible` 退出时附带可选且经校验的枚举 `trigger`，不持久化任何路径、参数或环境变量值），无法解释进程被强制终止的原因。

[会话](../../../packages/limina/src/daemon/session.ts)先绑定根目录和本次客户端输入，再根据区域事实安装订阅。前台绑定（包括独立 Proof）和已经触发的后台批次在复用结果前，按[冷算时的包管理器规则](../../../packages/limina/src/core/workspace/package-discovery.ts)重新核对候选目录及清单是否存在。没有 CLI 绑定时，[直接调用准备入口](../../../packages/limina/src/daemon/compute-service.ts)也要先核对成员，再处理待执行的批次。空闲预热使用批次自身的配置。比较完整目录集合，成员数相等也可能发生替换。已有日志能说明成员变动时沿用该记录，否则补记对应的目录变动。即使预检失败，也可以记住这次探测的目录，但只有通过预检的成员选择才可复用。后台批次提交前不得发布新选择。

不为 workspace 通配符、静态前缀或公共祖先设置成员发现监听。域外新增成员可能不会主动触发预热。原成员目录仍在但清单消失时，在本轮拓扑中移除该成员，保留清单原路径的精确监听。目录也已删除时，下次绑定可重新发现它。绑定时复核已知缺失的根目录，使同路径恢复的包无需等待重试计时器。缺失的根清单、损坏的链接、解析错误和拒绝访问仍按错误处理。激活包的清单仍有独立的分析职责。锁文件名本身不触发环境失效。客户端可通过 `cache.dependencies` 声明锁文件或工作区声明文件。进程兼容性检查单独执行。

[Core](../../../packages/limina/src/core/workspace/validated/watch-scope.ts)将已验证的目录清单与包边界、输出索引相交，保留空目录和排除包下单独激活的后代。排除 `.` 后，精确输入仍可通过 `rootDir` 定位。[输入角色](../../../packages/limina/src/daemon/watch-inputs.ts)区分本地描述文件、根级 `knip.json`、本地 `extends` 依赖、实际命中和未命中的解析候选，包括按需解析的资源文件。目标缺失时，在最近的允许祖先目录上只匹配首个缺失名称。精确查找不授予源码成员资格。逻辑路径和物理路径都要排除输出目录。固定目录名从各自的激活根往下检查。对没有激活包的工作区精确输入，从工作区根往下检查。通过链接引用的工作区基配置可登记本地真实文件。过滤无关名称及普通源码身份和内容均未改变的保存。

Source Config 通过文件或父目录软链管辖源码时，沿用建图时的[包归属校验](../../../packages/limina/src/core/build-graph/source-package-scope.ts)。先扣除 Region 已处理的整包根路径映射，再为剩余的[源码软链](../../../packages/limina/src/daemon/source-links.ts)登记反向关系。真实文件或中间链接变化时，通知所有受影响的逻辑路径，并保留原事件供其他管辖者使用。复用现有 Region 事件流，无需增加原生订阅。登记的路径必须位于同一激活包内，并排除忽略路径和输出目录。中途经过的排除路径没有独立订阅。若最终回到已接纳的文件，仍登记该目标，但只改动被排除的中间链接可能无法唤醒 Daemon。只要观测到链接变化，即使文本相同，也会让逻辑根文件按结构变更重新分析。[Source 回归用例](../../../packages/limina/integration/tests/daemon-source.spec.ts)让同一份文件分别按 TS 和 TSX 解析。

目标可能在下一轮建图得出归属前就已缺失。保留上次接纳的管辖关系，只跟踪路径上首个缺失名称。该名称出现后，重新检查包边界，登记下一段名称并立即复查。大小写和 Unicode 写法的差异只用于筛选复查候选。按原管辖路径读取，发现绑定或内容有变化才记录。候选批次失败时不推进消费游标，也不发布新归属。准入时复查链接，替换、重置或关闭时清理失效映射。开启空闲预热时，补齐目标即可让[后台批次](../../../packages/limina/integration/tests/daemon.spec.ts)在下次命令前提交。关闭预热时，由下一次前台请求消费变更。

普通源码写入可能打断内容哈希读取，但文件的物理绑定仍未改变。单独保留绑定证据，不用不稳定的摘要取得源码复用资格。回放发现内容与记录的摘要不符时，即使时间戳相同也要丢弃该摘要。完整语义路径重新采集稳定的源码身份，并在准入前独立回放读取。被替换、删除或无法证明的绑定仍是结构变更。[监听测试](../../../packages/limina/src/__tests__/daemon-watch.spec.ts)覆盖哈希期间保持绑定的写入及替换。

[监听计划](../../../packages/limina/src/core/workspace/validated/watch-plan.ts)从治理树的虚拟根深度优先遍历。遇到父订阅未覆盖的激活包时，记录其物理目录。固定忽略目录会截断父订阅的覆盖范围，因此其下独立激活的包需要单独订阅。先完成区域验证，再为这些目录并行注册 [Parcel 订阅](../../../packages/limina/src/daemon/region-watches.ts)。仓库外的软链目标可以独立成根。若 A 激活、A/B 是普通的排除包、A/B/C 又激活，三者共用 A 的递归订阅。B 中的普通源码事件在进入变更日志前丢弃，C 的源码和显式跟踪的边界文件仍可使分析失效。源码检查点只使用验证过的成员目录。

[原生后端](../../../packages/limina/src/daemon/watcher-backend.ts)在各订阅根下排除 `node_modules`、`.git`、`.limina`、`.tsbuild`，并排除声明输出目录的逻辑路径和物理路径。按字面转义 `dist[beta]` 等目录名。若激活包的软链路径经过固定忽略目录，允许该名称本身的事件通过，以便换绑时撤销旧目标的订阅。父订阅仍排除该目录的后代。订阅树内的精确输入复用所在树，树外输入按父目录合并，只允许指定的直接子项名称通过。根级 `knip.json` 也遵循这个规则。区域根、排除项和绑定名称的有序指纹 `planKey` 不变且覆盖健康时，直接复用整组区域订阅，独立更新输入角色和树外订阅。状态中的 `regionSubscriptions` 和 `anchorSubscriptions` 统计应用层订阅。被排除的包仍可能占用内核监听资源并产生原生事件。

在 macOS 上，根目录移走后，Parcel 2.6.0 可能自行停止 FSEvents 事件流。立即停用旧回调，给原生事件流留出 50 毫秒再取消订阅，等释放完成后再绑定。这能缓解移动根目录时观察到的进程崩溃。等待固定时长无法保证原生清理已经完成。

在 Linux 上，Parcel 按路径缓存 inotify 的目录清单。从精确输入切换到区域，或变更输出排除项时，先释放同路径的旧清单。Parcel 收到目录创建事件时会注册该目录。核对设备号和 inode 后即可复用，不能据此推断整棵移入目录的后代都有覆盖。接纳缺少注册证据的新后代时，重新订阅受影响的区域。扩展已提交覆盖时，所有平台都要复核新接纳目录的普通源码文件名；目录戳一致不能证明源码名称未变。若批次失败且无法证明缺失源码目标的父目录已被覆盖，只对该精确名称做退避复查。恢复覆盖、目标出现或映射失效时停止。普通请求无需重新扫描工作区。

在 Windows 上，`@parcel/watcher` 2.6.0 的 `WindowsBackend::unsubscribe()` 会在非发起线程调用 `CancelIo` 并执行 `CloseHandle` 后立即销毁 `Subscription`（及其 `OVERLAPPED` 缓冲区），而后台线程上可能仍有未决的 `ReadDirectoryChangesW` 完成 APC（上游 `parcel-bundler/watcher#262`）。Limina 在 Windows 上继续统一使用 `@parcel/watcher` 且不保留 `fs.watch` 回退；为减少健康状态下的非强制配置重置触发 `unsubscribe()`，[会话重置](../../../packages/limina/src/daemon/session.ts)通过 `detachForRebind()` 清除目录覆盖并暂存活跃的 Windows [区域与锚点订阅](../../../packages/limina/src/daemon/region-watches.ts)，使下一次绑定可直接复用未变化的根目录订阅而不触发取消订阅，同时仍会释放发生变更、被丢弃、出错、强制重置（`--force`）或会话关闭时的订阅。这可以降低仅修改配置时触发 `#262` 的风险，但无法在必须取消订阅时从 JS 层根除上游原生缺陷。

移走已跟踪的目录后，内核仍可能监听原 inode。发现[目录身份](../../../packages/limina/src/daemon/directory-watches.ts)丢失时，释放共用该 inotify 文件描述符的订阅并使基线失效，再恢复覆盖。Parcel 2.6.0 的删除事件只提供旧路径，无法区分文件和目录。将排除包中未登记身份的目录移入 `node_modules` 时，内核可能保留原监听。旧路径上的域外源码通知仍会被过滤。此类安装环境变化后，用 `limina check --force` 重建订阅。不要为每个域外删除事件重扫工作区。

准备候选时复用身份和过滤条件相同的订阅。等待注册完成，核对新增目录的清单和物理身份，拒绝注册期间日志又有变化的候选。回滚时释放多余订阅，若旧订阅已无法恢复，则使基线失效。先停用回调，再关闭订阅，取消后才完成注册的订阅也要释放。强制重新绑定时刷新原生目录清单。激活根丢失时，只对已知绑定做退避重试。注册失败会阻止复用并给出恢复提示。缺少 `@parcel/watcher` 平台二进制文件时，须修复安装并重启 Daemon，绝不回退到 `fs.watch`，也不扩大监听范围。参见[生命周期回归用例](../../../packages/limina/src/__tests__/daemon-watch.spec.ts)。切换命令可能替换整套订阅而不改变日志版本。治理结果和工作区硬边界只有在订阅代次相同时才能直接复用。新一代首次读取时重新建立所需观测。Source 延迟解析的资源链接还须精确监听允许范围内的物理目标。

[绑定命令](../../../packages/limina/src/daemon/command-inputs.ts)时，在激活预热或复用已覆盖的结果前核对已完成的保存。先协调工作区成员，再比对已发布输入和已激活目录，包括空目录。同一路径优先使用最近的内容证据，只有绑定信息的 Proof 条目不能覆盖它。失败重试时复查待处理源码的内容。目录变化时，比对已准入的名称，包括 JavaScript 候选。缺少清单时回退到目录级失效。变更仍走原有日志和批次规划。只有本次命令内状态仍相同的迟到通知才能合并，命令结束后释放证据。关闭缓存时仍独立计算，强制检查仍重新发现输入，监听出现缺口时禁止依赖覆盖复用。

监听健康时也可能有通知在排队。[CLI 集成测试](../../../packages/limina/integration/tests/daemon-check.spec.ts)在引入错误和修复期间暂扣通知。[会话测试](../../../packages/limina/src/__tests__/daemon-watch.spec.ts)区分重复通知和再次编辑。适用范围是文件身份和变更元数据可靠的文件系统中已准入的输入和已登记的查找路径。并发写入没有原子快照保证，未登记的安装变化仍需显式声明。终端输出、退出码和发布的问题记录属于同一次运行。实际发生的 Checker 或写入失败仍计入结论。[执行输入校验](../../../packages/limina/src/core/build-graph/workspace-input.ts)用独立的读取器复核原始描述文件和所选输入的祖先。局部校验不能替其他目标或完整发布背书。新的成功回执、持久化缓存发布和受管写入各自保留输入校验。[常驻分析](../../../packages/limina/src/utils/resident-analysis.ts)不设固定字节上限。缓存条目本身不能授权监听或回填失效代次。

[变更日志](../../../packages/limina/src/daemon/change-journal.ts)为每条路径保留最近一次观测，最多保留 4,096 条路径。每个候选从自己的版本开始读取变更。未知事件或历史淘汰可能造成缺口，此时不能靠这段历史缩小工作范围。请求完成时保留其间发生的新变更。

[批次调度](../../../packages/limina/src/daemon/prewarm.ts)在首次合格且订阅语义分析的 `bind-workspace` 后立即启动。后续变更按静默 100 毫秒或首个有效变更后 500 毫秒收批，以先到者为准。`LIMINA_DAEMON_PREWARM_DEBOUNCE_MS` 接受非负有限数值，只覆盖静默时间。`LIMINA_DAEMON_PREWARM=false` 关闭后台计时，首次绑定和前台分析请求仍会立即处理待办变更。接纳命令时暂停空闲后台调度，前台读取或准备在修改 `WorkspaceSession` 之前会先中止并等待仍在运行中的后台批次，避免前后台区域订阅并发冲突。兼容的前台请求加入正在进行的解析，取消等待只解除当前请求。强制分析、关闭缓存和配置身份不完整时沿用原有复用限制。Checker 执行、Knip、问题记录和磁盘发布留在前台。Svelte 生产者计划仍须交接给消费者。预热命中显示已提交批次的耗时，当前命令的绑定耗时另计。纯内容批次复查目录身份和时间戳后可复用目录清单摘要。结构变更重新采集摘要。

从默认检查切换到独立 Source 时，[调度器](../../../packages/limina/src/daemon/prewarm.ts)将后续编辑限制在 Source。若最近提交的批次已经覆盖这次请求，切回默认检查或 Graph 可以省去一次准备。调度器先核对配置、调用方环境和解析身份，要求日志没有待处理变更，区域订阅仍有效，缓存与监听计划的世代均未变化。活动批次和待初始化的订阅不能走这条路径。若中途已按 Source 单独处理了一次编辑，上一个完整批次就失去了代表当前输入的资格。即使日志已清空，扩大范围时也要重新准备。复用保留原批次编号，命令仍要核对保存到磁盘的输入。

一份生成配置可能既是 Graph 从暂存区读取的输入，又是即将写出的文件。[Daemon](../../../packages/limina/src/daemon/compute-service.ts) 只在同一份完整计划首次成功写入后，才可更新该路径的 Graph 回执戳。快照、订阅代际和输入集合必须仍然有效。只允许更新本次新建或修改、且始终从暂存区读取的生成配置。显式输入或任何一次物理读取都会排除该路径，读取顺序不影响判断。使用写锁内核对文件内容前后一致的[文件戳](../../../packages/limina/src/core/build-graph/materialization-state.ts)。释放写锁后再取戳可能误认随后发生的外部编辑。接受回执时仍要复核实际文件。若 Graph 输入被拒，下次扩大订阅范围时必须重新准备。

语义批次先暂存区域计划、精确输入角色和目录身份，保留已提交的订阅。候选计算成功后才准备替换订阅，再独立复核图和输入，最后同步准入整个批次。因此，无效新成员不会在计算失败时提前退役 inotify 流，已有监听覆盖得以保留。订阅尚未准备的候选不能提交。准入时仍复核目录戳和链接绑定；若准备订阅后丢弃候选造成真实监听缺口，仍按缺口失效。[监听回归测试](../../../packages/limina/src/__tests__/daemon-watch.spec.ts)覆盖回滚、成功替换，以及延迟注册前后未上报的目录修改。[arrival CLI 历史](../../../packages/limina/integration/tests/incremental.spec.ts)保留严格的失败和未变项目复用断言。

[配置依赖](../../../packages/limina/src/core/tsconfig/user-graph.ts)记录编译器在整条 `extends` 链中查找失败的文件。尚不存在的精确路径，优先级可能高于已有的 `.json` 文件。[嵌套和多父配置测试](../../../packages/limina/src/__tests__/tsconfig-extends-probes.spec.ts)覆盖候选出现和退出。探测结果可使所属配置失效，不会赋予候选文件源码成员身份。

[项目计划](../../../packages/limina/src/core/analysis-cache/project-batch.ts)比较当前配置发现结果与上次提交的管辖映射。文件内容未变也要比较两版的全部管辖配置。移除退出的配置，完整解析新增或失效的配置，其余根文件变化按 Source Config 合并。每份配置的路径集合覆盖选中的模块路径、原始路径、失败候选和影响解析的输入。对于通过链接引入的工作区包，同时保留包的逻辑路径和工作区内的实际路径，也覆盖尚不存在的子路径，无需监听安装目录。结构变更先查询旧集合。只有 TypeScript、Vue、Astro、Svelte 普通实现文件的稳定内容修改可以跳过反查。直接管辖方和实际读取内容的配置仍要复核输入。声明文件、包元数据和文件替换保留结构检查。按消费项目实际命中的路径判断，同批无关写入不扩大查询失效范围。查找路径命中就调度消费项目，包括根文件出现或消失的情况。若 Native 观察完整且环境稳定，则沿用磁盘恢复时的观察计划，核对根文件变化，逐条检查查询输入、目标归属和回执。已有根文件的包作用域变化仍会使上下文失效，即使同一批次也修改了它的正文。证据不足时扩大解析范围。同一份配置可能发生回退或多次调用编译器，因此单独统计 Program 创建次数。

[常驻缓存暂存](../../../packages/limina/src/utils/resident-analysis.ts)让本批读取候选记录，已提交记录保持有效。上批复用的框架输入先复制再追加。Source 增量只更新部分工作区。连续提交增量时，保留最近一批完整预热的工作集供复用。输入变化仍会触发失效，新一批完整预热会替换旧工作集，常驻字节上限照常生效。每份 Source Config 完成后和最终输入复核后都让出事件循环。出现新变更时，整批丢弃候选记录、派生数据、管辖关系和订阅，从上次提交的位置合并所有未处理变更重新规划。在同一段同步操作内检查事件版本和绑定，切换数据、订阅与提交位置。后续磁盘发布仍须复核物理基线。失败且没有新变更时，保留待处理变更，等待中的命令报错退出。新变更或显式请求到达后再重试。边界用例见[调度测试](../../../packages/limina/src/__tests__/daemon-batch.spec.ts)、[会话测试](../../../packages/limina/src/__tests__/daemon-prewarm.spec.ts)与[项目测试](../../../packages/limina/src/__tests__/resident-project-scheduling.spec.ts)。

发布派生图时，若某项目上次无需完整项目检查，本次也未受影响，[Graph](../../../packages/limina/src/graph-check/runtime-dependency-governance.ts) 可以跳过该项目的运行时依赖收集。[Daemon](../../../packages/limina/src/daemon/graph-runtime-checks.ts) 将此判断随批次一起提交。如果文件和目录都没有变化，完整批次可以复用同一事件版本上最近一次提交的 Source 批次或完整批次的判断。有文件变化时，只有既有 JavaScript 或 TypeScript 实现文件的内容变更才可复用。中间的 Source 批次可以保留无需重算项目的上一次 Graph 判断。项目受影响、监听中断、配置或存储修订变化时丢弃对应判断。即使是空批次，也要核对当前 Graph 作用域和项目记录。监听必须连续有效，订阅、工作区和文件归属必须一致，Core 还须在新批次中重新校验并采纳同一份[锁定项目记录](../../../packages/limina/src/core/build-graph/resident-locked-project.ts)。在原位置替换记录也会使判断失效。TypeScript 中未被原生证据覆盖的请求仍需收集，例如未被局部变量遮蔽的 `require.resolve`。Vue 会重新校验框架采集清单。当前请求已有运行时事实时优先使用这些事实。

这项判断不能提供 Source 事实、诊断或磁盘缓存记录。[预热测试](../../../packages/limina/src/__tests__/derived-graph-fast-path.spec.ts)覆盖调用方变化后的空批次、订阅扩展、无关编辑、工作区导入损坏与修复、仅在运行时出现的查询。使用[`runtime` 回放](./development-workflow.md#回放增量检查)比较不同命令和缓存路线的实际工作量。

独立 Source 请求可以从上次满足条件的 Source 或完整批次继续处理已加载全部项目的目录。[检查点](../../../packages/limina/src/daemon/source-checkpoint.ts)按唯一的 Native 管辖项目归组普通文件变更，排除其他项目也读取内容的文件。所选作用域和共享输入清单沿用完整恢复的[分析控制器](../../../packages/limina/src/preflight/analysis-cache.ts)。签发新回执时，[输入检查](../../../packages/limina/src/core/analysis-cache/input-checkpoint.ts)还覆盖未收到事件的路径、按原路径向上的祖先、探测时不存在的路径、类型包成员和物理内容。当工作区上级目录的[监听](../../../packages/limina/src/daemon/session.ts)只提供路径查找线索时，单独核对已跟踪的路径和候选文件，不将整个上级目录的成员变化计入工作区。只有针对计划生成物的探测可以略过，实际内容读取和显式输入都要保留。事件记录不连续、路径绑定变化、目录加载不完整、依赖增加、启用 Knip 计划或证据不充分时，扩大范围，按常规流程准备。

[判断 Source 事实是否相同](../../../packages/limina/src/core/analysis-cache/source-impact.ts)需要编译器对变更后的文本做当次有界观察。按顺序比较导入项，并比较解析结果、成员、共享输入、读取记录和引用要求。语法差异可以提前终止这次尝试。若只有源码位置变化，按文件、语法和出现次序匹配普通 TypeScript 导入项，逐一核对新旧编译器请求。用新位置更新独立的 Source 事实和规则版本。配对不唯一、请求变化或事实缺失时，回到常规采集流程。推进只读结果时，复核选定输入、变更文件的身份和内容、配置和事件记录。只替换相关 Source 块，整体切换独立目录。会暴露旧源码版本的生成输出和声明上下文同时失效。后续 Graph 或 Checker 请求须自行验证所需证据。[Daemon CLI 测试](../../../packages/limina/integration/tests/daemon-source.spec.ts)覆盖连续编辑、父块损坏和重新执行可发布的构建。

[DerivedGraphFastPath](../../../packages/limina/src/daemon/derived-graph-fast-path.ts) 仍可在独立的 `#ensureGovernanceData` 请求中加速读取 `derived-reference-graph` 和 `region-file-owners`。要求无活跃快照、监听健康、启用缓存、最多 16 个普通单归属 TypeScript 实现文件，且项目只有 TypeScript 源码并且没有 Vue 候选插件。复核其余输入戳、目录条目、依赖签名、声明字节、运行时导入保留集以及提交前后的守卫。内存增量 emit 最多保留 4 个活跃项目 Program 和 32 MiB 源文本。命中时只更新这两项派生结果。完整批次仍要完成准备和校验后才能发布任何派生结果。见[快速路径回归测试](../../../packages/limina/src/__tests__/derived-graph-fast-path.spec.ts)。派生边无法完整表示空项目、未解析的工作区导入或缺少目标归属的请求。把需要项目级检查的标记计入派生图版本。规则拒绝引用时，客户端还要检查导入位置。命中规则缓存也要报告未匹配模式的警告。独立 Graph 命令将预热失败交给前台任务记录，以便按调用查询问题。

请求持有的小型[证据分片](../../../packages/limina/src/core/analysis-cache/evidence-spool.ts)在同一会话内可以合计使用最多 4 MiB 的临时内存，减少只读命令反复创建私有文件和加锁的开销。同一份字节同时计入证据内存预算，临时额度或证据预算不足便沿用磁盘暂存。每个暂存区独立持有副本、校验摘要，并向读取者返回副本。即使代次失效，也要等暂存区关闭且[最后一个借用者归还](../../../packages/limina/src/__tests__/resident-analysis.spec.ts)后才释放额度。会话只记录用量，不保留分片。

[存储层](../../../packages/limina/src/preflight/analysis-cache-store.ts) 分开维护写入所需的物理基线与本次读取候选。可发布的 `prepare` 期间，Daemon 编码器将[独立记录](../../../packages/limina/src/core/analysis-cache/resident-block.ts)放进暂存区，只返回纯数据 `DetachedCachePublicationPayload` 而不写盘。前台 CLI 获取跨进程写租约、写入内容寻址分片、复核输入稳定性与物理基线、原子替换 `index.liminainfo`、回收不可达分片，再携带已发布索引字节发送 `commit-publication`。Daemon 仅在当前代次与磁盘物理版本仍然一致时准入暂存记录，并清理已被取代的只读差量。失败或取消时释放预留空间。暂存单独统计估算字节数，无需淘汰既有记录。成功提交时，因内容相同而跳过暂存的块也会继续保留。重开时先检查索引、物理字节及摘要，再借用已冻结的块。淘汰立即移除查找入口，最后一个借用方退出后才扣减用量。Native 快照根、行身份和证据分页文件归当前请求所有，执行回执与临时资源不会随数据共享。

只有命令等待的首个批次完成了纯 TypeScript 全图分析，且没有旧索引时，`graph:prepare` 才能复用[该批次已编码的块](../../../packages/limina/src/preflight/analysis-cache-store.ts)。机会只留给第一次准备请求。即使请求取消或只读，后续请求也要重新编码。核对原驻留候选、变更日志、代次、索引内容和块摘要后，重新生成发布记录。只有作用域、种类和位置相同的块才用原字节，其余块重新编码。前台仍要在写租约内校验输入和物理基线。[发布测试](../../../packages/limina/src/__tests__/daemon-prewarm.spec.ts)覆盖重试、写入竞争和驻留数据淘汰。

每一页都可能包含完整的工作区文件归属索引。[驻留分片](../../../packages/limina/src/core/analysis-cache/resident-block.ts)通过结构校验后，逐项比较文件成员、物理身份等全部字段，内容完全一致才共享已冻结的 `coverageIndexes`。每个会话只用一个弱引用寻找候选，淘汰后的页面可以被回收。[项目投影](../../../packages/limina/src/core/build-graph/resident-locked-project.ts)可保留同一个已发布的索引对象。各持有者独立估算用量。每次请求都有自己的快照根。

[驻留模板](../../../packages/limina/src/core/analysis-cache/resident-block.ts)和[磁盘解码结果](../../../packages/limina/src/core/analysis-cache/shard-codec.ts)中的项目引用必须一致。TypeScript 可能给可选字段显式赋值 `undefined`。在项目和编译器上下文的独立 JSON 副本中省略这些字段。保留显式的 `false` 和原始路径，保持编译器对象和带标签的数据不变。[分片测试](../../../packages/limina/src/__tests__/analysis-cache-shards.spec.ts)对照两种读取结果。

同一常驻会话内，按项目分析时可以复用仍存活的 [TypeScript 实现指纹](../../../packages/limina/src/core/typescript-semantic/native-context-inputs.ts)。本次解析路径和高精度文件标记都一致时，仍需在当次分析中重新观测路径绑定。标记不明确或已经改变时重新读取文件。

只有自包含的块能复用结构校验结果。无法建立独立副本时，[分页读取器](../../../packages/limina/src/core/analysis-cache/snapshot-paged-reader.ts)可以只保留该块通过内部一致性检查的证据。键包含块类型、作用域、字节数和摘要。再次打开时仍核对实际字节、解码并检查结构模式。[回归测试](../../../packages/limina/src/__tests__/analysis-cache-paged-reader.spec.ts)覆盖损坏的块和外部输入记录变化。跨块引用要对照本次选中的页面检查，每次调用都要观测当前输入。[失效判断](../../../packages/limina/src/core/analysis-cache/invalidation.ts)从各个已校验的页面提取反向边。常驻读取器可以按类型、作用域、摘要和字节数复用页面索引。每轮重新组合当次选中的页面。即使项目也存储了相同的信息，[共享清单](../../../packages/limina/src/core/analysis-cache/snapshot-shards.ts)仍须为保留的每个内容或时间戳输入保存路径绑定。缺少绑定会让未打开的无关项目看起来发生了配置变化。

只读命令可以在磁盘记录缺失或完整时保留一层内存差量。身份或配置版本不匹配后，重新分析的结果仍绑定到观测到的物理版本，不继承被拒绝的块。复用前要重新检查磁盘记录仍然缺失，或检查实际物理版本及所有继承的父块，包括已被差量替代的块。对于未打开的块，有界读取器可复用上次校验文件描述符读取前后都一致、本次仍未改变的高精度身份。已选择的块和身份不确定的块须重新读取并校验摘要。检查失败就放弃差量。过滤恢复本身没有发布权限。只有具备资格的完整候选通过最终复核后才能接收替换页面。中断时丢弃暂存记录。只有具备发布资格的前台写入方才能发布新磁盘索引。强制冷分析仍须读取发布基线。[有限状态模型](../../../verification/formal/models/daemon/DaemonDispatch.model.json)覆盖纯计算断线回退、前台单次副作用约束、预热取消、迟到写回、物理基线替换、父版本替换和借用期间淘汰。

前台写入方可以直接基于物理基线暂存合格批次的结果。只有完整图可用于本次发布。发布权限仍归前台。待写入块总量超过 4 MiB 时，[Daemon](../../../packages/limina/src/daemon/publication-blocks.ts)返回索引，将数据块留在活跃快照中。前台取得写入租约后，遇到磁盘上缺少的块时按页拉取。页内可能包含相邻的块。并发读取同一页时共用在途请求。每份响应只填充自己的页，迟到的响应无法替换最近请求的页。每次传输最多 4 MiB。写入前校验长度和摘要。读取失败时回滚新增块，原索引保持不变。原子替换前仍须验证当前输入和磁盘版本。空闲预计算沿用只读路径。

准备响应可以共享不可变的图数据。每个请求各自取得句柄身份、订阅范围与发布权限。只读 Checker 子集只有在核对输入和目录后，才可以借用已落盘的完整 TypeScript 批次。原批次保持不变，响应省略无关路由，并拒绝读取未订阅的事实。导出视图使用只读事务，为当前视图重新采集证据。

读取[快照事实](../../../packages/limina/src/daemon/snapshot-facts.ts)必须已订阅相应能力。Graph 需要完整图，Source 也可以使用源码视图。两者都不能使用仅供生产者构建的快照。`open-facts` 将[事实清单](../../../packages/limina/src/daemon/fact-manifest.ts)绑定到当前连接的快照、代次、有效配置、域及观测到的变更版本。需要读取项目事实时，Daemon 为 `source-project-facts` 复用常驻的 `SnapshotFacts` 缓存。只采集部分项目时仍使用完整项目边界解析，并保留完整的影响索引。后续读取缺失的项目时须另行核对。旧路径与回退路径仍使用 `open-facts`。只有客户端读取磁盘裁决和核对规则上下文。Graph 和 Source 客户端可发送符合条件的依赖签名，减少重复传输。客户端要求每个预期项目恰好出现一次，并用 `read-fact-page` 顺序读取其余明细。缺页、绑定过期和越域都不能通过校验。Proof 使用准备快照中的当前路由和应覆盖文件。在这条事实读取路径中，客户端决定能否复用。治理任务请求另由 Daemon 根据内存记录判断是否跳过。服务端计数只表示事实的使用情况，命中事实后仍可能需要重新执行规则。

同一快照内，如果各项目仍属于当前世代，Source 读取方可以一次性接收预热的项目条目及其观察输入。扩展包作用域中的嵌套清单可以独立变化，因此要重新计算[工作区摘要](../../../packages/limina/src/daemon/governance-context.ts)。

[Source 导入摘要](../../../packages/limina/src/governance/source-imports.ts)保留导入出现顺序、解析目标和物理资源。对于普通 TypeScript 语法，[磁盘记录解析器](../../../packages/limina/src/core/analysis-cache/occurrence-schema.ts)按[首次采集](../../../packages/limina/src/core/import-analysis/records.ts)时的顺序输出字段，包括定位信息。否则，恢复时仅 JSON 字段顺序变化也会让原本无需重查的项目重新执行导入检查。[恢复测试](../../../packages/limina/src/__tests__/native-program-observation.spec.ts)会比较两次摘要。

[常驻证据](../../../packages/limina/src/daemon/governance-evidence.ts)记录项目签名、解析目标和物理输入观测。空闲预计算还可保留待处理项目已脱离请求的输入。先比较当前上下文与已观测输入的版本，包括本次尚未读取的路径，再重放未受影响的发现证据。[项目上下文](../../../packages/limina/src/daemon/governance-context.ts)仅在纯 TypeScript 工作区中拆分项目证据，前提是配置发现闭合、成员的物理身份齐全、依赖分析完整且声明校验通过。分别比较各项目的成员、配置、引用和解析目标的归属，重放每个项目的读取记录。全局授权仍由整个工作区共享。[影响索引](../../../packages/limina/src/governance/impact.ts)先将受管实现文件的改动交给所属项目。项目内部导入变化仍需重新判断本项目的规则，只有对外依赖变化才继续沿消费关系传播。声明、资源和边界外的目标仍会直接影响读取方。无法拆分时保留完整上下文，并按依赖摘要和消费目标传播。同一份合格快照内每个项目最多采集一次，处理完环路再采用其余空闲事实。域外声明可以使导入方的事实失效，语义追踪仍在 `regions.scope` 确定的[治理边界](./system-model.md#validated-region-的内部查询索引)停止。输入未知、历史有缺口或证据不足时，扩大到本次订阅的完整范围。即使只为一个项目采集事实，判断归属和查询声明仍须保留所有相关项目。通过[能力检查](../../../packages/limina/src/daemon/snapshot-facts.ts)后，Source 可以使用 Source 快照或完整快照。两者都要核对拓扑、工作区、项目信息和读取证据。Graph 还要比对图的用途和订阅。

[计算服务](../../../packages/limina/src/daemon/compute-service.ts)记录每次成功计算所用的键。分析准备、构建后消费者分析、图导出、分析缓存发布、包含预计算事实的批次（`prewarm`）、独立治理准备（`<domain>:prepare`）以及各订阅域的事实读取分别维护记录。同一用途的新计算完成后，替换上次的键集合。仅当其他正在进行或已完成的计算都不再需要某个条目时，才移除它。失败、被取代或已失效的计算不能清理较新计算所用的条目。条目移除后，最后一个借用者归还时才扣减用量。[生命周期测试](../../../packages/limina/src/__tests__/resident-analysis.spec.ts)覆盖共享键、并发计算和超过原有容量的暂存。这样既能在连续编辑时回收旧版本，也能避免因当前图过大而反复解码。

[治理证据](../../../packages/limina/src/daemon/governance-evidence.ts)直接保留独立的签名和观测。命中后仍须复核当前观测。已解析的本地普通文件可以按原始路径重新判断是否存在。包解析、缺失资源与非普通文件仍需原解析器复核。[资源测试](../../../packages/limina/src/__tests__/resource-resolution-conditions.spec.ts)覆盖文件移除和目录替换。

独立的[项目状态](../../../packages/limina/src/core/build-graph/locked-project-state.ts)按项目定义指纹保留规范化根文件和查询键。本轮编译器观测、工作区查询和执行权限由每次调用提供。[归属分析](../../../packages/limina/src/core/build-graph/checker-ownership-dependency-facts.ts)逐一校验选中的类型配置，仅为需要更新的项目调度依赖采集。[常驻项目](../../../packages/limina/src/core/build-graph/resident-locked-project.ts)保存冻结的依赖事实、用途索引和可重放的读取记录。前台请求和空闲预计算都可以提供这些数据。[调度](../../../packages/limina/src/core/build-graph/project-schedule.ts)仍区分是否订阅 `runtime-only` 和 `graph`。原生 TypeScript 和 Vue 的项目记录如果都含运行时事实，就可以跨 `graph` 订阅变化复用。两者都带有声明索引，Graph 可按需读取。其他产物组合仍要隔离。复用前先比对配置、代次、根文件、工作区边界和编译器证据，再校验额外读取。即使生成的声明、文件长度和时间戳都不变，导入关系也可能改变。[调度测试](../../../packages/limina/src/__tests__/resident-project-scheduling.spec.ts)将这种编辑下的 Native 和 Vue 结果与强制分析对照。

纯 TypeScript 项目可在其他项目的成员或选项改变后[重新绑定依赖](../../../packages/limina/src/core/project-dependencies/resident-native.ts)。仅当本轮覆盖校验能追溯到同一份先前证据时，才保留原来的导入选择，并用本轮请求、声明义务和索引键重新构造引用。对先前未解析的每条请求，必须取得本轮编译器证据，证明它仍无目标。重建缺失导入诊断时，重新检查资源和 Checker 的查找结果并记录读取。归属或解析目标变化、存在不支持的观察结果或证据缺失时，重新准备相应项目。框架适配器仍要求工作区边界完全一致。生产者队列可沿用原来的处理顺序。消费者可能直接采用交接结果，因而其调度仍区分工作区边界。

只有未通过常驻校验且未取得本轮生产者交接的项目进入待处理队列。分别记录队列长度（`graph.locked-projects.pending`）和实际准备次数（`graph.locked-projects.prepared`）。队列为空时仍需签发本轮编译器和声明证据。分别统计进入 `locked-project-dependencies` 的采集项目、复用常驻事实的项目（`daemon.locked-projects.reused`）和接受本轮生产者交接的项目（`graph.locked-projects.handoff`）。`graph.locked-projects.elapsed` 统计包含项目校验与组装的耗时。外层 `locked-dependency-analysis` 还包含归属分析的工作区准备。每次请求仍需绑定当前源码证据、检查声明义务、解析补充候选，并自行管理归档页。同一项目的一次同步评估中，解析选项相同的补充查询可以共用解析器。下一次采集需要新的解析器。

[项目调度器](../../../packages/limina/src/core/build-graph/project-schedule.ts)在选中的工作区内索引输入路径和提供方关系。文件事件将订阅项目加入队列，本轮观测还可发现遗漏的编辑。读取队列副本。原索引持续接收事件，只有整轮任务成功且仍处于原代次时才替换。后续失败、新事件或后发任务均不能抹去下一轮的待处理工作。先处理待更新的提供方，再处理消费者，返回结果保持配置顺序。循环依赖仍由项目图校验报告。将提供方与监听路径分开比较。提供方改变时才重排，只更新有变化的文件订阅。若修改局限于实现，两者均可沿用。

[独立副本](../../../packages/limina/src/core/analysis-cache/resident-data.ts)保留共享引用，并在单份副本内共用相同的字符串。[缓存块存储](../../../packages/limina/src/core/analysis-cache/resident-block.ts)根据对象、槽位和文本估算较大页的占用，估算值至少为解压后的编码大小。发布大型 Vue 块时，沿用编解码器对查询数据的共享方式。摘要相同的块跳过重复暂存。估算值用于缓存诊断，进程 RSS 需另行测量。[分页测试](../../../packages/limina/src/__tests__/analysis-cache-paged-reader.spec.ts)对比常驻页和独立物理解码结果。[生产者测试](../../../packages/limina/src/__tests__/producer-handoff-reuse.spec.ts)在编辑后恢复 mtime，对比部分复用与强制分析的结果。

- [Native 依赖集合](../../../packages/limina/src/core/project-dependencies/native-reference-facts.ts)保存可达的导入方及请求在文件中的位置。匹配当前根文件、加载别名、停止边界和请求签名后，绑定本次编译器证据。缺失目标仍要重新判断。[Vue 依赖集合](../../../packages/limina/src/core/project-dependencies/resident-collection.ts)要求当前编译器上下文通过准入，再校验额外读取。只有编译器订阅者同时采集到的同一条观测可以从第二份清单中去重。声明覆盖按文件比较，保留根文件和请求的原始顺序。Vue 声明候选历史（[vue-candidate.ts](../../../packages/limina/src/core/analysis-cache/vue-candidate.ts)）在计算身份哈希时排除 `profile`，因为 `profile` 仅控制 `stderr` 计时输出而不影响 `stdout` 观测结果。
- [框架 Checker 提升](../../../packages/limina/src/core/build-graph/checker-ownership-promotion.ts)根据当前合格关系复用成功的可达性决策。根据当前隐式和显式引用确定[构建连通分量](../../../packages/limina/src/core/build-graph/checker-build-coloring.ts)后，成员和归属初始条件均匹配时才复用局部归属及其证据。分量拆分或合并都会改变成员。本次请求重新构造冲突证据，校验冻结的语义归属。按成员保留分量索引。关系改变时重新处理原分量和新增目标所在分量，项目被删除时也要使原分量失效。
- [生产者项目图](../../../packages/limina/src/core/build-graph/producer-references.ts)按源项目保存对外引用。当前目标、导入位置、Checker 和提供方配置匹配后，可复用边、语义事实与包请求。跨 Checker 选择和补充义务继续现场判断。准入、输出权限、执行收据和构建后的消费者视图归本次请求所有。按不可变项目事实保存映射输入，复用前重新匹配文件归属、声明输出和有效映射选项。

[治理裁决缓存](../../../packages/limina/src/governance/verdict-cache.ts)按域保存到 `.limina/cache/governance-v1/<config-hash>/{graph,source,proof}.v8`。解码前核验 SHA-256，再检查结构版本 5、发布标识、所属域、Limina 版本、配置路径、有效配置版本、计数和空问题列表。损坏或缺字段的记录不可用，诊断按本次输入重新生成。`--force`、`cache: false` 和自定义 Provider 会禁用复用。[测试](../../../packages/limina/src/__tests__/governance-verdict-cache.spec.ts)覆盖字节损坏和可正常解码的错误结构。

只有前台[写入方](../../../packages/limina/src/governance/verdict-store.ts)可以替换裁决。数据相同则跳过写入。持有该域的写租约时，在暂存前和原子改名前分别与本次请求首次观测到的物理版本比较。每次发布使用独立标识，即使其他进程先改写再还原相同数据，也能识别中间的更新。发布前，`validate-facts` 要求所有明细页均已交付，并重新核对配置和观测输入。客户端还要核对自己的规则输入。[受管输出发生变化](../../../packages/limina/src/preflight/analysis-cache.ts)时，要复核其余输入和写后回执，放弃旧快照的发布。Daemon 不读取已发布的治理裁决。物理分析索引的发布确认有独立流程。

Daemon 提供完整项目图时，前台将这份图传给[项目解析器](../../../packages/limina/src/core/tsconfig.ts)，使用图中的生成文件和已确定的归属解析当前配置。若此处调用默认 Provider 重新取图，治理裁决命中之前就会重复执行依赖分析。这次解析的结果不写入本地 Provider 的项目缓存。

[图检查](../../../packages/limina/src/graph-check/incremental.ts)在执行规则前校验上下文，包括当前配套项目的文件成员和选项、本项目发出的声明边、隐式引用和引用包目标。比对[当前依赖事实](../../../packages/limina/src/governance/graph-inputs.ts)中的解析目标、原生覆盖、引用资格和受管产物归属。命中的无问题项目跳过运行时策略、引用推断、配套配置一致性和引用完整性检查，分别保留各阶段计数。环路检查取决于项目引用图。允许写缓存的本地消费者仍会采集发布所需的事实，也可复用与 Daemon 客户端相同的治理裁决。仅有生产者图不能证明消费者裁决有效。

[源码授权](../../../packages/limina/src/governance/source-imports.ts)按项目和文件保留有序记录。项目未命中时，按[导入出现位置](../../../packages/limina/src/source-check/import-evidence.ts)区分领域、种类及编译请求上下文。[策略检查](../../../packages/limina/src/source-check/source-import-validation.ts)分别比较区域、相对路径作用域、资源、禁止规则、导入映射、导出公开性和授权的输入。跳过判定时仍沿用逻辑检查数。快照校验后只发布成功记录，兄弟项目失败不应丢弃独立成功结果。存在违规的项目只按导入保留已通过的规则摘要。它没有项目成功摘要，因此必须读取当前导入，并按当前位置重新生成每项诊断。

[stdio 适配器](../../../packages/limina/src/mcp/server.ts) 动态加载官方 [MCP SDK](https://github.com/modelcontextprotocol/typescript-sdk/releases/tag/%40modelcontextprotocol%2Fserver%402.5.0)。外置可选 peer 从 2.5.0 开始，开发测试使用 2.5.0（Apache-2.0，Node 20 以上）。普通 CLI 启动无需加载它及其引入的 SDK core、OpenTelemetry API 等依赖。SDK 承担传输、协商和工具校验，避免维护另一套协议实现。[安装包测试](../../../smoke/consumer.spec.ts) 在缺少该 peer 时检查普通命令和安装提示。适配器只接受固定工具，限制问题明细数量。配置、模式和工作区由启动参数绑定。

## 单次分析内的读取

`limina check` 是一次性命令，不承诺观察执行期间由编辑器、用户或外部进程造成的文件修改、删除、创建或修改后恢复。有界分析可以复用首次读取结果；这既不是冻结文件系统，也不是整次命令的原子快照。既有输入／配置漂移检查、发布前校验与错误传播在检测到变化时仍然生效。Memo 命中不会额外读取、stat 或 hash，以恢复对外部编辑的偶然可见性。

在一次[项目资源采集](../../../packages/limina/src/core/facts/resource.ts)中，同目录的显式 ESM 导入如果说明符、条件顺序、符号链接策略和运行环境都相同，可以共享成功的 Node 解析结果。未命中、模式不明或 `NODE_OPTIONS` 非空时沿用原路径。保留每个导入位置，在验证时分别回放物理查询。采集后又在验证前还原的变更可能不可见。

[Epoch 重放](../../../packages/limina/src/core/analysis-cache/epoch-inputs.ts)对每次重放的读值及其当前物理绑定计算一次 observation。回执比较与紧接的登记使用同一个 observation，之间没有 await 或用户回调。登记仍拒绝与已有 observation 的冲突。独立重放与最终稳定性边界都会重新读取并校验输入。执行前置检查只可在[受管执行准入](#受管-checker-的执行准入)定义的明确只读阶段内复用 observation；副作用始终要求重新校验。[生命周期回归](../../../packages/limina/src/__tests__/analysis-cache-lifecycle.spec.ts)覆盖同步／异步重放、后续内容变化及已有观测冲突。此修改仅消除单次校验步骤内的重复计算，不增加保留状态，也不改变持久化回执身份。

每次 `EpochInputs.run` 都为有界收集创建新的物理绑定重放，只在该次分析内共享首次观测。独立稳定性检查、发布和执行重放重新读取。嵌套收集器还共享同一次同步读取通知的值与绑定指纹；分发完成或抛错后立即丢弃这些派生值，即使调用者随后复用同一个通知对象，也不会复用旧值。异步 continuation 不保留该分发作用域。当 `ts.sys.readFile` 为默认物理读取器且未启用 `strictConfigContents` 时，物理 `typescript-content` 重放可在同一次调用内依据一致的物理绑定与 `configStamp`（`dev`/`ino`/`size`/`mtimeMs`/`ctimeMs`）复用先前的内容摘要与版本，任何元数据变化或符号链接重定向均回退完整内容哈希。[输入重放回归](../../../packages/limina/src/__tests__/execution-input-replay.spec.ts)保护绑定读取量、`configStamp` 复用与失效、每个订阅者的回执，以及后续重定向拒绝。

[规范化证据指纹](../../../packages/limina/src/core/typescript-semantic/native-file-identity.ts)在一次同步 Program 观测内复用私有发布的不可变 Native 数据的字段排序。多个新数组里的同一份证据可以复用该结果，观测返回或抛错时释放排序缓存。JSON 表示与 SHA-256 身份保持不变；可变对象或调用者自行冻结的对象不获得这份 memo。Weak key 不延长证据生命周期。[Native context 回归](../../../packages/limina/src/__tests__/native-context-incremental.spec.ts)保留键顺序等价、数组顺序、可变替换和恢复证据拒绝。

| 复用输入                              | Owner 与首次读取                                                                                                                                                                                                                                               | 有效期终点                                                                                                                                                                    |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 成功读取的 Vue 脚本文本，包括空字符串 | [VueSemanticContext](../../../packages/limina/src/core/vue-semantic/context-handle.ts) 在 ScriptSnapshot 旁持有按路径索引的文本 map。首次读取使用原 overlay system；同步过程仍更新／注册脚本并生成虚拟代码。**不缓存缺失结果**，读取抛错直接传播，不添加条目。 | 实际 context dispose 时清空 map。进程级 slot 可以有多个 manager owner；释放一个 owner 不会清空仍由其他 owner 持有的 context。Identity 替换或最后一个 owner 释放时才 dispose。 |

内部变化仍属于支持范围。生成配置经过既有 artifact／overlay 路径准备；checker 声明构建保留独立 host。Materialization replan 和分析重试即使不推进 analysis generation，也会替换 providers 及其 project-config cache。Provider generation 参与 Vue identity，因此新输入视图不能沿用旧 active context 的 memo。最后一个 owner 释放后，即使 identity 相同，也从新文本开始。Virtual overlay、config/options 和工具链身份继续保持既有隔离；该文本 memo 不新增进程全局表或持久字段。独立的 Vue 持久化适配器记录分析 DTO 和输入 receipt，不保存这份运行期文本 memo。漂移检查与持久输入观测保留原有校验规则。

[Vue 回归](../../../packages/limina/src/__tests__/vue-semantic.spec.ts)覆盖成功／空文本读取、缺失／错误重试与最后一个 owner 释放；[preflight 回归](../../../packages/limina/src/__tests__/preflight.spec.ts)覆盖真实 provider-only replan 和物化输入。后续独立命令按既有持久缓存失效规则读取当前输入；这份局部文本 memo 不新增跨命令新鲜度或速度保证。

[Astro 脚本同步](../../../packages/limina/src/core/astro-semantic/context.ts)复用 context 所属成功 snapshot 中的文本，包括空文本。Volar 会在重复请求时同步已注册脚本；再次读取会在有界 Program 准备期间重复执行文件系统和输入绑定工作。首次读取，包括 context 构造期间的读取，仍通过既有 analysis-input 回调记录观测。Memo 命中不额外读取或检查绑定；已记录的回调仍在独立稳定性边界重新读取。缺失和抛错读取保持可重试。Generation／context 替换及 dispose 会丢弃 snapshot；不增加进程全局或持久文本缓存。[真实工具链回归](../../../packages/limina/src/__tests__/astro-semantic-toolchain.spec.ts)覆盖真实 Volar 下的重复读取、Astro 虚拟脚本、空文本、缺失／错误重试、后续漂移拒绝，以及替换或释放后的新文本读取。

Vue 声明闭包投影仅在一次[支撑贡献收集](../../../packages/limina/src/core/project-dependencies/support-contributions.ts)内保留 occurrence 到 dependency 的索引。每条追加依赖沿用既有 occurrence identity，只入索引一次；重复 identity 保留首个匹配项。声明支撑收集仍先解析并追加依赖，再执行查询；缺失 fact 保持既有 incomplete 或 unresolved 结果。索引随本次收集结束而释放，不跨配置、provider 或调用共享。[项目依赖回归](../../../packages/limina/src/__tests__/project-dependencies.spec.ts)保护首项顺序、不同 occurrence 位置及独立收集；[图回归](../../../packages/limina/src/__tests__/generated-graph.spec.ts)覆盖 Vue 声明遍历中追加的依赖。

## 原生持久化分析缓存

[分析事实适配器](../../../packages/limina/src/core/analysis-cache/contracts.ts)使用 `analysis-facts-v6` 与 snapshot schema 24，[存储](../../../packages/limina/src/core/analysis-cache/snapshot-shards.ts)使用 `analysis-v2` 目录和 storage version 6。Native 事实结构和 Vue 查询集合已变更，旧快照需重新采集。原地升级或降级时，Daemon 握手也会区分这些格式。Runtime-only 的 TypeScript 模块解析持久化在按 `configPath` 作用域分片（位于 `proj` 子分片）的独立 `runtimeQueries` 表中，其失效集合（`runtimeResolutionDirty`）与 Native `semanticDirty`、`importers` 和 `contexts` 严格隔离；查询通过 `resolveModuleWithOrigin` 附带声明 `resolutionOrigin` 回执，确保 `.d.ts`/`.d.cts` 目标具备暖命中资格，同时 Checker 专属扩展回退（`.vue`/`.svelte`/`.astro`）在缓存的 TypeScript 未命中结果之外执行，保证新增或删除框架文件即时可见。遇到不兼容的 header 或存储版本时执行冷分析。Native 与 Vue context 绑定 Compiler Host 的目录、大小写策略与 `toPath` 身份。恢复事实由当前 Coverage、物理绑定及输入校验取得资格。当前生成候选由适用的 Checker 校验。

Native／Vue snapshot 将声明解析 receipt、结果与类型环境入口一起保存。Adapter identity 使旧解释失效，缺失或不兼容的必要 receipt 触发重新分析。每次收集按当前根 membership 与入口可达性决定治理投影，包括无 membership 的负向判断。Manifest 内容、symlink 绑定、有效 types／typeRoots、实际消费的声明内容和失败候选仍属于观察输入。引用推导在每次建图时根据当前请求与声明归属生成边。

[Native 恢复](../../../packages/limina/src/core/analysis-cache/context-shape.ts)在复用前用本次发现结果核对已记录的声明区域判断，局部重算也执行这一步。[Vue 恢复](../../../packages/limina/src/core/analysis-cache/vue-record-state.ts)重新判断是否允许加载。显式 `types: []` 禁止自动引入类型包，[类型环境采集](../../../packages/limina/src/core/analysis-cache/type-environment.ts)保留有效根目录的身份和已有 `@types` 下的直接子目录名。这样能在启动前发现新增类型包，同时省去递归扫描本地目录和逐个读取未使用的包清单。显式指令和导入仍分别记录命中和失败的查找。

`check` 根据[流水线订阅](../../../packages/limina/src/pipeline/steps.ts)决定是否恢复语义缓存。`package:check` 或 `release:check` 流水线保留配置与工具观测。CLI 请求恢复时读取完整索引。[Formal 缓存场景](../../../packages/limina/integration/formal/managed-cache.mjs)使用 `cacheBlockReadFilter` 选取作用域。[解码器](../../../packages/limina/src/core/analysis-cache/snapshot-shards.ts)仅加载所选项目的自包含子分片（`src`/`proj`）及无作用域 `ledger` 块。[控制器](../../../packages/limina/src/preflight/analysis-cache.ts)将筛选后的恢复设为只读，保留完整磁盘索引。`check [pipeline] --force` 跳过既有持久化模型，执行冷分析，并通过正常发布路径发布本次具备资格的结果。它只阻止跨调用语义恢复；provider 刷新仍可复用本次调用内已验证的内存数据。刷新在检查安装门控后接续最新分析结果，包括上次磁盘快照之后的变化。尚未发布的候选使用本轮观察，没有已提交的时间基准。由于 issue query 不执行分析，[CLI 入口](../../../packages/limina/src/cli/register/check.ts)在配置求值或创建 preflight 前拒绝 `--issues --force`。

托管 Svelte 生产者向消费阶段交接时，如果已发布代的物理输入仍然有效，且其中仍包含生产者本轮使用的每一个 Native 上下文，消费阶段可使用该代，包括仅消费者打开过的上下文。配置 glob 新增匹配源码时，即使全部旧文件不变，根集合或工作区边界也可能改变。生产者重新收集并替换上下文后，消费阶段接收生产者的独立快照，并在自己的 epoch 中校验。

公开 `cache?: boolean | CacheOptions` 默认启用。对象形式要求 `dependencies: string[]`，接受空数组，拒绝其他字段。[加载器](../../../packages/limina/src/config/loader.ts)绑定执行元数据时保留自有属性描述符，因此非枚举的 `cache: false` 仍会禁用持久化，枚举可见性也继续参与配置版本计算。统一 [preflight 创建边界](../../../packages/limina/src/preflight/setup.ts)在构造控制器前应用 `cache: false`，覆盖调用者的 `analysisCache: true` 和 `read-only`。禁用后不读取、不发布分析 snapshot，即使带 force 也不改变已有 snapshot 字节及 mtime；执行期缓存、配置观测／漂移保护、issues 和独立产物仍正常工作。内部 `analysisCache: false` 与 `read-only` 控制仍保留。`cache: true` 不会为原本未请求控制器的命令创建控制器。

[CLI 命令加载器](../../../packages/limina/src/cli/load-actions.ts)在导入执行模块前请求 Node 缓存编译结果。该设置对当前进程后续加载的模块生效，包括配置模块。Node 默认在系统临时目录管理这些文件。Limina 不修改子进程的环境。帮助和历史问题查询跳过此步骤。设置 `NODE_V8_COVERAGE` 时，Limina 跳过自动启用，以保持覆盖率精度。Node 遵循 `NODE_COMPILE_CACHE` 和 `NODE_DISABLE_COMPILE_CACHE=1`。缓存不可用时，命令仍能执行。每次命令仍独立求值配置并校验分析结果是否有效。`--force` 和 `cache: false` 控制分析快照。

checker 的 `.tsbuildinfo` 等构建缓存和 check-result query 保留各自合同。独立执行 `graph prepare` 时，生成文件物化成功后可以发布符合条件的分析快照，为仅运行图命令的工作流建立供后续调用使用的基线。独立执行 `graph check`、`source check` 和`build`（使用 `checker:build` 订阅）时可以读取有效分析数据，持久化快照保持不变，既不播种新快照，也不覆盖 `check` 或 `graph prepare` 发布的更完整快照。见 [CLI 进程回归测试](../../../packages/limina/integration/tests/config-process-cache.spec.ts)与[完整缓存回归测试](../../../packages/limina/src/__tests__/full-analysis-cache.spec.ts)。

启用缓存时，普通 CLI 将独立 Source 的[编译器上下文](../../../packages/limina/src/preflight/analysis-cache.ts)保存在 `cache/source-analysis-v1`。[存储层](../../../packages/limina/src/preflight/analysis-cache-store.ts)沿用图分析的输入、模块、作用域和管辖证据校验。没有可用的 Source 索引时，可以读取构建快照作为初始数据。Source 只能替换自己的索引并回收自己的数据块，替换前再次检查原索引、配置和本轮输入是否仍有效。Source 结果不能作为构建或物化回执。Daemon 请求复用常驻批次。

独立 `source check` 完成分析后，即使存在策略违规，也可以在 `source-queries.v8` 中保存[模块查询](../../../packages/limina/src/core/analysis-cache/source-query-history.ts)和可重放的编译配置读取。分析不完整、中止或输入过期时不发布新的查询证据。Daemon 重新绑定 Source 请求时可以从内存提供这部分事实。[查询投影](../../../packages/limina/src/preflight/source-query-history.ts)保留工具身份、区域选择、辅助模块、显式声明的依赖和加载器观察。仅编辑普通入口配置中的策略可以保持这些输入不变。新 Program 必须在相同上下文发出同一请求，复用前重新校验上下文回执、环境、路径绑定、命中和未命中查找以及目标的当前归属。证据不全、强制执行或禁用缓存时跳过复用。完整快照继续遵循原有的准入和发布条件。

`require()` 等仅在运行时使用的查询还依赖导入文件的内容和路径绑定、编译配置闭包，以及编译器判断文件格式和解析目标时读取的输入。Daemon 收集完 Source 事实再暂存本批分析。构建或命中已保存的项目事实时可能没有这些调用，因此保留最近一批独立的运行时查询。再次请求时仍按相同条件校验。未命中时，如果需要重新打开[有界 Program](../../../packages/limina/src/core/project-dependencies/semantic-facts.ts)，编译器回调沿用借入上下文的编译作用域，临时 Program 不能覆盖原有证据。[独立命令回归测试](../../../packages/limina/integration/tests/daemon-source.spec.ts)交替执行 Source 和构建，并修改被依赖包的导出，核对实际模块解析次数。

[Cache identity](../../../packages/limina/src/preflight/analysis-cache-identity.ts)绑定 adapter、实际 compiler/checker/resolver 文件、host 语义、配置入口和治理根。实际模块所属包的 manifest 是工具观测输入，包括字节与绑定；内嵌 migration 不会仅为缓存身份要求安装 Limina 包。[工具观测](../../../packages/limina/src/preflight/analysis-cache-tools.ts)每次调用捕获一次文件版本及绑定，再在消费和发布边界复查绑定、package-scope 选择与元信息。在 POSIX 上，普通工具文件的原生 realpath 实时结果与规范化绝对路径完全一致时，规范路径也证明各级路径均非符号链接，可省去逐级检查祖先目录的开销。拼写不同、存在链接或运行于 Windows 时仍执行完整的绑定校验。[Context identity](../../../packages/limina/src/core/analysis-cache/identity.ts)绑定 effective compiler options、原始 references、admission 及 pending/locked checker identity。运行时 generation 和完整 workspace 清单不充当 importer version。

[文件摘要](../../../packages/limina/src/utils/file-digest.ts)使用有界缓冲区读取全部字节并计算哈希。[受管 Checker 身份校验](../../../packages/limina/src/typecheck/managed/identity.ts)可在同一进程内复用文件摘要和长度。每次 CLI `check` 使用独立的摘要表。受管身份校验可复用同次工具预检得到的内容摘要，包括用于投影的 TypeScript 编译器摘要。只有已打开文件的设备号、inode、大小、mtime 和高精度 ctime 在计算前后完全一致，才记录结果。复用时按路径重新查询元数据，标记变化或不可用都触发重读。每次校验仍采集当前路径绑定和链接元数据。[摘要回归](../../../packages/limina/src/__tests__/file-digest.spec.ts)覆盖分块边界、末尾字节变化、硬链接和符号链接。

分析预检可以用规范路径、设备号、inode、权限模式、大小、mtime 和高精度 ctime 标识只有一个硬链接的 POSIX 工具文件。这依赖文件系统在写入时更新 ctime。Windows、身份不明或时间精度不足时仍读取内容计算哈希。包清单始终保留内容摘要。受管执行继续对脚本和工具二进制文件计算哈希。仅当前运行的 Node 可执行文件能在两个环节都用实时文件标记和运行时版本。每次执行都要重新取得许可。

每次命令在发布前校验治理锚点。[治理根选择](../../../packages/limina/src/utils/workspace-root.ts)仍检查最近的包清单、工作区描述文件是否存在，以及从锁文件推断的包管理器。[配置校验](../../../packages/limina/src/preflight/config-observation.ts)的输入覆盖治理根分类时解析的原文且内容相同时，可在本次命令内复用分类结果。每次核验仍检查当前输入字节和路径绑定。追加已采集的任务输入是同步操作，因此追加和输入重放共用一次前置核验，异步重放结束后再次核验视图。配置显式加载或声明的治理清单也属于配置模块快照。已启用的 PnP 运行时通过实际 PnP API 识别入口，其加载器与数据文件参与缓存校验。持久化分析支持无锁文件项目。清单观测包含目标文件身份、修改时间和状态变更时间，因此原地覆盖后还原归档 mtime 也会使对应记录失效。区域内包清单的修改或物理绑定变化会使直接绑定到它的源码配置失效。增删边界还会使受遮蔽或回流影响的外层配置失效。其他消费方仅重放观测文件、清单或负向候选已变化的模块和类型查询。本地 type roots 保留目录指纹。已安装的 type roots 跟踪直接类型包、清单及符号链接。原地修改安装内容而保留包元数据和路径绑定时，运行 `limina check --force`。

快照 header 保存当前区域内稳定包清单的角色、物理目录、时间戳和路径绑定，以及每个源码配置的角色及最近清单。Native 和 Vue 在恢复 Checker 事实前使用该映射。解析层保留 TypeScript 的正向与负向查找证据，工具链使用已选择实现的独立身份证据。

物理源码以原始字节的 SHA-256 摘要作为版本。磁盘路线按最近一次成功发布时间判断能否复用摘要。独立 Graph 命令可以在首次磁盘发布前完成[常驻批次](../../../packages/limina/src/preflight/analysis-cache-store.ts)。完整读取这份已提交的内存快照时，源码和工具文件可以用该批次的捕获时间检查摘要。这个时间只在本会话生效，不能用于配置时间、影响解析的文件时间或发布判断。失败的批次不能提供该时间，部分读取也不能使用它。[常驻输入测试](../../../packages/limina/src/__tests__/analysis-cache.spec.ts)覆盖稳定输入的复用，以及保持长度并恢复修改时间的重写。

编译器和 UTF-8 读取器各自的文本收据描述解码后的视图。[物理源码和工具文件](../../../packages/limina/src/core/analysis-cache/inputs.ts)复用字节摘要时，路径绑定须有效，mtime 须不晚于对应的截止时间，且当前精确文件标记须与原始读取时一致。标记缺失或变化时只重算对应文件的摘要，包括复制文件保留旧 mtime 的情况。复核时，没有精确标记的物理源码和工具字节记录即使 mtime 相同也要重读字节；只按 mtime 判断的记录仍沿用各自合同。字节相同则保留内容版本。把新标记绑定到旧摘要可能导致复用过期事实，也可能让 Checker 在准入时误报输入漂移。源配置及其实际 extends 闭包直接按 mtime 判断。源配置或继承配置晚于成功发布的快照时间时，消费项目保存的导入和解析事实会失效，即使字节相同。授权解析器或单独校验通过的解析投影提供当前项目结构，用于判断旧事实是否适用。共享基配置影响当前消费它的各份源配置。校验上一代闭包不会让当前图订阅退役叶子或已移除的祖先。[解析记录](../../../packages/limina/src/core/analysis-cache/query-trace.ts)单独检查 affectingLocations 的 mtime、失败候选是否出现以及解析目标的绑定。不存在路径的负探测通过[目录级负探测](../../../packages/limina/src/core/analysis-cache/negative-probe.ts)（`missing-child` 与 `DirectoryChildrenReplay`）折叠到最深已存在目录祖先及其直接缺失子项，每轮校验对每个目录仅执行一次目录绑定哈希与一次 `readdirSync`（跨越 `.limina` 受管产物路径或非目录祖先时回退至完整路径观测）。同目录下创建无关兄弟文件不触发误失效，而创建被探测子项（如 `package.json`）、重定向符号链接目录祖先，或修改／删除已存在清单均会立即失效。相同路径可同时承担源码与解析输入角色，同一次 touch 对两种记录的影响可以不同。

[配置加载](../../../packages/limina/src/config/loader.ts)在每个独立 CLI 进程中求值当前入口及实际加载的模块闭包，为该命令捕获独立拥有、深冻结的纯数据。Native 加载根据 Node 实际返回的入口格式，为 CommonJS 选择 `require`。[配置模块证据合同](#配置模块证据)规定启动准入、loader 覆盖及不支持通用同进程热更新的边界。求值后未声明／未观测的外部输入变化，不停止或重载本次命令；下个 CLI 进程使用重新求值的结果。[有效配置版本](../../../packages/limina/src/config/analysis-version.ts)通过穷尽的影响表覆盖每个有类型的配置字段。只有已取得纯数据资格的 `concurrency` 属于纯调度字段，不进入语义 `configVersion`；其他语义字段与未知字段仍参与版本；namespace 绑定和 generation 局部输入保留独立权威。整个配置须先通过纯数据资格检查，不能借字段省略隐藏不透明值。即使有效语义值相同，配置模块观测仍是独立的 namespace 门禁。语义属性值相同但 enumerable 标志不同，可能选出不同的有效 checker，因此其可见性仍参与版本。版本不同，逻辑失效该配置 namespace 下整个分析模型，包括解析、Native 与 Vue 事实和环境。独立 checker 缓存、`.tsbuildinfo` 和其他配置 namespace 保持独立。版本相同仍继续所有普通增量输入检查。新 `cache` 字段参与这一既有版本机制；省略与显式 `true` 的执行策略相同，但表示方式变化可以保守地触发首次 cold。持续函数／闭包、Proxy 及自定义原型数组保留为可执行或不透明值；版本无法稳定表示时冷分析，不恢复或发布跨调用模型，不通过丢弃函数制造相等。已观测配置代码／模块／治理绑定漂移终止调用，不重放 pipeline。[调用期观测](../../../packages/limina/src/preflight/config-observation.ts)也保护已加载配置，即使持久化缓存读写被关闭。显式本地文件输入使用`cache.dependencies`，不增加通用 JavaScript I/O 追踪。

公共配置分组迁移保留快照 schema 和存储布局，只更新[分析实现身份](../../../packages/limina/src/core/analysis-cache/contracts.ts)。旧实现快照在原有 identity gate 被拒绝后按需冷启动，避免恢复旧配置路径的诊断；即使用户配置是空对象也适用。不清理其他命名空间或 checker 缓存。全部新域仍由统一有效配置版本覆盖，`cache.dependencies` 的配置目录基准、模块观测、缺失／链接失效及调用期漂移规则不变。

配置校验在恢复分析缓存前完成。无效配置不能采用或替换既有快照；恢复有效配置后，可以在普通输入检查通过时复用该快照。Native context 保留校验复用所需的 TypeScript 选项与依赖事实。有效的 TypeScript `customConditions` 变化会改变原生 context 身份。[完整缓存回归测试](../../../packages/limina/src/__tests__/full-analysis-cache.spec.ts)通过正向恢复控制覆盖配置准入和原生选项失效。

[Context records](../../../packages/limina/src/core/analysis-cache/context-records.ts)在创建 Program 前校验可复用的成员、环境及依赖事实。完整 clean Native context 可省去建图分析 Program。[建图准备](../../../packages/limina/src/core/build-graph/prepare.ts)发现本轮项目、选择 Checker、推导全部关系并生成当前产物计划。快照保存事实和输入收据。每次调用建立自己的图、生成内容、产物权限、编译器对象和执行观察。

Astro 和 Svelte 项目在没有虚拟覆盖文件时，可为物理 TypeScript roots 恢复 Native 依赖收集记录。框架仍需分析组件 roots、映射及执行输入。参见[项目收集](../../../packages/limina/src/core/project-dependencies/provider.ts)和[混合 roots 回归](../../../packages/limina/src/__tests__/project-dependencies.spec.ts)。

[Vue 适配器](../../../packages/limina/src/core/analysis-cache/vue-identity.ts)共用配置、类型环境、epoch 和发布门禁。快照记录包含合格的上下文、查询回执和逐请求的模块解析回执。[Vue 输入观察](../../../packages/limina/src/core/analysis-cache/vue-inputs.ts)包装物理 Compiler Host。源配置或继承配置的 mtime 变化使相应 Vue 事实及原始解析回执失效。Volar 合成声明的 realpath 回退记录物理缺失与路径绑定。构造 Volar project host 时保持解析选项对象不可变。可复用的 provider 与事实范围见[语义有效性](./semantics.md#持久化-importer-有效性)。

[引用推导](../../../packages/limina/src/core/build-graph/reference-inference.ts)使用当前 Vue 项目身份和合格查询事实推导声明引用，包括声明闭包、资源观察、`implicitRefs` 和 provider 选择。移除最后一个符合条件的请求后，下次建图会移除对应引用。[Vue 缓存回归](../../../packages/limina/src/__tests__/vue-analysis-cache.spec.ts)覆盖上下文复用与失效。

Vue 输出上下文具有独立的身份和输入／查询收据。输出分析使用所属 TypeScript 工具链，在生成配置的输出路径解析待写入的内容。根文件、引用和编译器选项保留 TypeScript 的非枚举配置元数据。本次暂存文本参与输出上下文的资格判定。已物化的文件缺失时，本次产物计划会重新生成。Source Config Coverage 继续由源配置负责。见[输出上下文构造](../../../packages/limina/src/core/build-graph/output-projection-context.ts)和 [Vue 缓存回归测试](../../../packages/limina/src/__tests__/vue-analysis-cache.spec.ts)。

Discovery glob 回执比较返回路径 membership 的排序副本，不修改 reader 结果或 pattern 顺序。异步枚举顺序本身不影响调用和上下文有效性；成员增删、路径绑定和全部非 glob 值继续精确校验。[生命周期回归](../../../packages/limina/src/__tests__/analysis-cache-lifecycle.spec.ts)覆盖乱序 live observation、glob 回执重放、真实 membership 变化和有序非 glob 读取。

磁盘和常驻读取器把当次观测到的输入变更交给同一套[失效算法](../../../packages/limina/src/core/analysis-cache/invalidation.ts)。版本改变时，正向收据给出受影响的查询、导入方和共享环境。按上下文传播共享环境的变化，可避免为每一对导入方和输入保留订阅项。没有版本变化时仍执行源码版本检查。[Native 观察计划](../../../packages/limina/src/core/analysis-cache/bounded-observation-plan.ts)使用这些信号和本次编译器读取校验确定局部入口。[语义记录](./semantics.md#持久化-importer-有效性)记录局部观察形成完整项目证据的规则。

[Vue 查询 memo](../../../packages/limina/src/core/analysis-cache/vue-memo.ts)属于单个分析缓存实例。每个通过资格检查的身份对象只计算一次持久化 context key；capture 重新检查完整数据身份、generation、运行时身份 ID 及无 overlay 条件，遇到漂移会在发布前拒绝继续。新 provider 身份独立绑定。查询通过校验后缓存才保留解码结果，查询调用方取得独立副本。图读取器以编译器 occurrence 绑定解析结果，再以解析目标绑定依赖观察。每次收集使用当前的根文件、运行时分类、归属和生成输出查找。缺失的观察由当前 provider 补全。整域失效仍阻止查询复用。[Memo 回归测试](../../../packages/limina/src/__tests__/vue-analysis-memo.spec.ts)覆盖操作次数、调用方隔离、不同身份、整域失效及内存身份漂移。使用自定义 Vue 插件、Astro 或 Svelte 的图仍需执行框架分析。 在收集期间，同一上下文共享内容相同的不可变查询编码。每个查询保有自己的键、有效性证据和有序结果；捕获上下文后释放用于共享的索引。启用持久化分析缓存时，依赖 collection 只在同步只读回放期间保留备忘。

[快照可达性](../../../packages/limina/src/core/analysis-cache/snapshot-reachability.ts)逐项将全部正向 query 和依赖 receipt 加入 Set，不再按重复引用总量展开临时数组。每次处理按 context 建立一次成员索引，避免为每个 importer 重建源码清单；索引不合并消费上下文。Unchanged 比较仍裁剪未使用的 importer、query 和输入，并比较保留记录的身份；保留范围由配置输入、项目成员和正向回执确定。不用摘要或 dirty flag 代替完整可达性检查。对于启动阶段已通过校验的自包含 `src` 分片，[存储作用域摘要](../../../packages/limina/src/core/analysis-cache/stored-scope-summary.ts)会记录其精确可达闭包，使 `isUnchangedCache`（`checkUnchangedScope`）与增量发布（`readUntouchedSrcBlock`）在不重新解压未变 `src` 分片的前提下完成等价性核验与块字节复用，同时仍完整检查无作用域 `ledger`／孤立记录裁剪及 `inputs`/`files`/`sourceConfigs` 的精确一致（对纯 Vue 与混合 `src` 分片同样支持，通过独立的 `vueMembers` / `vueReferencedInputs` 集合与 `vueContexts` 的 `isAnalysisRecord` 校验实现，保持无作用域 `ledger` 可达性不变）。输入／配置稳定性、epoch、lease 和精确物理发布基线检查继续独立执行。

[Receipt 表](../../../packages/limina/src/core/analysis-cache/snapshot-receipts.ts)无损合并重复的依赖元组、query 标识和有界的有序 receipt 序列。每条事实保留独立的 `(inputId, expectedVersion)`，解码不以当前输入版本替代预期版本。序列共享保留顺序、重复次数及尾块。缺失表条目、无效索引和不兼容编码冷回退；解析仅共享经过私有验证且冻结的依赖元组。快照隔离通过带标签的数据 codec 逐条复制紧凑记录，再展开 receipt，不执行序列化、压缩或解压；保留完整值，包括 undefined 与有序 Map/Set 条目。Header／配置证据单独复制，表解析取得元组所有权，不与活动分析共享可变输入对象。磁盘字段采用规范排序，内存副本及 opaque compiler options、request、references 和 identity 数据保留语义顺序。可枚举 compiler-options 视图省略 TypeScript 的隐藏 AST 附件，不改变公开配置 descriptor。

[Store](../../../packages/limina/src/preflight/analysis-cache-store.ts)写入 `cache/analysis-v2/<config-key>/index.liminainfo`，并在 `scopes/<scope-key>/` 下存放内容寻址的二进制块（`<digest>.src.liminainfo`、可选的 `<digest>.proj.liminainfo` 以及无作用域的 `scopes/shared/<digest>.liminainfo`）。默认暖缓存路径在准入 context 前仍校验未使用的表条目和 Vue 原始模块结果。Storage-v6 index 包含[分析 header](../../../packages/limina/src/core/analysis-cache/contracts.ts)、必需的 `configVersion`／`configModules`、generation 时间基准、包作用域回执及块摘要／长度。[分区](../../../packages/limina/src/core/analysis-cache/snapshot-shards.ts)生成按项目自包含的分片，移除跨作用域全局共享池（`pool:context-facts-v1`）：每个项目的 `src` 子分片承载 Stage B1 源码事实（`contexts`、`projects`、`importers`、`queries`、`vueContexts`、`sourceConfigs`）及自身引用的 `inputs` 和 `files`；Stage B2／B3 的投影与运行时查询事实（`moduleProjections`、`runtimeQueries` 及运行时输入）独立存放在 `proj` 子分片，使投影更新不影响 `src` 字节。仅无作用域工作区／孤立记录及其输入保留在轻量 `ledger`（`scope: null`）中。分组清单从完整记录形状派生，新增记录种类不会静默遗漏。分片内部通过[分片编解码](../../../packages/limina/src/core/analysis-cache/shard-codec.ts)以分片基准目录相对化路径（`p[]`）、驻留重复字符串（`s[]`）与分段依赖／查询序列（`dr[]`/`ql[]`），按 `(dir, dirBinding, children[])` 聚合 `missing-child` 负探测，使用[数据编解码](../../../packages/limina/src/core/analysis-cache/shard-data-codec.ts)将 Vue `DataNode` DAG 驻留到 `dn[]` 并标记供 O(1) 不可变 schema 校验复用，并通过[单事实表编解码](../../../packages/limina/src/core/analysis-cache/shard-native-codec.ts)提升文件身份与编译选项（`nt`）、压缩整数 `requestIdx` 引用并让 `importers` 以 `$ne` 整数引用 `context.native.snapshot`。每个分片由自校验的 [LMNA 二进制容器](../../../packages/limina/src/core/analysis-cache/shard-container.ts)封装（45 字节头含魔数、格式／schema 版本、zstd／Brotli／无压缩标记、原始长度与原始 SHA-256，并强制 `maxOutputLength` 解压上限）。循环、缺失或越界引用、冲突的共享输入／文件、重复键、无效 receipt 及不一致的必要事实均不能取得模型资格。

[Bounded 证据关联](../../../packages/limina/src/core/analysis-cache/bounded-evidence-index.ts)在每次同步资格校验内建立 request、resolution 和 obligation 查询表，并只计算一次预期 context 指纹。同次校验中的 fact 与 obligation 共享按完整目标身份推导的 Coverage。重复标识、缺失成员、context 来源、Coverage 与 obligation 证明仍受检查。局部索引不授予可变 DTO 持久资格，也不跨恢复边界复用。[Native 恢复测试](../../../packages/limina/src/__tests__/native-context-incremental.spec.ts)在 DTO 校验成功后修改成员版本和解析目标身份，要求再次校验与采用均拒绝该数据。 [私有 schema 校验](../../../packages/limina/src/core/analysis-cache/immutable-schema.ts)只对私有解码的不可变记录及独立拥有的已发布 Native 数据复用成功的形状校验。磁盘读取器为其私有不可变的 context、project、query 和 importer 绑定保留成功的结构校验结果。每次重新采用时都比对选中的绑定，发生替换就执行完整关联校验。两种情况下都要检查当前输入和编译器环境。

完成一个 Native 项目的收集后，缓存可将自己持有的查询、导入文件、项目和上下文记录压缩到本次调用的项目页中。后续消费者仍通过同一个缓存读取该项目。批量失效检查逐行借读，显式请求快照时再物化入选记录。发布端跨项目追踪查询与输入凭据，据此写出按项目自包含的 v6 `src`/`proj` 子分片和轻量无作用域 `ledger`（组装 `ledger` 时通过 `SnapshotLedgerExclude` 预过滤已被项目分片覆盖的 `inputs` 与 `files`，避免在发布阶段物化全仓副本）。仅目标存储写入错误（`CacheStorageWriteError`）触发缓存发布的 best-effort 跳过；失败时回滚本次新建块且保留既有基线，流程如实报告跳过而非误报通过，非存储读取错误（如暂存区文件缺失）直接向上传播。存储作用域标明行的位置。行的复用资格取决于上下文身份、输入校验和执行凭据。[当前项目记录](../../../packages/limina/src/core/analysis-cache/scoped-records.ts) · [快照可达性](../../../packages/limina/src/core/analysis-cache/snapshot-reachability.ts) · [分片测试](../../../packages/limina/src/__tests__/analysis-cache-shards.spec.ts)

持久化发布前，默认 provider 集合释放可重建的依赖 collection memo。Compiler 事实、Coverage、输入观察与执行凭据继续保留；后续查询可从这些事实重建 collection。这避免在编码快照时同时保留 collection 副本。缓存编码仅共享私有拥有的不可变证据和规范记录表引用；调用方的可变数据仍须复制与校验。

暂存文件或目录由候选计划提供。Native Host 只将回退到磁盘的读取登记为物理输入。若 Checker 随后写出了本世代此前观察过的输出，发布时会复核其他输入和写后的输出凭据。只有这些凭据均稳定时才放弃旧快照发布并返回已完成的命令结果。后续世代不能使用旧写入凭据。[通过 Daemon 发布](../../../packages/limina/src/preflight/manager.ts)时，前台将写入凭据绑定到活跃快照，请求 Daemon 复核其余观测。复核成功只允许丢弃旧快照，不能据此发布旧快照或重新执行 Checker。

单次 receipt 编码在不同记录间复用每个私有已发布不可变 Native 值的规范视图。视图仍是普通编码数据，不取得已发布证据标记，因此嵌套 receipt 仍按正常流程解码。可变值与调用方自行冻结的值不使用该 memo。每个引用使用一个有符号整数。非负值指向此前的本地条目，负值指向共享池。数字字面量独立存储，读取器据此区分字面量与引用。对象条目保留属性顺序。解码器通过记录的自有属性检测重复键。对于从 `Object.prototype` 继承的名称，包括 `__proto__`，解码器显式定义自有数据属性。读取器校验整张表，包括请求根之外的条目。[存储回归](../../../packages/limina/src/__tests__/analysis-cache-shards.spec.ts)在受限堆内存的子进程中验证重复私有证明、嵌套 receipt、不同 expected version 及跨作用域往返。

[带标签数据校验](../../../packages/limina/src/core/analysis-cache/data-codec.ts)遍历与解码相同的语法，供完整模型校验使用。元组长度、标量类型、有限数字、嵌套条目和 object／map 重复键检查均保留。解码时，重复引用共享私有不可变节点。外部可变对象不会取得可复用的资格标记。[Codec 测试](../../../packages/limina/src/__tests__/analysis-data-codec.spec.ts)在两个入口比较合法嵌套值与畸形编码；该优化不跳过 schema 或语义资格校验。

恢复在读取旧 scope 块前先校验小型 index。Identity、schema、配置版本、模块证据不匹配以及 force 均跳过这些块。具备资格时，先验证每个选定作用域及其 context-fact 关联，跨自包含分片归并相同的共享输入与文件事实，同时拒绝任何冲突重复。[存储记录校验](../../../packages/limina/src/core/analysis-cache/stored-records-validation.ts)采用快速结构校验并在出现多余字段或非规范值时按条目回退到 Zod，且在校验通过后通过 `freezeOwnedNativeData` 标记私有解码的 `native.snapshot` 与 `native.inventory`，避免恢复阶段再次深拷贝。已准入的世代持有压缩项目块，后续借读可跨过其他调用替换索引或清理块。项目消费者只解码有限的页，再根据当前输入确认事实能否采用。[分页分析记录](../../../packages/limina/src/core/analysis-cache/paged-analysis-records.ts)在打开期间跨页淘汰保留已解码的 `sourceConfigs`（`close()` 时清空释放），并在只读查询共享 `files` 条目时优先命中已加载作用域，避免反复重加载已被淘汰的 owner 分片。显式快照访问会在同一个已具备资格的根对象上物化普通记录表。必要事实缺失或损坏时重新收集。存储 scope 仅负责记录分组，语义上下文各自取得消费资格。[存储快照读端](../../../packages/limina/src/core/analysis-cache/snapshot-paged-reader.ts)

[SourceConfigDiscovery](../../../packages/limina/src/core/build-graph/source-config-discovery.ts) 将快照遍历包裹在 `PathBindingReplay` 与 `withNativeFingerprintRecords` 中。对于已物化的图，[生成叶投影](../../../packages/limina/src/core/facts/generated-leaf-projection.ts)与[图项目准备](../../../packages/limina/src/core/facts/graph-projects.ts)可在满足以下全部条件时为未修改的 Limina 生成 TypeScript `.dts.json` 叶复用已锁定的源码 Native 上下文（`unit.configPath`）：声明校验状态为 `admitted`、磁盘上的 `.dts.json` 及全部传递生成引用经 `readAnalysisInput` 核验与 `generatedGraph.generatedFiles` 逐字节一致、全部传递引用目标均为启用 composite／声明输出且文件归属已核验、且源码 Native 证据满足零失败、运行已完成、无未知非 JSON 存在性缺口、无歧义覆盖，且不存在“源配置已满足但生成叶未引用”的目标；已满足引用被投影为 `referenceRequirement: null` 并重算 `referenceInputs`，避免重复报告拒绝导入诊断。任何前置条件不满足或磁盘 `.dts.json` 被篡改时，均回退至 `.dts.json` 直接 Native 收集。`graph:check` 的单个项目迭代还会通过 `withScopedBorrowedNativeContexts`（[项目依赖 provider](../../../packages/limina/src/core/project-dependencies/provider.ts)）在声明与运行时收集间复用同一次借读上下文，并跨项目共享一次 `InvocationConfigReads` 轮次；`borrowCurrent` 跳过冗余的执行输入重绑定（`skipExecutionInputs: true`）同时继续追加已核验的 epoch 读取。相关契约由[存储回归](../../../packages/limina/src/__tests__/analysis-cache-shards.spec.ts)与[图检查回归](../../../packages/limina/src/__tests__/graph.spec.ts)保护。

只订阅 `graph:check` 时，新计划创建且无引用的声明叶可在物化前复用已锁定的源码。图证据必须完整并通过准入，创建操作属于当前世代，先前无受管路径，磁盘上没有清单和对应叶条目。编译器实际解析的路径和文本必须与计划及生成图完全一致。叶必须启用 composite 和声明输出，源码、解析器和声明的引用集合均须为空。其余源码复用条件仍然适用。仅有计划中的引用不能证明导入已由引用满足。[图检查测试](../../../packages/limina/src/__tests__/graph.spec.ts)保留导入和项目引用各自的拒绝诊断，并要求直接分析已变动或已移除的叶。

[快照读端](../../../packages/limina/src/core/analysis-cache/snapshot-paged-reader.ts)在解码所选作用域时收集 Vue 工具输入 ID、导入方源码版本和 Vue 模块上下文别名。全部必需关联通过校验后，读端把这些数据交给 [preflight](../../../packages/limina/src/preflight/analysis-cache.ts)。交接时新建的生产者快照在打包已克隆的记录时收集自己的投影。[Native 缓存](../../../packages/limina/src/core/analysis-cache/native-cache.ts)仅使用所采用快照自己的投影。它依次核对 Vue 工具、校验输入账本、执行失效检查。账本为后续交接刷新工具文件的字节记录。只有实际选用的工具发生变化才会让当前工具链失效。仅当绑定和高精度变更标记都相同，且 mtime 不晚于发布基线时，才复用[工具摘要](../../../packages/limina/src/core/analysis-cache/inputs.ts)。否则重新读取字节并计算哈希。账本之外的依赖仍经过普通输入查找，同一 Vue 别名取最后一条记录。

provider 刷新后若仍采用同一个存储快照，preflight 会复用已冻结导入方记录的文件路径和源码版本。已暴露的 Vue 行在两代之间可变，因此它一次遍历当前 Vue 记录，重新生成两个 Vue 索引。采用其他候选时会释放先前的导入方列表。恢复失败、跳过恢复或过滤读取缺失必需关联时，均回到重新收集。按作用域过滤的恢复保持只读。[Vue 缓存回归](../../../packages/limina/src/__tests__/vue-analysis-cache.spec.ts) · [快照交接](../../../packages/limina/src/core/analysis-cache/snapshot-records.ts)

[当前采集流程](../../../packages/limina/src/core/analysis-cache/snapshot-shards.ts)直接流式编码每个项目的自包含 `src`/`proj` 子分片，不再构建跨项目共享池。项目读取完成后再读取无作用域 `ledger`，纳入查询新发现的收据并只保留不属于具体项目作用域的记录。替换索引前发现漂移可能留下不可达的块，但不会提交新快照。

多个项目共用声明文件时，某一项目重新提取语法会得到内容等价的新对象。若原记录属于本次选用的快照，且两份记录都通过同一语法指纹校验，则[保留恢复的文件记录](../../../packages/limina/src/core/analysis-cache/native-cache.ts)。即使解码时省略了值为 `undefined` 的可选字段，其他项目也能[复用未变的源码块](../../../packages/limina/src/__tests__/analysis-cache-shards.spec.ts)。语法指纹变化时替换记录。各项目仍须分别校验自己的编译器读取和成员关系。

发布保留授权 namespace、跨进程 lease、输入／配置／epoch 检查及精确物理 index 基线。[块 I/O](../../../packages/limina/src/preflight/analysis-cache-blocks.ts)先验证内容再复用，先写块，最后完成漂移与基线检查后才原子替换 index。中断发布后旧 index 仍可用；旧 writer 不能替换较新 index。未变化块保留字节与 mtime。严格 clean 发布仍检查输入，不 clone 或序列化模型。Provider 刷新不更新 writer 基线。替换索引后，store 在写租约内调用 [`sweepUnreachable`](../../../packages/limina/src/preflight/analysis-cache-blocks.ts)，尽力回收 mtime 已超过默认十分钟宽限期的不可达块。指标分别报告当前索引引用的字节数和磁盘保留的总字节数。旧 `analysis-v1` 数据在此 store 的管理范围之外。存储 I/O 失败可省略更新；观测、漂移和权限失败继续传播，包括携带 filesystem code 的错误。原子替换同时提交 revision 及其时间。即使语义事实有效，较新但字节相同的输入也可能需要推进该时间基准。

文件被短暂占用时，新块可能无法写入，下次运行也可能无法读取已发布的块。[块 I/O](../../../packages/limina/src/preflight/analysis-cache-blocks.ts) 在重命名块或为有界读取打开块时，如果遇到 `EACCES`、`EBUSY` 或 `EPERM`，会短暂等待并有限重试。每次重命名前都重新检查目标路径和临时文件归属。打开后仍须核对原设备号、inode 和大小。[分片测试](../../../packages/limina/src/__tests__/analysis-cache-shards.spec.ts)覆盖短暂错误、持续错误和文件替换。[Vue 测试](../../../packages/limina/src/__tests__/vue-analysis-cache.spec.ts)先检查修改后是否发布了新快照，再要求新进程恢复缓存。

未变化模型的发布只校验一次输入。模型变化时，在取得写锁后和原子替换 index 前分别检查当前输入；controller 不再在这些检查之前增加重复扫描。只读、无发布资格和缺少物理基线的分支即使不发布，也继续校验本次调用的输入。[生命周期回归](../../../packages/limina/src/__tests__/analysis-cache-lifecycle.spec.ts)保留晚期漂移拒绝和存储错误边界。

实现复用 Node compression／crypto、既有 DTO codec、namespace、原子 writer 和 lease owner，不新增依赖或第二套语义权威。[存储回归](../../../packages/limina/src/__tests__/analysis-cache-shards.spec.ts)、[Native context 恢复](../../../packages/limina/src/__tests__/native-context-incremental.spec.ts)、native／Vue 恢复及配置／进程测试保护各自边界。存储体积减少本身不能证明完整命令延迟或峰值 RSS 改善。公开配置变化仍执行 namespace 级有效版本失效和[分析实现身份](../../../packages/limina/src/core/analysis-cache/contracts.ts)检查，不清理其他 namespace 或 checker 缓存。配置目录相对 dependencies、模块观测、missing／link 失效及 invocation 漂移规则不变。

Force 读取保留精确物理基线，不解码、校验或恢复旧模型。旧模型 revision 不可用于 unchanged 发布快捷路径，因此具备资格的冷分析结果继续经过与普通发布相同的 lease、输入／配置稳定性检查、基线比较及原子替换。Force 不绕过 `configuration-version-unknown`，也不为可执行配置授予持久化资格。

修复安装后运行 `limina check --force`。指定配置时加上 `--config <path>`。当前事实有效时，Limina 发布新的分析快照，后续普通 check 可恢复该模型。Force 开关本身不删除快照、缓存目录、issue 结果或 checker `.tsbuildinfo`，也不要求强制 TypeScript checker 构建。独立的受管构建状态失效规则仍在启动前执行。store 仍根据解析后的绝对配置路径计算 key。

分析漂移最多以新 provider、TypeScript 项目配置解析和成员发现重试一次，继续使用本次冻结的 Limina 配置；事务仅包含分析／候选规划，不重放 checker、命令或产物写入。输出变化保留物化／replan receipt 协议。迟到 epoch 结果不能提交，旧的同 context 实例 dispose 不能释放替代实例。

[生命周期回归](../../../packages/limina/src/__tests__/analysis-cache-lifecycle.spec.ts)、[语义回归](../../../packages/limina/src/__tests__/analysis-cache.spec.ts)及[完整缓存回归](../../../packages/limina/src/__tests__/full-analysis-cache.spec.ts)挑战这些合同。性能报告区分上下文恢复、建图准备、快照 I/O、Program 创建、缓存决策和发布。本地测试不证明 Windows／Linux 行为或仓库整体提速。

### 配置模块证据

支持的执行模型是每个 Node 进程运行一次 CLI 命令：进程 A 求值配置、冷分析并发布快照；进程 B 求值当前配置，独立校验快照后才恢复分析。[公开 API](../../../packages/limina/src/index.ts)不暴露 `loadConfig`，重复调用内部加载接口不构成模块热更新合同。“每次 invocation 重新求值”指新的 CLI 进程，不要求清空嵌入应用的全部 CJS／ESM 模块和解析缓存。不持久化求值后的配置对象。单次命令内，已观测配置漂移仍必须在继续使用或发布前中止；cold 不能修复已经过期的配置求值，也不能重放命令。

[加载观测](../../../packages/limina/src/config/input-observation.ts)记录当前字节、实际 mtime、逻辑／物理绑定、治理锚点及成功解析的原始请求、目标、条件和属性。[模块比较](../../../packages/limina/src/preflight/config-module-comparison.ts)在采用旧模型前校验 loader identity、入口存在、成员、解析边、绑定和逐文件内容。模块或边变化，即使求值结果相同，也使整个配置 namespace 失效。退出闭包的 helper 只属于旧比较证据，不成为本轮漂移目标。source／checker 的 `tsconfig + extends` 观测保持独立；旧快照不决定本轮加载闭包。

[逐文件构造](../../../packages/limina/src/preflight/config-module-snapshot.ts)在实际 mtime、绑定和文件类型相同时复用磁盘内容 hash。mtime 不同，包括回拨，仅用已捕获字节 hash 该文件；touch 后内容相同仍可复用。恢复时间戳和绑定可能掩盖内容变化，size／ctime 本身不触发 hash。严格调用内字节／绑定检查独立于跨进程 mtime 信任。纯 metadata 变化不改写 clean 快照的字节、revision 或 mtime。

[实际加载源码](../../../packages/limina/src/config/load-source.ts)区分与磁盘一致的源码和可观测 Loader 输出。模块记录携带源码来源；缺少源码仍为 unknown，没有受支持转换 Loader 时 native 源码替换仍为 incomplete。已观测转换输出使用独立逐模块摘要，每次加载重新计算；即使磁盘 mtime 相同，输出变化也拒绝恢复。`loaderSourceHashes` 和 `loaderSourceBytes` 暴露这部分成本，不持久化转换源码或语法分类。`evaluationMs` 包含 Loader 求值和 Hook 回调，`hookMs` 统计回调内的观测工作但排除被委托的 Loader，`observationMs` 统计求值之外的捕获、依赖注册和稳定性检查。这些时间区间存在重叠，不能作为独占阶段相加。

Runtime Hook 是一等依赖观测机制。配置加载／求值阶段的请求会被记录，包括父路径并未加载的 `createRequire()`；仅过滤已加载父模块会漏掉这种请求。在观测边界复制可迭代 conditions：Node 22.18.0 的 CJS 解析提供 SafeSet，Node 24.11.0 则提供数组；传给 Node 的原始 context 保持不变。保留原始 specifier，不从目标文件名反推，因此 `require('./foo')` 从 `foo/index.js` 改选 `foo.js` 会拒绝旧分析。配置工厂在 Hook 作用域内等待完成。执行到的变量 import 贡献实际解析边和模块，未执行分支不贡献依赖。不再使用 TypeScript AST 扫描、parser identity、动态导入站点列表或语法驱动警告。继续执行的回调／闭包和不透明值仍无法取得有效配置版本，也不能取得持久模型资格。Hook 注销后的导入不在自动覆盖范围内。删除语法表达式不自动提升 unknown：旧 incomplete 快照必须先经过一次 complete 冷发布，后续才可 warm。

[显式文件注册](../../../packages/limina/src/config/file-dependencies.ts)在求值后把启用缓存的对象形式中的 `cache.dependencies: string[]` 纳入同一 `ConfigLoadEvidence`、`ConfigModuleSnapshot` 和 `ConfigObservation`。声明不要求文件被配置代码实际消费。明确文件路径以选定配置文件目录为基准，允许绝对路径和上级路径。归一化声明保留逻辑绑定，并指向按物理路径合并的文件记录；已有模块角色保持不变。缺失文件、悬空链接、创建／删除、改指及声明集合变化均可观测；目录、glob、URL 和非法路径值会报错。声明内容变化使配置 namespace 失效，即使有效配置值相同。缺失状态和别名绑定与字节一起参与调用内稳定性检查，包括只读消费者及内部访问模式禁用持久化的命令。注册无法反向证明此前直接 `fs` 读取时消费的字节相同，外部生产者应在求值与检查期间保持输入稳定。

实现复用 Node 同步 `registerHooks`、文件系统／crypto API 和现有缓存所有者。Webpack 的依赖声明与逐文件快照是可参考机制，但引入其与 compiler 耦合的缓存、CJS `require.cache` 反推或 ESM 静态扫描会增加第二套事实来源，也不能保留原始请求，因此不新增包或通用文件系统 Hook。环境变量、网络、时间、随机值等非文件输入，只在其影响实际进入有效配置数据时受版本保护。隐藏行为沿用 unknown／cold 边界或使用 `--force`；不会推测扫描未声明的 `fs` 读取，也不因此拒绝所有普通配置。

[Loader identity](../../../packages/limina/src/config/loader-identity.ts)包含 backend、运行选项和已安装的 tsx 版本。Limina 通过公共注册 API 创建 tsx scope，只从持久化 URL 移除该注册的精确 namespace，用户 query／hash 和其他 loader mode 保留。注册保持存活以支持配置回调。[配置加载标识](../../../packages/limina/src/config/input-observation.ts)由加载器模块 URL 和本地序号生成。新进程中相同顺序的加载使用稳定的 URL，Node 可以复用编译结果，避免每次启动都增加缓存条目。同一进程内的每次求值仍有独立 URL。[配置模块测试](../../../packages/limina/src/__tests__/config-module-cache.spec.ts)覆盖原生加载器和 tsx 加载器的这两项行为。Native 加载仍保留最小 ESM URL 隔离，因为 CLI 初始化可能已加载配置随后导入的公共库；tsx backend 使用自身注册 namespace，不叠加另一隔离参数。它提供 fresh load 证据，且不重复改写已隔离的 URL，使工厂导入自身 URL 时不会再次求值。不承诺嵌入进程内 Node package／realpath 解析缓存刷新。CJS 递归淘汰、进程级已观测路径注册表和私有 `_pathCache` 修改均移除。

普通 native CJS 在 Node 暴露实际加载源码且其他证据完整时可以恢复。[预加载 CJS 准入](../../../packages/limina/src/config/preloaded-commonjs.ts)拒绝检测到的已缓存配置入口／依赖，不把无法核实的缓存求值当作当前求值。`createRequire` 经同步 resolve／load Hook 观测，单独导入 `node:module` 不会使配置失去资格。Tsx CJS extension hook 可能绕过 Node load／源码观测，因此仍 cold；namespace 归一化本身不能证明完整。[CLI 配置边界](../../../packages/limina/src/cli/command-runtime.ts)在求值前拒绝无法识别的 Node 启动 `--require`、`--import`、`--loader` 及对应 `NODE_OPTIONS` 覆盖。Preload 可先填充 Node package 解析缓存再修改 manifest，此时仅 unknown／cold 仍会执行错误配置。仅当实际解析路径属于已安装的 tsx 包时支持该启动；不单凭包名信任。产品转换应使用 `--config-loader tsx`。任意嵌入和第三方 preload 组合不受支持。被 hook 观测到的程序化源码替换不能静默复用仅依据磁盘的摘要。不透明 scheme、未观测格式和重叠加载仍 incomplete；自动完整性仅限可靠观测到的模块加载事实，不覆盖所有 JavaScript 副作用。替换模块加载机制或启动未等待加载工作的配置不在受支持观测边界内；`cache.dependencies` 只为本地文件输入补充证据。

验收归属[模块／门禁测试](../../../packages/limina/src/__tests__/config-module-cache.spec.ts)、[生命周期测试](../../../packages/limina/src/__tests__/analysis-cache-lifecycle.spec.ts)和[真实 CLI 进程测试](../../../packages/limina/integration/tests/config-process-cache.spec.ts)。必须先有 warm 正控制，再分别破坏 schema／version／module／incomplete／content／binding／edge；断言应观察旧模型采用或 graph 恢复和 Program 数量，不能只检查最终输出。跨进程用例启动新 Node 进程并复用同一磁盘快照。Loader 可信性用例区分过期求值、不安全恢复和主动 cold。Force、issue-only 查询、禁用／只读缓存、分析失败、严格漂移、clean 发布和真实竞争 writer 保留原合同。性能比较须包含完整命令及加载耗时、磁盘／输出 hash、Program、快照读取／解析／校验／写入成本及体积；测试通过或磁盘零 hash 不证明整体提速或未经测试的平台兼容性。

### 框架推导与 Warning

每轮调用读取当前 JSONC，发现入口和 solution。普通源码配置先选择语义权威，再使用授权解析器。对于直接声明 references 且没有非空字面 `files` 的默认入口，可以用有界解析判定 solution 角色。角色结果提供遍历依据。授权解析提供有效选项、引用、诊断、实际 extends 闭包和根文件选择器。自动发现时，角色检查使用 TypeScript 的常规扩展名。具名检查器可以扩充角色解析器的扩展名。

[源码配置文本读取](../../../packages/limina/src/utils/source-config-text.ts)在一次建图准备或输入读取轮次内共享解码文本和物理输入回执。[check](../../../packages/limina/src/cli/check-run.ts) 和 [graph](../../../packages/limina/src/cli/register/graph.ts) 命令在同一路径重新观测到完全相同的文本时，可跨轮次复用成功的原始 JSONC 解析结果。每个读取方获得独立对象。新轮次重新读取磁盘或虚拟覆盖层的输入，仍能观察到内容变更和读取失败。虚拟配置只进入本次调用的原始解析缓存。若把它将要写入的磁盘路径登记成输入，Daemon 写入文件时就会使刚准备的快照失效。回退到磁盘读取时仍要订阅对应的文件。编译器解析仍创建各自的 AST 和项目数据。[配置测试](../../../packages/limina/src/__tests__/config-paths.spec.ts)覆盖副本隔离、输入漂移和格式错误的覆盖内容。

[源码 Checker 选择](../../../packages/limina/src/core/build-graph/source-config-authorities.ts)使用具名约束和直接框架声明。当前语义类型、provider 和工具链约束语义复用。每轮独立记录选择来源和语义身份。执行提升和染色使用冻结源码输入采集的事实。

[输出配置读取器](../../../packages/limina/src/core/build-graph/generated/output-options-reader.ts)在发现阶段检查 `liminaOptions.outputs` 的字段并记录是否声明了输出。只有规划输出时才需要确定生效的 `target`。若在发现阶段就读取继承的目标版本，此时还没有确定 Checker 和源码作用域，所有这类项目都会在复用判断之前重新解析。

当前源码作用域及语义身份匹配时，[已解析配置投影缓存](../../../packages/limina/src/core/analysis-cache/source-config-projection.ts)可以恢复由 Limina 的 TypeScript 6.0.3 实例解析且符合条件的命令行配置结果。完整性校验将保存的数据与读取记录绑定到同一解析请求。请求包含用途、编译器身份、host 目录与大小写策略、配置路径及额外扩展名。Native 解析请求还绑定诊断模式。恢复前重放解析器实际观察的输入，包括精确的配置内容、extends 解析与包查找、物理绑定和按原顺序枚举的根文件。投影保留 TypeScript 中值为 `undefined` 的自有属性。恢复结果持有序列化元数据的独立副本，并从已验证叶配置文本重建配置 AST。投影数据不兼容、证据缺失或发生变化时实时解析。角色探测、虚拟覆盖、PnP、修改过的解析 host 及自定义解析路径使用实时解析。[调用期配置读取](../../../packages/limina/src/core/analysis-cache/invocation-config-reads.ts)可在同一轮内共享相同的结果，并向每个调用方重放记录的观测。

获得语义授权的 Vue Source Config 可以恢复负责选择根文件的 TypeScript 解析结果。适用条件为 vue-tsc 与 Vue Language Core 3.2.4、Volar TypeScript 2.4.27，并与 Limina 共用同一个未修改的 TypeScript 6.0.3 实例。源码配置准备在查询投影前绑定本轮 Vue 工具链身份和已观测的工具文件。Vue Language Core 在每次调用解析 Vue 选项。Vue 解析请求绑定这些选项、读取的配置和由此得到的扩展名。恢复时比较 Vue 元数据解析及最终 TypeScript 解析所读取文件的原始字节摘要，即使解码后的文本相同也比较。TypeScript 解析结果提供编译选项、根文件、引用及根文件选择器。构造 Vue 语义身份时，合并这次 TypeScript 解析的配置读取记录与本轮 Vue 配置读取记录。配置了或启用了自定义 Vue 插件、使用其他工具链版本组合或缺少工具证据时实时解析。生成配置同样实时解析。见 [Vue 解析器](../../../packages/limina/src/checker/vue-semantic-identity.ts)和 [CLI 观察回归](../../../packages/limina/integration/tests/analysis-observation.spec.ts)。

目录枚举结果变化时，若全部非目录输入及目录自身物理绑定均未变化，Source Config 重新实时解析且不立即使该配置已保存的事实失效。已保存的 Native TypeScript 与 Vue 上下文据此独立校验复用资格：根集合不变时可直接恢复，[有界观测规划](../../../packages/limina/src/core/analysis-cache/bounded-observation-plan.ts)在编译器输入稳定时还会对新增根文件、受影响读取方及纯根删除执行增量观测，避免整配置冷重建未变根文件。仅全工作区 `SourceConfigCoverageIndex` 变化时，[Native Coverage 重绑定](../../../packages/limina/src/core/analysis-cache/native-context-rebind.ts)在逐目标核验所有已观测文件的物理绑定、Coverage 状态／成员／缺口语义及查询 owner 列表完全一致后，零 Program 原地重绑定未受影响的 coverage-bounded 上下文；发生 `stop <-> expand` 翻转或 owner 漂移时仍重新观测。[Vue 缓存资格校验](../../../packages/limina/src/core/analysis-cache/vue-record-state.ts)同样按实时 Coverage 核验已记录的 `declarationCoverage` 决策及解析目标 owner，不再订阅无关工作区配置。绑定、内容或投影数据不匹配时，仍会使该配置保存的事实失效。见 [Native 增量回归](../../../packages/limina/src/__tests__/native-context-incremental.spec.ts)、[跨进程缓存回归](../../../packages/limina/src/__tests__/full-analysis-cache.spec.ts)与 [Vue 缓存回归](../../../packages/limina/src/__tests__/vue-analysis-cache.spec.ts)。

多框架诊断是当前 invocation 的结果。[既有 Issue Reporter](../../../packages/limina/src/check-reporting/framework-inference.ts)赋予 `LIMINA_GRAPH_FRAMEWORK_INFERENCE_AMBIGUOUS`、`graph:prepare` 和 warning severity。最终 check summary 在 blocker 上限之外逐配置列出；独立 CLI 在 finalization 中将 Warning 卡片写到 stderr，保留机器可读的 stdout。Preflight Manager 在成功和失败路径捕获诊断，每次建图推导当前歧义。Warning 中的 Pending Owner 描述染色前时点，不表示最终执行归属仍未确定。Warning 描述本轮分析。

## Provider-owned 原始语法复用

Native 生产入口不以独立 AST cache 或 Programless 扫描器作为编译器证据来源。编译器解析实际进入 frontier 的 SourceFile；runtime 收集器对调用方传入的当前 AST 观察源码请求，不按同一 text/path 借用另一份可能已被修改的框架 AST。[Import analysis 回归](../../../packages/limina/src/__tests__/import-analysis.spec.ts)保留修改 AST、shadowing、require.resolve 与 createRequire 的独立合同。

图检查与源码检查可以共享从物理 TypeScript 文件解析出的导入 occurrence。依赖 provider 核对同一世代、同一路径的当前文本，并返回 occurrence 的独立副本。虚拟源码文本和调用方提供的 AST 各自解析。

增量[语法预览](../../../packages/limina/src/core/analysis-cache/native-cache.ts)只能在本次同步比较中提供事实。独立解析与 Program 都须识别为外部模块，文本、编译器和脚本种类必须一致。还要求目标版本受支持且不早于 ES2015，并完整解析 JSDoc。物理输入版本仍由 Program 路径取得。声明回放只在自身作用域内共享成功解析的导入方。

启用持久化时，中立文件事实从实际 bounded Program 的源文本捕获。同一 Native analysis cache 以精确路径、当前源码文本摘要和编译器版本复用中立事实，每个路径只保留最新文本的事实，每次返回独立副本。新的 cache generation 从空 memo 开始。Source Config 失效后，属于它的 bounded context 可共享本轮为该配置重新提取的中立事实。实时语义上下文根据当前编译器观测独立收集请求、解析结果、义务和证明。导入字面量在新解析的文本上批量定位，保留精确范围、JSDoc 和歧义拒绝。独立编译器 inventory 将每个已加载成员绑定到其中立事实指纹。恢复必须核对完整成员集合、当前源码版本和编译器身份，普通 TypeScript import 收集才能复用这些事实。事实缺失或改变会撤销复用，返回 occurrence 是独立副本。中立语法不能取代 Native 请求、解析、obligation 或完整性证据。[观察回归](../../../packages/limina/src/__tests__/native-program-observation.spec.ts)覆盖 type-only／CommonJS 顺序和位置、事实删除及资格取得后的源码变化。首次发布及冷分析必须记录实际 bounded-program-create，不能因为 Native 不调用 TypeChecker 就报告零 Program。首版不复用 oldProgram，也不承诺只解析变化文件。后续编译器或语义状态复用须证明通道 inventory、贡献撤销、上下文和物理身份；不能只合并本轮 hook 日志。

性能按环境 × 工作负载 × 缓存状态分别测量：纯 Native、混合框架和仓库；冷分析、首次正常发布、新进程恢复、增量及 clean Checker build。计时样本不插桩，诊断 metrics 单独运行；保存逐次 wall/CPU、父子内存、Program/TypeChecker 与读取/解析/恢复/发布成本，并声明 OS/tsx 缓存状态。既定预算不可事后放宽，存储缩小或零 TypeChecker 都不证明端到端收益。

## Source 阶段观测

独立执行时，[Source 各阶段](../../../packages/limina/src/source-check/phases.ts) 分离只读准备、Knip 执行/清理和只读 ownership/authority/reporting。Runner 按同一份[资源声明](../../../packages/limina/src/pipeline/resources.ts)顺序执行各阶段。启用 Knip 或配置仍可变时，整个任务保留 manifest 与临时文件的写锁。冻结的配置未启用 Knip 时，Source 跳过按归属包构建模块集合的工作，对 manifest、生成文件和 Checker 缓存申请读锁，允许其他读取方并行，同时排除有冲突的写入。公开 task 仍是 `source:check`，最终 source 结果只发布一次。Knip 失败或清理错误仍阻止后续阶段发布成功。Phase wall 观测不授权其他读取方在 Knip 临时入口可见时并发扫描，也不削弱 manifest、repository、generated-file 或跨进程 lease 约束。

[Daemon 客户端](../../../packages/limina/src/source-check/daemon-source-check.ts)暂存结果，直到读视图通过时效检查。按实际请求、判定和回执区间计时，再按展示顺序报告。终端与 `governance.{proof,source}.phase.*` 性能计数共用同一测量值，绑定另计。并发运行的 Knip 子进程按实际经过的区间计时。

在 Daemon 模式下，[KnipGovernanceTracker](../../../packages/limina/src/daemon/knip-governance-state.ts) 按包维护完成状态。启用 Knip 时，客户端通过 `source-knip-packages` 取得待检查的包、缓存清理标记、复用计数和没有执行目标的包目录。客户端按包请求 `source-knip-package-files`。没有执行目标的包若配置了入口或忽略文件，仍须校验这些配置，校验本身不会启动 Knip。

新增、移除或完整重算源码配置，以及修改包清单，都会清除所属包的完成标记与 Knip 缓存。普通源码变更通常只清除完成标记。若文件状态已变化，但大小和毫秒级修改时间仍可能命中 Knip 的旧记录，还要清除该包缓存。根 `knip.json` 变化或工作区重置会清除全部包的完成标记与缓存。只在无漂移的 `endCommand(true)` 中提交 `report-knip-packages` 返回的成功结果。

图的解析候选可能退出观察范围，此时磁盘上没有发生删除。[Knip 计划](../../../packages/limina/src/daemon/governance-data.ts)只给图单独观察且已成功查明不存在的候选记录原所属包。每份计划按父目录解析一次物理路径，再逐条判断候选归属。新出现的软链可能指到另一个包，不能靠当前目标反推原所属包。显式输入、成员、配置和包清单仍按各自的变更规则失效。

候选退出时，只有所属包相同、父目录标记未变，才能继续使用旧 Knip 缓存。选择包时重新检查路径仍然不存在，包括已排队但还会读取旧缓存的包。接收报告和发布前再次核对。路径出现、形成悬空链接或读取失败时停止复用。同一个包重新观察到该候选缺失，或成功重跑并更新结果后，移除单独的检查。[性能指标](../../../packages/limina/integration/incremental/performance-metrics.ts)分别统计建立计划时的候选访问、父目录解析，以及选择和校验时的复查。父目录解析次数按逻辑请求计，目录缺失时一次请求可能访问多层文件系统。

追踪中的 `knip.checks` 表示复用结果覆盖的检查数。默认性能判定统计实际调用（含失败）和候选探测的成本，保留复用量供对照。显式预算仍可限制 `knip.checks`。

启用 Knip 时，[Source](../../../packages/limina/src/source-check/source-import-validation.ts) 强制执行 `source.forbidCrossPackageRelativeImports`。插件读取哪些额外资源由工具决定，文件所在的包不一定是消费包。每个消费包通过[按包 Knip 缓存配置](../../../docs/zh/config/source-checks.md#knip-cache)（`cache?: boolean | { dependencies: string[] }`，默认为 `true`，尊重顶层 `cache` 与 `--force`）声明策略。`cache: false` 让该包在独立与 Daemon 模式下均退出 Knip 缓存：运行 Knip 前先清理该包在 `.limina/cache/knip-v1` 下的缓存目录、不传 `--cache`，并排除在结论/计划缓存与 Daemon 完成态复用之外（通过[配置传输](../../../packages/limina/src/config/transfer.ts)保留至 Daemon）。`cache: { dependencies }` 单独声明确切文件，包括可能出现的候选文件。[路径](../../../packages/limina/src/source-check/knip/cache-dependencies.ts)相对于消费包目录解析。[选包逻辑](../../../packages/limina/src/source-check/knip/analysis-plan.ts)只给已有检查目标附加缓存策略。声明不增加入口、源码归属或导入权限。漏报额外输入可能复用过期结果。只有影响整份配置的输入才应列入全局 [`cache.dependencies`](../../../docs/zh/config/config-file.md#cache-dependencies)。

Daemon 选包时核对声明文件，不把它们的内容并入 `configHash`，也不扩大[监听范围](../../../packages/limina/src/core/workspace/validated/watch-plan.ts)。每轮核对只读取一次相同路径，比较缺失状态、真实路径和文件元数据，时间戳精度不足时读取内容摘要。这样也能覆盖工作区外和监听排除目录内的文件。变更只让声明它的包丢失完成标记并清理 Knip 缓存。已有的源码和配置失效规则仍独立生效，声明的受管源码也要求清理消费包的缓存。无需为刻意恢复修改时间的等长改写遍历整个工作区。

[Daemon 测试](../../../packages/limina/src/__tests__/daemon-governance-workflow.spec.ts)覆盖报告接收和 `beginFinish` 两次复核。完全复用时没有报告，仍需在发布前核对。输入漂移或消费结果后失去必要的 Daemon 复核时，命令不能发布成功。[独立模式](../../../packages/limina/src/__tests__/knip-cache-dependencies.spec.ts)把额外输入的内容证据限定在各个消费包，根包声明也遵守这一点。执行前后核对输入，并通过任务读视图覆盖 Knip 结束到 Source 提交之间的变更。[CLI 集成测试](../../../packages/limina/integration/tests/daemon-knip.spec.ts)用 Vite 的 HTML 入口检查两种模式下的结果和相邻包复用。

[独立模式的文件清单](../../../packages/limina/src/source-check/knip/evidence.ts)保留候选源码、包清单、tsconfig 文件和包清单中的确切入口。任意根目录资源进入共享摘要会使所有包失效。HTML、YAML 和 `.env` 等插件资源应由消费包显式声明。可执行配置、无法跟踪的链接和越界路径模式仍会限制复用。

无 Daemon 的独立模式下，Source 订阅 Knip 时前台可复用本次检查为生产者回执读取的[摘要](../../../packages/limina/src/utils/file-digest.ts)。读取前后的文件描述符必须具有相同的高精度标识，复用时再次核对当前路径。标识精度不足、文件被替换或重新调用时都要重新读取。保留回执校验与最终输入复核。

[Knip 执行器](../../../packages/limina/src/source-check/knip/source-validation.ts)区分[包计划](../../../packages/limina/src/source-check/knip/project-plan.ts)和[执行证据](../../../packages/limina/src/source-check/knip/evidence.ts)。按已校验的包身份分组，包含只检查依赖的包。计划涵盖成员、入口路径及选中的解决方案闭包。

[Knip 缓存管理](../../../packages/limina/src/source-check/knip/cache-location.ts)对同一份已发布缓存 `.limina/cache/knip-v1/<configHash>/<packageHash>` 的所有操作使用同一个[跨进程写租约](../../../packages/limina/src/utils/mutation/cross-process-lease.ts)。租约按规范化的产物根目录和缓存相对路径区分。独立检查不传入 Knip 的 `--cache` 参数，包声明 `cache: false` 时会清理该包缓存。Daemon 客户端在全局缓存关闭或强制检查时也会清理缓存。清理后若要无缓存执行，先释放租约再启动 Knip。

启用原生缓存时，前台进程持有租约直至 Knip 退出且发布完成。前台将已发布的目录移至 `.limina/cache/knip-work/<leaseToken>`，未命中或需要刷新时使用空目录。`--cache-location` 只接收这个私有路径。前台复核任务读取视图和目录身份后，将完成的目录移回原位。失败时可能损失一次热缓存。前台进程异常退出后，[后续写入者](../../../packages/limina/src/__tests__/knip-cache-location.spec.ts)可能在旧子进程仍在写入时收回租约。每次取得租约都使用新路径。仅凭租约持有者已退出，无法判断其子进程是否停止，因此保留遗留目录。发布 Knip 缓存文件和提交 Daemon 完成回执各有独立的条件。

租约协调并发检查。同一根目录下应错开[初始化](../../../packages/limina/src/commands/init/mutation-plan.ts)与正在运行的检查。初始化会递归删除整个 `.limina` 目录，包括生效中的租约和私有工作目录。

包内文件与插件缓存复用遵循 Knip 自身语义，不再施加硬编码插件白名单限制。包进程并发同时受 `concurrency.packageEntries` 和四个进程的上限约束，按计划顺序合并。[Knip 子进程](../../../packages/limina/src/source-check/knip/cli.ts)关闭 Jiti 磁盘缓存，避免创建 `node_modules/.cache` 改变工作区导入所观察的安装目录。仍须完整校验该目录。用[独立覆盖回执](../../../packages/limina/src/source-check/knip/temporary.ts)核对选中的工作区、配置、检查项和问题数。独立模式的结论复用仍在执行前后比较物理输入戳，捕获期间重写又还原内容的情况，不把这些戳写入跨命令稳定键，并拒绝过期、不完整和已取消的回执。

[Vue 依赖收集](../../../packages/limina/src/core/project-dependencies/provider.ts)与[已取得资格的 Vue 回执绑定](../../../packages/limina/src/core/analysis-cache/vue-execution-inputs.ts)各自为一次同步只读批次创建新的 `PathBindingReplay`。依赖收集还在该批次内复用首次叶节点绑定和物理身份。回执绑定仍重新观察叶节点；两条路径的内容读取和回执比较继续实时执行。作用域在任何 await、物化、受管写入或进程启动前结束。准入与发布保留独立的新鲜校验。[准入回归](../../../packages/limina/src/__tests__/execution-admission.spec.ts)在启用和禁用缓存时均拒绝后续内容变化，以及指向同一 canonical declaration 的祖先链接改指。此复用不是文件系统原子快照。

收集已锁定的 Vue 源码项目时，Limina 可以趁该项目的 Volar Program 仍活动，预先计算 Core 已订阅的运行时依赖查询。这要求缓存上下文匹配且满足复用条件。TypeScript 和 JavaScript 根文件使用运行时的语法与解析查询。单文件组件使用运行时的准备查询，该查询不带受管声明产物映射。缓存关闭或不满足复用条件时，运行时消费方按需解析。[Vue 依赖观察器](../../../packages/limina/src/core/vue-semantic/dependency-observer.ts)

## Namespace、物理身份与 plan

[namespace-core](../../../packages/limina/src/domain/artifacts/namespace-core.ts) 记录 logical root、canonical root、generation token，并通过内部 WeakSet 认证；[artifact plan](../../../packages/limina/src/domain/artifacts/plan.ts) 也认证并关联同一个 token。相同 root 与 numeric generation 的两个新 namespace 不能互换 plan。每份计划都包含基础修订和目标修订。物化器持有写租约后，将基础修订与当前受管文件比较，再应用计划。

Generated config 身份相对 active workspace root 判定；更高目录里的 `.limina` 名称不应误伤嵌套 workspace 的 source config。[mutation authority](../../../packages/limina/src/utils/mutation/authority-create.ts) 对可信 base 取 canonical identity，检查 logical chain、scope 和 containment；输出定位不自动赋予 mutation 权限。

[身份检查](../../../packages/limina/src/utils/mutation/identity.ts)将路径的 `lstat` 结果与读取前后的文件句柄状态进行比较，并记录内容哈希和链接等元数据。[受信任根目录](../../../packages/limina/src/utils/mutation/authority-base.ts)、目录项和文件句柄都以 `bigint` 读取设备号和 inode，生成快照时再转成十进制字符串。若先转成 `number`，超过安全整数范围的不同编号可能合并，导致同内容替换漏检。符号链接或联接点、物理路径越界和绑定变化各有拒绝路径。这些检查无法排除所有操作系统竞态。

框架补充发现从当前锁定 Native 清单中的未解析模块请求开始。实时收集或通过资格检查的恢复提供请求前提，评估将这些前提绑定到当前候选和运行期投影。建图准备会根据当前发现的目标和选定能力重新判边。见[生成图测试](../../../packages/limina/src/__tests__/generated-graph.spec.ts)及 [Vue 缓存测试](../../../packages/limina/src/__tests__/vue-analysis-cache.spec.ts)。

## Generated artifacts 的发布与恢复

[库映射](../../../packages/limina/src/core/build-graph/write-generated-graph.ts)与普通产物写入共用[限制并发数的工作队列](../../../packages/limina/src/core/build-graph/artifact-concurrency.ts)。只有在工作单元领取任务后才启动文件操作。发生失败时停止分配新任务，等待在途操作结束后再返回首个错误，避免恢复流程与未结束的写入相互干扰。

### 按入口构建产物

`limina build [target]` 默认使用调用目录的 `tsconfig.json`。显式路径可以指向目录或已纳管的源配置，包括具名叶。[选择器](../../../packages/limina/src/core/build-graph/output-target.ts)从入口下启用输出的叶子出发，沿已解析的声明引用递归收集依赖。每个必需的提供方都要声明输出。投影之前必须比较这个闭包内各源配置的最终 Checker 归属，因为按 Checker 筛选后的树可能隐藏其他归属。输出字段诊断覆盖选中的配置和遍历到的聚合配置。空白路径或非字符串路径不授予任何权限。工作区归属、目录冲突和不安全路径仍会阻止准备。

前台只求值一次配置，把入口发给 Daemon，或在本地执行[同一套准备逻辑](../../../packages/limina/src/core/build-graph/prepare.ts)。入口快照独占一个有界槽位，不能用于全图预热或发布分析快照。[构建范围](../../../packages/limina/src/domain/artifacts/build-scope.ts)把 Checker 与源路径绑定到 `tsconfig/checkers/<checker>/outputs/targets` 下的子树。入口、清单、台账和恢复标记都与其他入口及全图分开。继续共用工作区租约，按实际产物路径和构建信息路径互斥写入。客户端核对返回的入口，在前台调度一个 Checker。Daemon 不缓存编译产物。

[输入协调器](../../../packages/limina/src/typecheck/admission/input-coordinator.ts)可以识别通过工作区包链接读取的精确预期产物。发射前后比较目标物理路径和链接链，别名只用于跟踪读取。复制声明前重新校验记录的输出和最新执行输入。热请求也要核查生成配置观察到的声明。外部输出声明变化时让过期的编译器构建信息失效。[Daemon 构建测试](../../../packages/limina/integration/tests/daemon-build.spec.ts)覆盖编辑、产物缺失、包链接、无关错误和交替切换构建范围。

生产者 receipt 保留实际 Compiler 观察到的外部声明等输入内容。生产者交接时还会比较两份图的冻结源码配置闭包，将所选配置与 Checker 绑定到各个 extends 路径、内容摘要及当前物理绑定。内存中的计划与最终声明上下文也必须保持一致。[receipt 回归](../../../packages/limina/src/__tests__/producer-receipt.spec.ts)覆盖外部声明改写、计划漂移、闭包变化及恢复控制。

生产者与完整图准备使用独立的 in-flight 槽及物化 receipt。`ensureBuilt` 在当前任务 generation 内共享实际构建执行；失败可重试，外部命令使 generation 失效。生产者成功签发本次调用的输入／输出证据，不能持久化为 `built: true` 权限。声明发布先于消费者 provider 替换，使 unresolved 观察不能进入最终解析视图。输入或输出变化在消费者准入和启动前撤销 receipt。

生产者镜像计划、[Svelte 视图](../../../packages/limina/src/core/build-graph/svelte-consumer-view.ts)和候选检查各自建立映射表。只有签发的声明对象和工作区绝对根目录都相同时，才复用冻结的镜像绑定。候选准入仍按值比较替换后的绑定，并核对暂存内容和消费者视图中的字节。

远程生产者交接时，[前台](../../../packages/limina/src/preflight/manager.ts)在释放生产者快照后首次打开消费者分析缓存，沿用本次强制分析和发布策略。确认配置稳定后，替换 Provider 时可直接使用新控制器。已有本地控制器仍须用交接回执证明旧分析代次可以延续。

首次安装完整的 Svelte 清单后，下一次生产计划可能变化，声明回执却保持不变。在 active 模式下，[Daemon](../../../packages/limina/src/daemon/compute-service.ts)可保留这次生产者，在同一已发布版本上独立打开消费者。两边各自校验读取资格。消费者单独加载框架配置，独立持有输入观测、Provider 代次和执行证明。交接时重新核对回执和实际镜像。若插件需要观测、存在持久化 Vue 上下文、涉及 Astro、上下文变化或其他读取者持有生产者，则沿用原有的独占交接或前台分析。[交接测试](../../../packages/limina/src/__tests__/daemon-governance-workflow.spec.ts)覆盖产物落盘、连接断开、插件观测和镜像失效。

当 `prepareConsumerPhase` 收到同一个默认 preflight manager 当前 generation 签发的已准入 receipt 时，[生产者交接复用](../../../packages/limina/src/core/build-graph/producer-handoff.ts)可将本次调用内的已验证工作区上下文、Stage B1 锁定框架／Vue 依赖集合以及声明上下文验证证明传递至替换后的消费者 provider generation，同时不延续已退役的 `CollectionGeneration`。替换 provider 仍会立即撤销生产者 seal，并建立全新的 provider generation、`SourceCompletenessSeal`、`EvidenceReader` 与实时的 checker ownership discovery。每次复用前均会重新校验输入稳定性（`EpochInputs.assertStable`）、精确语义与 staged 签名以及已观察 staged 文件字节，任何漂移都会回退到完整重新收集或缓存刷新；`AnalysisCacheController.tryContinueProducerHandoff` 仅在所有已观察输入零漂移时延续当前分析 epoch（以保留完整项目记录供缓存发布），[Svelte 消费者投影](../../../packages/limina/src/core/build-graph/svelte-consumer-view.ts)则在首轮按锁定源引用预判 `sourceCheckRoot`，并保留推断后的逐字节比对作为最终校验器。[交接复用回归](../../../packages/limina/src/__tests__/producer-handoff-reuse.spec.ts)覆盖工作区／锁定事实／声明证明／Svelte 单轮投影复用、I09 seal 隔离、glob 漂移拒绝以及缓存发布恢复。

从磁盘恢复后，物理身份字段的枚举顺序可能改变。[声明证明](../../../packages/limina/src/core/build-graph/declaration-context-validation.ts)对每个文件身份单独做规范化，保留声明和请求的顺序，避免交替执行 Proof 和 Check 时反复淘汰未变化的模块投影。[Vue](../../../packages/limina/src/checker/vue-semantic-overlay.ts)逐项比较规范化后的有序路径和内容再复用文本摘要，各项目仍分别解析配置。

交接 provider 时若保留原分析周期，即将释放的 Astro 管理器可为新管理器留下[序列化记录](../../../packages/limina/src/core/analysis-cache/astro-context-cache.ts)。当前记录优先于上一次快照。[恢复流程](../../../packages/limina/src/core/astro-semantic/persistence.ts)先校验记录完整性、项目与工具链身份以及原始读取观测，新管理器才能使用记录。活动 Program 仍归原管理器所有。记录失效或输入变更时必须重新收集。[交接测试](../../../packages/limina/src/__tests__/astro-semantic-toolchain.spec.ts)还要求记录未覆盖的执行根文件单独取得证据。

内部产物所有权清单与完整 manifest 分离。生产者准备保留其他阶段拥有的产物，不发布完整图 manifest。源目录下的检查配置使用各自认证的 namespace 和 plan，执行时与根 plan 一起持有读租约。完整图发布记录检查执行路径和声明绑定。生产者交接按冻结的权威和所有权字段值计算指纹，字段插入顺序不影响身份。有序根集、生成配置内容及声明的关系仍参与比较。运行时 producer receipt 与 namespace capability 属于本次调用。

Svelte 子项目遇到未完成标记时，在该命名空间的写租约内重新读取自己的 ledger 和 revision，再用当前图选定的配置恢复。发生冲突时须以新图重试。已退出 scope 的子项目先完成清理，根 manifest 随后才移除定位信息；新的活动子项目则由已发布的根 manifest 定位。仅有部分写入和事务标记时也可恢复。

[最终引用验证](../../../packages/limina/src/core/build-graph/reference-validation.ts)在 declaration、solution/wrapper、checker entry 与 output 引用全部写入后读取 staged tsconfig JSON。验证完成前，candidate admission 保持 unavailable。所有实际生成引用均参与，包括 implicitRefs；自引用和循环分量在创建 artifact plan 前被拒绝（若提供了 `dependencyEdges`，每条环边会按确定顺序附带至多一行触发 `import:` 示例）。Framework scheduling 本身不是 tsconfig reference；已准入的 Svelte 检查投影保留经独立证明的有效引用。Graph Check 共享循环算法并保留 `LIMINA_GRAPH_REFERENCE_CYCLE`；prepare、check 和 build 在此结构边界停止，不删除必要边。既有物化事务和旧产物保留独立的所有权合同。

提前产生的循环 issue 保留按确定顺序排列的第一个 generated config 作为 `filePath`；仅当全部循环成员属于同一个 checker 时填写 `checkerName`。暂存验证从当前图映射获取 checker 身份，不依赖生成路径的拼写；跨 checker 的循环不归属于某一个 checker。[Generated-graph 回归](../../../packages/limina/src/__tests__/generated-graph.spec.ts)、[暂存引用回归](../../../packages/limina/src/__tests__/reference-validation.spec.ts)和 [detector fixture](../../../packages/limina/fixtures/detectors/graph/reference-cycle-mutual/case.mts)保护结构化诊断归属，同时保留物化前拒绝。

Checker-qualified evidence 为版本 5，声明验证 receipt 为版本 3。旧记录直接冷启动，不做转换。Compiler-source inventory、request inventory 和 obligation query 分别拥有合格 replay coverage，runtime syntax cache 不会升级为编译证明。[Vue 缓存回归](../../../packages/limina/src/__tests__/vue-analysis-cache.spec.ts)保护恢复与当前候选重新验证；被拒绝的数据回退分析。

生成的声明目录与增量缓存路径在既有 checker 和目录分区内保留完整源配置文件名，包括 `tsconfig.` 和 `.json`，因此 `tsconfig.json` 与 `tsconfig.tsconfig.json` 不再共享路径。规划阶段拒绝不同源配置占用同一路径。重新生成会更新受管配置；过期清理只依据原有所有权清单，不递归删除未登记的编译缓存或用户文件。[Namespace 守卫](../../../packages/limina/src/__tests__/artifact-namespace.spec.ts)与[图重新生成测试](../../../packages/limina/src/__tests__/generated-graph.spec.ts)覆盖路径冲突、旧所有权清单和重复规划。

声明 package-format 标记是各受管声明目录中的普通 owned generated artifacts，复用生成配置的 plan、namespace、manifest-last 发布和过期文件清单。恢复候选根据当前源包作用域和编译器输出路径重新计算所需标记；仅有缓存准入一致不足以通过。Generated-graph epoch 撤销旧的无标记图。

[materializer](../../../packages/limina/src/core/build-graph/materializer.ts) 的生产路径：

1. 认证 namespace/plan；获得 canonical root 的跨进程 writer lease。
2. 在 lease 内读取 base revision。drift 时最多完整 replan 一次，要求仍是同一 canonical lease root。
3. 写入 in-progress marker，包含 base/desired revision 与 owned-path universe。
4. 写目标文件，删除不再属于目标的旧 owned paths；manifest 最后写。
5. 验证 desired tree 后删除 marker，才完成 receipt。

失败后 marker 保留，reader lease 报 recovery required；下一个 writer 用完整新 plan 恢复并验证后解除 marker。manifest-last 是协议的一环，不是 filesystem 多文件原子事务。恢复没有通用 journal 或 backup tree。Checker typecheck 在可能的重新规划完成后，从物化 receipt 选择目标，包括判断是否没有目标；其[读租约](../../../packages/limina/src/core/build-graph/materialization-read-lease.ts)在启动 checker 前检查当前产物 revision 仍匹配 receipt，漂移时明确失败并要求重新执行命令。Checker build、选定 checker build 和 managed output build 在编译器执行前使用同一 receipt/revision 握手。单独的 reader lease 不能授权旧的内存 classification 消费更新的 generated closure；其他无关产物消费者仍遵循各自协议。[回归覆盖](../../../packages/limina/src/__tests__/typecheck.spec.ts)在规划与物化之间改变 leaf 和 package root，并在取得读租约前替换 receipt。

[manifest version](../../../packages/limina/src/core/build-graph/manifest-version.ts) / [ownership](../../../packages/limina/src/core/build-graph/manifest-ownership.ts) 允许旧格式仅作为 cleanup ownership ledger；当前 schema 定义在生产 types。当前格式为 v7，v1–6 不作为当前 graph 重用。future/非法版本拒绝。ordering 使用 code-unit comparison；运行时能力描述和 live source descriptors 不因此变成持久化 graph。

[v7 归并](../../../packages/limina/src/core/build-graph/manifest-edge-merge.ts)在六个比较字段相同时保留插入顺序，跨页也不例外。`resolvedFile` 不能作为额外排序键。流式序列化无需构造完整的 manifest 字符串，归并仍持有边数组。[独立绑定检查](../../../packages/limina/src/core/build-graph/manifest-stream-binding.ts)核对流中的字段、所有权、端点、绑定和边清单。[图准入](../../../packages/limina/src/core/build-graph/generated-manifest-binding.ts)还比对内存中的清单与当前投影。磁盘字节一致不能证明内存中被改动的段落有效。物化过程单独校验磁盘字节。[v1 导出](../../../packages/limina/src/dependency-graph/evidence-binding.ts)也会在返回文档前核对源码及产物证据。[清单测试](../../../packages/limina/src/__tests__/manifest-stream.spec.ts)

这套 namespace materialization 管的是 managed generated artifacts。graph export 的用户目标文件和 migration 有不同 writer contract；不能写成“全部磁盘写入都经过 materializer”。managed checker output 另经 [managed](../../../packages/limina/src/typecheck/managed) 与 [output](../../../packages/limina/src/typecheck/output) 校验 authority。

跨进程 holder 通过目录 rename 发布不可变、以 token 命名的 owner record。回收只删除观察到的 record，然后执行非递归 rmdir；替换 holder 的不同 record 会阻止其非空目录被删除。release 使用相同规则。清理中断留下的空已发布 slot 可以恢复；未发布的 reader candidate 不属于 reader membership，不能作为空 lease 被回收。旧 `owner.json` record 可以退役，但不再发布这种格式。这是当前 Limina 进程之间的协作协议；并发运行且递归删除 holder 的旧版二进制不在该协议内。[Lease 回收守卫](../../../packages/limina/src/__tests__/cross-process-lease-reclamation.spec.ts)在另一 writer 获得 slot 时分别延迟 record 删除与目录移除。

发布租约时，`rename` 返回 `EEXIST` 或 `ENOTEMPTY` 就足以判定争用。Windows 上的 `EACCES`、`EBUSY` 或 `EPERM` 也可能源于权限不足。若目标目录仍在，即使释放过程已删除其中的记录，也要回到有截止时间的获取流程。若对方在检查前已经移除目录，只用原候选目录再尝试一次原子重命名。只有重命名成功才能取得租约。目标仍不存在时再次发生的权限错误、损坏的持有者记录和无关的 I/O 错误均会向上传递。[发布测试](../../../packages/limina/src/__tests__/cross-process-lease-holder.spec.ts)覆盖实际碰撞后立即释放、空目录、瞬时错误和持续拒绝。[并发 CLI 测试](../../../packages/limina/src/__tests__/cli.spec.ts)检查报告是否成功持久化，并在查询失败时提供标准输出和错误输出。

读取 owner record 遇到 `EACCES`、`EBUSY` 或 `EPERM` 时，只按 5、25 和 100 ms 做有限重试。成功读取后仍需通过既有 schema 和 owner 文件名检查，release 仍须核对当前 owner 的 token。不可读记录不等于 holder 不存在，也不会授予删除权限；实际缺失仍走既有非递归移除路径，保留继任者的非空目录。无效 JSON、歧义记录、无关 I/O 错误和持续访问拒绝仍会失败。租约等待预算保持不变。[Owner 读取守卫](../../../packages/limina/src/__tests__/cross-process-lease-holder.spec.ts)在既有回收竞争之外保留瞬时恢复、持续拒绝、无效字节和继任者保护。

独占 declaration publication 在写入、同步和回读前捕获新空文件的 identity。失败时保留该 identity 供回滚；未完成内容必须仍为预期字节的前缀，且 device/inode/mode/link count 相同。已验证文件保留完整 content-hash 检查。每个 parent directory 在创建下一级前单独加入事务 ledger，后续失败不能丢失此前的清理 ownership。无法读取 identity 或外部替换不会授予删除 authority。[Publication 失败守卫](../../../packages/limina/src/__tests__/output-publication-failures.spec.ts)注入 partial write、sync/readback 失败、目录失败和替换，并检查重试与用户文件保留。

[租约等待](../../../packages/limina/src/utils/mutation/cross-process-lease.ts)使用单调时钟截止时间，writer slot 获取与已有 reader 排空共用同一预算。超时提示显示配置的预算，owner 时间戳继续作为系统时钟元数据。reader 排空超时会释放已发布的 writer slot，不移除存活 reader。截止时间约束重试等待，不中断文件系统调用；重试也可能在下一次超时检查前成功获取租约。这不构成抢占式取消或硬实时保证。[物化恢复测试](../../../packages/limina/src/__tests__/materialization-recovery.spec.ts)覆盖时钟调整和超时清理；holder 与 reclamation 守卫继续覆盖所有权和替换竞争。

## 受管 Checker 的执行准入

物化与执行各自拥有独立准入。诊断候选可以物化，在不含 `graph:check` 的独立或纯检查器流水线中，适用的引用规则（`enforceReferencePolicy`，默认启用）会阻止受管 Checker target 执行。当流水线段包含 `graph:check`（如默认 `limina check`）时，[流水线规划](../../../packages/limina/src/pipeline/plan.ts)设置 `enforceReferencePolicy: false`，使 `graph.rules` 违规仅令 `graph:check` 失败而不阻塞 `source:check`、`proof:check`、`checker:build` 或 `checker:typecheck`。[Execution Admission](../../../packages/limina/src/typecheck/admission/execution-admission.ts) 由受管 build 和独立的框架 typecheck pool 共用，在物化 revision lease 与当前输入证明下检查 mutation、launch、output-copy 边界。它不调用完整 `graph:check`，不改变 Core 完成状态，不删除关系，也不保证 Checker 最终成功。

[Core 归属分析](../../../packages/limina/src/core/facts/ownership.ts) 让选定结果保留原始输入观察。[完整图准备](../../../packages/limina/src/core/build-graph/prepare.ts) 将这些观察交给执行准入，以原始图输入为基线重放源码发现。[Svelte 类型检查回归](../../../packages/limina/src/__tests__/typecheck.spec.ts) 覆盖交接成功、拒绝旧代际计划，以及启动前有源码加入当前代际配置的 include 集合时的拒绝。

执行准入不比较宿主 TypeScript 与 tsgo 的输入集合、版本化类型分支或外部库排除关系。Reservation 和 permit 不再使用 Native preview observer 或其专属异步重放。通用图／输入重放、精确 Checker identity、声明责任、artifact lease 和副作用边界检查保持完整。缓存恢复合格的宿主事实，不恢复执行许可。分析工具身份仅跟踪宿主编译器与解析器，不再包含 `@typescript/native-preview`（`tsgo` 仅在前台执行，由受管 Checker 执行准入独立计算指纹），也不再扫描未使用的 Native observer JavaScript。详见[语义权威](./semantics.md)。

`checker build` 的[托管监听](../../../packages/limina/src/typecheck/managed-watch.ts)在首次发现项目之前开始监听工作区。普通实现编辑由现有 Checker 增量处理。[监听输入](../../../packages/limina/src/typecheck/managed/watch-inputs.ts)记录依赖图在工作区产物目录内观测到的声明文件。声明内容变化时，即使生成计划相同也要重启 Checker，内置 tsc 此时使用 `--force`。写入无关产物或重复写入内容相同的声明不会触发重启。项目成员、源码配置或导入请求可能变化时，用新的预检重新计算生成计划。若需要替换，先终止并等待旧 Checker 退出，再物化配置并重新通过启动准入。对内置 [tsc 命令](../../../packages/limina/src/typecheck/managed/tsc-watch.ts)，在启动时和同步入口安装监听器后比对源文件。若期间发生编辑，重新通过准入并给替换进程加上 `--force`，避免沿用过期的构建记录。首轮诊断摘要不能单独证明监听器已就绪。运行期间重新规划失败时，暂停旧检查，下一次相关编辑可触发重试。原始构建由 Checker 直接监听。参见[输出成员测试](../../../packages/limina/integration/tests/managed-outputs.spec.ts)和[跨包引用测试](../../../packages/limina/integration/tests/source-package-incremental.spec.ts)。

受管 Checker 会在预计输出缺失，或对应叶项目没有匹配当前输出目录的成功交付记录时，删除已认证的 `.tsbuildinfo`。编译器可能在源码修改后才完成旧版本的写入，让过期产物的构建信息比源码更新。此时即使文件齐全，下一次构建也要能重新生成它们（[build-info 失效](../../../packages/limina/src/typecheck/managed/build-info.ts)）。非受管声明、未解析请求以及外部 `node_modules` 输入的 `.tsbuildinfo` 增量复用交由 Checker 自身（`tsc -b` / `tsgo -b`）决定。`preserveSymlinks: false` 下经由 `node_modules` 软链到达的受管 workspace 源码包会生成正式的 Project References，使内部声明构建和用户输出构建的增量重编通过引用图原生传递。[独立进程回归](../../../packages/limina/integration/tests/source-package-incremental.spec.ts)

即使文件没有变化，自定义 Vue 插件也可能因调用方环境不同而生成不同的虚拟源码。此时 TypeScript 可能认为所有文件已是最新，沿用过期声明。每次受管构建获得准入后，Limina 都会让[配置了 Vue 插件的叶项目](../../../packages/limina/src/typecheck/managed/leaf.ts)重新生成经过认证的构建信息，包括继承了插件配置的项目。这些项目在无编辑时也可能需要额外的编译时间。[独立运行和 Daemon 检查](../../../packages/limina/integration/tests/daemon.spec.ts)的诊断和声明都应与全新构建一致。

Native 事实变更可能使治理失效，同时 Checker 仍判定项目为最新。可用 `tsc -b` 或 `tsgo -b` 构建一个 composite 叶项目，引入类型错误，将源文件的修改时间恢复为原值，再给同一命令加上 `--verbose`。如果最新输入早于增量构建记录，Checker 可能跳过该项目。可使用同一 Checker 的 `-b --force` 对照，也可更新改动文件的修改时间后重试。Limina 的分析缓存与 Checker 的构建调度各自判断输入是否仍然有效。

[引用闭包](../../../packages/limina/src/typecheck/admission/reference-closure.ts) 从本次命令的实际配置开始。生成声明／输出配置的 alias 保留源配置与 Checker 身份。实际引用（包括传递 `implicitRefs`）决定可达性，依赖调度边不能替代它。solution 与 wrapper 只提供可达性，不满足声明义务，也不引入容器标签政策。Astro 源码命令继续使用自身 source config 和能力 context。Svelte 命令保留原始源码身份，消费已准入的检查配置及其完整 Project References。仅有 schedule 不选择额外进程。[纯引用治理](../../../packages/limina/src/graph-check/reference-governance.ts) 复用既有集中式 Glob 规则规范化、alias 与 finding，只裁定该执行范围内适用的引用规则。规则规范化认识所有合法 Checker 映射，匹配仍针对当前边；无关的合法跨 Checker 规则目标不是 unavailable 映射。

在准备图的生命周期内，[受管配置解析器](../../../packages/limina/src/typecheck/managed/config.ts)可以保留成功解析结果的独立副本。按原顺序复核宿主调用，包括缺失的文件。观察不一致、遇到不支持的宿主操作或编译器变化时重新解析。每次准入独立确定依赖身份、引用闭包、输出权限和启动许可。仍由第一条失败的边决定拒绝原因。

拒绝以实际进程 target 为单位。单个命令覆盖多个项目时整体拒绝，独立 target 继续。仅有调度顺序不传播进程失败。[调度器](../../../packages/limina/src/typecheck/build/dependency-plan.ts) 单独接收明确的执行前提，只传播这些前提的失败 target 身份，包括经过 blocked target 的传递。进程集合只包含已选命令。受管入口消费自身 Project Reference 闭包，并承接其覆盖项目的输出复制责任。[前提证明](../../../packages/limina/src/typecheck/admission/execution-prerequisites.ts) 只有在当前缺失输入唯一映射到已选 producer 的已认证输出或复制计划、且 consumer 不能自行提供时，才能建立硬执行依赖。交付完成包括必要复制；schedule 或普通引用不足以构成该证明。已有可消费声明不会仅因选中了 provider 就新增源码同步要求。这不是缺失外部生成器的规划器。[Target outcome](../../../packages/limina/src/typecheck/target-types.ts) 区分 `admission-rejected`、`blocked` 与真实进程结果。准入失败没有伪造退出码；命令失败使用 `execution-admission`，存在真实进程失败时保留 process 分类。输出复制拒绝保留 Checker 的成功结果。Checker 自有的准入 issue code 保留治理详情，不冒称执行了 `graph:check`。deferred 报告即使隐藏进程输出，也保留准入 decision、stage、target 身份与输入诊断。

[执行输入作用域](../../../packages/limina/src/core/analysis-cache/execution-inputs.ts) 选择既有 `EpochInputs` 观察和 locked context receipt，不通过采集新基线接受漂移。pending 聚合证据继续保留，但不是 locked 资格。冷分析、经过验证的恢复和 `cache: false` 都保留运行期观察。[ConfigObservation](../../../packages/limina/src/preflight/config-observation.ts) 冻结本次调用的治理数据、已观察配置模块与根绑定。必要的配置、标签、引用、extends、源码内容、解析探测、Coverage 和 Checker 实现身份仍受 live 检查。全局缓存发布仍验证完整观察集合，该并集不作为每个 target 的执行范围。缓存事实必须重新取得资格；执行 permit 或可复用的 execution-admitted 结果均不持久化。[生成引用绑定](../../../packages/limina/src/core/build-graph/generated-reference-binding.ts)在交付产物计划前，根据当前 source／implicit references 和 Checker 映射核对暂存 JSON。[框架观察](../../../packages/limina/src/core/analysis-cache/framework-execution-inputs.ts) 按 source 保留传递源码／声明消费及解析探测，独立于 schedule 边。Svelte 配置发现与已观察的可执行模块导入加入消费它的作用域。实时配置证明在受管刷新间保留原始内容和解析绑定，包括缺少可序列化格式／源码收据的 CommonJS 加载；缺少这些持久缓存元数据本身不会使实时证明失效。加载证据存在 unknown 时仍阻止执行。Astro target 运行 `astro check --noSync`（所属叶子包自身就是 `astro` 时运行 `astro-check`），不冻结无关的 Astro sync 配置，preflight 也不要求 `.astro/types.d.ts`。不能恢复框架 context 来源时重新收集。Vue 编译器读取在禁用缓存时也保留 source context 作用域。恢复的 Vue 依赖收据重新绑定实时内容、物理身份与解析回放；缓存的 memoized validity 不授予执行许可，无关 context 的观察也不合并到该作用域。每个等价的运行期身份都取得这份绑定。

使用原版 TypeScript 5.9.3 或 6.0.3 时，当前生成配置、生效选项、有序引用、根、工具链及该输出配置自身传递暂存文件闭包（配置、`extends`、传递 `projectReferences` 及调用方虚拟覆盖）均匹配的完整 Native 输出上下文可以恢复。暂存快照仍绑定前一轮采集的输入回执时，[恢复过程](../../../packages/limina/src/core/analysis-cache/restored-context.ts)为新一轮采集创建独立的快照根对象并共享不可变数据。编译器成员必须有物理文件，并直接或经由 [Native Coverage 重绑定](../../../packages/limina/src/core/analysis-cache/native-context-rebind.ts) 核验已观测目标的实时 Coverage。恢复会重放实际回退到文件系统的观测，并针对本次候选重新核查输出义务、JSON 成员与 owner。暂存文件的回答来自本次计划。暂存 realpath 回执在正常物化前后核对编译器选中的路径和词法链接。见[上下文标识与恢复](../../../packages/limina/src/core/analysis-cache/identity.ts)、[输出投影上下文](../../../packages/limina/src/core/build-graph/output-projection-context.ts)和[暂存 Native Host](../../../packages/limina/src/core/typescript-semantic/virtual-resolution-host.ts)。

生成输出投影时，[同一份暂存视图](../../../packages/limina/src/core/build-graph/output-projection-context.ts)可以共享 TypeScript 为每个间接引用配置解析出的 `extends` 和引用路径。复用时，每个依赖该配置的输出项目都要接收对应的输入观测，仍按各自可达的文件计算身份。调用方提供额外的虚拟文件，或者切换到另一份视图时，重新解析。[共享输入回归测试](../../../packages/limina/src/__tests__/native-output-restoration.spec.ts)

受管 Checker 实际到达的生成配置决定采用哪些 Native 输出及模块投影观测。启动前重放这些文件系统读取，并核对实际观察到的生成文件字节。调用方提供的虚拟文件若由计划之外的路径提供，执行要求磁盘上有与观测一致的内容。[生成输入回执](../../../packages/limina/src/core/analysis-cache/generated-execution-inputs.ts) · [执行引用闭包](../../../packages/limina/src/typecheck/admission/reference-closure.ts)

标准 Native Host 先执行每次文件和目录的物理探测，再发布观测。同一分析世代、词法键、观测版本和物理绑定完全相同时，可以共用保留的收据。每个作用域独立保留成员关系并应用自身的受管产物例外。[固定物理探测](../../../packages/limina/src/core/analysis-cache/physical-probe.ts)和[恢复后的标量读取](../../../packages/limina/src/core/analysis-cache/epoch-inputs.ts)各自可以共用已核验的数据。即使未启用 `NativeAnalysisCache`（如 `cache: false` 或未启用缓存的命令），[Native 上下文输入](../../../packages/limina/src/core/typescript-semantic/native-context-inputs.ts)仍会在文件元数据标记匹配时跨上下文复用单份已校验的 TypeScript 实现条目，并在每次命中时重新记录路径绑定和分析读取观测，避免重复读取与哈希数兆字节的编译器文件。跨轮恢复时，须由同一种读取器重新观测并得到相同的值。stat 和编译器的文件检查保持独立。同一路径上的不同自定义重放读取器仍保持独立。暂存答案不能证明磁盘回退的结果。[共享测试](../../../packages/limina/src/__tests__/native-physical-input-sharing.spec.ts)[Native Host 输入观测](../../../packages/limina/src/core/typescript-semantic/native-host-inputs.ts)

[输入协调](../../../packages/limina/src/typecheck/admission/input-coordinator.ts) 比较已证明的受管写入集合与活动 target 的观察。普通 emit、build info 更新和复制目的文件不会仅因是文件就成为冻结语义输入。同时提供证据的已映射声明仍保留输入用途。写入完成后为每个输出建立独立回执。同目录输出只在同步采集该批次回执时共享祖先路径绑定。各输出分别读取内容，下一批写入重新观察路径绑定。只有与待执行 target 的内容、存在性或目录成员观察相交的回执参与该 target 的交接。复制源仍是受保护输入。同一次 invocation 在图刷新期间保留同一协调器，撤销旧 permit，并在相关任务和旧 lease 结束后允许每个写入批次刷新一次。新预约等待刷新屏障；preflight 提前发布的新图不能创建第二个协调器。普通源码和治理输入仍必须匹配原始基线。刷新在私有 provider 生命周期中重新收集／验证事实、物化新计划，然后一起发布 graph、snapshot token、providers 与 artifact revision；不增加未选命令，也不重跑已经完成的 Checker。无法证明交接或输入发生漂移时，拒绝受影响的剩余工作。复制使用既有认证 copy plan。独立作用域可并发运行。watch 授权覆盖启动，其 reservation 在进程启动时释放，不承诺持续授权内部 watch 重建或提供原子文件系统快照。

[输出校验](../../../packages/limina/src/typecheck/managed/coordinator.ts)在读取内容前后核对已打开的文件与目录条目。协调器只处理一个目标时，构建层的新扫描可与初始边界指纹比较。如果没有清理构建信息，授权后的新扫描可与该构建层指纹比较。任一轮指纹不匹配时，都要求两次新扫描结果一致。同一协调器处理多个目标或在清理后校验时，仍使用两次新扫描。按位置读取小文件时，如果返回的字节不足，就从头完整读取。Runner 在启动前仍独立复查。

一次性受管构建在证明前提之前取得 canonical artifact namespace 的写租约，持有至 mutation snapshot 校验、编译执行和声明交付结束。共享该 namespace 的第二次构建等待租约，最长十分钟。同一次构建内的独立 target 仍可并行。Watch 遵循启动时的授权约定。物理 mutation snapshot 继续拒绝租约之外的文件系统写入造成的漂移。递归扫描遇到首个错误即停止派发新条目，等已启动的条目关闭句柄后再返回该错误。[构建执行](../../../packages/limina/src/typecheck/checker/build-execution.ts) · [受管 mutation 回归](../../../packages/limina/src/__tests__/managed-mutation.spec.ts)

每个受管编译器（包括 Watch）在修改文件前，按已认证的项目引用闭包[预约物理输出目录和构建信息文件](../../../packages/limina/src/utils/mutation/checker-writers.ts)。范围包括只需复制声明的项目和 Vue 的受限输出目录。即使两个工作区使用不同的产物命名空间，相同或嵌套的路径也会冲突。已有跨进程租约只在更新[当前用户的私有登记表](../../../packages/limina/src/utils/mutation/checker-writer-store.ts)时串行化操作。发生冲突的目标会被拒绝准入，写入范围互不相交的目标仍可继续。Watch 启动时释放调用内部的预约，不会解除这层保护。

预约会撤销范围重叠的交付记录。只有一次性构建成功、声明交付完整且写入进程已经退出，才会重新登记。每条记录将物理输出目录与源配置、Checker 和构建信息文件的身份关联。登记表最多保留最近交付的 1,024 个叶项目。记录缺失或被淘汰会导致重建。记录本身不授予修改权限。[删除构建信息](../../../packages/limina/src/typecheck/managed/build-info.ts)仍须持有当次修改许可和精确文件权限，并重新检查物理边界。[中断构建与共享输出测试](../../../packages/limina/integration/tests/managed-outputs.spec.ts)覆盖冲突拒绝、恢复和后续复用。

[远程执行范围](../../../packages/limina/src/core/analysis-cache/execution-inputs.ts)固定所选配置、实际执行的配置和输入路径。客户端已保留请求路径，服务端只回传校验范围额外包含的路径，客户端将两者合并用于写入冲突判断。只有成功且未申请写入豁免的校验可以在同一范围、同一只读重放中复用。本地新增观察按自身版本检查。图未刷新时，先严格校验当前范围。成功就同时证明了原始基线。若输入发生漂移，仍须校验受管写入以外的输入及输出回执，才能交接。读取或通信失败时直接报告错误。图刷新后，原始基线按受管写入范围校验，当前范围仍须严格校验。

[Daemon](../../../packages/limina/src/daemon/selected-execution-inputs.ts) 将选择范围绑定到当前活动快照。首次登记后，客户端只发送范围标识和本次豁免。每次校验仍纳入新增的框架观察，重新核对物理输入并返回新增路径。快照释放后，范围标识随即失效。同一快照中的并发严格治理校验可共享一次输入重放。生产者证明也可按 Checker 并发度分组，只有属于同一次输入重放的严格读取才能合并。两类请求分别组批，首次读取前封闭批次。[客户端](../../../packages/limina/src/daemon/compute-client.ts) 在发送其他请求或释放快照之前发出待校验批次。各选择范围独立核对绑定，分别返回结果。异步读取结束前已释放的绑定不能返回成功。受管写入豁免、Checker 启动和发布分别保留独立校验边界。

[计算服务](../../../packages/limina/src/daemon/compute-service.ts)按活动快照和目标配置路径登记首份校验成功的执行输入。客户端保留独立副本，只有闭包和调用参数与副本完全相同时才发送句柄。服务端每次都重新核对调用和当前输入，重新构造执行闭包。释放快照时一并丢弃句柄。服务端返回闭包完整性、冲突和缺失观测。只有[客户端](../../../packages/limina/src/typecheck/admission/execution-admission.ts)能决定启动工具、拒绝执行或报告证据不可用。

首次校验执行证据时也可以引用已登记的输入列表。校验范围包含执行目标和至少 256 条路径，且没有写入豁免时，[客户端](../../../packages/limina/src/daemon/compute-client.ts)和 [Daemon](../../../packages/limina/src/daemon/selected-execution-inputs.ts) 各自保存有序列表的副本。只有在同一快照上登记成功，路径、配置和执行目标三组列表逐项相同时，客户端才发送范围编号。否则发送完整闭包。调用参数、项目证据和引用仍随请求发送。服务端拒绝缺失或不匹配的句柄，对有效请求重新计算证据。仅有输入列表不能授权执行。

每轮[编译前置条件检查](../../../packages/limina/src/core/build-graph/analysis-admission.ts)为候选图的声明引用和调度边分别建立一次索引，供这一轮的所有证据页使用。[引用查找](../../../packages/limina/src/core/build-graph/compilation-reference.ts)为每对源配置保留全部绑定，仍逐一核对所选 Checker 和要求的声明路径。执行投影为空时，不能借用原图中的声明引用。[编译回归测试](../../../packages/limina/src/__tests__/analysis-completion.spec.ts)

[执行检查点](../../../packages/limina/src/daemon/governance-data.ts)单独采集父目录证据。普通文件在首次语义检查该输入前取戳，只有兼容的物理读取器才能共用本轮 `lstat`。先执行的读取器可能修改后面的文件，因此不能事先将所有戳填入回放。保留包含父目录跳转的原始路径绑定，区分悬空软链和路径缺失。证据不完整时放弃建立检查点，仅在校验成功且版本稳定时保存。批内任一项失败就结束本轮共享读取。批内变更日志推进时，撤销尚未返回的通过判定。后续请求、写入、工具启动和发布即使使用相同修订号，也要独立核对输入。

[输入重放轮次](../../../packages/limina/src/core/analysis-cache/epoch-inputs.ts)在一个明确的只读前置检查阶段内，复用相同 key、path 和 descriptor 的当前观察。包清单枚举和 manifest 身份可在本轮内共享物理元数据。两次[本地类型根目录扫描](../../../packages/limina/src/core/analysis-cache/directory-fingerprint.ts)各自开始新的重放，以便发现两次扫描之间替换的链接目标。一次同步配置检查内部可以共享祖先路径绑定，文件内容仍会重读。TypeScript host 通过最初提供文本的 system 重读，因此同一路径即使有物理内容回执，Vue overlay 仍按自己的视图校验。已安装的 TypeScript 实现文件，以及使用标准编译器且没有虚拟文件的[有界 Native Program](../../../packages/limina/src/core/typescript-semantic/native-program-host.ts) 的根源文件，均由物理 reader 读取。开启和关闭缓存时，根源文件的读取方式一致。新发现回执显式标记这个 reader。恢复时，文件元数据标记和路径绑定匹配即可复用当前物理文本版本。严格重放会重新打开文件。未标记来源的 TypeScript 回执通过当前编译器 system 重读。[校验所有者](../../../packages/limina/src/typecheck/admission/input-validation.ts)将复用限制在活动异步阶段与协调器 revision 内。baseline、current 及上下文作用域仍分别核对自己的期望值和路径绑定；受管输出例外不传递给严格作用域。受管写入完成和图刷新会使共享观察失效。清理、复制和启动检查在私有重放中重新读取输入，包括授权回调内发生的修改。重放期间，并发的只读检查仍可使用当前基线。重放失败时使共享观察失效。重放成功后，仅在开始时捕获的 revision 仍为当前值时才替换活动基线。已经结束的异步阶段不能保留复用权限。显式只读 replay 共享祖先 symlink 观察、相同 leaf 绑定和物理身份读取。POSIX 下，目录条目名称精确匹配后，允许同级文件共享 canonical parent；leaf symlink、非规范路径（包括点路径段和尾部分隔符）、大小写或 Unicode 拼写未知、列目录失败及 Windows 保留 native realpath。未进入作用域的读取保持新鲜；显式有界分析可按本页单次分析内的读取约定复用首次绑定。后续每轮都重建 parent、leaf 和物理观察，原子替换或祖先重定向不能借用上一轮。实现复用 Node AsyncLocalStorage、文件系统 API 和局部 Map，不增加依赖或 mtime 信任。[重放回归](../../../packages/limina/src/__tests__/execution-input-replay.spec.ts)与[准入回归](../../../packages/limina/src/__tests__/execution-admission.spec.ts)检查重复 reader 成本、同 mtime 内容变化、等内容 symlink 重定向及受管写入例外隔离；这不承诺原子文件系统快照。

同一个只读轮次可以批量解析已观测到的同目录路径。在这一轮内，物理 stat 已判定目标缺失时，非严格的 TypeScript 磁盘读取可直接采用该结果。元数据读取出错、自定义读取器和严格内容校验仍执行原读取。下一轮重新观测文件系统。

[前置输出证明](../../../packages/limina/src/typecheck/admission/execution-prerequisites.ts)只在图对象仍为当前对象时，将初始 mutation coordinator 交给所选构建。当构建仅选中不超过一个 target（`targets.length <= 1`）时，前置证明跳过跨 target 缺失输入搜索（不存在第二个已选 producer 可提供前置产出），同时完整保留该单 target 的 coordinator 基线、预约、mutation 证明及副作用边界 permit；受管 `tsc`/`tsgo` 证明还在单次证明轮次内按配置记忆依赖身份并复用已解析命令行（[受管配置](../../../packages/limina/src/typecheck/managed/config.ts) · [受管证明](../../../packages/limina/src/typecheck/managed/proof.ts)）。受管输出引起图刷新时，必须新建 coordinator。预约与 mutation 使用该初始基线；layer 和 target 屏障仍重新证明完整指纹、输出投影和实时 mutation boundary。副作用边界的 permit 仍在清理 build info 和启动进程前重放输入。[受管 mutation 测试](../../../packages/limina/src/__tests__/managed-mutation.spec.ts)保留有效配置及输出 symlink 漂移拒绝。一次输入校验将已检查的引用闭包直接交给治理判断与紧接着的 permit 绑定；后续 permit 检查重新收集并验证闭包。每个闭包只构造一次 alias 表。现有所有者交接、Map 和 codec 足以满足该范围；通用 memoizer 不能建立图生命周期或副作用权限，因此无需引入。

[受管构建](../../../packages/limina/src/typecheck/admission/execution-admission.ts)分别授权构建记录清理和 Checker 启动。每个阶段持有产物租约直至副作用完成，在只读准备完成后验证编译证据，异步验证返回后再检查当前输入和标准库选择。许可在此处同步签发并消费。允许传递给调用方的许可仍须在签发和消费时分别验证。[准入测试](../../../packages/limina/src/__tests__/execution-admission.spec.ts)覆盖两次验证期间发生的输入变化。

[执行 permit](../../../packages/limina/src/typecheck/admission/execution-permit.ts) 是私有 WeakMap 登记的运行期不透明能力，授权回调结束即撤销。清理、runner 启动和复制在副作用边界消费它。绑定覆盖目标选择及参数、Checker 实现、带类型的引用闭包、输入作用域、snapshot／provider 生命周期和 artifact namespace／revision。复制另外绑定具体计划与既有 copy authority。字段复制、JSON 恢复、跨阶段或跨 target 复用不能取得权限；permit 不替代 artifact lease 或 live input replay。

[准入回归](../../../packages/limina/src/__tests__/execution-admission.spec.ts) 覆盖推断与传递 implicit 拒绝、独立 target、Core 证据不变及输入漂移。[交接回归](../../../packages/limina/src/__tests__/execution-input-handoff.spec.ts) 覆盖已在运行的 producer、新声明证据、独立工作，以及并发普通源码变化的拒绝。[Checker host 测试](../../../packages/limina/src/__tests__/checker-host.spec.ts) 区分调度与明确的失败前提。这些 guard 不证明任意第三方生成器合同或跨平台无竞态。

Svelte 配置发现对编译器枚举及祖先候选使用 `normalizeAbsolutePathIdentity`，在插入 Set 和查找加载 Map 前统一表示。既有加载 Map 仍负责受管刷新间的复用；持久缓存 schema 和物理等价策略不变。[Collector 回归](../../../packages/limina/src/__tests__/framework-config-inputs.spec.ts)对两种路径形式验证混合分隔符、独立配置、空发现、Map 复用及 unknown 加载证据的拒绝。否则 Windows 原生分隔符会让同一个 CommonJS 入口出现两次，并在第二次加载时触发预加载模块保护。[执行准入回归](../../../packages/limina/src/__tests__/execution-admission.spec.ts)保留初次准入、受管刷新后的复用，以及导入配置变更后的拒绝；不清除模块缓存，也不放宽加载证据要求。

## Migration 是另一种事务

`limina-migrate` 拥有迁移规划、事务和新进程校验。构建通过核心包的 export map，将 workspace `limina/internal/*` 模块直接解析到当前核心 `.ts` 源码，将已有 reader、provider、错误类、namespace 与物理守卫作为整体内联。构建拒绝分发路径中的核心模块和同一真实文件的重复实例，不再要求 migration 支持聚合模块。源码所有权仍在核心，verifier 和 renderer 构建进入 migrate 并从该安装位置解析。单次执行中的 authenticated token、错误 constructor、writer queue 与 semantic context 生产消费保持同一副本。I01 的 workspace 权限、I09 的 generation 身份和 I10 的物理写入边界保持原语义。分发细节归[仓库架构](./architecture.md#limina-边界)。

CLI 与 verifier 将两份内嵌源码版本同已安装 migrate 的 self manifest 比较。工具产物版本不一致时在写入前失败，或使新进程输入消费不可用。CLI 在正常配置加载后、写入前，从配置及已验证 governance-root 的锚点观察包版本元数据，显式区分 same/different/not-installed/unavailable。该观察不加载项目 internal 支持，不改变 audit schema、consumability diagnostics 或退出语义。配置导入公开 `limina` 时，仍须在该配置解析依赖的位置安装它；缺包在写入前失败，不改 import、不建 shim、不安装。中立配置在 required TypeScript 与启用的 optional 能力满足时可单独使用 migrate。持久 schema 路径仍归公开 Limina，项目 schema 缺失只产生不阻断的 editor 范围提示。

[迁移范围](../../../packages/migrate/src/migration/scope.ts)依次选择显式配置、祖先默认配置，仅在完全无配置时采用最近 manifest。Flow 在用户模块求值前确认原始 cwd、根绑定与来源；只有该提示默认 Yes，`--yes` 仅替代它。确认后复查文件身份／内容与根绑定。defaults 使用核心[输入 factory](../../../packages/limina/src/config/default-inputs.ts)，没有 configPath，也不伪造模块加载证据。内部输入类型供 reader 共享；正常 loaded-config 类型与 check CLI 仍要求真实配置。迁移直接创建供只读分析与报告归属使用的 namespace capability，不启动另一套 preflight 生命周期或持久缓存。

[写入计划预览](../../../packages/migrate/src/migration/write-plan.ts)统计有效的冻结创建与更新补丁，并报告未修改、被阻止与隔离目标的数量。正常写入检查只能缩小计划写入集合。`--dry-run` 在此边界结束，不执行 Git／身份写入检查、专项确认、事务、graph/cache 输出、任何审计发布或写后验证。完整预览要求存在受治理源码；结构性不完整失败，dependency comparison 不可用则保守保留原生意图。用户配置与既有第三方入口仍可执行，不构成副作用沙箱；每次调用重新规划。

默认配置保留在内存中，只有需要持久化安全的 `regions.checkers.auto.exclude` 时，计划才会创建最小静态 `limina.config.mjs`。[创建执行](../../../packages/migrate/src/migration/transaction/create.ts)验证物理父目录，以 create-only 方式发布准备好的字节，不覆盖后来出现的目录项。创建与已有空文件明确区分。组失败只回滚归属可证明且未漂移的创建；发生漂移或更新恢复不确定时保留目标，并报告恢复不完整。不增加全工作区事务或写租约。[工作流测试](../../../packages/migrate/src/__tests__/migration-workflow.spec.ts)与[事务测试](../../../packages/migrate/src/__tests__/migration-transaction.spec.ts)持有新增反例。

[migration planner](../../../packages/migrate/src/migration/planner.ts) 在写入前冻结一套配置 overlay、拓扑修改、依赖比较、JSONC 补丁和物理 snapshot。候选配置、选中的自动和具名入口、可达的源码配置是不同集合。迁移和构图按同一 Checker 作用域解析 roots。在自动选择下，默认入口直接声明 references 且 Native roots 为空时，即使 include 匹配到旁置的框架文件，也保留 solution membership。[InputTopologyResult](../../../packages/limina/src/core/build-graph/input-topology.ts) 复用正常 workspace、entry 和 source/solution reader。单次输入读取在 entry 和 solution 收集中共享 region path index；后续每次拓扑读取都会创建自己的 index。DependencyAnalysisResult 区分已完成的语义事实与投影/治理诊断；分析不完整绝不是已经证明的空图。Program 缺少有效成员时提供 config/file/stage 输入诊断，不再以 generic error 逃逸。迁移也将意外语义准备失败记录为无法比较，保留可读 source 身份与原生声明。缺失 import observation 即使没有对应治理 finding，也保留 config、file、specifier 与推导阶段。Generation 内的配置 overlay 贯穿 parser、ownership evidence、semantic host 和 cache identity，不增加 manifest 字段或持久 partial-graph authority。

[迁移清单](../../../packages/migrate/src/migration/inventory.ts)从实际选中的自动和具名入口出发，在激活区域内沿原生 `references` 与 `liminaOptions.implicitRefs` 检查已有声明。这次遍历不会增加检查器入口，也不授予配置声明输出的权限。不可达配置保持原样，包括仅通过 `extends` 加载的基础配置。

保留无法读取的文件，包括空文件或格式损坏的 JSONC。只有精确的 `regions.checkers.auto.exclude` 能隔离失败的自动入口，并保住其他入口、必要关系和至少一个受管源码项目时，才[编辑静态配置](../../../packages/migrate/src/migration/config-edit.ts)。如果具名检查器或必要引用仍能到达该文件，应报告接入未完成，不得通过删除关系让隔离通过。受管字段重复、排除模式无法精确匹配、导出形式不可编辑或可见性循环导致无法建立安全基线时，也需要人工修复。编辑时保留模块语法，禁止将求值结果重新序列化。

[关系规划](../../../packages/migrate/src/migration/relation-plan.ts)记录并移除源码项目指向解决方案的原生引用，不据此合成 `implicitRefs`。目标必须通过实际入口或解决方案成员关系才能继续参与治理。Checker mapping、declaration provider、cycle 和 policy 仍由正常 core 分析处理。未发现的引用目标仅按已发现的激活 config 拓扑分类，不读取目标内容或探测物理路径；这一日志分类不授予关系 authority。纯 named wrapper 通过重定位路径展开；展开时剪除仅含 path 的 wrapper 回边，默认 solution 环通过补偿 membership 断环。可达性相对于展开前保留的 source 集合进行检查。不删除 `extends`，也不承诺原生 build 行为等价。

Compiler options 保持原样。合法既有 outputs 优先于 native 值；有效 noEmit、declaration-only、outFile 和分离目录限制可选 outputs 接入。[Outputs 试加入](../../../packages/migrate/src/migration/output-adoption.ts)按稳定路径顺序处理候选。每次试验基于同一份只读发现快照，检查输出声明、物理输出权限和完整输入拓扑。连续候选只有在每个声明者都取得有效的输出根，且这些根按词法路径和规范路径均不包含任何已发现描述文件时，才能共用一次检查。此时按顺序加入任意前缀都具有相同的描述文件可见性。检查失败或无法证明这一条件时，按原顺序拆分，必要时逐项判断。单项拒绝会记录诊断，并重新检查恢复后的 overlay。末次规划与新进程磁盘验证仍正常发现，不引入全局缓存或写入后的快照复用。仅目录安全不够：descriptor 必须稳定，保留入口及每个入口/solution 的 source 可达集合都必须保留。隐藏自身或其他正常 source 的候选会被拒绝，不因此隔离 source。基线失败不能当成空保护集合；不搜索组合，也不在写入后重新规划。[迁移拓扑测试](../../../packages/migrate/src/__tests__/migration-topology.spec.ts)和[发布 CLI 覆盖](../../../packages/migrate/integration/tests/migration.spec.ts)拥有这些契约。

[Commit groups](../../../packages/migrate/src/migration/commit-groups.ts) 将同一解决方案环的修改或项目拆分涉及的两份文件分在同一组。自动排除无需改写引用。独立文件分别回滚。同一配置路径的修改在执行前合并；不同路径若指向同一物理文件则拒绝执行。Git root 与 dirty-worktree 确认保留既有权限边界。[Transaction execution](../../../packages/migrate/src/migration/transaction/execution.ts) 保留 identity/content/metadata 检查、单链接原子替换及明确非原子的 hardlink 原地写入。可恢复的组失败会恢复该组，并继续独立工作；修改或回滚状态不确定时停止并保留恢复证据。提示结束后的输入漂移会使冻结计划失效；不宣称具有跨进程 writer lease。

[新进程验证](../../../packages/migrate/src/migration/verification.ts)为 check 和 graph 各启动独立 worker，各自重建明确的输入来源。每个 worker 加载一次已有或新创建的配置文件。可执行配置可能共享文件，因此只有 check worker 成功退出并返回输入结果后才启动 graph worker。只有 defaults 路径并发运行两个 worker，各自重新读取锁定的 manifest/workspace，并使用同一核心默认输入 factory。报告区分原始输入与最终验证来源；生成配置缺失不能由内存 exclusions 替代。该方式保留 CommonJS 支持，不依赖模块热更新。它通过同次发行 Limina 源码内嵌的正常 check/graph 输入读取器读取实际磁盘输入，不使用 overlay 或 report。成功表示该内嵌输入实现消费了磁盘拓扑，不表示执行了任意项目安装版 Limina、完整 typecheck 或 graph 治理。必要写入失败、受保护成员缺失、已隔离目标再次出现、输入结构错误、没有受管源码项目或无法验证时，都不能报告接入成功。单独拒绝可选 outputs 不要求失败。独立发布的 `.limina/migration/latest.json` 记录处理、比较、转换、写入及验证，包括阶段耗时，以及审计位置仍可写时的致命失败尝试。终端结果同时显示隔离配置、删除的域外引用、比较完整性、分析诊断、失败／跳过组和报告路径。治理诊断与源码尚未生成本身不使输入消费失败；残留结构错误或必要写入失败仍会失败；发布失败只警告，不回滚配置。Report 不授予 graph 或后续 migration authority。可编辑模块形态及退出语义见 [CLI 契约](../../../docs/zh/cli.md#limina-migration)。

POSIX Checker 执行由主进程先拥有 detached supervisor 进程组，再发送一次命令。单个非 watch 受管目标使用默认 runner 时，可以在核验输入期间启动打包的 supervisor。只有最后一次启动许可通过后才发送命令。拒绝准入时清理空闲进程组，不发送命令，也不直接回退。使用源码加载器、Node 预加载或非空 `NODE_OPTIONS` 时，仍等到请求执行才启动。实际命令继承该组；源码执行使用包内 Node/tsx 入口，不再经过中间 CLI wrapper。一旦尝试 dispatch，host 失败意味着命令结果未知，必须清理后失败，不能重放命令。只有 dispatch 前失败才可在组清理及再次取消检查后直接回退。主进程在正常完成、host 丢失和取消时都等待所属组清理；普通 process exit 同步终止仍归其所有的组。直接执行及安全的 dispatch 前回退也按相同生命周期登记自己的组；已清理的 supervisor 在开始回退前释放所有权。

有所属组期间，默认 native SIGINT/SIGTERM 处理先终止这些组，再重新发送原信号以保留 signal termination。其他信号监听器仍拥有自己的取消或继续策略，包括动态 prepend 的 once listener；synthetic `process.emit` 的次序不属于 native 中断合同。即使组长已经退出，所有权仍保留到清理结束。主进程遭 SIGKILL、其他未处理的终止信号，以及主动脱离所属组的后代，不在此保证内。Windows 使用直接回退；本地 POSIX 测试不证明 taskkill 行为。[Host 回归](../../../packages/limina/src/__tests__/checker-host.spec.ts)和[进程组回归](../../../packages/limina/src/__tests__/process-tree.spec.ts)覆盖不重放、stdin 继承、主线程阻塞计时、host 丢失、普通退出及响应／忽略信号的后代。

CLI 被强杀后无法执行清理。[监督进程](../../../packages/limina/src/typecheck/process-host-core.ts)的进程组必须在派发命令前登记。[直接执行](../../../packages/limina/src/typecheck/writer-gate.ts)（包括 Watch 和派发前的回退）要等登记完成后单独放行。在 POSIX 上，父进程登记完成后才通过放行管道发送可执行文件名。Shell 运行固定脚本，向可执行文件原样传递参数。放行前通道断开，编译器就不会启动。接管方先检查 CLI，再用信号 0 探测已登记的进程组。进程组被暂停或仍有成员存活时继续保留预约。恢复过程不会根据磁盘上的 PID 终止进程。[物化器](../../../packages/limina/src/core/build-graph/materializer.ts)取得生成产物写租约后，也会拒绝替换存活编译器的主配置或辅助配置，避免旧进程延迟读取配置后改写其他输出目录。

这套协议覆盖同一台机器上共享私有运行目录并遵循协议的受管构建。Windows 跟踪 Node 编译器或外部命令启动器的 PID。Windows 启动器退出后仍存活的后代、脱离 POSIX 进程组的后代和独立运行的工具需要另行协调。[派发测试](../../../packages/limina/src/__tests__/checker-writer-gate.spec.ts)覆盖执行前拒绝、取消、参数转发和 Watch 就绪通知。

进程组终止使用单调时钟计量 500ms 宽限期，并在实际强制终止尝试后等待最多 1,500ms。逾期 poll 在判断超时之前执行强制升级，避免事件循环阻塞导致尚未执行的 force timer 被取消。事件循环阻塞时，实际清理耗时可能超过两秒；该协议在获得调度后有界，不是硬实时期限。

Checker `durationMs` 从主进程 request 计到等待清理完成，包括 supervisor 启动、IPC 与主事件循环延迟。若启动与输入核验重叠，该时长从准备 supervisor 起算。Profile 中的 `checker-process` 从获准进入 runner 起算。两段合计的实际经过时间以外层构建任务为准。可选 `commandDurationMs` 在 supervisor 内从命令 spawn 计到 close，不包括启动和后代清理；可靠结果丢失或直接执行时不提供该指标。成功与取消都保留实际 request elapsed。该字段贯穿 target outcome、pipeline statistics 和 check snapshot；只有 checker-target item 接受有限非负 command duration。Snapshot v12 在 v11（显式 `phase` 阶段项 `itemKind: 'phase'`、领域统计单位 `unit`、区分于 `skipped` 的 `reused` checker-target 状态以及运行级 `cachePublishDurationMs`）基础上，新增可选的持久化 Daemon 性能指标：运行级 `run.daemon`（生命周期耗时、冷初始化/增量/预热/热命中解析模式与范围、去重后的 IPC 汇总）与任务级 `task.daemon`（逐任务的 Daemon 计算/IPC/编解码耗时、调用次数、字节量及治理规则缓存命中数）；继续拒绝旧版 check wire model，并禁止在 `not-run` 快照或未执行/合成任务上写入 Daemon 指标，同时允许旧完成快照之后分配新 attempt。在人类可读检查摘要中，`run.daemon` 默认渲染为顶部单行 `Daemon:` 总览，`--verbose` 展开 `lifecycle:`、`transport:` 及逐任务的 `· daemon:` 明细（成对 `checker:build` 与 `checker:typecheck` 合并计入 `checker check`）。逐 target supervision 增加进程启动成本，短命令基准必须在 E2E 中保留此成本。

## Issue identity 与 freshness

命令帮助是已经完成的 CLI 结果。CAC 打印帮助后会清除 matched command，因此 CLI 在渲染帮助时记录匹配状态，再应用未知命令守卫。全局与嵌套帮助不加载配置、不创建治理产物；未知命令仍失败，包括同时请求帮助的情况。[CLI 测试](../../../packages/limina/src/__tests__/cli.spec.ts)覆盖真实进程及这些副作用对照。

[终端渲染器](../../../packages/limina/src/flow/terminal-renderer.ts)立即显示首帧，将后续待绘快照合并到一次延迟 16 ms 的绘制中。若 spinner 先推进一帧，就提前绘制最新快照。暂停时取消待绘任务，恢复和关闭时立即绘制各自的快照，防止延迟帧覆盖交互提示或摘要。inline 重绘也使用同一个[帧跟踪器](../../../packages/limina/src/flow/terminal-frame.ts)。它一次写入有变化的行，替换后清除残留内容，列宽改变时重新测量上一帧。写满最后一列后，直到下个可打印字符到来才会折行。此处多算一行可能擦掉 Flow 上方的 shell 输出。子进程渲染器优先读取实时 `process.stdout.rows`（仅对物理终端行数扣除 `LIMINA_FLOW_RESERVED_TOP_ROWS`，不对已扣除过的快照回退高度重复扣除），并通过同一 16 ms 合并重绘通道监听 `stdout` 的 `resize` 事件，关闭时卸载监听。交互式非 `--verbose` 的默认 `check` 会预先渲染顶层治理域，节点处于 `running` 或 `failed` 时展开一级子项、通过后自动折叠（`collapseChildrenOnPass`），仅在真正触发高度裁剪时才显示语义化的 `│  ...` 折叠计数与失败任务名，并在底部维护单行宽度裁剪的实时状态栏（`└  <spinner> limina check <preparing | syncing | running | finalizing>`），结束时原地过渡为最终结论行。在 Daemon 托管的非 `--verbose` 交互运行中，健康的 `Preparation` 与 `Finalize` 任务树节点和摘要分区收敛至底部实时状态栏；出错、`--verbose`、本地冷运行及非 TTY CI 日志仍保留显式准备与收尾输出。交互式 Daemon 路径下的 `graph:check`、`source:check` 与 `proof:check` 会实时流式更新治理子阶段节点（通过 `createInteractiveLivePhaseTracker` 与预规划的 `prepare proof inputs`），若 Daemon RPC 断连回退到本地执行则在回退前清空交互子树以避免重复行，非 TTY 流继续缓冲至交付完成后输出。[屏幕测试](../../../packages/limina/src/__tests__/flow-terminal.spec.ts)、[Flow 测试](../../../packages/limina/src/__tests__/flow.spec.ts)、[执行测试](../../../packages/limina/src/__tests__/execution.spec.ts)与[流水线测试](../../../packages/limina/src/__tests__/pipeline.spec.ts)覆盖光标移动、窗口缩放、自动折叠、底部宽度裁剪、Daemon 收敛、实时子阶段流式更新和清理。

inline 终端写入跟踪转发 chunk 时保留原 Writable 接收者，结束后恢复同一个原始方法。stdout 和 stderr 共用一个流时只包装一次。Buffer/string 编码、callback 和回压仍由流本身负责。[真实 Writable 测试](../../../packages/limina/src/__tests__/terminal-frame.spec.ts)覆盖两种 write 重载及完整 inline reporter。正常的子进程 renderer 与仅状态 reporter 是不同路径；该修复保护子进程 renderer 不可用时的 inline fallback。

运行摘要和已保存的问题摘要都省略原始命令行。JSON 记录仍保留原始命令，终端也会继续提供后续排查命令。[检查摘要](../../../packages/limina/src/check-reporting/summary/run-metadata.ts)逐项展示任务结果，省略已执行和已通过的任务总数。只有本次运行的问题总数大于零时才显示 `Open issues`。Source 筛选只影响详情和匹配数，因此匹配数为零时检查仍可能失败。[CLI 测试](../../../packages/limina/src/__tests__/single-package-cli.spec.ts)覆盖了这一区别。

[单独运行](../../../packages/limina/src/cli/standalone.ts) Graph、Source 或 Proof 检查时，CLI 用 `check` 的任务树和[摘要](../../../packages/limina/src/check-reporting/summary/run-human.ts)展示一个任务。运行统计只保留在内存中，写成最近一次检查记录会覆盖默认检查或命名流水线的结果。失败时，在摘要框外打印可复制的独立查询命令，避免排版换行改变参数。[CLI 测试](../../../packages/limina/src/__tests__/cli.spec.ts)覆盖任务行和查询回放。

独立 Graph 命令报告准备失败时，在[问题详情](../../../packages/limina/src/check-reporting/human/report.ts)中只展示一次诊断，摘要保留数量和规则。独立查询记录保留原始原因和工具输出，便于调取完整报告。

Finding producer 保留 typed semantic facts，issue projector 按域组成稳定 identity、去重与排序；同一位置的不同 semantic finding 不能因展示字段相同而吞掉。[check-reporting](../../../packages/limina/src/check-reporting) 定义 canonical issue inventory；terminal presentation 不决定事实 identity。

[check-attempt-io](../../../packages/limina/src/check-reporting/snapshot/check-attempt-io.ts) 发布 sequence、attempt identity 与 started metadata，完成时提交 `last-run.json` 与认证它的 latest-completed metadata/digest。较旧 completion 不能压过较新 sequence。当前 [snapshot types](../../../packages/limina/src/check-reporting/snapshot/types.ts) 是 check v12、source v2；standalone [invocation snapshot](../../../packages/limina/src/check-reporting/invocation-snapshot.ts) 是另一个 v1 schema，使用独立 invocation ID。三个版本不能混写。读取器和写入器的拒绝消息从 `CHECK_ISSUE_SNAPSHOT_VERSION` 获取支持的 check 版本；旧版和未来版 check wire model 仍被拒绝。[快照测试](../../../packages/limina/src/__tests__/source-snapshot.spec.ts)与[完成 attempt 测试](../../../packages/limina/src/__tests__/check-attempt.spec.ts)覆盖无效写入、版本拒绝，以及 metadata 一致但快照使用旧版本的情况。

`check --issues` 查询 persisted state，不运行新检查。它的 `QueryConfigAnchor` 与 `ExecutionConfigLocation` 不同：显式路径相对 cwd 做 lexical 解析，可以不存在。locator 从其 dirname 寻找最近 manifest，验证对象，不分类 membership、不 import 配置、不执行配置函数、不构建 preflight。未指定路径时发现当前存在的默认配置，缺少记录不重定向到祖先 workspace。生成的 invocation 命令绑定绝对配置、Node 路径和已安装 Limina binary；[回放测试](../../../packages/limina/src/__tests__/single-package-cli.spec.ts) 删除配置并检查持久化状态不变、配置没有额外执行。latest running/interrupted/aborted/persistence-failed/corrupt metadata 或不一致 completion pair 禁止 fallback 到旧 inventory；corrupt latest attempt 还阻止新 sequence 分配。显式 standalone invocation query 有自己的输入校验，不等于 latest full check。

完成状态、失败状态、未运行与 inventory 不可用需要分开输出；机器 JSON/NDJSON 和人类文本可不同展示，但不能把不可用输出为本轮零问题。`LIMINA_PROFILE=1` 的性能观测也不改变 issue authority；profile/snapshot 的 atomic writer 不等于整个 check 的跨文件原子性。

## Release registry 快照生命周期

[Release 命令执行](../../../packages/limina/src/commands/release/command.ts)在受异常处理保护的命令流程内、entry 调度前加载 registry 配置。环境变量与相关 npmrc 条目只复制一次，各依赖随后从该配置中选择 authority。authority 随 metadata、baseline 和 tarball 调用传递；请求 helper 不再读取进程环境变量。metadata 复用仍限定在 release consistency state 内，以完整规范化 registry base URL 加包名作为缓存键；不会缓存某条 importer 边的 baseline/ignore 决策。之后修改文件或环境变量只影响后续调用。URL 与响应上限见[release 网络 authority](./system-model.md#release-registry-authority)；该快照不改变 provider generation 或 issue attempt 的生命周期。

## 统一依赖观察的覆盖要求

Resolution、preparation、依赖观察及支持输入枚举具有独立查询覆盖；恢复一种查询不能满足另一种查询。Native 捕获完整性时不会在 dispose 为填满缓存强制补查证据。完整依赖快照包含合法非 Root 贡献，以及 requirement 所依赖的输入和查找观察。Vue 增加独立的 dependency-observation、support-inputs 查询；旧版依据路径生成正向证据的记录经适配器身份门禁冷回退。未决关系保留不完整状态，不能伪装完整，也不自动裁为违规。合格的 Native/Vue context 复用保留请求事实和 requirement，供本次推导权威与关系。

普通 Astro 或 Svelte 图为每个框架目标保留[消费收据](../../../packages/limina/src/core/analysis-cache/framework-execution-inputs.ts)。每次收集按本轮配置解析、组件与配套源码的根集合、工具链文件和文件系统查找观测绑定目标。框架配套的物理 TypeScript 源码还按本次收集使用的工作区源码边界绑定 Native 上下文。框架收集器在各自的阶段复核锁定的所有权事实和出向关系。带预处理逻辑的可执行 Svelte 配置，以及使用无法观测的嵌入式编辑器集成的 Astro 组件，仍需现场收集。托管 Svelte 检查还会先取得本轮生产者收据，再生成声明镜像和消费端检查配置。[跨进程回归](../../../packages/limina/src/__tests__/framework-analysis-cache.spec.ts)覆盖跨调用的源码配置和执行前输入校验。

在一次框架执行输入收集中，直接导入和传递导入共享当前视图的解析 host。每次查找仍将文件系统观测记录到该目标的输入作用域。下次收集按自己的虚拟文件和编译器选项构造 host。

[框架执行输入采集器](../../../packages/limina/src/core/analysis-cache/framework-program-reads.ts)可以重放 Svelte 消费者或 Astro 后备采集路径的物理读取。编译器宿主、配置、选项、有序根文件和已探测的虚拟文件与目录成员都要匹配。新增路径可能让此前未命中的解析成功，因此命中和未命中的探测都要复核。采集器比较宿主实际读取的虚拟文件内容，并严格复核物理观察，再将证据交给本次请求。遇到无法观测的宿主操作或证据不足时重新采集。强制分析或配置证据不完整时跳过复用。语义 Program 和 Checker 仍按各自的约定执行。

Daemon 准备生产者分析时可以复用两类[框架观测](../../../packages/limina/src/__tests__/producer-handoff-reuse.spec.ts)。两者都要求配置仍然有效、工具链受支持。没有收到文件事件也要复核输入。禁用缓存、强制分析或证据不完整时重新计算。

- [Svelte 依赖准备](../../../packages/limina/src/core/svelte-semantic/component-history.ts)按共享同一个有界 Program 的组件分组。兄弟组件生成的脚本可能影响解析。项目、治理边界和组件组匹配后，还要复核整组物理读取，才能采用其中的事实。任一组件变更或宿主执行了未观测的操作，整组都失去复用资格。校验本轮构建回执和实物镜像后，[消费者](../../../packages/limina/src/core/svelte-semantic/context.ts)可以复用完整组件组及其原生导入请求。重新匹配投影配置、有序根文件、工具链与治理边界，重放物理输入，复核[虚拟宿主](../../../packages/limina/src/core/typescript-semantic/virtual-resolution-host.ts)探测过的文件、目录、缺失候选及读取过的内容。未读取的镜像变化无需使无关组件组失效。归属与输出映射始终按本轮结果计算。
- [Vue 声明候选](../../../packages/limina/src/core/analysis-cache/vue-candidate.ts)的引用闭包没有自定义插件时，可以复用独立进程的观测。比对暂存文件和有序编译器输入后，重新检查物理读取与查找结果，准入前再核对当前成员绑定。严格回放已经读取并哈希的文件，只有当前目标的设备、inode、大小和高精度修改及变更时间都匹配时才能沿用摘要。每个订阅者仍绑定本次读取。所有工作进程返回后，同一同步批次的候选可以共享不可变成员清单的[绑定校验](../../../packages/limina/src/__tests__/vue-candidate-inputs.spec.ts)。每次构建仍执行所选 Checker。无自定义插件的生产者在构建前可以复用输出映射的工作进程响应。必须比对有序编译器输入、虚拟路径清单和工作进程读取过内容或大小的文件，再复核物理观测与当前成员。未读取的清单仅改变收据时，映射仍然有效。构建后始终重新运行独立编译器观测映射。签发[生产者收据](../../../packages/limina/src/__tests__/producer-receipt.spec.ts)前再次核对执行代次、计划和源码配置闭包。

生成的 Svelte 检查配置显式列出源文件。启动检查器时，Limina 还会复核原始源码 tsconfig 选中的根文件。新增匹配组件会使该目标已物化的图失效，新增被源码配置排除的文件则保留原有根集合。即使所有源文件都没有改变，上一代 provider 签发的消费收据也会在启动前被拒绝。[Svelte 启动测试](../../../packages/limina/src/__tests__/typecheck.spec.ts)

## 声明上下文 receipt 与撤销

Checker-qualified evidence v5 与 receipt v3 绑定源分析／执行权威、实际工具链入口、上下文、Coverage、物理绑定、显式选择、生成配置闭包、有效环境及已观察请求。快照 header 拒绝旧记录。awaiting-selection 判定会撤销当前结果里对应的政策边。

建图准备使用当前选择与合格事实生成政策引用，随后在持久化源分析复用之外校验适用的候选上下文。源 Program 数为零不代表候选 Program 数为零。候选子进程的内容读取、文件／目录查找、目录枚举和 realpath 绑定会重新绑定消费者执行范围；输入漂移使观察被拒绝。候选观察和执行准入同时绑定实际 CLI 入口内容。凭据保留实际引用／输出映射，本身不能授权执行。执行要求当前 Node、已解析的绝对 `tsc` 或 `vue-tsc` 入口，以及已验证生成闭包。工具链、目标、source/output 用途、owner 编译器选项或命令覆盖变化均不能兑换旧凭据。 声明执行凭据还绑定实际构建配置与已取得资格的 build/watch 参数。在准入前追加检查选项或改选另一份配置，也不能兑换先前的候选证明。

Vue 上下文身份包含 Coverage 和加载用途。建图和产物检查各自使用对应的加载许可。冷启动与暖启动测量都要记录 Vue Program 创建和声明候选重建次数。增量 Checker 成功不能证明刚执行了声明检查，缓存命中也不能代替当前候选验证。

## Source ownership 与入口覆盖

Manifest 将各源配置的 owner 与 solution 的 sources/checkers 分开。每次建图根据当前源配置、语义权威和事实确定执行归属与项目引用。

冻结的源输入属于本次分析 generation。治理成员和生成配置的 `files`／`include` 使用所选语义权威下的这份源输入。

准备后的图为 vue-tsc 执行的每个生成声明叶和用户输出叶保留 [Vue 执行输入收据](../../../packages/limina/src/core/build-graph/vue-execution-receipt.ts)。Checker 执行时重放实际到达的生成叶收据。Svelte 的生产者构建在启动前采集这些收据的输入路径。源语义输入和声明上下文校验各有自己的生命周期。

即使生成叶没有声明映射义务，隔离编译器也会观察已配置的插件。两项证明都需要 Program 时，同一次观察按现有加载权限触发组件的惰性回调并收集引用映射。准入检查实际观察到的模块内容，并在新进程中重放对应的 Node 模块解析请求。内容变化或解析目标改变，都会在编译器启动前使准入失效。该规则同样适用于源权威为 TypeScript、仅通过 `implicitRefs` 获得 Vue 构建归属的项目。[执行准入回归](../../../packages/limina/src/__tests__/execution-admission.spec.ts)覆盖两类生成叶，以及同时需要引用映射的项目中的惰性插件。

最终序列化校验独立从完整 ownership 与 build projections 求 Required，并检查生成 root 的实际可达覆盖、精确 Checker 身份、绑定及环。结构失败不交付可执行产物计划；deny.refs 仍对选中闭包执行准入，不删除事实。旧 manifest 仅保留受限产物清理用途。

最终绑定还会独立比对 manifest 的 Checker roots、ownership、targets 和路径映射与 source/执行投影的一致性。
