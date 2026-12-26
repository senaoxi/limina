# 哪些文件需要检查器覆盖？

新增文件后，运行 `pnpm exec limina proof check`。Limina 在[激活区域](./regions.md)内独立列出需要检查的文件。即使所有 TypeScript 项目的 `files` 和 `include` 都漏掉了新建的 `scripts/tool.ts`，Proof 也能找到它。

## 必须覆盖的文件

| 生效条件            | 文件后缀                                                   |
| ------------------- | ---------------------------------------------------------- |
| 始终生效            | `.ts`、`.tsx`、`.d.ts`、`.mts`、`.d.mts`、`.cts`、`.d.cts` |
| 启用 `vue-tsc`      | `.vue`                                                     |
| 启用 `astro`        | `.astro`                                                   |
| 启用 `svelte-check` | `.svelte`                                                  |

显式配置[具名检查器](./checkers.md)，或在激活的源码配置上通过[框架推断](./checkers.md#框架推导)选中它，都会让相应主后缀在所有激活区域内生效。仅安装框架依赖或共享框架检查器的声明构建任务不会启用该后缀。`types.d.mts` 这样的文件只计一次。

检查器入口必须能到达直接管辖该文件的源码配置。单靠一次传递导入让文件进入 TypeScript 程序，仍然会漏掉这层覆盖。若 `LIMINA_PROOF_UNCOVERED_SOURCE_FILE` 指向应当检查的文件，先检查入口的 `references` 和源码配置的 `files`、`include`、`exclude`。修复后再跑一次 Proof，然后运行 `pnpm exec limina check` 查看检查器实际给出的类型诊断。

直接管辖的文件缺失，或当前项目的检查器按生效配置无法处理它时，Proof 和 Graph 都会报错。例如，即使另一个项目启用了 `vue-tsc`，把 `Other.vue` 写进 Svelte 项目的 `files` 仍会失败。应当把这条记录移到 Vue 项目。添加 Proof 例外无法让无效输入通过检查。

## 点目录和输出目录 {#dot-segments}

当治理树通过某个点目录接纳了配置，Proof 就能检查该目录里的文件。例如，已选中的解决方案引用了 `docs/.vitepress/tsconfig.json`，Proof 就能找到漏掉的 `docs/.vitepress/theme/panel.ts`。更深层的点目录仍须单独满足准入条件。依赖树、托管产物和 VitePress 缓存及构建目录不参与清点。

[生效的输出目录](./regions.md#output-directories)下的文件都不计入 Proof，放在其中的手写文件也一样。若某个项目直接选中这些文件，Limina 会报告[源码越界](../troubleshooting.md#output-directory)。添加 Proof 例外无法解决这种冲突。

## 编译器扩展管辖的文件

启用 `allowJs: true` 的源码配置可以直接纳入 `scripts/tool.js`。Proof 不会主动查找漏检的 JavaScript 文件。一旦配置纳入该脚本，区域与包边界、[Source 规则](./source-checks.md)和可选的[入口祖先约束](./proof-allowlist.md#ancestor-entry)都适用。框架额外开启的后缀同理。声明文件可以按声明上下文规则共享。同一个实现文件若由多份源码配置直接管辖，项目解析阶段就会报告冲突。

## 发现未覆盖的文件后怎么办

先检查文件应该归哪个项目管辖。将它纳入对应项目，或为有意保留的缺口添加[带原因的例外](./proof-allowlist.md)。从自动发现中排除某个检查器入口后，其文件仍在必查清单中。需要让整个包或包作用域退出治理时，使用[区域排除规则](./regions.md)。
