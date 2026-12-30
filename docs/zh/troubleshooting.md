# 按报错排查问题

## 先定位失败任务

如果终端只有任务名，先[展开这次失败的记录](./built-in-tasks.md#issues)。如果好几项都显示 `blocked`，先读报告开头的准备错误。修改自己维护的文件，重新运行原命令。`.limina/` 下生成的配置会被重写。

| 我遇到的情况                                         | 先检查什么                                                                                                  |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| 新文件报 `LIMINA_PROOF_UNCOVERED_SOURCE_FILE`        | [哪份配置应该包含它](#uncovered)                                                                            |
| `LIMINA_PROOF_ANCESTOR_ENTRY_MISSING`                | [查找能覆盖全部成员的关联入口](#mismatch)                                                                   |
| 一个实现文件有多份配置负责，或共用的声明需要选择配置 | [分别指定项目的文件范围](./concepts.md)                                                                     |
| 相对路径越过包边界，或包名导入缺少授权               | [相对路径](#relative)和[依赖声明](#unauthorized)分别处理                                                    |
| `LIMINA_GRAPH_WORKSPACE_IMPORT_UNRESOLVED`           | [检查器把包入口解析到了哪里](./import-resolution-to-declaration-build-graph.md#unresolved-workspace-import) |
| `Generated project reference cycle`                  | [两个项目是否都在等对方先构建](./why-import-is-not-references.md)                                           |
| 组件没有参与检查，或者只看到编译器退出码             | [框架依赖](#framework)和[编译器原始诊断](#checker-build-diagnostics)                                        |
| 导入 JSON 出现 `TS6307`                              | [如何明确包含 JSON](#json)                                                                                  |
| pnpm 拒绝把依赖装到根目录                            | [是否应在工作区根安装](#pnpm-root)                                                                          |
| 源码项目选中了输出目录中的文件                       | [如何分开存放源码和产物](#output-directory)                                                                 |
| `regions.scope.exclude` 报错                         | [规则有没有匹配到目标包目录](#regions)                                                                      |

## 改了文件，为什么还看到旧报告？

`--issues` 不会重新运行检查，它读取选定治理根保存的检查记录。最新已登记的检查未完成、被中断或记录损坏时，查询不会退回旧问题。配置加载等发生在尝试登记之前的错误，可能保留上一份完成记录，因此还应核对记录时间与本次终端错误。查询范围和参数见[问题查询](./cli.md#limina-check-pipeline)。

## 新增文件后出现 `LIMINA_PROOF_UNCOVERED_SOURCE_FILE` {#uncovered}

这表示文件在期望检查的源码范围中，但没有获得要求的覆盖。如果刚才运行的是默认检查，先用 `pnpm exec limina check --issues --task proof:check --verbose` 找到文件路径，再根据文件用途处理：

- 应由现有配置检查：检查该 `tsconfig` 的 `files`、`include` 和 `exclude`，把文件纳入合适的源码配置。
- 需要单独的类型环境：准备独立源码配置，并让已选 `tsconfig.json` 入口能够通过聚合引用找到它。
- 如果整个包或作用域都要退出治理，请检查 [`regions.scope`](./config/regions.md)。
- 对于有意保留的缺口，请在[允许清单](./config/proof-allowlist.md)里填写文件或 glob 和原因。

例如，只包含 `src` 的项目可能漏掉 `limina.config.mts` 本身。请[补齐覆盖或记录例外](./existing-project.md#config-coverage)。

## 没有满足条件的祖先入口 {#mismatch}

启用 [`proof.requireAncestorEntry`](./config/proof-allowlist.md#ancestor-entry) 后，查看 `LIMINA_PROOF_ANCESTOR_ENTRY_MISSING` 给出的源码配置、公共目录和候选入口。检查配置是否直接纳入了入口目录以外的脚本，包括通过 `allowJs` 纳入的 JavaScript。

请在公共目录或其祖先目录添加引用该项目的 `tsconfig.json`，或将文件分给合适的配置。附近无关的入口无法解决此问题。修改后重跑 `pnpm exec limina proof check`。

## 相对导入跨过包边界 {#relative}

`LIMINA_SOURCE_RELATIVE_IMPORT_ESCAPES_SCOPE` 表示相对导入跨过了最近的 `package.json` 所划定的包边界。查看报告中的导入文件、目标文件和两侧清单。如果确实是在使用另一个包，应让提供方暴露公开入口，在使用方的 `package.json` 声明依赖，并改用包名导入。更完整的说明见[源码检查](./monorepo-constraints.md)。

## 包导入没有获得授权 {#unauthorized}

`LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED` 表示导入无法由源码所属包的依赖声明或适用授权解释。查看报告中的包名和清单路径，优先在实际使用该依赖的包中声明它。确实需要共享根目录依赖的场景，再阅读[导入授权](./config/source-checks.md#importauthority)，按需要配置有限的授权。
如果看到 `LIMINA_SOURCE_PACKAGE_SUBPATH_NOT_EXPORTED`，请检查[提供方的 `exports`](./config/source-checks.md#workspace-subpaths)。在使用方声明依赖不会让私有子路径变成公开入口。

## 框架检查器缺少依赖或源码未覆盖 {#framework}

先根据报错检查 Vue、Astro 或 Svelte 检查器及其依赖是否位于对应执行范围。Astro 项目还需要提前生成框架类型。

具名或自动推断的框架检查器会让[相应主后缀](./config/source-boundary.md)在所有激活区域内生效。若组件未覆盖，请检查入口能否到达源码配置、选中了哪个框架，以及该配置是否直接包含这个文件。

## 检查器构建失败，但摘要没有具体诊断 {#checker-build-diagnostics}

`limina check` 的摘要或保存的问题记录可能只显示失败的检查器和退出码，没有给出编译器的具体诊断。可以运行下面的命令，重新执行适用的内部声明构建并查看输出：

```sh
pnpm exec limina checker build
```

这个命令会重新运行构建型检查器，可能更新 `.limina/` 下的生成文件和缓存，不会构建生产产物。如果工作区或图准备先报错，应先处理该错误，再查看检查器输出。

## pnpm 提示工作区根目录安装限制 {#pnpm-root}

看到 `ERR_PNPM_ADDING_TO_ROOT` 时，先看你想在哪个目录运行检查。如果要一起检查整个工作区，在根目录运行 `pnpm add -D -w limina@latest`。其中 `-w` 表示要把依赖写入根目录的 `package.json`。如果只检查某个子包，进入该包目录运行 `pnpm add -D limina@latest`。

## 接入 Limina 后导入 JSON 报 `TS6307` {#json}

如果 `checker:build` 的 TypeScript 输出报告导入的 JSON 没有列在项目文件列表中，先检查负责该源码的 `tsconfig` 是否显式包含这个 JSON。

例如，单包 ESM 项目中有以下文件：

`src/index.ts`：

```ts
import settings from './settings.json' with { type: 'json' };

export const name = settings.name;
```

`src/settings.json`：

```json
{ "name": "demo" }
```

`tsconfig.json`：

```jsonc
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "types": [],
    "resolveJsonModule": true,
  },
  "include": ["src/**/*.ts"],
}
```

这里的 `resolveJsonModule` 让 TypeScript 可以解析导入，但 `include` 只选择 `.ts` 文件。这份配置没有启用 `composite`，直接检查类型时可能通过。Limina 生成的声明构建配置启用 `composite` 并使用明确的文件列表，在这种布局下，构建可能报告 JSON 的 `TS6307`。实际结果还受文件位置、输出路径和 TypeScript 版本影响，并非每个 JSON 导入都会触发此错误。

要处理这个例子，先将 JSON 加入源码 `tsconfig` 的 `include`，保留其他编译选项：

`tsconfig.json`：

```jsonc
{
  "include": ["src/**/*.ts", "src/settings.json"],
}
```

JSON 不在 Proof 必须覆盖的文件集合内。修正编译器输入后，重跑 `pnpm exec limina check`。直接纳入的 JSON 文件仍须遵守包作用域和已启用的入口祖先约束。

## 源码项目选中了输出目录中的文件 {#output-directory}

当 `LIMINA_GRAPH_SOURCE_PACKAGE_SCOPE_MISMATCH` 的详情中出现 `output directory` 时，查看 `declared by` 标出的项目或包检查条目。例如，`tools/tsconfig.json` 选中了 `product/manual.ts`，而 `producer/tsconfig.json` 把 `../product` 声明为[输出目录](./config/regions.md#output-directories)。

- 如果是手写代码，请把文件移到源码目录，或另选专用的输出目录。
- 如果是生成的文件，请将它移出 `files` 列表或收窄 `include`。通过依赖包的公开入口导入时，仍可使用生成的声明。

## 排除包或包作用域时出现错误 {#regions}

### 排除规则缺少 `kind` {#regions-exclude-kind-is-required}

排除工作区成员用 `workspace-package`，排除嵌套清单所在的目录用 `nested-package`。每条规则都要明确填写 `kind`。若只想跳过自动发现的 TypeScript 入口，请使用 [`regions.checkers.auto.exclude`](./config/checkers.md#skip-auto-entry)。

### 排除规则未匹配精确治理候选 {#regions-exclude-no-match}

诊断格式为 `regions.scope.exclude[索引].include[条目索引] ("模式") does not match an exact governance candidate for kind '<kind>'.`，指明未匹配的规则与 `include` 条目；若未命中的 `nested-package` 条目实际指向了工作区成员包或嵌套工作区根，诊断还会列出对应目录路径。根据诊断检查三点：

1. `kind` 与候选类型一致（工作区成员用 `workspace-package`，激活包内的嵌套清单目录用 `nested-package`）。
2. 对于 `workspace-package` 或 `nested-package`，`include` 选择相对于 `config.rootDir` 的候选词法目录，必要时包含 `../`，而不是包名或配置描述文件路径。
3. 该目录不是 `node_modules`、`.git`、`.limina` 或明确配置的输出目录等固定发现排除项。

例如，要选择根目录位于 `packages/playground` 的激活包，应使用 `kind: 'workspace-package'` 和 `include: ['packages/playground']`。

### 多条排除规则匹配同一治理候选 {#regions-exclude-overlap}

诊断以 `Multiple regions.scope.exclude rules match` 开头，并列出候选的 `kind` 和路径。让同一 `kind` 的模式互不重叠；规则顺序不会决定哪条 `reason` 生效。

嵌套工作区根（`pnpm-workspace.yaml` 或具有自有 `workspaces` 字段的 `package.json`）不需要排除规则。它会自动停止当前包的遍历；边界下方被激活的包则各自启动独立的包治理任务。
