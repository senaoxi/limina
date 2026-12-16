# 选择哪些文件应该被检查

省略 `regions.source` 时，Limina 会默认治理标准 TypeScript 文件，并根据工作区中处于激活状态的框架语义检查器自动纳入对应框架的主组件后缀（`.vue`、`.svelte` 或 `.astro`）。只有在需要额外强制覆盖特定文件、完全接管源码边界，或排除生成文件与测试夹具目录时，才需要编辑 `regions.source`。

例如，保留默认范围的同时，额外要求 `scripts/` 下的 JavaScript 脚本也必须获得覆盖：

```js
import { defineConfig } from 'limina';

export default defineConfig({
  regions: {
    source: {
      include: ['...', 'scripts/**/*.mjs'],
    },
  },
});
```

保存后运行 `pnpm exec limina proof check`。如果某个文件被列为未覆盖，说明 Limina 已在 `regions.source` 内找到它，但没有任何检查器覆盖。下一步应检查负责该文件的 `tsconfig` 和检查器。要限制文件能从哪些包导入，另看[源码检查](./source-checks.md)。

| 设置                                          | 你在决定什么                           |
| --------------------------------------------- | -------------------------------------- |
| `regions.source.include` 和 `exclude`         | 哪些文件应该有人检查                   |
| TypeScript 的 `files`、`include` 和 `exclude` | 某个项目从哪些文件开始检查             |
| `source`                                      | 怎样检查导入、包依赖和可选的未使用代码 |

## `include`

- **类型：** `string[]`

`include` 使用通配模式选择必须被检查器或允许清单覆盖的源码文件。省略时，Limina 展开默认源码集合；显式配置会替换默认集合，如需保留默认项，可以像上例一样在数组中写入 `...`。

`include` 和 `exclude` 都必须是非空字符串数组，且各自最多使用一次 `...`。

手写模式从 Limina 选定的项目根目录（`config.rootDir`）算起。例如，`packages/**/src/**/*.ts` 会选中 `packages/ui/src/index.ts`。可以用 `../` 指向根目录外已纳入工作区的包。模式只筛选各已激活包中发现的文件，无法把未参与的包或已隔开的目录重新加进来。

::: details 默认 `include` 通配模式集合（`...`）

- 始终包含：`**/*.ts`、`**/*.tsx`、`**/*.d.ts`、`**/*.cts`、`**/*.d.cts`、`**/*.mts` 和 `**/*.d.mts`。
- 当工作区中至少有一份受管源码配置持有对应冻结语义权威（通过显式 `regions.checkers` 或[直接 `tsconfig` 推导](./checkers.md#框架推导)）时自动追加：`**/*.vue`（`vue-tsc`）、`**/*.svelte`（`svelte-check`）和 `**/*.astro`（`astro`）。
  :::

框架主后缀推导只读取已激活源码配置的冻结语义权威。仅在 `package.json` 中安装框架依赖、或纯 TypeScript 项目仅因声明构建共享而由 `vue-tsc` 执行构建，都不会将 `.vue`、`.svelte` 或 `.astro` 加入默认源码边界。

### 点路径段 {#dot-segments}

默认集合从每个[激活包根](./regions.md)开始匹配。与 TypeScript 查找输入文件的规则一致，通配符不能匹配文件名或目录名开头的点。每一层点路径段都要单独匹配。要从当前目录递归选择 TypeScript 文件，请写 `./**/*.ts`。`regions.source.include` 不会把单独的 `.` 展开为文件模式。

| 模式                    | 命中                                  | 跳过                               |
| ----------------------- | ------------------------------------- | ---------------------------------- |
| `**/*.ts`               | `src/main.ts`                         | `src/.helper.ts`、`.tools/task.ts` |
| `.tools/**/*.ts`        | `.tools/task.ts`                      | `.tools/.cache/inner.ts`           |
| `**/.tools/.cache/*.ts` | `app/.tools/.cache/inner.ts`          | `app/.tools/.cache/.local.ts`      |
| `*.tools/**/*.ts`       | `.tools/task.ts`、`web.tools/task.ts` | `.web.tools/task.ts`               |

最后一行的首个 `*` 可以匹配空串，紧接着的字面量 `.` 就能匹配首字符。`src/.*.ts` 可选中点文件，`.*/**/*.ts` 可选中首层点目录里的源码。排除模式和 `!**/inner.ts` 这样的反向模式在点目录内依然生效。

保留默认集合时，Proof 接受检查器已经覆盖的隐藏 TypeScript 文件和活跃框架组件，例如 `.vitepress/theme/main.ts` 或 `.astro/types.d.ts`。文件必须在激活区域内且未被排除，实现文件仍要检查重复归属。若希望检查器漏掉文件时也能得到报告，可写 `include: ['...', '.vitepress/theme/**/*.ts']`。也可以直接选中 `.astro` 和 `.svelte-kit` 下的文件，无需替换默认排除集合。

### 辅助文件与 Vue 额外扩展后缀的按需覆盖

当 `regions.source.include` 省略或包含 `...` 时，Limina 对辅助 JavaScript/JSON 文件（`.js`、`.jsx`、`.mjs`、`.cjs`、`.json`）以及 Vue 源码配置额外开启的扩展后缀（如 `vitePressExtensions: ['.md']` 或 `petiteVueExtensions: ['.html']`，扣除必需主后缀）实行**按需覆盖**：

- 未被任何 `tsconfig` 覆盖的这类文件**不会**报 `LIMINA_PROOF_UNCOVERED_SOURCE_FILE`（除非你显式将其写进 `regions.source.include`）。
- 已被 `tsconfig` 覆盖的这类文件，只要位于已激活的 [`regions.scope`](./regions.md) 内且未命中 `regions.source.exclude`（或 `regions.source.include` 中的 `!` 反向排除模式），**不会**报 `LIMINA_PROOF_SOURCE_BOUNDARY_MISMATCH`。
- 非声明按需覆盖文件（如 `.js`、`.mjs`、`.json` 或 `.md`）仍参与重复图归属检查（`LIMINA_PROOF_DUPLICATE_GRAPH_COVERAGE`）；仅声明输入文件（`.d.ts`、`.d.mts`、`.d.cts`）允许跨配置共享。

如果显式配置了**不含** `...` 的 `regions.source.include`，自动框架主后缀与按需覆盖放行会同时关闭，`proof check` 将严格按手写的 `include` 列表作为精确源码边界。

`regions.source` 只改变 Limina 期望获得覆盖的文件，仍需由合适的 `tsconfig` 与兼容检查器实际包含它们。框架设置见[把框架组件加入检查](./checkers.md#components)。

## `exclude`

- **类型：** `string[]`

`exclude` 是不进入被治理源码集合的目录或通配模式。它适合排除测试夹具、生成代码和其他不应作为被检查源码的文件。省略时，Limina 使用默认排除集合。例如，只需要额外排除生成目录时：

`limina.config.mjs`：

```js
import { defineConfig } from 'limina';

export default defineConfig({
  regions: {
    source: {
      exclude: ['...', 'packages/**/src/generated/**'],
    },
  },
});
```

显式配置 `exclude` 会替换默认排除集合。像上例一样保留 `...`，就能保留默认排除规则，并在数组中追加自己的排除模式。没有 `...` 时，默认文件过滤集合不会展开；治理区域边界、固定发现忽略（`.git`、`.limina`、`node_modules`）和已验证的输出目录仍约束工作区发现。

::: details 默认排除集合（`...`）

- 包管理器依赖目录：`node_modules`、`bower_components`、`jspm_packages`。
- VitePress 缓存和构建目录（`.vitepress/cache`、`.vitepress/dist`），显式选择 `.vitepress` 时也生效。
- 来自 `package.entries` 和当前可见 `liminaOptions.outputs` 声明的已验证输出根。
  :::

Limina 的内置检查不读取 `.gitignore`。即使 Git 忽略了 `generated/`，其中匹配的文件也需要覆盖。要把它们移出源码边界，可以使用 `regions.source.exclude` 或声明输出根。

声明 `liminaOptions.outputs: {}` 就会把相对该源码配置的 `./dist` 作为输出根。显式填写 `outDir` 时则使用指定路径。没有 `outputs` 声明或包条目输出时，Limina 不会仅因目录名为 `dist` 就推断输出。输出路径只作用于声明它的配置或包条目，不会扩展成全局同名目录排除。

`liminaOptions.outputs.outDir` 相对于声明它的源码配置。Limina 只从结构可达、且尚未位于无条件包条目输出内的 `tsconfig` 读取它；在稳定的工作区输出计算中，该 `tsconfig` 保持可见时，声明才继续生效。

## 排除文件时要同步检查 `tsconfig`

`regions.source.exclude` 只改变 Limina 的源码治理集合，不会改写检查器的 `files`、`include` 或导入后纳入的文件。若检查器或生成图仍覆盖这些文件（包括命中 `exclude` 的 `.js`/`.mjs`/`.json` 等按需覆盖文件），`proof check` 会报告 `LIMINA_PROOF_SOURCE_BOUNDARY_MISMATCH`：两边描述的文件集合不同。

例如，`packages/core/src/generated/runtime.ts` 被源码边界排除，但仍在 `tsconfig.lib.json` 的有效文件集合中，单独添加排除项并不能解决覆盖问题。应按文件的实际用途选择：

- 它属于项目源码：保留在 `regions.source` 中，并让一个源码叶子配置拥有它。
- 它不属于本次治理：同时调整相关 `tsconfig` 的覆盖范围，并留意导入是否会把它重新带入检查器。
- 它留在治理范围内，却有意没有普通覆盖：使用带原因的[覆盖证明允许清单](./proof-allowlist.md)。

覆盖允许清单只解释未覆盖文件，不用来消除边界外仍有检查器覆盖的问题。
