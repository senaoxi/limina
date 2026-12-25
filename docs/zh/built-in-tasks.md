# 读懂一次检查报告

第一次运行 `pnpm exec limina check`，你可能同时看到 `passed` 和 `4 / 5`。还差一项，能算通过吗？先从[快速开始](./getting-started.md)里的普通 TypeScript 项目看起。下面摘出了摘要里的三行，省略了边框和耗时。

```text
Executed tasks: 4 / 5 (1 disabled)
Open issues: 0
✓ checker check
```

普通 TypeScript 的类型检查在 `checker:build` 里完成。第五项计划任务（`checker:typecheck`）专门检查 Astro 和 Svelte。在默认检查摘要与交互式 Flow 树中，成对的 `checker:build` 与 `checker:typecheck` 合并显示为一条 `checker check`（当项目没有 Astro 或 Svelte 目标时，`checker:typecheck` 为停用状态，四项实际执行，整次检查可以通过）。如果你确实想检查 Svelte，看到 `4 / 5 (1 disabled)` 或直接运行 `pnpm exec limina checker typecheck` 发现停用，就该去核对[检查器配置](./config/checkers.md#components)。

## 哪一行告诉我该改什么？ {#先理解默认检查}

默认检查会按报告顺序安排下面五项内置任务（`graph:check`、`source:check`、`proof:check`、`checker:build` 与 `checker:typecheck`）。读到 `failed` 时，先从对应的一行找起。表中的命令可以在项目根目录单独重跑这一项；使用 `pnpm exec limina checker check` 可连续重跑 `checker:build` 与 `checker:typecheck`。

| 任务                | 一个常见问题                                                                                              | 单独重跑                             |
| ------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| `graph:check`       | [用到的入口解析失败](./import-resolution-to-declaration-build-graph.md)、项目引用有误，或者违反了依赖规则 | `pnpm exec limina graph check`       |
| `source:check`      | 应用引入了一个包，却没有在自己的 [`package.json` 中声明](./monorepo-constraints.md)                       | `pnpm exec limina source check`      |
| `proof:check`       | 新脚本没有被任何 [`tsconfig` 选中](./troubleshooting.md#uncovered)                                        | `pnpm exec limina proof check`       |
| `checker:build`     | TypeScript 或 Vue 代码[有类型错误](./troubleshooting.md#checker-build-diagnostics)，无法完成内部声明构建  | `pnpm exec limina checker build`     |
| `checker:typecheck` | Astro 或 Svelte 的组件、[框架依赖或生成类型](./config/checkers.md#框架前置条件)有问题                     | `pnpm exec limina checker typecheck` |

例如，`proof:check` 只告诉你脚本有没有得到要求的检查覆盖。即使这一项通过，`checker:build` 仍能在同一个脚本里发现类型错误。查询已保存问题时，`--task checker:check` 会同时筛选 `checker:build` 和 `checker:typecheck` 的结果。想知道一次修改有没有解决全部问题，最后再跑默认检查。

## 展开失败记录，找到文件 {#issues}

假设默认检查刚报告 `proof:check` 失败。从运行检查的目录执行下面的命令。

```sh
pnpm exec limina check --issues --task proof:check --verbose
```

1. 先找问题代码和路径。比如看到 `LIMINA_PROOF_UNCOVERED_SOURCE_FILE` 和 `scripts/tool.ts`，就知道该看脚本的文件选择范围了。
2. 打开你维护的 `tsconfig`，看看 `include` 能否匹配脚本。根据[文件的实际用途](./troubleshooting.md#uncovered)调整配置。
3. 重新运行 `pnpm exec limina check`。`--issues` 只是翻看旧报告，`--task` 只负责筛选其中的问题，两者都不会检查刚改过的文件。

**刚才单独跑了一项任务？** 比如失败的是 `pnpm exec limina proof check`，请复制终端末尾 `Query:` 后的整条命令，保留 `--invocation` 和编号。Windows 下请在 PowerShell 中使用 `PowerShell:` 后的命令。省略编号会查到最近的默认检查或命名流水线。没看到查询命令时，先读终端里的原始错误。

## 任务状态

区分“检查出了问题”和“这次没能检查”，可以避免花时间排查还没有运行的代码。

| 状态       | 含义                                                         |
| ---------- | ------------------------------------------------------------ |
| `passed`   | 任务已执行，其检查范围内未产生失败结果                       |
| `failed`   | 任务执行失败或发现使该任务失败的问题                         |
| `disabled` | 没有适用的已启用工作，例如不存在 Astro / Svelte 类型检查目标 |
| `blocked`  | 必要准备步骤失败，依赖任务无法开始                           |
| `skipped`  | 工作没有执行，例如外部命令失败后的剩余步骤                   |

可选包分析器未安装时也会报告 `skipped`，仅发生这种跳过仍可能正常退出。判断是否覆盖预期检查，需要同时看任务与工具状态。零退出码不等于每项检查都实际运行。

## 多项任务都显示 `blocked`，先看哪里？

报告中还能看到三项准备工作。它们由默认检查自动安排，不要把这些名称写入 `pipelines`。

1. `workspace:validate` 先核对项目根目录、工作区包和输出目录。
2. `core:analyze` 查找各份配置负责的源码，分析依赖，确定由哪个检查器执行。
3. `graph:materialize` 把检查器将要读取的配置写入 `.limina/`。

如果准备失败，依赖它的任务会显示 `blocked`。例如，第二步失败时，先看分析报错提到的文件或检查器。可以用 `pnpm exec limina check --issues --task core:analyze` 查看归在该步骤下的问题。没有匹配项时，去掉 `--task` 查看完整报告。

普通 TypeScript 或 Vue 项目准备好完整的配置后，图、源码和覆盖检查就可以与声明构建并行。即使编译器报错，你仍可能看到其他检查的结果。只要有任务失败，整次检查就会失败。

有 Astro 或 Svelte 检查目标时，默认检查中的框架类型检查需要等声明构建成功。涉及 Svelte 时，如果必须先生成上游声明，Limina 会先准备构建这些声明需要的配置，构建成功后再补齐其余配置。上游构建失败会阻塞依赖它的检查。

## 为什么没有看到包检查？ {#任务总览}

默认检查关心的是你的项目和源码。下面三项可以单独运行，也可以加入[命名流水线](./config/pipelines.md)。配置了 `package.entries` 也不会自动增加默认任务。

| 额外任务        | 什么时候用                                   | 执行前要准备什么                                             |
| --------------- | -------------------------------------------- | ------------------------------------------------------------ |
| `graph:prepare` | 想单独刷新磁盘上的检查器配置                 | 确定入口和源码配置。平时运行 `check` 会自动准备所需文件。    |
| `package:check` | 想知道构建后的包入口、类型和导入路径是否可用 | 配置 `package.entries`，先构建，再核对所选工具是否实际运行。 |
| `release:check` | 发布前检查打包文件和工作区发布依赖           | 先准备可打包的输出。比较工作区依赖时还需要访问注册表。       |

想检查用户会安装到的文件，请从[构建和检查发布包](./build-and-package.md)开始。需要查命令的参数或保存记录的规则，见[命令行参考](./cli.md#limina-check-pipeline)。
