# 启动性能验收

[English](../startup-performance.md) | [简体中文](./startup-performance.md)

下列测量来自 2026-10-29/30 的实验。当前启动调查以首次成功的完整物化凭据为准。性能报告分别记录该里程碑和建图准备，具体含义见[任务计时与执行 Trace](./lifecycle.md#任务计时与执行-trace)。`graph:materialize.completedAt` 可能出现在其他任务已完成图准备之后。比较新运行时应使用冻结的工作负载和相同的计时边界，历史样本需单独保留。

本次实现改善了仓库工作负载的启动耗时，但两个目标均未达成：冷启动 67.364 秒，目标 35 秒；热启动 30.356 秒，目标 15 秒。本记录覆盖一次全量优化和两轮追加评估。完整验收尚未通过：未修改的依赖 tooling 门禁也有失败，详见下文。本地验收记录不构成对其他 workspace 的性能保证。复用与权威合同仍由 [lifecycle](./lifecycle.md) 和 [semantics](./semantics.md) 持有。

## 受管声明与输出投影

在 TypeScript 6.0.3 的双项目夹具中启用受管声明和两个输出叶子。先运行冷启动 `limina graph prepare`，再用新进程在同一工作区运行一次。依次统计源码、声明候选、输出投影和标准库选择的 Program。热启动基线为 `0 / 6 / 3 / 8`。移除双边声明校验后为 `0 / 0 / 3 / 8`。从磁盘恢复合格的输出和模块观测，并在创建 Program 前解析受支持的标准库目录后，为 `0 / 0 / 0 / 0`。磁盘命中须能对应到恢复的叶子。这次热启动中，生成配置的模块解析器调用次数也为零。

修改这些路径时，运行[缓存回归测试](../../../packages/limina/src/__tests__/full-analysis-cache.spec.ts)。分别检查 `limina checker build` 发射的内部声明，以及 `limina build <source-config>` 在各自输出目录发射的 JS 和声明。四项计数只衡量图准备。其他编译器版本、框架适配器和请求清单不完整的情况可能需要重新观测。

## 基准工作负载

运行 `pnpm run bench` 执行[内存基准](../../../packages/limina/bench/)。本地 Vitest 通过 Tinybench 计量耗时。[CodSpeed 工作流](../../../.github/workflows/codspeed.yml)用相同的固定输入模拟用户态 CPU 工作量。基准校验导入收集、缓存编解码、分片打包、模块解析复用与失效的结果，也覆盖区域查询、构建调度、文件归属、证明指纹、Native 覆盖、生成的声明引用与治理影响传播。

这些测量无法说明 CLI 的端到端耗时。设置 PR 告警阈值前，先在相同提交上重复运行，再与刻意增加工作量且保持结果一致的改动对照。

跨版本比较 CLI 时，先在两份 checkout 中分别执行 `pnpm run build`，再运行 `pnpm run bench:analysis-profile --entry dist --baseline BASE --candidate CANDIDATE --output OUTPUT --cases cold warm --pairs 10`。输出目录 OUTPUT 应位于两份 checkout 之外。两个 CLI 使用相同的夹具定义。冷样本从空的 Limina 缓存启动，热样本在预运行成功后启动新进程。比较关闭 profile 的进程从启动到退出的耗时。开启 profile 的运行记录建图准备和首次完整物化凭据的提交时间，两者均相对于 CLI 时钟。复用语义事实时，即使当前进程计算完整图，也可以是热运行。

TypeScript 驱动用 Tinybench 调度三个对照组。在 macOS 和 Linux 上，运行前把 [Hyperfine 2.0.0](https://github.com/sharkdp/hyperfine/releases/tag/v2.0.0) 放入 `PATH`。可使用对应平台的上游发行二进制，也可用 Rust 1.97 或更高版本执行 `cargo install hyperfine --version '=2.0.0' --locked`。驱动会核对精确版本。每组直接启动一次仓库固定的 Node，不经过 shell，也不做 Hyperfine 预热。所有准备进程结束后才开始测量。环境记录保存种子以及打乱顺序和 bootstrap 使用的生成器。TypeScript 和历史 Python 版本使用相同种子时会生成不同的抽样序列。

在 `environment.json` 中通过 `processSampleVersion` 和 `collector` 识别进程样本格式 2。每次运行的 `elapsedMs` 把 Hyperfine 的实际耗时换算为毫秒，`cpuMs` 把子进程用户态与内核态 CPU 秒数之和换算为毫秒，`maxRssBytes` 直接读取峰值驻留字节数。后两项遵循内核对被测 PID 及其已回收子代的记账规则。RSS 表示高水位。格式 2 在所有平台移除原有的 `startNs` 和 `endNs`。在 POSIX 上，Hyperfine 将信号 N 编码为退出码 128 + N，因此 SIGTERM 和主动以 143 退出都会得到 143。驱动拒绝任何非零 CLI 退出码。Windows 使用 Node 的单调时钟耗时和原生退出状态，两项资源指标均为 null。

Hyperfine 仅用于基准测试，来自上游 Rust 项目（MIT OR Apache-2.0，审查于 2026-11-29）。审查时 OSV 未列出该 crate 精确版本的安全公告。Linux 手动任务会核对固定版本 x86_64 发行归档的 SHA-256。npm 依赖图和发布的 CLI 均不包含 Hyperfine 二进制。Node 内建的资源 API 测量调用进程，轮询 RSS 可能漏掉短时峰值。Hyperfine 在同一次子进程退出时提供两项指标。升级时需审查[导出字段](https://github.com/sharkdp/hyperfine/blob/v2.0.0/src/benchmark/measurement.rs)与 [Unix 记账](https://github.com/sharkdp/hyperfine/blob/v2.0.0/src/timer/unix_timer.rs)，同步更新版本和归档摘要，并重新运行[进程测量测试](../../../packages/limina/bench/analysis-profile/measurement.spec.ts)。

启用 `profile` 后，手动触发的 [CLI 性能工作流](../../../.github/workflows/performance.yml)在 `cli-baseline` 作业中构建一个提交，每种场景采五组配对样本。两组关闭 profile 的进程运行同一份可执行文件，差值用于估计运行间的噪声。开启 profile 的一组用于观察凭据提交时间和采集开销。五组样本提供描述性统计，预算判定为 `inconclusive`。预算比较从十组起算。小型夹具的工作负载和计时边界有别于下文历史整仓测量。

### 常驻增量治理

用[增量成本比较](./development-workflow.md#比较增量成本)检查带追踪的历史中每次编辑的工作量、传输量和资源预算。用下文关闭追踪的常驻基准测量用户实际等待的时间。CLI 耗时下降时，后台 CPU 开销或保存到首个任务结果的等待时间仍可能增加。

准备已安装相同依赖的两份独立工作区 A 和 B，初始都不含生成产物。构建 Limina 后执行 `pnpm run bench:daemon --standalone A --resident B --pairs 30 check`。[计时脚本](../../../packages/limina/bench/daemon.ts)排除首次配对，交替执行两组命令，报告完整 CLI 进程耗时的 P50 和 P95。两组须保持相同的 Checker 增量状态。编辑后立即发起请求与等待空闲计算完成后再请求，要分别计时。

对照两版常驻服务时，执行 `pnpm run bench:daemon --baseline 'A/{pair}' --baseline-cli old/dist/bin/limina.js --resident 'B/{pair}' --pairs 10 --replay edits.json graph check`。配对从 0 开始，每对使用两个独立、已安装依赖、无生成产物且未启动服务的临时工作区。[回放脚本](../../../packages/limina/bench/daemon-replay.ts)会直接编辑文件，交替安排先运行的版本。JSON 数组中的步骤示例为 `[{"name":"leaf","wait":"settled","edits":[{"path":"src/index.ts","contents":"export const n = 2;"}]}]`。`null` 表示删除文件，`afterMs` 表示写入前的等待时间。`immediate` 在写入后立刻计时前台命令，`settled` 先等到观察到完成。输入不一致、发生本地回退或进程身份改变时，舍弃本轮。两边都能观察到的轮询时间上界与新版提供的保存至提交时间分列。堆和 RSS 最大值来自状态查询采样，可能漏掉瞬时峰值。每步的批次计数用于核对实际工作量，与计时分布分开报告。

评估 Daemon 重构时，另做两版常驻服务的配对测试。固定项目版本，分别在等价的全新安装上运行。先核对命令结果、所选项目图和常驻进程身份，再比较耗时。分开记录冷启动、产物落盘后的首次重跑、稳定热运行、单个叶项目编辑和共享策略变更。三客户端突发、违规和中止命令各自单独统计。准入排队时间与进程总耗时分列。

单独核对[目录订阅](../../../packages/limina/src/daemon/directory-watches.ts)开销。固定激活包和有效输入，分别在根包启用、排除时扩大无关目录，统计实际注册的目录、精确输入的父目录、释放耗时、进入 JavaScript 的事件、日志、预热和真正重算的项目。分开记录初次绑定、同配置强制重查和进程退出。增加域内空目录可以增加句柄数。分别测量每次前台绑定和已触发的后台批次开始时展开 workspace 通配符的成本。同一次成员选择通过预检后，各规则重复读取时仍应避免逐个复核目录或重新展开通配符。另记创建新成功回执、执行 Checker 或发布缓存所需的校验。用[可控通知](../../../packages/limina/integration/helpers/controlled-daemon.mjs)延迟交付，对照检查前后的退出码和问题记录。触发 `--force` 后的结果应与独立冷分析一致。

另行开启性能报告解释各阶段耗时。按治理点和项目统计[治理请求](../../../packages/limina/src/daemon/compute-client.ts)与跳过次数。用 `governance.source.facts` 区分新采集、采用后台事实和签名匹配。重新采集的签名仍可能与上次相同。对照 `daemon.prepare.reused`、项目准备次数、Checker 实际执行和构建输入校验耗时。每个治理点命中只省去它自己的工作。[IPC 指标](../../../packages/limina/src/daemon/compute-client.ts)在 `daemon.ipc.<message>` 下记录字节数、帧数和客户端编解码与往返耗时。另记在途请求峰值和取数批次。往返耗时包含服务端工作，多条请求可能重叠。后台 CPU、抢占和 RSS 分别记录。仅凭预计算完成次数无法判断下一条命令节省了多少工作。

### Vue 增量引用图

执行 `pnpm run build` 后，用工作区固定的 Node 版本运行 `pnpm run bench:vue-incremental`。[TypeScript 基准脚本](../../../packages/limina/bench/vue-incremental/run.ts) 在每个子进程中启动构建后的 CLI。基准生成含 3 个项目、223 个 TypeScript 文件和 16 个 Vue 组件的 pnpm 工作区，离线链接仓库已安装的编译工具。每组先用一次冷启动检查生成缓存，再为四个独立的 CLI 进程分别在原路径恢复这份缓存和 Checker 输出。无改动热启动保留原始源码，分别执行默认的 `limina check` 和开启 profile 的同一命令。两次热启动相邻，各组交替先后顺序。同边编辑在 `packages/app/src/index.ts` 追加从 `@bench/shared` 的 re-export，保留已有的 app → shared 引用。新增跨项目引用则在同一个文件追加从 `@bench/core` 的 re-export，新增 app → core。连续六组覆盖三个开启 profile 的场景的全部六种相对顺序。Tinybench 的每个任务只执行一次 CLI，跳过预热，并将耗时记为 `elapsedMs`。准备缓存和校验产物都在计时区间外的任务钩子中完成。

主指标 `firstReceiptUs` 从开启 profile 的 CLI 命令开始计时，直到首次提交完整图凭据。`appDependencyUs` 记录此区间内 app 收集依赖事实的耗时。每份样本核对三个项目生成的引用列表和 app 声明中的 re-export。开启 profile 的样本还校验上游项目复用。`warm-unprofiled` 校验本次默认检查发布了新的成功报告，本地摘要记录它的 `elapsedMs`。摘要记录各场景的分布，并逐组计算同边编辑减热启动、新增引用减热启动、新增引用减同边编辑的差值。默认运行五组并写入临时目录。使用 `--pairs 6` 可覆盖完整的顺序周期，使用 `--output` 可指定结果目录。可选的 `cli-baseline` 作业归档样本、日志、摘要与原始 profile。

细分 `appDependencyUs` 时，在首份完整图凭据之前，选取 app 的 `locked-project-dependencies` 区间内的工作记录。对每个 Vue 上下文的每一轮 Program 构建，`vue-bounded-host-prepare` 记录有界宿主登记初始输入并展开支撑文件的耗时，随后 `vue-program-create` 记录语言服务创建 Program 的耗时。两个区间各计一次。复用已恢复的上下文时可以跳过这两步。

在 `vue-bounded-host-prepare` 内，`vue-bounded-host-seed-checker-inputs` 统计 Checker 宿主枚举的文件名数，`vue-bounded-host-prepare-inputs` 统计本次支撑文件队列实际处理的不同文件名数。Program 创建后，`vue-bounded-host-rebuild-prepare-inputs` 单独测量 `needsRebuild()` 里的同一段支撑文件准备；即使处理了零个文件，仍记录耗时。每个计时区间带有构建轮次，对应的 `.files` 计数器按上下文累加各轮文件数。

两个支撑文件准备阶段都按 Vue 上下文累计文件队列的耗时，单位为微秒。`.read-text` 计量获取源文本的时间，包括虚拟文件和宿主快照；`.source-format` 计量 TypeScript 判定隐式 Node 模块格式的时间；`.create-source-file` 单独计量 `ts.createSourceFile` 调用；`.resolve-references` 计量收集、解析并接纳文件引用和模块目标的时间，含解析期间产生的读取。获取不到文本时，该文件只计读取耗时。将这四项之和与同一上下文、相同构建轮次的外层准备耗时对照，余量包括类型环境初始化和文件队列管理。

展开模块依赖时，普通导入和 CommonJS 调用共用一次 AST 遍历和一份行号索引。JavaScript 输入保留注释扫描以识别 JSDoc 导入请求。路径、类型和标准库指令取自编译器已解析的 `SourceFile`。需要完整词法清单的调用方仍会收到注释记录，包括 TypeScript 文档中的导入。

分析本次计算的图时，从首份完整凭据所属图的 `producer` 找到 `graph.prepare.core`，从其最后一个 `vue-declaration-candidate-process` 结束计到该 Core 区间结束。`graph.validate.declaration-contexts` 只计落在窗口内的余段。`graph.finish.analysis-outcome` 包含 `graph.assess.compilation-prerequisites`，统计其余分析收尾工作时要扣除这个子区间。`graph.finalize.artifacts`、`graph.validate.reference-bindings`、`graph.capture.live-contexts` 分别记录产物规划、生成引用绑定校验和缓存上下文捕获。预检和凭据提交发生在 Core 区间之后。没有 Vue 声明候选的图没有对应测量区间。

[Vue 集成测试](../../../packages/limina/integration/tests/vue-incremental.spec.ts)与 `pnpm run bench:vue-incremental --local-walltime` 共用[六个关闭 profile 的场景](../../../packages/limina/bench/vue-incremental/unprofiled.ts)。两者都运行冷、热 `graph prepare`，冷、热 `check`，以及上述两种编辑后的检查。两者都核对生成的引用、app 声明和通过的任务。热检查必须保留冷检查的缓存修订号。两种编辑分别从冷检查的缓存副本开始，均须产生新的修订号。

### CLI 配对测量

[手动配对工作流](./infrastructure.md#手动比较-cli-耗时)在同一台机器上计时关闭 profile 的 dist CLI 子进程。夹具准备、驱动初始化和产物检查均在计时区间之外。每个套件跑三对，第一对先 BASE 后 HEAD，第二对反转顺序，第三对恢复。[配对统计](../../../packages/limina/bench/paired-walltime.ts)只接受 `local-walltime` 样本。正的百分比表示 HEAD 变慢。逐对计算 HEAD 耗时除以 BASE 耗时，再取比值中位数。两列绝对耗时中位数各自独立计算。变化方向不一致时应复测。两份 CLI 产物、包清单和锁文件摘要相同时，结果可用来观察噪声。

在两份 checkout 中分别执行 `pnpm run build`。在 HEAD 运行 `pnpm run bench:paired --suite vue --baseline BASE --output OUTPUT`。输出目录须位于检出目录外，且尚不存在。Vue 使用 HEAD 的工具生成夹具。外部项目先用 `pnpm run ecosystem-ci --project xyflow --prepare FIXTURE` 准备独立的 checkout，再运行 `pnpm run bench:paired --suite xyflow --baseline BASE --fixture FIXTURE --output OUTPUT`。[配对驱动](../../../packages/limina/bench/run-paired.ts)为每次调用把夹具复制到同一路径，分别隔离可变的缓存和构建产物。

在本地单独运行 `pnpm run bench:xyflow --fixture FIXTURE` 会直接调用构建后的 CLI。[外部项目驱动](../../../packages/limina/bench/fixture-runner.ts)也支持 pnpm、Astro 和 TypeScript。默认同级目录的提交必须匹配登记的版本。显式指定 `--fixture` 或项目对应的夹具环境变量可测量其他版本，样本记录实际检出的提交。

## 复现边界

测量环境为 2026-10-29/30 的 Apple M1（8 核、16 GiB）、macOS 27.0.1 / 26A434 arm64、Node 26.13.0、pnpm 12.10.1、TypeScript 6.0.3、Vue 3.5.43、vue-tsc 3.2.4、tsx 4.23.15。基线为干净 `main` 的 `830337dfca121ea56155b608e6d9af2f4be09b78`；优化实现为包含本记录的改动。仓库 launcher 选择源码 CLI 入口。基线引用指向脱敏后的历史；这些测量早于历史重写，本次未重新运行。

每轮在独立、不计入统计的完整预热后，执行 5 组完整根命令 `pnpm check --force`，随后新进程 `pnpm check`。Force 绕过整个 Limina 分析模型；OS 文件页、tsx 和独立 Checker 缓存保留。治理范围、必要校验和命令均未删减。每个正式样本的开始/结束源码摘要必须一致；所有尝试和慢样本均保留。根默认工作流保留原有禁用的 `checker:typecheck` task；另行要求的 `pnpm run typecheck` 已实际执行并通过。

主指标固定为外部 pnpm 启动到 `graph:materialize.completedAt`，包括 task timer 之前的缓存读取和资格校验。端到端使用单调时钟，另列 graph task 自身时间。Darwin `wait4.ru_maxrss` 是 job/process 高水位观测，不是同时相加的整个进程树 RSS。CPU profile 与启用 metrics 的诊断和正式计时分开。

主机接通电源，未报告温控警告，但并非专用空闲机器。已有 Node 网关占用约一个 CPU 核，浏览器/编译器活动也有波动。因此不能仅凭跨批次中位数确定小幅收益或回退的因果关系。未终止后台服务，也未剔除样本。

## 完整测量

改善百分比为正表示比基线更快；RSS 为绝对值。每行均包含 5 次运行。

| 轮次     | 模式 | Reference Graph 秒：中位数（最小–最大） | 相对基线改善 | 端到端秒：中位数（最小–最大） | RSS MiB：中位数（最小–最大） |
| -------- | ---- | --------------------------------------: | -----------: | ----------------------------: | ---------------------------: |
| baseline | cold |               126.298 (123.532–130.231) |        0.00% |     209.085 (204.469–212.565) | 4569.406 (4326.969–4601.984) |
| baseline | hot  |                  38.330 (38.111–40.655) |        0.00% |     108.868 (108.563–112.535) | 2760.578 (2729.469–2789.156) |
| round1   | cold |                  80.914 (78.724–81.722) |       35.93% |     162.560 (159.898–165.431) | 4675.375 (4174.859–4800.234) |
| round1   | hot  |                  30.389 (30.100–30.498) |       20.72% |     106.312 (104.173–111.588) | 2937.719 (2775.375–3127.656) |
| round2   | cold |                  73.398 (69.486–74.387) |       41.89% |     166.328 (154.281–172.318) | 3962.625 (3862.516–4101.719) |
| round2   | hot  |                  32.027 (30.991–37.079) |       16.44% |     117.207 (110.907–125.456) | 2689.344 (2492.234–3159.812) |
| round3   | cold |                  67.364 (64.642–67.426) |       46.66% |     149.591 (143.455–152.677) | 4159.000 (4107.688–4208.688) |
| round3   | hot  |                  30.356 (30.240–31.564) |       20.80% |     103.642 (101.359–110.720) | 2933.250 (2854.516–2977.984) |

最终距离目标还差冷启动 32.364 秒、热启动 15.356 秒。最终端到端改善为冷启动 28.45%、热启动 4.80%；负值表示回退。

每组 cold/hot 的源码摘要一致。两轮保留优化批次还逐组保留了相同的缓存索引摘要。基线未逐样本采集索引摘要，其热恢复由独立诊断证明，不能补造当时没有采集的摘要证据。

以下为阶段中位秒数。重叠 task 时间不能相加；snapshot 发布也计入端到端。

| 轮次 / 模式     | graph task | 启动及读取 | checker:build | graph:check | proof:check | source:check |
| --------------- | ---------: | ---------: | ------------: | ----------: | ----------: | -----------: |
| baseline / cold |    124.690 |      1.637 |        46.853 |      17.784 |      18.318 |        5.204 |
| baseline / hot  |     26.242 |     12.114 |        63.286 |       7.100 |       7.639 |        5.223 |
| round1 / cold   |     79.304 |      1.640 |        46.987 |      18.024 |      18.560 |        5.094 |
| round1 / hot    |     19.397 |     10.983 |        68.938 |       7.009 |       7.516 |        5.274 |
| round2 / cold   |     71.460 |      1.797 |        50.451 |      18.422 |      19.061 |        5.431 |
| round2 / hot    |     20.260 |     11.591 |        74.565 |       7.132 |       7.687 |        5.696 |
| round3 / cold   |     65.613 |      1.631 |        46.311 |      17.361 |      17.880 |        5.254 |
| round3 / hot    |     19.272 |     11.172 |        66.051 |       7.091 |       7.628 |        5.218 |

以下为相邻批次的实际变化；正数表示降低，负数表示回退。最后一批没有保留的生产代码变化，不能据此声称新增优化收益。

| 相邻批次 / 模式          | Graph 改善 | Graph task 改善 | 端到端改善 | checker:build 改善 | RSS 减少 |
| ------------------------ | ---------: | --------------: | ---------: | -----------------: | -------: |
| baseline → round1 / cold |     35.93% |          36.40% |     22.25% |             -0.29% |   -2.32% |
| baseline → round1 / hot  |     20.72% |          26.08% |      2.35% |             -8.93% |   -6.42% |
| round1 → round2 / cold   |      9.29% |           9.89% |     -2.32% |             -7.37% |   15.24% |
| round1 → round2 / hot    |     -5.39% |          -4.45% |    -10.25% |             -8.16% |    8.45% |
| round2 → round3 / cold   |      8.22% |           8.18% |     10.06% |              8.21% |   -4.96% |
| round2 → round3 / hot    |      5.22% |           4.88% |     11.57% |             11.42% |   -9.07% |

| 轮次 / 模式     | 全部 5 个 Reference Graph 样本（秒）                       |
| --------------- | ---------------------------------------------------------- |
| baseline / cold | 130.231375, 128.422763, 123.686062, 126.298209, 123.532333 |
| baseline / hot  | 40.654808, 38.329869, 38.554378, 38.274458, 38.110635      |
| round1 / cold   | 81.570055, 81.722082, 78.723939, 78.993925, 80.914337      |
| round1 / hot    | 30.405051, 30.219987, 30.388697, 30.497854, 30.099613      |
| round2 / cold   | 73.610980, 74.387209, 69.624253, 73.397534, 69.486274      |
| round2 / hot    | 35.238667, 30.990875, 37.078965, 32.026905, 31.721329      |
| round3 / cold   | 67.417959, 67.425787, 67.134299, 64.642020, 67.363662      |
| round3 / hot    | 30.279691, 30.240219, 30.355671, 31.563910, 30.508130      |

## 保留与放弃的改动

- 全量优化：单次同步通知共享 hash/binding 派生；有界分析复用首次物理绑定；只为私有发布的 Coverage 建成员索引；只对私有不可变证明复用 canonical 字段顺序；用首条记录 Map 替代反复查找 resolution。冷 Graph 从 126.298 降到 80.914 秒，热从 38.330 降到 30.389 秒。基线冷 CPU profile 中，输入 observation 约 38.77 秒、path binding 约 32.91 秒、Coverage self 约 5.4 秒；inclusive 时间存在重叠。首轮冷/热 RSS 增加 2.32%/6.42%，表中保留该代价。定向语义批次通过 5 个文件的 233 项测试。
- 追加第一轮：批量精确匹配 import literal；在单个 cache generation 内按当前文本/路径/编译器复用中立语法事实；两个同步引用投影共享合格 Vue dependency collection。实际 Program 仍拥有请求和证明。语法微基准约从 170 ms 降到 6.7 ms；冷诊断记录 2,890 次构建、3,578 次语法命中。冷 Graph 降至 73.398 秒，但热 Graph 升至 32.027 秒、热端到端升至 117.207 秒。本轮有明确冷路径收益，不能据此声称热路径改善。修复下述回调遗漏后，141 项受影响测试及定向 Vue replay 情形通过。
- 追加第二轮：试验用一次递归 ancestor Set 替代每个 DTO 节点创建 Set。在包含 9,288 个请求的真实快照上，交替执行、每次预先 GC 的 6 个样本，中位数为修改前 473.638 ms、修改后 469.288 ms，仅改善 0.92%，区间重叠。收益不足以可靠辨认，因此撤回该候选。最终 5 组冷/热测量使用保留的第二轮生产实现，两个批次之间的变化不能算作新增优化收益。保留 sibling alias 所有权回归，保护不可变证明边界。没有删除 Program、Checker、证明、校验或调度任务。
- 放弃：将编码中的 receipt 中间结果标记为已发布 Native 数据会破坏直接解码；修正后不带该标记的方案通过 124 组字节/值对比，却更慢，未保留。实际热 CPU 中 snapshot 语法指纹验证仅 0.092 秒，因此不增加该 memo。没有增加 worker 或并发机制：profile 指向 CPU、观察和表示转换，未证明调度等待是主瓶颈。

生产链继续为 [CLI 配置与 preflight](../../../packages/limina/src/cli/check-run.ts)、[缓存资格校验](../../../packages/limina/src/preflight/analysis-cache.ts)、[恢复或冷准备](../../../packages/limina/src/core/build-graph/prepare.ts)、Checker selection 与实际 bounded Program、reference inference/validation、[物化](../../../packages/limina/src/preflight/materialization.ts)、执行准入及 Checker task，最后[发布](../../../packages/limina/src/execution/executor.ts)。有效热诊断记录 `graphHits=1`、零 semantic Program、零 fallback；declaration candidate 仍需真实验证。冷诊断保留 15 个语义 context、31 个 bounded Program 和 11 个 Vue Program。恢复时零 semantic Program 不等于整个命令零 Program。

## 正确性验收

独立复现 workspace 包含 Native TypeScript 与 Vue、三个项目和真实跨项目 Vue 依赖，pnpm/编译器/框架版本与仓库一致。脚本在单独保留的证据目录中，下文以 `$EVIDENCE_ROOT` 代称；命令从 Limina 仓库运行。断言对比有意义的图数据，而非只检查文件存在。整个仓库的冷/热诊断在基线及两轮保留优化中也均通过 9 类图数据比较；优化后的工作负载包含 952 个依赖 occurrence、4 条不同项目/Checker 边及 20 个 owned artifact。仅忽略编辑导致的源码行号偏移后，基线 950 个依赖 occurrence 全部保留，新增两项来自回归测试导入。13 个 source unit 均保留原有 owned/声明成员、声明引用和 authority；唯一新增源码成员是 Coverage helper。

1. 差分对抗：`node --import tsx "$EVIDENCE_ROOT/coverage-experiment.mjs" semantic "$EVIDENCE_ROOT/evidence/final4-coverage.json"`、`node --import tsx "$EVIDENCE_ROOT/syntax-experiment.mjs" "$EVIDENCE_ROOT/evidence/final4-syntax.json"` 与 `node --import tsx "$EVIDENCE_ROOT/freeze-final.mjs" "$EVIDENCE_ROOT/evidence/final4-freeze.json"`。以旧实现为 Oracle，挑战不完整全集、过期/冲突身份、别名、可变/调用者冻结输入、import/JSDoc 范围、模块扩展名和 DTO 语法。此轮独立于缓存存储检验表示优化。
2. 增量对抗：`node --import tsx "$EVIDENCE_ROOT/fixture-scenarios.mjs" incremental final4`。每种源码正文/新增/删除、依赖重命名、tsconfig、package 模块格式、lockfile 和配置模块修改均先有冷/热阳性控制，再执行变化后的热尝试、强制完整重算和下一次热恢复。manifest、依赖 occurrence、Checker entry、映射、生成文件、ownership、源码/声明成员和语义 authority 必须一致。
3. 恢复/并发对抗：`node --import tsx "$EVIDENCE_ROOT/fixture-scenarios.mjs" recovery final4`。不兼容 schema、损坏 block、伪造 Coverage 必须拒绝恢复且与完整分析一致。非法声明引用必须冷/热拒绝且不替换原索引。两个独立并发进程必须产生相同语义，最多写入一个新修订，除格式已验证的随机修订号外，索引所有字段均须保持一致；后续进程必须正常恢复。

差分复现通过 28,000 项 Coverage 断言、181 个语法样例和 38 项 DTO 断言。8 种增量变化均通过：正文修改创建 3 个语义 context，完整分析为 5 个；lockfile 修改为 1 对 5，其余情形保持保守的 5 个重建。5 种恢复/并发情形均通过。

保留了复现早期的失败记录：直接比较起初包含每次编译器收集生成的 UUID 及其派生 request/obligation 摘要；修正后的比较器先验证关联，再仅规范化这些不透明身份。负控制仍能检测删除边、Coverage 成员及 owned source。另一次断言误要求索引修订号字节不变，但直接 preflight 复现允许重新发布；修正为最多一个写入者、内容不变和合法修订转换。这两项修正没有修改生产代码或放宽语义断言。实施期间 execution-admission 测试还发现过真实的回调迁移遗漏：Native semantic 子类仍向新语法 reader 转发 boolean。两个工厂入口及子类已修复，受影响的 141 项测试通过，并重新执行完整最终门禁。

持久回归归属：[Native evidence](../../../packages/limina/src/__tests__/native-evidence-contract.spec.ts)、[增量 context](../../../packages/limina/src/__tests__/native-context-incremental.spec.ts)、[input replay](../../../packages/limina/src/__tests__/execution-input-replay.spec.ts)、[Vue 恢复](../../../packages/limina/src/__tests__/vue-analysis-cache.spec.ts)、[完整缓存](../../../packages/limina/src/__tests__/full-analysis-cache.spec.ts)、[配置模块](../../../packages/limina/src/__tests__/config-module-cache.spec.ts)、[缓存 lifecycle](../../../packages/limina/src/__tests__/analysis-cache-lifecycle.spec.ts)、[执行准入](../../../packages/limina/src/__tests__/execution-admission.spec.ts)、[发布失败](../../../packages/limina/src/__tests__/output-publication-failures.spec.ts)。既有测试还覆盖 tool/adapter 身份、环境变化、等内容改指、失败传播和发布边界。修改断言保留原有语义要求。

下表 `$REPO` 表示 Limina checkout 根目录，记录最终生产代码验收批次；加入本双语报告后，另行检查格式、双语链接、隐私与仓库门禁。

| 实际命令                                                                                                                                                                                                                                                                                          | 结果   |      耗时 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | --------: |
| `pnpm run build`                                                                                                                                                                                                                                                                                  | passed |    3.76 s |
| `pnpm run test:unit`                                                                                                                                                                                                                                                                              | passed | 1492.32 s |
| `pnpm run test:tooling`                                                                                                                                                                                                                                                                           | failed |   10.61 s |
| `pnpm run test:integration`                                                                                                                                                                                                                                                                       | passed |  190.28 s |
| `pnpm run test:smoke`                                                                                                                                                                                                                                                                             | passed |  167.65 s |
| `pnpm run docs:build`                                                                                                                                                                                                                                                                             | passed |    4.99 s |
| `pnpm run typecheck`                                                                                                                                                                                                                                                                              | passed |  160.48 s |
| `pnpm run lint:check`                                                                                                                                                                                                                                                                             | passed |   94.95 s |
| `pnpm run check`                                                                                                                                                                                                                                                                                  | passed |  142.14 s |
| `pnpm run lint:packages`                                                                                                                                                                                                                                                                          | passed |   11.49 s |
| `pnpm run gates:check`                                                                                                                                                                                                                                                                            | passed |    0.19 s |
| `pnpm run docs:privacy --context-records .agents/docs`                                                                                                                                                                                                                                            | passed |    0.21 s |
| `git diff --check`                                                                                                                                                                                                                                                                                | passed |    0.04 s |
| `node --import tsx --test $REPO/packages/gates/src/commit/staged.spec.ts`                                                                                                                                                                                                                         | passed |    4.08 s |
| `node --import tsx --test $REPO/scripts/release/check-tag-cli.spec.ts $REPO/scripts/release/cli.spec.ts $REPO/scripts/release/publication.spec.ts $REPO/scripts/release/shared.spec.ts $REPO/scripts/release/workflow.spec.ts $REPO/scripts/docs/privacy.spec.ts $REPO/scripts/git/hooks.spec.ts` | passed |   78.15 s |

完整产品单元测试通过 3,347 项，macOS 按既有平台条件跳过 1 项 Windows junction 测试。集成测试通过 316 项，打包消费者 smoke 通过 21 项。Gates Vitest 部分为 35 项通过、1 项失败。Tooling 状态为**失败**，不算验收通过：未修改的锁定 Vercel 65.4.0 产物内置 Zod 4.1.11，既有门禁要求至少 4.6.7。独立 Array、Set、Map 探针拒绝超限值时仍访问三个元素。依赖声明、lockfile 和该门禁不在性能 diff 中。随后单独运行被短路的 commit（2 项通过）和 release/docs/git（51 项通过）测试；这些通过不能把完整 tooling 结果变绿。安装中的失败 chunk 与 registry tarball 字节一致，tarball integrity 也与 lockfile 相符，因此重装该锁定版本不是已证明有效的修复。没有修改断言、依赖或已安装产物来掩盖失败。

未执行：原生 Windows/Linux 文件系统与子进程、其他 Node 版本、完整外部 TypeScript/Vue 版本矩阵（packed smoke 消费者实际覆盖了 TypeScript 5.8.2）、远程 CI、发布和部署。可移植路径词法测试与本地已安装 adapter 测试不能证明这些环境。实验不证明单次命令对外部编辑的原子观察；继续适用有界读取及独立校验边界合同。

## 代价与剩余瓶颈

| 轮次     |     活跃引用字节（中位数） | 批次结束保留字节 |
| -------- | -------------------------: | ---------------: |
| baseline | 29,028,902（仅批次末观测） |      185,676,178 |
| round1   |                 29,026,874 |      372,096,401 |
| round2   |                 29,033,510 |      558,551,960 |
| round3   |                 29,035,306 |      841,025,248 |

最终峰值 RSS 中位数：冷态从 4,569.406 降到 4,159.000 MiB（减少 8.98%），热态从 2,760.578 升到 2,933.250 MiB（增加 6.25%）。热态 `checker:build` 为 66.051 秒，仍比基线慢 4.37%。即使热端到端改善 4.80%，这些代价仍然存在；现有证据不能证明它们对所有工作负载都可接受。

活跃存储仍约 29 MB。保留总量包括反复冷发布后不可达的 block；既有发布协议没有垃圾回收。它们不代表活跃模型大小回退，但磁盘增长真实存在，没有清理掉后再美化报告。缓存格式/schema 和依赖均未修改。

剩余瓶颈排序区分冷图准备、下游发布与热恢复。冷准备以 coloring/有界 context 收集为主；热恢复以资格校验、绑定和重建为主，其次为重复证明表示转换。没有证据将调度等待列为主要原因。

第二轮后有效热诊断记录 setup/read/qualification 9.031 秒、graph task 20.590 秒。inclusive CPU 包括缓存图绑定 5.577 秒、Vue 引用重建 5.132 秒、证明指纹 3.605 秒、DTO 冻结 2.939 秒。冷 coloring 仍约 59.20 秒；31 个 bounded Program 约 15.00 秒，11 个 Vue Program 约 4.09 秒。该冷诊断中发布约 28.93 秒。这些是诊断观测，不是正式端到端样本，也不能相加。完整热检查的 `checker:build` 从基线 63.286 秒升到第二轮 74.565 秒，最终阶段对比保留于上表。当前证据不能分离主机竞争与实现对该回退的影响。

测量范围止于本记录所述的保留实现。后续修改需要新的实测瓶颈假设；未达目标或更快的微基准都不能成为削弱恢复、准入和发布检查的理由。

## Native 与框架项目的默认检查

在 `8b3d2bec`，仓库的默认检查会执行 Svelte 生产者构建、消费者图物化、两种框架的类型检查以及 Knip。运行仓库的完整检查前需要同步 Astro。强制分析仍可能使用磁盘上已有的编译产物。测量干净构建时使用空的输出目录。比较两次运行时，核对实际生成的配置、声明绑定、产物，以及本次五项任务的结果。[仓库命令](../../../package.json) · [混合框架集成测试](../../../packages/limina/integration/tests/mixed-svelte-producers.spec.ts)

即使工作区文件未修改，分析也可能归类为增量。根仓库的暖跑中，生产者和完整图的视图有三项模块投影身份不同，需要分别核对两侧的采纳决定。同一轮中，Source 等待独占资源 24.87 秒，自身运行 4.74 秒。等待期间其他任务仍在执行。若直接去掉写锁，其他任务枚举源文件时可能发现符合 glob 的 Knip 临时入口。[任务资源](../../../packages/limina/src/pipeline/resources.ts)

使用 macOS arm64、Node 26.14.0、TypeScript 6.0.3 和 pnpm 12.10.1。每次启动独立进程，根仓库源码、分发包路径和工具链固定。下表为三组未开启 profile 的配对样本（依次为 AB、BA、AB）的中位数与范围。强制运行保留原有的编译器产物。

| 根仓库条件   |                原版秒数 |              优化后秒数 |           原版峰值 RSS MiB |         优化后峰值 RSS MiB |
| ------------ | ----------------------: | ----------------------: | -------------------------: | -------------------------: |
| 强制分析     | 259.59 [256.87, 306.54] | 257.21 [251.13, 260.20] | 3317.77 [3187.41, 3654.59] | 3190.39 [3159.16, 3483.12] |
| 工作区未编辑 | 232.34 [231.52, 232.69] | 206.66 [199.08, 206.91] | 2643.83 [2482.38, 2766.16] | 2559.69 [2450.16, 2665.59] |

三对未修改暖跑均缩短，分别节省 25.69、33.61 和 24.62 秒。强制分析有两对变快，一对慢 0.34 秒。强制分析的范围重叠，当前样本不足以据此设定冷启动性能预算。

在已准入快照中保留每条访问过的源码配置记录，暖跑事实页解码从 304 次降至 237 次。此项单独对照的峰值 RSS 上升 4.42%。17 条配置的独立实验中，完整 GC 后可归于快照的额外存活堆约为 0.30 MiB。直接构造解码后的普通对象后，单次诊断中相同 238 张表的解包时间从 17.86 秒降至 14.34 秒。缓存准入、自有数据属性、输入回放以及收据校验仍按原条件执行。首次磁盘读取也向同一已采用快照提供启动投影，实测暖跑事实页解码进一步从 237 次降至 205 次。

在含五个 Svelte 目标的八包 Native/Vue/Svelte 夹具中，统计了生产者向消费者交接期间的逻辑页解码次数。打包新快照时同步收集启动记录，并在已准入的磁盘快照上复用冻结的 importer 版本后，冷跑从 15 次降至 9 次，工作区未变时从 11 次降至 4 次，新增一条 Svelte 依赖边后从 26 次降至 20 次。每组前后的图边、生成配置和声明文件的字节均一致，五项任务全部通过。计数包括磁盘快照页和本次调用内的快照页。[交接](../../../packages/limina/src/preflight/analysis-cache.ts) · [快照打包](../../../packages/limina/src/core/analysis-cache/snapshot-records.ts)

同一夹具的五组无剖析暖跑中，CLI 总耗时中位数从 27.153 秒（范围 27.034 至 27.566 秒）变为 27.209 秒（26.880 至 27.591 秒），两种实现各有更快的轮次。另取一份含 1,881 条 importer 记录的已准入根项目快照，在五个新进程中分别执行完整垃圾回收，保留 importer 版本列表的额外存活 V8 堆中位数为 0.266 MiB。

本地对照覆盖根仓库和固定的 Native/Vue、Svelte 夹具。其他机器的性能预算需要分别量测。复测时保持源码树及已构建 CLI 不变，另启进程运行 `check --profile --verbose --profile-output <directory>` 获取归因。比较时间前核对物理产物字节、本次任务结果及同一缓存策略的生产者收据。
