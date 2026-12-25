# 按顺序运行一组命令和检查

如果每次移动文件都想单独检查覆盖，可以给这一步起个名字，写进 `limina.config.mjs`。这组按顺序保存的步骤叫作流水线。先用一个不依赖生产构建的例子试试。

```js
import { defineConfig } from 'limina';

export default defineConfig({
  pipelines: { coverage: ['proof:check'] },
});
```

运行 `pnpm exec limina check coverage`。报告中会有准备步骤和 `proof:check`，没有类型构建。再运行 `pnpm exec limina check`，仍会得到默认的五项任务。这个例子只有一步，日常也可以直接用 `pnpm exec limina proof check`。

## 把构建和产物检查放在一起

多步骤时，流水线可以减少忘记构建就开始检查旧产物的机会。下面假设项目已有 `pnpm build` 脚本和名为 `@acme/core` 的[包输出条目](./package-checks.md)。把 `publish` 合并到现有 `pipelines` 中，保留包条目和其他流水线。

`limina.config.mjs`：

```js
import { defineConfig } from 'limina';

export default defineConfig({
  pipelines: {
    publish: [
      { type: 'command', command: 'pnpm', args: ['build'] },
      'package:check',
      'release:check',
    ],
  },
});
```

在项目根目录运行：

```sh
pnpm exec limina check publish --package @acme/core
```

`publish` 只是这条流水线的名称，示例不会执行发布。构建命令和检查按声明顺序执行。如果构建命令失败，后续步骤会被跳过。命名流水线只包含显式写出的任务，不会自动附带默认的五项检查。需要默认检查时，另行运行 `pnpm exec limina check`，或将需要的内置任务写入流水线。

## 前一步失败，后面还会执行吗？

运行内置任务前，Limina 会自动执行必要的准备，例如验证工作区或生成检查器配置。如果准备失败，依赖它的任务会标记为 `blocked`（被阻塞）。

::: details 准备步骤的执行时机

连续的内置任务共用一次 `workspace:validate`。中间插入外部命令后，下一组内置任务会重新检查工作区，各步骤按需准备生成文件。默认检查还会统一安排 `core:analyze` 和 `graph:materialize`，详见[默认检查](../built-in-tasks.md#先理解默认检查)。

:::

已执行内置任务失败会让最终结果失败，但后续步骤仍按顺序尝试。准备步骤失败只阻塞依赖它的内置任务，不自动取消后面的外部命令。

例如，在 `checker:build → pnpm build → package:check` 中，工作区验证失败会阻塞 `checker:build`。Limina 仍会尝试运行 `pnpm build`。如果它成功，后一段会先验证工作区，再尝试包检查。前面的失败仍保留在最终结果中。只有外部命令失败才停止剩余步骤，并将它们记为 `skipped`（已跳过）。

外部命令可能改变后续任务需要读取的文件。因此，进入后续任务前，Limina 会等待当前工作结束并重新建立分析上下文。它仍使用本次运行开始时加载的配置对象，不会在外部命令后重新执行配置模块或函数。

如果希望检查失败时连打包都不开始，可以把默认检查单独放在前面。在支持 `&&` 的终端里，前一条命令成功后才会运行下一条。

```sh
pnpm exec limina check && pnpm exec limina check publish --package @acme/core
```

## `pipelines`

- **类型：** `Record<string, PipelineStep[]>`

`pipelines` 把名称对应到一组有序步骤。`pnpm exec limina check <name>` 会按数组顺序运行这些步骤，前一步结束后才开始下一步。默认 `limina check` 则把内置任务作为独立任务调度，可以并发运行。内置任务失败后，命名流水线仍可能继续执行，具体行为见上文。

名称只选择 `pipelines[name]`。例如，`limina check graph` 要求配置中存在 `pipelines.graph`，不会隐式运行 `limina graph check` 或 `graph:check` 任务。如果该工作流需要图检查，应在流水线中显式包含 `graph:check`。

命名流水线定义完整工作流。它接受 Limina 已声明的 CLI 选项，但不接受额外的运行时参数：多余的位置参数、未知选项和 `--` 分隔符都会在配置模块求值前被拒绝。以下命令属于错误用法：

```sh
limina check lint --fix
limina check commit message.txt
limina check format -- --write
```

例如，第一条命令会报告：

```text
`limina check lint` does not accept runtime arguments.
Configure the pipeline in the Limina config under `pipelines.lint`.
```

每个外部命令的 `command`、`args`、`cwd` 和 `env` 都在配置中定义。所有 `check` 选项，包括 `--package`、`--verbose` 和问题查询选项，都归 Limina 所有，不会追加到下游命令参数中。问题查询选项仍遵循各自的使用条件；`--issues` 不能与流水线名称同时使用。

## 字符串步骤

字符串步骤可以是 Limina 内置任务：

- `checker:build`
- `checker:check`
- `checker:typecheck`
- `graph:prepare`
- `graph:check`
- `package:check`
- `proof:check`
- `release:check`
- `source:check`

也可以是简单外部命令。简单命令会按空白拆分。当参数里有空格、需要 `cwd` 或环境变量时，应使用对象形式。

`checker:check` 会展开为 `checker:build` 紧接 `checker:typecheck`（存在框架目标时后者等待声明构建成功），并在交互式进度树与人类可读检查摘要中合并显示为一条 `checker check`。

`graph:prepare` 会验证输入并生成图文件，但不执行完整的图检查或运行编译器。只做检查的流程可使用 `graph:check`，它在内存中计算图，不生成检查器配置。检查器任务会自动获得所需的准备步骤。

`checker:build` 产出 Limina 内部使用的声明文件。如果需要生成供消费者使用的产物，应在 `package:check` 或 `release:check` 前添加项目自己的构建命令。

## 对象命令步骤

- **类型：** `{ type: 'command'; command: string; args?: string[]; cwd?: string; env?: Record<string, string> }`

对象形式显式声明外部命令：

```js
{
  type: 'command',
  command: 'pnpm',
  args: ['test'],
  cwd: 'packages/app',
  env: {
    NODE_ENV: 'test',
  },
}
```

`cwd` 相对于 `config.rootDir`。

## 对象任务步骤

- **类型：** `{ type: 'task'; name: BuiltinTaskName }`，其中 `BuiltinTaskName` 是 `'graph:prepare' | 'graph:check' | 'source:check' | 'proof:check' | 'checker:build' | 'checker:typecheck' | 'checker:check' | 'package:check' | 'release:check'`

内置任务也可以写成对象：

```js
{
  type: 'task',
  name: 'source:check',
}
```
