# 我该改哪份配置？

假设报告提到了 `scripts/tool.ts`。先看它是**没被选中**，还是**选中了却有错误**。这一步能帮你决定要改哪一个文件，有时连 Limina 的配置都不用动。

## 从报错找到要改的文件

| 你看到的现象                                | 先打开                                                              | 为什么                                                                                                                                  |
| ------------------------------------------- | ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| 脚本报 `TS2322`                             | `scripts/tool.ts`                                                   | 检查器已经读到了这行代码，先看赋值两边的类型。                                                                                          |
| 脚本报 `LIMINA_PROOF_UNCOVERED_SOURCE_FILE` | 应该负责这个脚本的 `tsconfig`                                       | 检查 `files`、`include` 和 `exclude`。有多份配置时，确认[入口能找到它](../concepts.md)。                                                |
| 想检查的整个包都没有出现                    | 工作区声明和 [`regions.scope`](./regions.md)                        | 先让包参与检查，之后才会选择里面的文件。                                                                                                |
| 希望漏掉 `.vue` 文件时也能收到提醒          | 框架的 `tsconfig` 和 [`regions.checkers`](./checkers.md#components) | 只要有源码配置激活了 `vue-tsc`，`.vue` 文件会自动进入默认 [`regions.source`](./source-boundary.md) 边界；同时需要安装能理解组件的工具。 |
| 代码导入 `@acme/ui`，却提示没有权限         | 导入方最近的 `package.json`                                         | 通常先给使用它的包声明依赖。需要共享根依赖时再看[导入授权](./source-checks.md#importauthority)。                                        |
| 检查通过了，安装后却找不到类型              | 打包目录里的 `package.json`                                         | 看类型入口能否指向[实际交付的声明文件](../build-and-package.md)。                                                                       |

如果还不清楚报告指的是哪一种情况，先[展开这次检查的记录](../built-in-tasks.md#issues)。

## 什么时候需要编辑 Limina 配置？

[接入已有项目](../existing-project.md)时可以从 `defineConfig({})` 开始。默认检查已经包含文件覆盖、导入、项目引用和相应的类型检查。下面的设置只在你有具体需求时添加。

### 改变检查的范围

- 从其他目录运行、选用不同环境的规则或控制缓存，先看[配置文件、查找顺序和默认值](./config-file.md)。
- 决定哪些包参与、哪些子目录单独处理，使用 [`regions.scope`](./regions.md)。
- 决定哪些文件需要检查覆盖，使用 [`regions.source`](./source-boundary.md)。还需要决定由谁检查时，查看 [`regions.checkers`](./checkers.md)。
- 一个具体文件有理由留在范围内但暂时不检查，使用 [`proof.allowlist`](./proof-allowlist.md)。

### 让团队约定在每次检查中生效

- 控制跨包相对导入、共享依赖或查找未使用的文件，查看 [`source`](./source-checks.md)。
- 限制浏览器代码能导入哪些包，或规定哪些项目不能相互引用，查看 [`graph.rules`](./graph-rules.md)。定义规则后，还要在负责源码的 `tsconfig` 上使用对应标签。

### 安排检查步骤和交付文件

- 组合构建脚本与内置任务，查看 [`pipelines`](./pipelines.md)。需要限制同时运行多少项工作，查看 [`concurrency`](./execution.md)。
- 声明哪些已构建目录需要检查，使用 [`package.entries`](./package-checks.md#entries)。比较打包内容和已发布的工作区依赖，查看 [`release`](./release-checks.md)。两项检查都需要单独运行。

## 在 tsconfig 里看到 liminaOptions 是怎么回事？

有些设置属于某一个 TypeScript 项目。比如脚本可以用 Node.js 内置模块，浏览器应用不能。可以在 `limina.config.mjs` 定义一次规则，再在浏览器的 `tsconfig` 里用 `liminaOptions.graphRules` 选中它。

同样，只有涉及某个项目时才需要指定[共用声明由谁检查](../concepts.md#选择声明的配置上下文)、[生成代码需要的引用](../import-resolution-to-declaration-build-graph.md#implicit)或[生成库文件的目录](../build-and-package.md#outputs)。这些设置写进你维护的源码配置。运行 `pnpm exec limina check` 后，Limina 会重新准备 `.limina/` 中需要的文件。
