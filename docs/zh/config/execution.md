# 限制同时运行的检查数量

如果在本地跑 `limina check` 时机器变得很慢，或者持续集成的机器内存有限，可以先让顶层任务一次只跑一项。把下面的 `concurrency` 合并进现有的 Limina 配置，然后重新运行 `pnpm exec limina check`。

```js
import { defineConfig } from 'limina';

export default defineConfig({
  concurrency: {
    tasks: 1,
  },
});
```

如果仍有多个编译器进程同时运行，看看它们是否都属于 `checker:build`。一个顶层任务可以同时处理多个项目。要限制这部分工作，可以在同一对象中再加 `checkerBuild: 1`。如果压力来自发布前检查多个包，则调整 `packageEntries` 或 `releaseEntries`。降低并发可能延长总耗时，请对照相同改动前后的运行时间和资源占用。

并发值可以是正整数，也可以是 `'auto'`。实际并发数不会超过对应的任务或条目数量。例如，只有 3 个可运行任务时，`tasks: 10` 最多也只会同时启动 3 个。

## 应该调整哪个上限？

| 字段                           | 默认值   | 控制范围                                                     |
| ------------------------------ | -------- | ------------------------------------------------------------ |
| `concurrency.tasks`            | `'auto'` | 默认检查同时运行多少个顶层任务。命名流水线仍按步骤顺序执行。 |
| `concurrency.checkerBuild`     | `'auto'` | `checker:build` 同时运行多少个构建型检查器任务。             |
| `concurrency.checkerTypecheck` | `2`      | `checker:typecheck` 同时运行多少个非构建型检查器任务。       |
| `concurrency.packageEntries`   | `'auto'` | `package:check` 同时检查多少个包输出条目。                   |
| `concurrency.releaseEntries`   | `2`      | `release:check` 同时检查多少个发布条目。                     |

::: details auto 如何决定并发数？

`'auto'` 的计算方式因字段而异。下面的 `availableParallelism` 指 Node.js 进程可用的并行度：

- `concurrency.tasks` 和 `packageEntries` 使用 `max(2, floor(availableParallelism / 2))`；
- `checkerBuild` 使用可用并行度；
- `checkerTypecheck` 和 `releaseEntries` 的 `'auto'` 解析结果是 `2`（默认值也为 `2`）。

所有结果都不会超过当前任务或条目数量。有可运行条目时，并发数至少为 `1`；没有条目时为 `0`。

例如，Node.js 报告可用并行度为 8，且有足够的工作可运行时，`tasks: 'auto'` 对应 4，`checkerBuild: 'auto'` 对应 8。它们是上限，不会为了凑够数量而额外启动任务。

:::

## 调度和失败

默认 `limina check` 把内置任务作为独立任务调度。当 `concurrency.tasks` 和资源锁允许时，多个内置任务可以同时运行。需要同一份独占资源的任务不会同时启动。

命名流水线始终按数组顺序调度。`concurrency.tasks` 不会把有顺序依赖的流水线步骤改成并发执行。

某项任务报错后，其他不依赖它的工作仍可继续。默认检查中，`workspace:validate`、`core:analyze`、`graph:materialize` 或必要的上游构建失败会阻塞依赖任务。命名流水线里的外部命令失败会跳过剩余步骤。具体区别见[任务状态](../built-in-tasks.md#任务状态)和[流水线](./pipelines.md)。
