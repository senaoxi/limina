# CLI 参考

在已经[接入 Limina](./existing-project.md)的项目里，日常先记住两个命令。第一个检查当前代码，第二个展开刚才的结果。改完代码要重新执行第一个命令。

```sh
pnpm exec limina check
pnpm exec limina check --issues --verbose
```

比如刚加的脚本没有被检查，先看 `proof:check`。脚本已经被选中却报了类型错误，再看 `checker:build`。如果失败的是 `limina proof check` 这样的**独立命令**，请复制终端给出的 `Query:` 或 `PowerShell:` 命令，才能查到那一次失败。

默认检查会按需向 `.limina` 写入生成配置、内部声明和缓存。项目的生产构建、测试和发布仍由你安排。下表省略 `pnpm exec`，尖括号里的内容要换成实际值，方括号表示可以省略。

## 按用途查命令

| 目标                                 | 推荐命令                         | 判断依据                                               |
| ------------------------------------ | -------------------------------- | ------------------------------------------------------ |
| 检查改动                             | `limina check`                   | 查找遗漏文件、违规导入、项目引用和类型错误             |
| 只读上次检查的问题                   | `limina check --issues`          | 加 `--task proof:check` 可筛选覆盖问题                 |
| 运行自定义步骤                       | `limina check <name>`            | 名字来自 `pipelines`，按配置顺序执行                   |
| 新文件是否纳入检查                   | `limina proof check`             | 对照源码范围与检查器实际覆盖的文件                     |
| 这个包能否导入某个依赖               | `limina source check`            | 看包清单、路径边界及可选的 Knip 分析                   |
| 项目间的依赖方向是否合规             | `limina graph check`             | 查工作区导入、项目引用、包依赖和图规则                 |
| 把包依赖交给外部工具                 | `limina graph export`            | 输出 JSON，可以区分源码和产物依赖                      |
| 单独刷新检查器配置                   | `limina graph prepare`           | 写入 `.limina`，通常由检查命令自动完成                 |
| 连续执行声明构建与框架类型检查       | `limina checker check`           | 先运行 `checker:build`，通过后运行 `checker:typecheck` |
| 检查类型并生成内部声明               | `limina checker build [config]`  | 可指定受管的源码配置或聚合配置                         |
| 检查 Astro 或 Svelte                 | `limina checker typecheck`       | 没有适用项目时显示 `disabled`                          |
| 给使用者生成文件                     | `limina build [target]`          | 构建已配置 `liminaOptions.outputs` 的项目              |
| 查看构建后的包能否正确提供类型和入口 | `limina package check`           | 先构建 `package.entries` 指定的输出                    |
| 发布前检查打包内容                   | `limina release check`           | 检查必需文件、依赖范围及适用的线上基线                 |
| 生成基础配置                         | `limina init`                    | 会修改项目文件并清理 `.limina`，先保存记录             |
| 预览已有 `tsconfig` 需要的调整       | `limina-migrate --dry-run --yes` | 需要单独安装迁移工具，预览会执行配置模块               |

## 命令入口与全局选项

基础格式：

```sh
limina [--config <path>] [--config-loader <loader>] [--mode <mode>] <command>
```

同一个命令里可以有两个配置路径。比如 `pnpm exec limina --config ./limina.config.mjs checker build ./tsconfig.json`，前一个路径指定整次运行用的 **Limina 配置**，最后一个位置参数选择要检查的 **TypeScript 项目**。`init` 直接面向选定项目，不需要已有的 Limina 配置。

| 选项                       | 类型             | 默认行为                                 | 相关配置                    | 示例                                        | 边界                                                                     |
| -------------------------- | ---------------- | ---------------------------------------- | --------------------------- | ------------------------------------------- | ------------------------------------------------------------------------ |
| `--config <path>`          | 路径             | 从当前工作目录及祖先目录发现默认配置文件 | Limina 配置模块             | `limina --config ./limina.config.mts check` | 最近的 `package.json` 固定治理根；显式查询的定位锚点可以指向不存在的配置 |
| `--config-loader <loader>` | `native` / `tsx` | `native`                                 | 配置模块加载器              | `limina --config-loader tsx check`          | `tsx` 需要接入工作区安装 `tsx`                                           |
| `--mode <mode>`            | 字符串           | `process.env.NODE_ENV`，否则为 `default` | 函数式配置接收的 `env.mode` | `limina --mode ci check`                    | 只把模式传给配置函数；具体差异由配置文件实现                             |

配置文件可以导出对象、`Promise`，或接收 `{ command, mode }` 的函数。`command` 表示当前命令族，例如 `check`、`graph`、`source`、`package` 或 `release`；它也保留开放字符串类型，以覆盖 `build`、`migration` 等当前命令值。

## 复用工作区 Daemon

第一条符合条件的本地命令会自动启动工作区 Daemon，非交互终端也适用。Daemon 跟踪文件变更，提供只读事实，并判断能否复用内存中已有的成功记录。前台命令求值配置，校验磁盘缓存中的结果，执行规则和 Checker，显示进度并发布文件、缓存和问题记录。

```sh
pnpm exec limina check
pnpm exec limina graph check
pnpm exec limina daemon status
pnpm exec limina daemon status --json
pnpm exec limina daemon restart
pnpm exec limina daemon stop
```

当 `LIMINA_DAEMON` 未设置或设为 `auto` 时，如果 `CI` 或 `CODEX_CI` 为 `1` 或 `true`（不区分大小写），命令会独立执行。设置 `LIMINA_DAEMON=true` 可在 CI 中启用服务。设置 `LIMINA_DAEMON=false` 后，即使服务已运行，命令也会独立执行。使用 MCP 时，请在启动 `limina mcp` 时设置开关。启动 MCP、列出工具或调用 `limina_issues` 读取记录都不会启动 Daemon。

即使显式启用，自动启动仍要求兼容的 Node.js 运行环境。启用 Plug’n’Play、预加载模块、自定义加载器或调试参数时，服务不会自动启动。配置错误仍会报告给调用方。

符合条件的客户端首次提供可复用的配置后，Daemon 立即开始解析。此后，文件变更满 100 毫秒没有新事件，或本批首个变更已过去 500 毫秒，就合并处理，以先到者为准。500 毫秒只限制收集事件的等待时间，实际解析可能更久。普通源文件的身份和用途未变时，保存相同内容不会触发新批次。

前台分析请求会立即结束等待，已有兼容的解析任务时会直接加入。解析期间又有变更时，Daemon 在项目边界放弃整批未提交的结果，合并所有待处理变更后重新解析。前台命令会等到本次检查开始时发现的变更全部解析完成。解析失败且没有更新的事件时，命令报错退出。修复输入或重新运行命令后，会重试所有未提交的变更。

**保存后立即检查。** 保存完成后就可以运行 `limina check`、`limina graph check`、`limina source check` 或 `limina proof check`。复用分析前，Daemon 会核对已记录的输入和目录成员，补上监听器尚未送达的变更。例如，先写错导入再修复，两次保存后立即执行检查，各自都能看到刚保存的内容。检查期间继续编辑可能中断本轮检查，保存完后请重新运行。

如需重新分析并重新发现工作区包，运行 `pnpm exec limina check --force`。终端输出、退出码和 `check --issues` 记录反映同一次检查的结论。默认检查仍会运行选定的 Checker，Checker 或写入失败都会使命令失败。Checker 自己管理增量构建状态。

Daemon 监听 `regions.scope` 激活包内的源码目录，包括空目录。即使排除根包 `.`，仍会使用根目录定位 `knip.json` 和配置。本地 `extends` 文件及已记录的解析候选也能触发更新。即使成员增删没有触发空闲预热，下次检查也会识别工作区成员变化。Daemon 不监听 `node_modules`。需要让安装变化触发更新时，可在 [`cache.dependencies`](./config/config-file.md#cache-dependencies) 中声明锁文件或工作区声明文件。

设置 `LIMINA_DAEMON_PREWARM=false` 可关闭后台计时。Daemon 仍会记录变更，首次绑定有效配置和前台分析请求仍会立即触发解析。`LIMINA_DAEMON_PREWARM_DEBOUNCE_MS` 用于设置静默时间，可取包括 `0` 在内的非负有限数值，单位为毫秒。500 毫秒的上限仍然生效。Limina 配置只在客户端求值。Checker、Knip 和文件发布都由前台执行。

每次调用都按当前终端选择显示方式。在交互式终端中，`limina check`、`limina graph check`、`limina source check` 和 `limina proof check` 都会实时显示任务树。重定向标准输出、在 CI 中运行或设置 `TERM=dumb` 时，进度会以纯文本显示。两种输出方式可以共用同一个 Daemon。

在交互式终端中，可直接解析 `graph export`、`check --issues --format json`、`check --issues --format ndjson` 和 `daemon status --json` 的标准输出。这些命令会跳过清屏。图导出指定 `--output` 时只写入文件。请分开收集标准错误流中的诊断和性能报告。MCP 只在标准输出中写入协议消息。

`daemon restart` 将空闲服务的有效配置交给新进程。请先等正在运行的命令结束。配置或运行环境变化后，可执行 `limina check` 等常规命令重新加载。服务未运行时，`status`、`stop` 和 `restart` 都会保持停止状态并提示如何启动。客户端禁用自动启动时，提示会说明原因。下一条符合条件的本地命令可以自动启动新进程。

状态查询不会延长空闲时间。管理命令失败时，`--json` 将失败阶段、原因码、是否回退和操作建议写入标准错误流，并以非零状态退出。若失败阶段为 `probe-owner` 且原因为 `process-exited`，可让下一条符合条件的命令恢复服务。归属记录无法读取、损坏，或地址不可达但进程可能仍在运行时，Limina 保留原记录。请先检查报告的原因再重试。

新服务发布归属记录后，如果一直没有放行过命令，会在 20 秒后退出。若配置的空闲期限更短，则采用该期限。到期时还有连接，会等连接关闭后再判断。状态查询不会重置期限。

首次放行命令后，服务默认空闲三小时后退出。Limina 不为进程 RSS 和常驻分析缓存设置固定的字节上限。后续分析不再使用的条目会逐步释放。工作区越大，可能占用的内存越多。RSS 偏高不会中断预热、触发退出或推迟下次启动。需要提前释放进程时，可执行 `limina daemon stop`。

从命令开始执行到批准发布结果之前，如果 Daemon 观察到已启用的源码区域或已跟踪的域外输入发生相关变更，命令会提示变更路径并以非零状态退出。保存修改后，请重新运行命令。完整检查中止后，`limina check --issues --format json` 会返回 `aborted`，不会显示上一次的结果。批准发布后才观察到的变更留给下一条命令处理。

命令正常发布结果后，即使部分检查失败，后续命令也可以逐项复用已通过的 Graph、Source 和 Proof 检查。复用要求启用缓存，且该项检查的全部输入仍然匹配。例如，只有一个项目的导入违反规则时，下次运行会重新检查它的导入，其他项目可以复用已有结果。启用 Knip 后，输入可追踪且未变化的包可以复用已有成功结果。中止的命令不会新增成功记录。如果配置在排队期间发生变化，请重新运行命令以加载新配置。

对比连续命令前后的 `daemon status --json` 输出中的 `pid` 和 `requests`，可以了解请求由哪个进程处理。仅凭请求计数无法确认命令已获准或工作已复用，请一并查看命令结果和性能报告。同一工作区的服务每次只放行一条命令。`active` 覆盖前台 Checker 执行和发布阶段，`queued` 统计等待中的命令。`rss` 表示进程常驻内存字节数，`cache.bytes` 估算保留的分析数据量，`cache.evictions` 统计因后续分析不再使用而移除的条目数。

`watch.degraded` 表示 Daemon 已发现监听缺口。`watch.missingRoots` 统计等待恢复的已激活包目录数。如果 `watch.limited` 为 `true`，说明必要的监听注册失败。请恢复目录访问权限或释放系统监听资源，再运行 `pnpm exec limina check --force`。

`graph export` 可以独立执行，无需启动可复用的解析。此时，`status --json` 会在首次解析结束后才提供 `lastBatch`。

`journal.version` 随观察到的变更递增。`prewarm.completed` 统计已提交的批次，包括前台命令触发的解析。`lastBatch` 显示最近一次解析的状态、版本、文件数和耗时。已提交的批次还列出完整解析（`full`）、增量处理（`incremental`）、复用（`reused`）和移除（`removed`）的 Source Config 数量。`programs` 统计实际创建的 Program，包括额外的编译器调用。`prewarm.preemptions` 统计新变更引起的抢占次数。`governance.adopted` 统计实际采用预计算事实的项目数。

文件变动后，Daemon 先检查所属项目和直接消费者。对于 Graph 和 Source，只有订阅的依赖事实或解析目标发生变化，才会继续向后续消费者传播。事实保持稳定时，传播停止。无法可靠判断变更归属时，Limina 会检查本次订阅的完整范围。

服务支持默认的 `check`、`graph prepare`、`graph check`、`graph export`、`source check`、`proof check`、`build`，以及未启用 watch 的 `checker check` 和 `checker build`。完整检查会重新求值配置、运行选定的 Checker，执行完毕后发布本次结果。Daemon 和独立执行都可在校验输入后复用 `.limina/cache/governance-v1/` 中没有问题的治理检查。仅修改函数体时，项目引用和导入检查可能全部复用。修改导入时，会重新检查受影响项目的引用和导入事实变化的文件。即使导入文件没变，解析目标和物理资源的变更通知也能触发复查。例如，删除被导入的样式表可能使下次检查失败。缓存损坏时会重新计算。`check --issues` 直接读取已发布的记录。如果具名流水线只含字符串步骤 `['checker:build']`，且配置能安全传给 Daemon，`limina check <name>` 也可以复用项目图。是否复用取决于步骤内容，与流水线名称无关。其他具名流水线仍独立执行。

- `check --force` 跳过内存、磁盘分析和治理裁决恢复。`cache: false` 关闭跨请求分析与裁决复用。两者都保留 Checker 自己的 `.tsbuildinfo` 等记录。
- 服务只接受本机连接。切换终端或调用标识后可以继续共用服务。图导出显式传入绝对 `--config` 路径且工具解析一致时，也可在工作区内切换目录。工具解析不同或可执行框架配置依赖当前环境时，可在前台准备输入。运行时或安装变化可能要求更换进程。
- 只读准备期间服务不可用时，前台可以在本地完成准备。Svelte 两阶段构建由前台执行生产者构建并写入声明镜像。Daemon 核对构建回执和镜像后再分析消费者。交接时断线可在本地继续分析消费者，无需重复构建。输入或回执冲突时，交接失败。

用 `--profile` 查看配置求值（`daemon.config`）、服务连接（`daemon.connect`）和等待命令放行（`daemon.queue`）的耗时。可将 `daemon.memory-restore` 与磁盘读取计数 `snapshot.read-bytes.elapsed-sum` 和 `snapshot.read-block.elapsed-sum` 对比。输入校验单独记在 `preflight.input-validation`。阶段可能重叠，端到端延迟以整个客户端进程的耗时为准。

查看 IPC 耗时时，按 `invocation` 看汇总，按 `daemon-request` 看单次调用。两者相加会重复计数。往返耗时已包含服务端计算和序列化。CLI 统计请求和主回包的字节数，包括失败回包，不计辅助计时帧。主回包记录的服务端耗时见 `daemon.ipc.<kind>.reply.work`，它和稍后采集的 `server.work` 有重叠。发生本地回退时，`daemon.fallback.<stage>.<reason>` 记录阶段和原因。回退后仍然执行选定的检查。

排查启动失败时，可为检查命令加上 `--profile --verbose`，例如 `limina graph check --profile --verbose`。例如，`startup: permission-denied [listen-async]` 表示系统在发起监听后异步返回权限错误。详细报告还会区分目录准备、同步监听异常和归属发布失败。只有本次详细终端报告会显示这些细分阶段。后续 `daemon status` 只反映查询时可观察的状态。

连续执行两次 `pnpm exec limina check --profile`，中间不修改文件。`daemon.prepare.reused` 为 1 表示 Daemon 复用了准备好的项目图。完整图写入单个产物目录后，只要输入和落盘文件仍匹配，下一条命令就可以复用这张图。Svelte 两阶段构建会分别核对生产者和消费者。可通过 `daemon.consumer.prepared` 或 `daemon.consumer.fallback` 区分消费者的分析路径。

需要重新准备图时，对比排队项目数 `graph.locked-projects.pending`、实际准备的项目数 `graph.locked-projects.prepared` 和校验后从内存复用的项目数 `daemon.locked-projects.reused`。整张图直接复用时，这三项都可能为零。即使队列为空，`graph.locked-projects.elapsed` 仍可能包含输入校验和图组装耗时。读取分析缓存时，`daemon.restored-blocks` 统计从内存借用的块数，`daemon.decoded-blocks` 统计未命中后重新解码的块数。`snapshot.verify-digest` 记录摘要校验耗时。`snapshot.reused-structure` 统计复用的结构检查次数，`snapshot.session-candidate` 表示本次请求在已校验的磁盘基线上打开了内存差量。

接着修改一处导入，再执行同一条命令。对比 `daemon.ipc.request-governance-task.success` 和 `daemon.ipc.governance-task-skip.frames`，可以看到 Daemon 处理了多少个治理请求，其中多少个可以跳过。一个项目可能涉及多个治理点。例如，`governance.source.import-authority.hit` 统计复用成功记录的导入检查数，`governance.source.ipc-projects` 统计向客户端交付导入事实的项目数。`governance.source.dirty-projects` 和 `governance.source.dirty-import-files` 分别统计重查的项目和导入文件数，`governance.proof.hit` 记录覆盖检查的复用情况。

在 `governance.source.facts` 中，`visited` 统计本次考察的项目，`collected` 统计重新采集事实的项目，`adopted` 统计采用后台事实的项目，`reused` 统计事实签名相同的项目。重新采集后签名仍可能相同，所以这些计数会重叠。即使所有规则都命中，完整检查仍要校验构建输入并运行选定的 Checker。可对比 `daemon.ipc.prepared.bytes` 和 `daemon.ipc.governance-data.bytes`，区分准备好的项目图响应与单独取数的传输量。

Daemon 核对本轮构建回执和声明镜像后，可以复用物理输入与虚拟文件查询结果都匹配的 Svelte 消费者组件组。用 `daemon.svelte-consumer.reused` 查看复用次数。

### 连接 MCP 客户端

在安装 Limina 的项目中安装可选的服务端 SDK，并让客户端在项目目录启动。以下是客户端的配置示例。

```sh
pnpm add -D @modelcontextprotocol/server@^2.5.0
```

```json
{
  "mcpServers": {
    "limina": {
      "command": "pnpm",
      "args": ["exec", "limina", "mcp"]
    }
  }
}
```

可以在启动命令中加入 `--config` 和 `--mode` 指定配置与模式。切换时需重启适配器。标准输出只传输协议消息。工具参数不能传入 shell 命令、自定义流水线、环境变量或导出路径。

| 工具                   | 返回值与影响                                                      |
| ---------------------- | ----------------------------------------------------------------- |
| `limina_check`         | 执行 Checker，发布受管文件和问题记录。可传布尔值 `force`。        |
| `limina_graph_prepare` | 写入受管引用和具备发布资格的分析数据。                            |
| `limina_graph_check`   | 检查项目图并记录失败。                                            |
| `limina_graph_export`  | 返回图数据。`view` 可选 `all`、`source` 或 `artifact`。           |
| `limina_source_check`  | 检查源码边界并更新源码问题记录。                                  |
| `limina_proof_check`   | 检查覆盖率并记录失败。                                            |
| `limina_issues`        | 查询最近一次检查，或用 `invocation` UUID 查询独立命令的失败记录。 |

读取摘要前先看 `structuredContent.status`。治理未通过时返回 `failed`。如果 Daemon 因输入变更而中止治理，工具会返回 `aborted`、`passed: false` 和空的问题列表。重试前，先查看 `aborted.reason`（`workspace-changed` 或 `configuration-changed`）和 `aborted.files`。执行异常时设置 `isError`。不能把未完成或不可用的记录视为检查通过。单次最多返回 50 条问题明细，可结合问题总数和返回的调用标识继续查询。

## 检查和查询问题

### `limina check [pipeline]`

`check` 是日常入口。它检查项目结构并运行类型检查器。其中 `checker:build` 写出内部声明，不负责生产打包。

`limina check [pipeline] --force` 跳过已有的持久化分析事实，重新分析项目，并在结果符合条件时更新缓存。修复安装状态、修改源码却保留或回退了时间戳，或者在 Limina 之前未观察过的路径新增影响解析的 `package.json` 后，可使用此参数。检查器的 `.tsbuildinfo` 等构建缓存仍按各自的规则处理。该参数不能与只查询结果的 `--issues` 合用。

默认会跨命令复用分析结果。设置 [`cache: false`](./config/config-file.md#cache) 可以停止读取和保存这些结果，已有缓存文件、问题记录和检查器自己的缓存仍然保留。

以下带 `ci` 的示例要求配置中存在 `pipelines.ci`：

```sh
pnpm exec limina check
pnpm exec limina check ci
pnpm exec limina check --force
pnpm exec limina check ci --force
pnpm exec limina check --package @scope/pkg
```

默认检查会安排 `graph:check`、`source:check`、`proof:check`、`checker:build` 和 `checker:typecheck`。省略 `graph`、`source` 或 `proof` 仍然会执行对应的基础检查。`source.knip` 只控制额外的未使用代码分析。包检查和发布检查需要另行运行。

**读报告时先找失败的那一行。** `Preparation` 列出各任务共用的工作，例如读取工作区和生成配置（由工作区 Daemon 承接且准备与缓存发布均健康时，非 `--verbose` 摘要会收敛健康的 `Preparation` 与 `Finalize` 分区，出错或传入 `--verbose` 时完整展示）。准备失败时，依赖它的检查会显示 `blocked`。`Checks` 列出各项检查的结果，并将成对运行的 `checker:build` 与 `checker:typecheck` 合并显示为 `checker check`。配合 `--issues` 查询时，可使用 `--task checker:check` 同时筛选两项检查器任务的问题。在本地运行或 `--verbose` 模式下启用缓存时，还可以在 `Finalize` 看到保存分析缓存的步骤。

默认检查、命名流水线和独立的 Graph、Source、Proof 检查都用 `Duration` 表示从命令分发到收尾完成的墙钟耗时。它包括加载配置、等待 Daemon 启动或更新工作区、发布结果和清理资源的时间。Node.js 和 CLI 的启动、命令分发前已完成的后台工作以及打印摘要的时间不计入其中。

检查摘要默认只列出失败的内部阶段。用 `limina check --verbose` 查看准备输入、校验构建输入等步骤的耗时。要同时生成性能报告，运行 `limina check --profile --verbose`。

`Checks` 右侧显示从第一项检查开始到最后一项检查结束的耗时。它包含检查之间的等待时间，并行区间只计算一次。没有检查启动时，该行不显示耗时。

默认检查准备好后可以并行执行，所以不能把每行耗时相加当成总时间。使用工作区 Daemon 时，摘要头部还会展示一行 `Daemon:` 总览，汇总本次是否冷启动、解析模式与耗时（`init`、`incremental`、`prewarm hit` 或 `warm hit` 及涉及的项目/文件数）、显著排队等待以及去重后的 IPC 通讯耗时（调用次数与字节量）。传入 `--verbose` 可进一步展开准备、复用已有结果、检查器命令、Daemon 的 `lifecycle:`/`transport:` 明细，以及每个治理任务下的 `· daemon:` 计算、IPC/编解码、调用次数、传输量与规则缓存命中数（成对检查器任务合并显示在 `checker check` 下）。这些运行级 `run.daemon` 与任务级 `daemon` 指标会持久化保存在 `.limina/check/last-run.json` 中，并可通过 `limina check --issues --format json` 读取。耗时不到一毫秒时，完全命中缓存的治理项显示 `cached`，其他情况显示 `<1ms`。`outside reported phases` 是没有归入已列阶段的时间。

例如 `prewarm hit (bg 4.4s, 1/15 projects, 1 file)` 中的 `bg` 表示后台预热。Daemon 在已完成的批次中用了 4.4 秒，记录到一个文件变化，更新了一个项目并复用了 14 个。该批次仍可能核对跨项目共享的输入。传入 `--verbose`，查看本次命令的绑定耗时 `bind`。IPC 统计也包含查询规则缓存和传输共享数据的请求。

执行 `check`、`graph check`、`source check` 或 `proof check` 时，添加 `--verbose` 即可在任务树中查看复用情况，无须开启 `--profile`。Graph 按项目、Source 按检查导入的文件统计复用和重查数量。Proof 显示 `Coverage reused` 或 `Coverage checked`。使用 Daemon 时，Graph 和 Source 还会显示本次采集事实的项目数，采用了后台事实时也会显示对应项目数。这些明细不会改变检查总数。

注意命令中两个词的顺序。`limina graph check` 直接检查项目图，`limina check graph` 查找你定义的 `pipelines.graph`。命名流水线只执行声明的步骤和必要准备，按配置顺序运行。它拒绝额外的位置参数、未知选项和 `--` 透传。要给外部命令传参，在[流水线配置](./config/pipelines.md)中写 `args`。

常用选项：

| 选项                   | 类型                      | 默认行为           | 示例                                                          | 边界                                              |
| ---------------------- | ------------------------- | ------------------ | ------------------------------------------------------------- | ------------------------------------------------- |
| `-p, --package <name>` | 可重复字符串              | 不限制包           | `limina check -p @scope/pkg`                                  | 包输出选择及源码报告筛选，见下文                  |
| `--verbose`            | 布尔值                    | 输出精简摘要       | `limina check --verbose`                                      | 扩展实时运行摘要；配合 `--issues` 时输出详细卡片  |
| `--rule <code>`        | 可重复字符串              | 不按规则过滤       | `limina check --issues --rule LIMINA_GRAPH_REFERENCE_MISSING` | 作为问题查询时需要配合 `--issues`                 |
| `--file <path>`        | 可重复路径                | 不按文件过滤       | `limina check --issues --file packages/a/src/index.ts`        | 匹配精确文件路径                                  |
| `--scope <glob>`       | 可重复路径或通配模式      | 不按路径范围过滤   | `limina check --issues --scope 'packages/a/**'`               | 只匹配带路径的问题候选                            |
| `--task <name>`        | 可重复字符串              | 不按任务过滤       | `limina check --issues --task source:check`                   | 必须配合 `--issues`                               |
| `--checker <name>`     | 可重复字符串              | 不按检查器过滤     | `limina check --issues --checker vue-tsc`                     | 这里只用于问题快照过滤，不是构建检查器选择        |
| `--issues`             | 布尔值                    | 运行配置的检查     | `limina check --issues`                                       | 查询已保存问题，不能与流水线名称一起使用          |
| `--limit <limit>`      | 正整数或 `all`            | 显示 20 张问题卡片 | `limina check --issues --limit 50`                            | 只用于人类可读格式的问题清单；必须配合 `--issues` |
| `--invocation <uuid>`  | UUID                      | 读取最近检查       | `limina check --issues --invocation <uuid>`                   | 读取一条不可变的独立调用失败记录                  |
| `--format <format>`    | `human`、`json`、`ndjson` | `human`            | `limina check --issues --format json`                         | 必须配合 `--issues`                               |

运行时的 `--package` 传给 `package:check` / `release:check` 选择输出条目，并用于 `source:check` 的问题报告筛选；它不会把图检查、覆盖证明或检查器构建裁剪成单包任务。配合 `--issues` 时，`--package` 只是过滤已保存的问题。`--task` 也只用于问题查询，不能用它选择本次执行的任务。

命令结束后还应查看[任务与分析器状态](./built-in-tasks.md#任务状态)。例如没有框架目标时 `checker:typecheck` 为 `disabled`；可选包分析器缺失可能为 `skipped`，同时进程正常退出。这些情况都不代表该项检查实际通过。

#### 查询已有问题

```sh
pnpm exec limina check --issues
pnpm exec limina check --issues --task workspace:validate
pnpm exec limina check --issues --verbose --limit all
pnpm exec limina check --issues --format json
```

先看你刚才运行了哪条命令。`limina check` 和 `limina check ci` 共用最近一次检查记录。`limina graph check`、`limina checker build` 等独立命令则各有自己的失败记录，需要下文的 `--invocation`。两种查询都不会重新运行检查。

- 如果报告里的错误出现在 `workspace:validate`，可以用第二条命令直接查看。更早的配置发现、加载或计划错误可能还没登记，这时看到的可能是上一次结果。请对照时间和终端错误。
- 如果最新登记的检查还在运行、被中断或记录无法可靠读取，查询会报告结果不可用并返回 `1`，不会拿旧的完成记录充数。让 `limina check` 完整跑一次再查。
- 查询成功只说明查询命令执行完毕。即使查到的检查失败了，或首次查询还没有保存记录，查询也可能返回 `0`。CI 应使用实际检查的退出状态。

问题输出分为四档：

| 视图 | 触发方式                                                                       | 输出内容                                                                                         | 可见问题上限 |
| ---- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ | ------------ |
| 摘要 | `limina check --issues`，且没有过滤条件、调用选择或显式上限                    | 基于完整过滤结果的计数、主要阻塞项和后续命令；不输出问题卡片                                     | 不输出卡片   |
| 精简 | 添加任务、规则、包、文件、范围或检查器过滤条件；选择调用记录；或传入 `--limit` | 每个选中问题一张固定结构卡片，只显示一个位置、规则、可选归属或工具，以及单行摘要、原因或修复说明 | 默认 20      |
| 详细 | 在问题查询中加入 `--verbose`                                                   | 显示选中问题中可用的位置、证据、外部诊断、修复步骤、验证命令和去重后的原始详情                   | 默认 20      |
| 机器 | 使用 `--format json` 或 `--format ndjson`                                      | 按既有机器契约输出完整过滤结果                                                                   | 永不截断     |

人类可读摘要中的计数和主要阻塞项始终基于完整过滤结果。精简与详细卡片采用确定性采样：Limina 会先让互不相关的根因都有展示机会，再从同一根因取第二个样本；同一根因内部则轮换不同包。报告会显示 `Showing X of Y issues`。使用 `--limit <正整数>` 指定精确卡片预算，使用 `--limit all` 显示全部匹配卡片。零匹配时仍保留摘要、过滤条件诊断和帮助命令，但不会输出空卡片区。

`--limit` 只能用于 `check --issues` 的人类可读格式（`human`）。JSON 与 NDJSON 会拒绝该选项，并始终返回全部过滤结果；`--verbose` 不改变机器输出。`limina check --verbose` 与 `limina check --issues --verbose` 的作用不同：前者扩展运行级聚合行、耗时、规则、阻塞项和包计数，但不会输出原始问题诊断；后者选择详细问题卡片视图。

**查询一次独立命令的失败。** 如果终端打印了 `Query:`，复制它后面的整条命令。在 Windows 上复制 `PowerShell:` 后面的命令，放到 PowerShell 5.1 或 7 运行。可以在末尾加 `--format json` 或 `--file src/index.ts`。这些命令已经带上绝对路径、运行选项和 `--invocation <uuid>`，换个目录也能定位到原来的记录。

Limina 把这类记录保存在 `.limina/check/invocations/`，查询标题会列出调用 ID、类型、结果和完成时间。如果配置加载前就出错，或记录未能保存，可能没有查询命令，请以当时的终端错误为准。

查询不会执行配置模块。显式传入 `--config` 时，Limina 用这个路径定位记录。原配置文件可以已被移动或删除，但它上方最近的 `package.json` 仍须存在且有效。省略 `--config` 则需要能发现默认配置。找不到记录时不会改查上层工作区。

`--file` 做精确匹配，`--scope` 接受目录或通配模式。两者都接受工作区相对路径、`./` 路径、绝对路径以及两种斜杠形式。它们只匹配问题文件、包清单等带路径的候选；配置字段范围等诊断标签不会被当作路径。同一过滤项重复传入时，只需匹配其中任一项。

辅助查询：

```sh
pnpm exec limina check --issues --task --help
pnpm exec limina check --issues --package --help
pnpm exec limina check --issues --checker --help
pnpm exec limina check --issues --rule --help
```

第一次检查之前，任务过滤帮助也能列出受支持的任务。列表显示零个问题，并不表示这些任务已经执行。所选记录可读取时，列表还会包含该记录中的任务和问题数量。包与检查器过滤帮助使用所选记录中的值，规则过滤帮助则列出受支持的规则。如果最近一次检查的元数据不可用，任务、包和检查器过滤帮助不会提供旧记录中的值。

#### 分析性能报告

在执行 `check [pipeline]`、`graph check`、`graph prepare`、`graph export`、`source check` 或 `proof check` 时，可以添加 `--profile`。Limina 会将摘要打印到 stderr，并为每次调用写入一个 JSON 报告。问题查询不会执行分析，也不接受这些选项。

```sh
pnpm exec limina check --profile
pnpm exec limina check --profile --verbose
pnpm exec limina graph prepare --profile-output ../profiles
pnpm exec limina proof check --profile
```

默认将报告写到治理根目录下的 `.limina/profiles/<invocation-id>.json`。默认写入成功后，Limina 会从该目录清理可识别的七天前报告。`--profile-output <dir>` 会开启性能报告，并从当前工作目录解析指定目录。请选择专用的 `.limina/profiles` 目录，或治理根目录以外的位置。如需延长保留时间，请选择单独的目录。

第一次看性能报告，先对照终端里的慢任务，再看 JSON 里的耗时。报告会区分“已算出项目之间的关系”和“已写好一整套可供检查器使用的配置”。时间戳和耗时单位都是微秒，重叠的工作不能重复相加，`null` 或缺失的时间点表示没有测到。需要从进程启动算到退出时，请在命令外计时。

安装的包在 `limina/schemas/analysis-profile.schema.json` 提供机器可读的 schema。报告使用项目相对路径，外部路径以不透明的标识符表示。终端摘要只输出到 stderr，不会改变命令的 stdout（包括 `graph export --profile`）。报告写入失败不会改变检查结果。若尚未确定治理根目录时就发生配置加载错误，可显式指定调用工作目录以外的安全目录来记录这次失败。

在 Daemon 模式下，stderr 面板会呈现本次命令的 Daemon 租约、互不重叠的 CLI 阶段、调度任务以及五类诊断区块：

1. **Subscribed data structures（订阅的数据结构）** — 直接读取命令订阅计划得到的 Core facts，以及各治理域实际请求的治理数据种类。
2. **Processed changed files（处理的变更文件）** — 将前台批次与前置后台预热分开列出。开启性能分析前已提交的后台预热会标明 `unobserved`（如需完整后台历史，请连续开启 `--trace-incremental`）。不请求批次分析的命令（如独立 `proof check`）会如实说明，而不会误报工作区零变更。
3. **Source config parsing & semantic work（源码配置解析与语义工作）** — 真实 `parseConfig` 解析、单项目批次或非批次语义工作（同钟嵌套区间求并去重）、单独计时的多项目共享 `source-checkpoint` 增量阶段，以及 Proof 成员关系投影。
4. **Governance data structures（治理数据结构）** — 访问状态（`reused`、`initial`、`unchanged`、`updated`、`rebuilt` 或 `failed`）、耗时、完整切片键集差异（`added`、`removed`、`modified`）、退役 Memo 计数、目录代次推进及 Knip 包选择情况。
5. **Client governance breakdown（客户端治理明细）** — 按域与按规则汇总 RPC 往返墙钟、服务端耗时、`est. IPC/overhead`（扣除服务端工作后的估算开销，包含编解码、排队、传输与事件循环等待）、传输字节数、调用次数（完整计入 `report-governance-task` 回执）、缓存命中分类（`daemon hit`、`local verdict hit`、`miss` 或 `partial`）、客户端评估耗时及独立的 `source:knip` 行。各域汇总与 `task.daemon` 对账，顶部 `all-command RPC` 汇总覆盖包含准备、物化与 Checker 校验在内的整条命令。

Daemon 面板中的长列表最多采集 256 项，默认展示前 10 项（实时配置解析默认展示最慢前 5 项）；添加 `--verbose` 可展开已保留项并注明截断遗漏数。文件级依赖准备保留各配置的准确总数，始终按耗时从大到小仅展示最慢的前 5 项并附总计解析数量；交互式终端启用颜色时会突出高亮阶段标题、缓存未命中与高耗时项。关闭 Daemon 或回退到本地执行时，stderr 保留本地项目清单视图，添加 `--verbose` 可查看上下文工作、已记录操作和缓存分类原因。

执行 `check [pipeline]` 时，可用 `LIMINA_PROFILE=1` 静默写入 schema v2 性能报告，不输出 stderr 面板，也不会向 Daemon 请求收尾摘要。

#### 追踪一次增量检查

`check [pipeline]`、`graph check`、`source check` 和 `proof check` 支持 `--trace-incremental`。该选项默认关闭，开启后会启用性能报告，并在同一份 JSON 里增加 `incremental`。问题查询、`graph prepare` 和 `graph export` 不接受该选项。

例如，在项目根目录执行一次下面的命令，只修改一个函数的函数体，再执行同一条命令。保留两份报告，第二次检查复用的结果可能产生于第一次检查。

```sh
pnpm exec limina source check --trace-incremental --profile-output ../profiles
```

1. 在 `/incremental/daemon/events` 中找到该文件。`journal` 记录文件通知和 Limina 实际采用的分类。有 `viaExtends` 时，这条更新由该字段指向的父配置触发。在同一事件流中，用 `batch-consumed.producer` 查找对应的行级 `batch` 编号。后台批次可以在命令获准执行前完成。每行的事件字段都在 `event` 中。
2. Source 能直接更新自身事实时，`source-checkpoint` 会列出受影响的项目。若转入完整分析，`source-expansion` 会保留之前放弃的工作。分析项目图时，对照 `project-plan` 和 `project-result`。复用的快照可以追溯到更早的批次。分别查看 `program-create`、`resolution-callback` 和 `native-module-resolution`。编译器回调可能直接复用已有收据，实际解析器调用次数为零。存在可比较的项目图时，`project-edges` 会列出项目关系的变化。
3. 按 `request` 把 `memo` 与 `/incremental/local/events` 中的 `client-request`、`client-delivery`、`client-callback` 关联起来。即使规则执行，客户端也可能复用已有文件结果。再看 `memo-report` 和 `memo-publication`，了解哪些结果已发布、可供后续复用。收据因输入过期被拒绝时，可从对应的 `governance-validation` 定位失败的检查。项目移除后，`governance-retirement` 会列出清理掉的 Memo。
4. 启用 Knip 时，单独看 `knip-package`。文件引起失效时，`input.path` 标出文件，`input.via` 说明 Daemon 如何发现变化。例如，`stamp` 比对中，`missing`（探测失败）可能变成 `untracked`（本次不再跟踪）。即使没有删除文件，也可能让包失效。按目录把待处理的包和 `client-knip-package` 对上，再从 `knip-publication` 核对哪些结果已保存供后续复用。
5. 核对终端 IPC 摘要时，查看本地的 `client-summary`。两处的调用次数、字节数和计时来自同一份快照。完整性能报告的指标还包含稍后用于带回追踪数据的 `end-command`。调度转到本地执行时，`daemon-fallback` 会记录阶段和原因，回退可能发生在客户端向 Daemon 请求追踪之前。

例如，修改包预设会让一个内容未变的文件退出项目。`project-probes.ownership` 记录变更前后的归属。查找时先取 `batch-start.files`（`contentOnly` 时从空列表开始），再按顺序追加归属变化的文件，跳过重复项。编译器将多个输入视为同一路径时，`project-probes.inputIndices` 记录各输入首次出现的下标，从零开始。同一轮项目发现中，`project-plan.lookup.checked` 记录查到首次命中或查完整个列表所用的次数。命中时，`project-plan.evidence` 保留输入首次出现时的路径拼写。

想知道复用项目后还做了哪些工作，可以按 `config` 查找 `runtime-collection`。命中时直接返回已有依赖。重新收集时会记录实际进入的文件槽数、准备阶段的命中与未命中次数，以及检查了多少条直接证据。查看 `epoch-validation` 和 `checkpoint-validation` 时，对照 `visited` 与条目或状态戳总数。整轮复用时不遍历条目，失败时可能在首个过期输入处停止。各事件流的 `workCounts` 也会统计工作区发现和受管输出登记的次数。

`usage.command` 记录当前进程在追踪区间内的耗时、用户态和内核态 CPU 时间，单位为微秒。Daemon 单列后台批次和命令之间其余时间（`ambient`）。CPU 统计包含本进程的线程，不含子工具进程。`usage.end` 以字节记录区间结束时的内存，无法据此判断峰值。`residentCacheBytes` 采用 Daemon 内部缓存的记账口径，不能和 RSS 相加。旧报告或采样失败时可能缺少这些字段。

客户端和 Daemon 使用各自的时钟。`lookupUs` 包含在 Daemon 的 `durationUs` 中，客户端的 `rpcUs` 包含等待响应的时间。跳过回调时没有回调耗时。这些区间可能重叠，追踪本身也会增加工作量和 IPC 字节数。

连续检查时保持追踪开启，才能记录空闲期间的预热。Daemon 重启或中途执行未开启追踪的检查后，新的事件流会重新开始。关闭 Daemon 时，请查看本地事件和缓存决策。缺少生产批次、`daemonStatus: "missing"` 或 `omitted` 大于零，都表示证据有缺口。如果结果产生于开启追踪之前，请在没有其他任务使用该 Daemon 时执行 `limina daemon stop`，从首次检查开始连续采集，另选一个空目录存放报告。事件被截断时，先缩小复现范围。如有 `workspace-members` 事件，可对照 `selected`、`present`、`active` 和 `configs`，判断哪些包和项目进入了本次检查。

## 检查源码和项目引用

单独执行检查时，任务树只显示当前任务的步骤。例如，`limina graph check` 结束时会显示 `Limina graph check summary`，列出耗时和各项图检查的结果。只有发现问题时，摘要才会用 `Open issues` 显示问题总数。加上 `--verbose` 可以让已完成的步骤保持展开。这些命令会保留最近一次 `limina check` 的记录。检查失败时，使用终端打印的带 `--invocation` 的命令查询本次问题。

### `limina graph <action>`

`graph` 命令负责生成、检查和导出工程图。

```sh
pnpm exec limina graph prepare
pnpm exec limina graph check
pnpm exec limina graph export
pnpm exec limina graph export --view source --output graph.json
```

`graph prepare` 验证输入并生成 `.limina` 下的工程图与检查器入口。它使用编译器证据推导引用，完整的 `graph check` 和检查器构建由各自的命令执行。受管构建和类型检查会自动生成所需文件。需要查看或刷新磁盘文件时，可以单独运行 `graph prepare`。`graph check` 在内存中计算工程图。单独运行 `source check` 时，在内存中检查源码、包边界和项目引用绑定。构建输出与声明上下文由需要它们的命令校验。单独运行 `proof check` 直接使用成员关系，无需请求完整图。这三条命令都不会写入托管检查器配置。

启用缓存后，普通 CLI 多次运行 `source check` 时，可以跨进程复用未变化的编译器上下文。Source 单独使用 `.limina/cache/source-analysis-v1`，保留构建缓存。Daemon 可以在内存中复用这些事实。

启用分析缓存时，`graph prepare` 成功后可以保存经校验的分析事实，供后续调用使用。`graph check` 和 `graph export` 可以读取这些事实。每次调用都从当前项目配置与合格的依赖事实构建本次的图。

`graph check` 检查生成图与源码事实是否一致。它覆盖项目引用、源码图路由、引用完整性、图规则、工作区包依赖声明和部分解析边界。典型问题包括：源码导入对应的项目引用缺失；项目引用多余；包名来源或显式 `implicitRefs` 产生的跨包引用缺少依赖声明；图规则拒绝访问；工作区导入无法解析或目标不在工程图中。

`graph export` 输出包级依赖图 `JSON`。`--view` 可取 `all`、`source` 或 `artifact`，默认是 `all`。不传 `--output` 时输出到标准输出。传入 `--output <path>` 时写入文件，相对路径以当前工作目录为准。缺少的父目录会自动创建，已有的同名文件会被覆盖。

导出的图可供外部分析使用。它记录包级依赖事实，不定义任务顺序，尤其不能根据产物边推断生产构建计划。

### `limina source check`

`source check` 聚焦源码归属和源码包边界。

```sh
pnpm exec limina source check
pnpm exec limina source check --package @scope/pkg
pnpm exec limina source check --scope 'packages/app/**' --verbose
```

`limina source check --scope` 还接受相对于所选源码归属方的范围。例如，源码归属方位于 `packages/app` 时，`src/theme` 可以匹配 `packages/app/src/theme`；工作区相对路径、绝对路径和通配模式也继续有效。

每个源码叶子配置与它直接管辖的文件必须共享最近的激活 `package.json`。源码检查校验裸包导入授权、`#imports` 相对目标的声明作用域，以及停止或排除的区域。如果希望普通相对导入也留在同一个包内，请按[跨包导入示例](./monorepo-constraints.md#relative)检查当前设置。启用 Knip 时还会检查源码使用情况。

`Knip` 相关检查依赖 `knip` 这个对等依赖，只有在 `source.knip` 明确写为 `true` 或拥有 `root` 或 `workspaces` 的对象时才运行。省略 `source.knip` 或写为 `false` 会关闭这部分源码使用检查，但不会关闭图检查、覆盖证明检查或检查器执行。启用后缺少 `knip` 对等依赖，会在源码分析开始前让 `source check` 失败。

`source check` 报告源码归属、包边界和依赖声明问题，支持过滤查询。ESLint、测试和运行时检查仍需单独运行。

### `limina proof check`

`proof check` 用于检查源码覆盖关系。

```sh
pnpm exec limina proof check
pnpm exec limina proof check --verbose
```

如果 `scripts/tool.ts` 缺少覆盖，检查选中的检查器入口，以及本应纳入该脚本的源码 `tsconfig`。即使没有项目纳入它，Proof 也会清点[必须覆盖的文件](./config/source-boundary.md)。

有意保留的缺口可用 [`proof.allowlist`](./config/proof-allowlist.md) 放行。启用 [`proof.requireAncestorEntry`](./config/proof-allowlist.md#ancestor-entry) 时，还会按全部直接成员检查入口位置。独立命令可以在没有构建完整引用图时执行。需要类型诊断时请运行检查器。

## 构建和检查类型

### `limina build [target]` {#limina-build-target}

`build` 为一个受管目标生成 JavaScript 和声明文件，完成后退出。省略目标时，Limina 只使用当前目录下的 `tsconfig.json`，不会向上查找或改选具名配置。传入目录时，使用该目录的 `tsconfig.json`。也可以直接传入受管配置文件，包括通过聚合配置纳入管理的具名源码配置。

例如，一个直接包含 `src/index.ts` 的项目在 `tsconfig.json` 顶层加入下面的字段后，运行 `pnpm exec limina build`，就可以在 `dist/src` 查看输出。请保留原有的编译选项和其他 `liminaOptions` 字段。

```jsonc
{
  "liminaOptions": {
    "outputs": { "rootDir": ".", "outDir": "./dist" },
  },
}
```

在工作区根目录按需要选择一条命令。最后一条假设应用的聚合配置引用了 `tsconfig.lib.json`。

```sh
pnpm exec limina build packages/app
pnpm exec limina build packages/app/tsconfig.json
pnpm exec limina build packages/app/tsconfig.lib.json
```

源码配置必须声明 `liminaOptions.outputs`。选择聚合配置时，Limina 从中选出声明了输出的源码项目，至少要有一个。接下来，Limina 沿着构建所需的声明引用查找直接和间接依赖。这些受管依赖也必须声明输出。

所有选中的项目必须使用同一个构建检查器，例如 `tsc`、`tsgo` 或 `vue-tsc`。如果检查器不同，Limina 会在启动编译器前报错。相互独立的项目可以分开构建，有依赖关系的项目则需要[统一检查器配置](./config/checkers.md)。无关项目的输出选项无效或依赖缺少输出声明，不会阻断本次构建。Limina 仍会检查整个工作区的项目归属，拒绝不安全或相互冲突的输出路径。

任务树按执行顺序展示输出图准备、构建前置检查、输入校验、检查器命令和声明发布。结束时，`Limina build summary` 会列出入口、检查器、结果和每个已执行阶段的耗时，包括不足 100 毫秒的阶段。加上 `--verbose` 可以让已完成的步骤保持展开，并查看完整的问题详情。编译失败时，终端会保留编译器诊断，并打印查询本次问题的命令。

本地构建默认由[工作区 Daemon](#复用工作区-daemon) 维护引用图。禁用 Daemon 时，命令会在本地独立准备项目图。Limina 只在 `.limina` 下生成这个目标所需的构建配置，由前台运行检查器。Daemon 不缓存编译产物。需要在文件变化时重新生成产物，可以用外部工具监听并重新执行 `limina build [target]`。

同一台机器上，同一用户的托管构建会协调对共享输出目录和构建信息文件的写入。后启动的构建可能会等待前一次构建。如果 Limina 提示 `A Checker writer is still using` 并列出路径，请停止之前的监听，或等编译器退出后重试原命令。即使前一个 CLI 被强制终止，或设置了 `LIMINA_CHECKER_HOST=off`，这项保护仍然生效。首次重试时，即使所有产物都存在，受影响的项目也可能重新构建。独立启动的编译器需要自行协调。

检查器成功后，Limina 还会把输出 `rootDir` 内的本地声明输入（`.d.ts`、`.d.cts`、`.d.mts`）按相对路径复制到 `outDir`。位于 `rootDir` 外或依赖包中的声明不会被复制；需要时把声明移入 `rootDir`、扩大 `liminaOptions.outputs.rootDir`，或添加显式复制步骤。

要构建未纳管的配置，请直接运行编译器，例如 `pnpm exec tsc -b tsconfig.lib.json`。只需生成供类型检查使用的内部声明时，请用 `limina checker build`。

### `limina checker check`

`checker check` 先全局执行 `checker:build`，通过后继续对适用的 Astro 或 Svelte 目标执行 `checker:typecheck`。

```sh
pnpm exec limina checker check
pnpm exec limina checker check --verbose
```

这条命令不接受配置路径、`--preset` 或 `--watch`。需要监听单个配置时请使用 `limina checker build <config> --watch`。

### `limina checker build [config]`

`checker build` 只构建 Limina 内部声明图。支持的构建检查器是 `tsc`、`tsgo` 和 `vue-tsc`。针对某个配置选择检查器时，使用 `--preset`。

```sh
pnpm exec limina checker build
pnpm exec limina checker build packages/app/tsconfig.json
pnpm exec limina checker build packages/app/tsconfig.json --preset tsc
pnpm exec limina checker build packages/app/tsconfig.json --preset vue-tsc --watch
```

不带路径时构建所有适用的内部声明入口。指定路径可以缩小目标，但它必须指向 Limina 已管理的源码配置或聚合配置。这里无需声明 `liminaOptions.outputs`。即使已有输出配置，这条命令也只写内部声明，不会更新给使用者的 `dist`。

`--watch` 和 `--preset` 都需要指定配置路径。监听期间，检查器会增量处理普通编辑。Limina 还会监听工作区内的项目成员、源码配置和导入关系变化。生成配置中的文件列表或项目引用发生变化时，Limina 会用更新后的配置重启检查器。例如，新增文件只要匹配 `include`，即使还没有文件导入它，也能报出类型错误。工作区产物目录中已导入的声明文件内容变化时，即使文件列表和项目引用不变，Limina 也会重启检查器。重复写入相同内容不会触发重启。看到 `Managed watch paused` 时，请修复提示中的输入并保存，Limina 会再次尝试。修改 `limina.config.*` 或已安装的依赖后，请重新运行命令。

这个命令仍然依赖对应检查器包。缺少对等依赖时，报告会提示需要安装的包，例如 `typescript`、`vue-tsc` 或 `@typescript/native-preview`。

### `limina checker typecheck`

`checker typecheck` 直接运行最终由 Astro 或 Svelte 检查器负责的类型配置，并按规范化的叶子配置路径去重。

```sh
pnpm exec limina checker typecheck
pnpm exec limina checker typecheck --verbose
```

该命令消费 `graph prepare` 生成的归属计划。聚合配置由 Limina 递归展开；正确性不依赖外部框架检查器是否支持递归 TypeScript 项目引用。

自动发现的 Astro 目标执行 `astro check --noSync --root <leaf> --tsconfig <source-config>`（当所属叶子包本身就是 `astro` 时为 `astro-check --root <leaf> --tsconfig <source-config>`），要求叶子包内存在 `astro`（或自身名为 `astro`）、`@astrojs/check` 和 `typescript`。自动发现的 Svelte 目标执行 `svelte-check --workspace <leaf> --tsconfig <source-config>`，要求叶子包安装 `svelte-check`、`svelte2tsx`、`svelte` 和 `typescript`。Limina 不会运行 `astro sync`，也不会启用 Svelte 增量缓存行为。

这条命令不接受配置路径、`--preset` 或 `--watch`。改过组件、生成类型、框架依赖或配置后请重新运行。纯 TypeScript 项目通常会看到 `disabled` 并正常退出，因为没有 Astro 或 Svelte 检查目标。判断有无目标之前仍会检查工作区、准备生成配置，这两步都可能提前报错。

## 检查准备发布的文件

### `limina package check`

先构建 [`package.entries`](./config/package-checks.md#entries) 中的目录。用 `--package` 可以选中全部同名条目。省略时，Limina 优先选取当前目录所属包的同名条目，找不到匹配时检查全部条目。看报告时注意 `skipped`，可选工具没安装时，命令可能正常退出但少做了对应的分析。

```sh
pnpm exec limina package check
pnpm exec limina package check --package @scope/pkg
pnpm exec limina package check --package @scope/pkg --tool publint
pnpm exec limina package check --tool attw --attw-profile strict
```

它读取配置中的 `package.entries`，进入每个条目的 `outDir`，读取已构建产物中的 `package.json`。如果启用了 `publint` 或 `attw`，会先把输出目录打成临时打包文件再交给对应工具检查；如果启用了 `boundary`，会扫描输出目录中的 `JavaScript` 文件，检查外部包导入、自引用导入和 `Node` 内置模块使用是否符合产物清单与配置。

`--tool` 可取 `all`、`publint`、`attw` 或 `boundary`，用于筛选每个条目配置中已启用的工具，不能重新启用被关闭的工具。筛选后没有条目启用检查时，命令失败。`--attw-profile` 可取 `strict`、`node16` 或 `esm-only`，在本次调用中覆盖配置的检查档位；默认值是 `esm-only`。

`package check` 不运行构建，不发布包，也不保证产物可在所有消费环境中工作。它只根据配置和已构建产物报告可证明的问题。

### `limina release check`

准备发布时，用这条命令检查打包文件和工作区发布依赖。省略 `--package` 时必须能用当前目录所属的包名选中条目，找不到就会报错。在工作区根目录运行时，通常直接写出包名更清楚。

```sh
pnpm exec limina release check
pnpm exec limina release check --package @scope/pkg
pnpm exec limina release check --package @scope/pkg --verbose
```

先核对输出清单中的 `private` 和本地路径，再看打包后是否包含 `README.md` 和 `LICENSE.md`。当输出包能对应到工作区源码包时，Limina 还会沿源码清单中的 `workspace:` 发布依赖比较本地与线上内容。详见[发布检查](./config/release-checks.md)。命令不会执行 `npm publish`。

包检查与发布检查使用 `pnpm pack --ignore-scripts` 打包配置的输出目录，因此需要可用的 pnpm，不受项目声明的包管理器或单包、工作区分类影响。检查结果针对这份 pnpm 打包产物；其他包管理器可能产生不同内容。名称、版本、输出文件及可选工具要求适用于所选产物和检查。

## 初始化和迁移

### `limina init`

想让 Limina 帮你创建基础配置时，在目标包或工作区根目录运行下面的命令。**先保存需要保留的文件。** 初始化会修改项目文件，还会清理所选根目录里的 `.limina/`，其中可能包括你要回看的检查结果和迁移报告。

```sh
pnpm exec limina init
```

先核对命令找到的 `package.json`。它使用从当前目录往上找到的最近一份清单。在工作区的子包里运行，可能选中的是子包。完全找不到清单时，命令才会提供在当前目录创建清单的流程。最近的清单无效时会停止。

初始化会在清单旁写入 `limina.config.mts`，按需更新 `.gitignore`，并为包补充 `limina:build` 脚本和缺少的 Limina、TypeScript 开发依赖。它不会添加工作区声明。接下来检查文件改动，并在项目里运行 `pnpm exec limina check`。

只有在接受默认确认和覆盖操作时才使用 `pnpm exec limina init --yes`。这个选项会跳过可选的智能体技能安装提示，即使没有包管理器元信息也可以使用。非交互运行遇到需要确认的步骤时，若没传 `--yes` 就会失败。

初始化后，按仓库结构配置图规则和允许的包边界；`init` 不会从业务结构推断这些规则。

### `limina-migrate` {#limina-migration}

`limina-migrate` 帮助现有 TypeScript 项目整理配置，使 Limina 能读取和管理源码关系。它是单独发布的命令行工具。需要迁移时，请按[安装与预览步骤](./existing-project.md#已有项目引用时先迁移)安装 `limina-migrate@latest`，先查看工具计划修改哪些文件。它支持 `--config`、`--config-loader`、`--mode`、`--yes` 和 `--dry-run`。配置函数收到 `command: 'migration'`。

像 `export default {}` 这样不导入 Limina 的配置，只需要迁移工具及其必需的 TypeScript 对等依赖。如果配置导入了 `limina`，还需要在配置能够解析到的位置安装主包；迁移工具不会提供或改写这些导入。使用可选加载器或检查器时，也需要安装它们受支持的对等依赖。

CLI 会报告工具版本和能够观察到的项目包版本。项目版本不同或无法确定只会产生提示，不能据此判断项目安装版能否正常运行；工具自身的构建版本与安装版本不一致时，迁移会在写入前失败。保存的 `$schema` 仍指向 `node_modules/limina/schemas/tsconfig-schema.json`，安装主包前编辑器可能无法解析它。

先用预览了解哪些文件会变动。确认计划后再运行会写入文件的 `pnpm exec limina-migrate`。迁移工具会重新读取写好的配置，但不会替代 `limina check`，也不保证保留原生 `tsc -b` 的全部行为。

#### 范围与写入计划预览

迁移范围按以下顺序确定：

1. 如果传入 `--config`，相对于当前工作目录解析指定路径。
2. 否则，从当前目录逐级向上查找默认名称的 Limina 配置。
3. 整条查找路径都没有配置时，使用当前目录最近的 `package.json` 和默认配置。

选中配置后，工具以它最近的包清单判断单包或工作区范围，不会继续向上采用其他工作区。缺少清单、最近清单无效或不可读时会停止；显式配置出错也不会回退到其他配置。

执行配置前，迁移工具会显示当前目录、治理根、项目类型、包清单和选中的配置文件。`Continue with this migration scope?` 默认选择 Yes；选择 No 或取消会在求值和写入前停止。非交互终端即使只预览，也需要传 `--yes`。这只表示接受本次迁移范围，不代表同意修改有未提交更改的工作树或硬链接文件。等待确认期间，如果配置或治理根发生变化，工具会停止。

```sh
pnpm exec limina-migrate --dry-run --yes
```

阅读计划时，先核对项目根目录和文件数，再看哪些项目需要你处理。

| 报告中的位置                   | 怎么读                                                                 |
| ------------------------------ | ---------------------------------------------------------------------- |
| `Write Plan Summary (planned)` | 预计新建、修改、保留、受阻或隔离的文件数。如果有阻塞项，先查第一条诊断 |
| `Write decisions`              | 正式写入时，有多少组因为预检失败或硬链接被跳过                         |
| `Applied`                      | 实际修改了多少文件。需要逐个核对时，打开摘要列出的审计报告             |

预览不会让迁移器写入项目文件、创建备份、生成图、发布缓存或审计报告，也不会进行写后检查。它不要求目录属于 Git 工作树，也不要求工作树干净。不过，配置模块和它导入的代码仍然会执行。如果配置代码本身会改文件，`--dry-run` 拦不住这类操作。

计划完整、输入可读且有源码可处理时，预览返回 `0`。必要改动无法生成、结构仍有问题、没有可处理的源码或规划失败时会返回非零。遇到“依赖比较不完整”，工具会保守地保留相关引用。先核对生成代码等输入是否齐全，再决定下一步。正式迁移会重新规划，预览通过不能保证实际写入成功。

::: details 还没有 Limina 配置，或者有配置无法读取时

没有 Limina 配置文件时，迁移工具在内存中使用默认值。只有需要保存精确的 `regions.checkers.auto.exclude` 规则时，才会在根包的 `package.json` 旁创建最小静态配置 `limina.config.mjs`。新文件没有导入语句。迁移不会运行 `init`，也不会改动依赖或脚本。

如果其他进程抢先创建了配置，迁移会保留该文件，报告接入未完成。回滚时发现文件已被其他人修改，也会保留现场。

:::

#### 配置与关系

阅读计划时，先看自动发现或具名检查器选中了哪些 `tsconfig.json` 入口。迁移工具沿激活区域内的 `references` 和 `liminaOptions.implicitRefs` 查找要处理的配置。跳过某个自动入口后，其他途径仍能选中该配置。没有入口能到达的配置保持原样，包括仅供 `extends` 使用的 `tsconfig.base.json`。工具会记录域外引用，不读取或迁移它指向的配置。

常见的改动是拆分一份同时选入源码、又引用同目录或下级目录内其他配置的 `tsconfig.json`。如果引用目标在迁移范围内，原文件会留下来组织项目，源码设置移到同目录的 `tsconfig.source.json`。如果这个名字被占用，工具会依次尝试 `tsconfig.source1.json`、`tsconfig.source2.json`。检查拆分结果时，先看原入口是否还能找到原来的源码，再看项目之间需要的声明依赖是否保留。

被改写的 `references` 仅含 `path`、且没有实质 Limina 声明时，纯具名聚合包装节点可以展开到所有父节点。路径按每个父文件重定位，包装文件保留。带附加属性的关系需要手动转换。具名包装节点的回边在展开时删除；默认聚合配置环在删除环边后补回源码成员关系，两种改写都保持每个保留聚合配置的源码可达集合。空聚合配置保留聚合角色及显式 `references: []`。

Limina 对比原生配置声明的域内源码关系与独立推导的源码关系。可推导关系不重复写入 `implicitRefs`；源码配置指向聚合配置的原生 `references` 会直接移除并记录审计项，不会据此补写 `implicitRefs`，只有入口仍能到达该聚合配置时，它才继续参与治理；检查器映射和声明项目的合法性留给核心分析。其余指向源码配置的原生声明转为 `implicitRefs` 中的显式引用，已有用户的 `reason` 保留。语义分析不完整或失败时报告无法完成比较，不将其视为空推导图。源码缺失或尚未生成，不会使可读配置成为隔离目标。

迁移会保留无法读取的配置，包括空文件或格式损坏的 JSONC。假设 `tools/tsconfig.json` 已损坏，只有自动发现会选中它。如果其他入口和必要关系都能保留，且至少还有一个受管源码项目，迁移可以把这条精确路径加入 [`regions.checkers.auto.exclude`](./config/checkers.md#skip-auto-entry)。包仍处于激活状态，Proof 仍可能报告源码覆盖缺口。修复配置后，删除这条排除规则即可恢复自动发现。

如果具名检查器或必要引用仍能选中该文件，迁移会报告接入未完成。工具会保留这条关系，也不会删除 `extends` 路径。修复配置或调整选择规则后，再运行一次预览。

迁移可以将单个隐式引用对象包装成数组，并为缺失或空白的 `reason` 补入事实性说明。无法规范化的非法结构需要安全隔离或手动修复。

自动编辑支持直接导出的对象、传给已导入的 `defineConfig` 的对象，以及只使用一次的不可变 `const` 对象。`regions.checkers.auto.exclude` 沿途各字段都要能静态编辑，已有数组只能包含字符串字面量。函数、`Promise`、展开语法和动态组合保持原样。如果规则可能误排其他项目、无法安全写入，或会让所有源码项目都退出治理，迁移会报告接入未完成。如果输出目录互相遮蔽，导致无法确定初始输入，也需要先修复。

#### 可选输出接入 {#可选-outputs-接入}

源码编译器选项（包括构建字段和继承路径）保持原样。已有合法 `liminaOptions.outputs`（包括 `{}`）继续作为用户的显式契约。

| 没有显式输出时的既有配置                                                       | 自动输出接入                         |
| ------------------------------------------------------------------------------ | ------------------------------------ |
| 有效 `noEmit: true`，包括继承结果                                              | 不创建                               |
| 有效配置未关闭输出且存在 `outDir`                                              | 先提出候选，再检查完整候选拓扑       |
| 只有 `rootDir`、`target`、声明输出标志或 `noEmit: false`                       | 不创建                               |
| 仅输出声明、声明与 JavaScript 目录分离、只有 `declarationDir` 或存在 `outFile` | 不创建；保留原生选项并记录未承接行为 |
| 聚合配置                                                                       | 不创建                               |

例如，把输出目录设为包含源码的目录，可能会让检查器下次找不到原来的文件。迁移工具会按配置路径依次尝试每项输出设置，检查路径、写入权限和调整后仍能找到的项目及源码。如果某项设置会隐藏配置本身或其他正常源码，就放弃这一项。其他安全的调整仍会继续。迁移不会把继承的 `target` 再抄一遍，也不会删除已有的输出文件。

#### 写入与结果

每个写入目标必须属于 Git 工作树。所有补丁和输入快照都在写入前准备；存在未提交修改的工作树需要一次交互确认，默认选择否。需要确认的非交互运行会在写入前停止。批准不会提交或储藏用户变更，也不会丢弃它们。

JSONC 编辑保留无关文本、注释和换行符。受管字段存在重复键等歧义时，保留该目标并报告，独立目标继续。文件系统预检检查规范路径范围、普通文件、可写性、物理别名及身份漂移。单链接文件使用原子替换。硬链接文件需要统一选择：通过现有 inode 原地改写、跳过相关一致性组，或取消。原地写入保持别名关系，但不具备原子性，所有别名都会观察到变化。

有些修改需要一起完成。例如，把一个项目拆成两份配置时，写好其中一份却漏了另一份，就会让入口指向不存在的文件。因此这两份配置作为一组处理。涉及同一个聚合配置引用环的修改也会分组。可以恢复的错误只回滚受影响的一组，其他组继续。文件状态无法判断时会停止并保留恢复信息。迁移开始写入后不会重新规划，请避免同时运行另一次迁移或修改同一批配置。

写入后，工具会启动独立进程，分别用迁移工具内置的 `check` 和 `graph` 读取逻辑重新读取磁盘文件。只有原先没有配置且本次也未创建配置时，才用默认值读取。**正式运行 `limina check` 仍然需要 Limina 配置。** 如果项目还没有配置，先按[现有项目接入步骤](./existing-project.md)创建，再运行检查。

只有必要的改动都写入成功、配置可以重新读取、原有源码仍能从入口找到、隔离项没有再次被选中且还有源码可检查，工具才会报告接入成功。必要写入失败、仍有结构错误或无法重新读取时，命令返回非零。单独放弃一项可选输出不一定让迁移失败。

最后，对照 `git diff` 和 `.limina/migration/latest.json` 检查实际改动。报告列出处理过的文件、隔离项、移除的引用、依赖比较是否完整、输出选择、写入结果和耗时。报告写入失败只会给出警告，不会撤销已经写好的配置。后续运行会重新读取项目，不依赖这份报告。

迁移不会安装框架依赖、运行 `astro sync` 或改写框架源码。

## 排障

不确定从哪里排查时，先读[故障排查](./troubleshooting.md#先定位失败任务)。下表第一列保留程序实际输出的英文诊断片段，便于检索；可能原因和处理方式使用中文说明。

| 症状或错误信息                                                                          | 可能原因                                                       | 处理方式                                                                            |
| --------------------------------------------------------------------------------------- | -------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `No package.json found`                                                                 | 所选配置上方没有包清单                                         | 添加包清单，或选择预期配置                                                          |
| `Unable to find limina config`                                                          | 未找到支持的 Limina 配置文件                                   | 运行 `limina init`，或用 `--config` 指定配置路径                                    |
| `Invalid package.json object` / `Unable to read root package.json`                      | 最近的包清单无效                                               | 修复该文件；祖先清单不能替代它                                                      |
| `checker build --preset requires a config argument`                                     | `--preset` 只能选择某个配置的构建型检查器                      | 改为 `limina checker build <config> --preset tsc`                                   |
| `checker build --watch requires a config argument`                                      | 监听模式只支持指定配置                                         | 改为 `limina checker build <config> --watch`                                        |
| `checker typecheck does not accept --preset` 或 `--watch`                               | 类型检查会运行完整的框架叶子目标集合，不支持逐目标框架监听     | 源码配置、解析器包、框架生成类型或框架源码变化后，重新运行 `checker typecheck`      |
| `No package checks are enabled`                                                         | 选中的包条目没有启用任何包检查                                 | 检查 `package.entries[].checks`，或移除不需要的包检查任务                           |
| `outDir package.json not found`                                                         | 包产物尚未构建，或 `outDir` 配置不正确                         | 先运行项目构建，再检查 `package.entries[].outDir`                                   |
| `Missing Limina runtime dependency`                                                     | Limina 所需的运行时依赖不可用或版本越界                        | 在运行 Limina 的工作区安装或调整                                                    |
| `Missing external checker`                                                              | 配置的外部检查器在执行作用域中不可用                           | 在报告的检查器作用域安装                                                            |
| `Unsupported external checker`                                                          | 外部检查器版本超出 Limina 支持范围                             | 在报告的检查器作用域升级或降级                                                      |
| `Missing Astro semantic toolchain dependency`                                           | 符合分析条件的 Astro 源码导入无法解析其所属作用域声明的依赖    | 在所属叶子包安装或重装受支持的 Astro 检查工具链；不要依赖未声明的工作区根副本       |
| `Unsupported Astro semantic toolchain`                                                  | 所属作用域的 Astro 检查工具版本组合或内部 API 形态不受支持     | 按文档对齐所属叶子包的版本组合；pnpm 存储目录或依赖提升后的物理路径无需相同         |
| `Unsupported vue-tsc toolchain`                                                         | `vue-tsc` 安装的内部版本组合不完整或不兼容                     | 升级、降级或重装 `vue-tsc`，不要为 Limina 单独安装内部包                            |
| `Missing framework checker dependencies`                                                | 叶子框架目标缺少命令或执行所需的运行时依赖                     | 在所属叶子包安装报告的 Astro 或 Svelte 依赖                                         |
| `publint is not installed; skipping check` 或 `attw is not installed; skipping check`   | 已启用的可选包检查分析器未安装                                 | 持续集成要求这类覆盖时应安装对应分析器；单独发生跳过不会让命令以非零状态退出        |
| `Missing Limina runtime dependency:`（`package: knip`）                                 | 已明确启用的 Knip 源码使用功能缺少 Limina 所需的运行时依赖     | 在运行 Limina 的工作区安装 `knip`，或将 `source.knip` 设为 `false`/省略以关闭该功能 |
| `limina check --task, --checker, --format, --invocation, and --limit require --issues.` | 把快照查询选项用于重新检查命令                                 | 添加 `--issues`，或移除这些查询选项                                                 |
| `limina check --issues does not accept a pipeline name.`                                | `--issues` 读取最近快照，不运行流水线                          | 使用 `limina check --issues`，不要加流水线名                                        |
| `Invalid check --issues --limit ...`                                                    | `--limit` 为零、负数、小数、指数写法、非数字或超出安全整数范围 | 使用十进制正整数或 `all`                                                            |
| `limina check --issues --limit is only available with --format human.`                  | 人类可读格式的卡片上限与 JSON 或 NDJSON 同时使用               | 移除 `--limit`，或使用 `human` 输出                                                 |
| `Invalid graph export --view`                                                           | `--view` 取值不在支持范围内                                    | 使用 `all`、`source` 或 `artifact`                                                  |
