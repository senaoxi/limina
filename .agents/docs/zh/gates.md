# 仓库门禁

[English](../gates.md) | [简体中文](./gates.md)

私有 [`@limina/gates`](../../../packages/gates/package.json) workspace 负责可执行的仓库治理：许可证策略与 dependency-review 一致性、bundled-license 证据、提交约定、文档隐私、发布准入／产物检查，以及 ESLint 规则。仓库检测模块集中在此；根脚本、钩子与配置负责集成入口。产品 graph/source/proof/package detector 保留原有产品归属。

## 归属与自举

私有 [Astro fixture 读取器](../../../packages/gates/src/test-support/astro-toolchain.mjs)通过明确的 `@limina/gates/test-support/astro-toolchain` 导出提供共享验证支持。它消费调用方传入的包 resolver，不导入任一产品。其 ESM 实现直接运行；bootstrap 为 typed consumer 生成声明，不连接它们的源码 checker 组件。[工具链策略](./technology-stack.md#astro-测试基线与兼容性下限)负责基线选择和最低版本维护。

[许可证数据](./license-policy.md)只有一个 Markdown owner。[Marked 解析](../../../packages/gates/src/licenses.ts)由构建时的 [bundle 守卫](../../../packages/gates/src/license-policy.ts)与[配置比较](../../../packages/gates/src/repo.ts)共享；YAML 解析使用已接入的 `yaml` 包。暂存区检查器直接解析 index 内容，不导入缓存的工作区列表。

[提交规则](../../../packages/gates/src/commit/config.mjs)、[消息入口](../../../packages/gates/src/commit/message.ts)、[隐私扫描器](../../../packages/gates/src/privacy/index.ts)、[发布模块](../../../packages/gates/src/release/release.ts)与 [ESLint 配置](../../../packages/gates/src/eslint/general.ts)位于同一个私有包中。第三方引擎、catalog 与 release-age／security 控制保留既有版本和 authority。外部服务检查及 audit／报告步骤仍由对应 workflow 持有。

`build:tools` 在产品分发文件尚不存在时就通过[源码 CLI](../../../packages/limina/bin/limina.js) 启动。启动器用 `--import` 把包内解析出的 `tsx` 加载器交给 Node。这样即使冻结工作区的临时目录过长，超出 `tsx` 命令的 Unix 套接字路径上限，自举和公开声明检查也可以运行。构建工具通过门禁包导出消费许可证守卫；门禁包不依赖构建工具或任一产品。该包不属于公开发布组，也不进入已发布产品清单。提交与隐私入口使用 Node 原生 TypeScript 支持，依赖安装后无需生成的 `dist` 文件即可运行。发布／ESLint 导出使用编译产物。

`limina build packages/build-tools` 按依赖顺序构建两个私有包。保留[构建工具的 source 条件](../../../packages/build-tools/tsconfig.json)，让许可证模块在全新检出时也能解析到[门禁源码](../../../packages/gates/tsconfig.lib.json)。两个源码叶都声明 `liminaOptions.outputs`。在[根配置](../../../limina.config.ts)的 `package.entries` 中登记两个 `dist` 目录并保留 `checks: []`，以标明私有产物位置并跳过发布检查。干净构建必须在打包器加载插件之前生成门禁的许可证模块及其声明。

门禁包的 TypeScript scope 与根／构建工具中的 typed consumer 使用同一个 build checker。集中模块后，这些 scope 之间形成声明关系；同一个内部声明 component 必须具有同一个 checker owner。修改 checker 路由时保持这一关系，不绕过 graph validation。

## ESLint 结构策略

[根 flat config](../../../eslint.config.mjs)依次组合编译后的共享[通用配置](../../../packages/gates/src/eslint/general.ts)、明确的[根 presets](../../../packages/gates/src/eslint/presets/root.ts)与仓库覆盖。两个产品的 `src/**/*.ts`（包括声明文件）显式关闭 `complexity`、`max-depth`、`max-lines`、`max-lines-per-function` 与 `max-params`。局部类型、自然参数和内聚状态分支不应仅为满足数字预算而引入转发文件或参数包，不再保留逐文件产品预算例外。

仓库测试覆盖位于脚本／工具覆盖之后，即使工具测试同时匹配脚本 glob，也保留共享测试规则和 portable-path 断言守卫。脚本与工具的 warning 预算保留既有范围，并在配置指定时排除空行／纯注释行；它们不成为产品源码限制。当前 [lint pipeline](../../../limina.config.ts)显式传入根配置，未设置 `--max-warnings`；改变调用层 warning 策略时必须重新审查这些范围。既有 fixture 与生成输出忽略保持各自 authority。

共享配置继续在相应范围内负责未使用代码、类型导入、错误与过期 disable 检查；[portable-path plugin](../../../packages/gates/src/eslint/plugins/portable-path-plugin/rules/portable-path-comparison-rule.ts)负责测试路径比较。此策略不引入新的 type-aware preset。包导入授权仍由[source checking](../../../packages/limina/src/source-check/source-import-validation.ts)负责，运行时相对导入循环及 scheduler／materialization 能力限制由[架构守卫](../../../packages/limina/src/__tests__/architecture-boundaries.spec.ts)负责，workspace-only export 删除由[发布 hook](../../../packages/limina/packagePlugin.ts)负责。规模规则不能替代这些检查。

配置链变化后，遵循[当前源码自举与验收](./development-workflow.md#设置与构建)。检查代表文件的最终配置并实际运行允许／拒绝 lint 样例；仅计算配置不能证明 lint 通过。

## 提交与 CI 入口

| 入口                                                        | 审查输入与行为                                                                                            |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `pnpm run gates:check`                                      | 检查工作区 Markdown 策略与 dependency-review YAML；CI quality action 必需执行。                           |
| `pnpm run gates:staged`／跟踪的 `pre-commit`                | 从 Git index 读取两个文件，要求许可证集合相等，并执行 `git diff --cached --check`。缺失或无效输入均失败。 |
| `pnpm run commit:check <message-file>`／跟踪的 `commit-msg` | 按 Git cleanup 语义执行既有 commitlint 约定，不改写消息。                                                 |
| `pnpm run docs:privacy`                                     | 执行既有文档扫描器；`--built` 与 `--context-records` 保留原有作用域。                                     |
| `pnpm run release:check-tag`                                | 通过发布入口执行 tag／源码发布组／checkout／main 祖先关系守卫。                                           |

未暂存的修复不能使无效的暂存策略通过；顺序不同但集合相同的列表可以通过。检查不暂存文件、不修改 HEAD、不修复配置，也不要求已经存在首次 commit。关联 worktree 与 `GIT_INDEX_FILE` 使用 Git 自身的 index 选择机制。Husky 安装、显式 `HUSKY=0` 与 Git 钩子绕过行为保持原生；CI 独立于本地钩子执行工作区门禁。

提交文案的可读性属于[提交约定](../../../.github/commit-convention.md#subject-and-body)。共享 commitlint 规则限制正文与 footer 的每行长度，计入 bullet 前缀、`BREAKING CHANGE: ` 首行和 footer 续行。直接检查原始行，防止 URL 豁免或 issue reference 的 parser 分类绕过上限。作者应精简正文条目或拆分其要点，并在词间换行 footer 文案；校验器拒绝超长行，不自动改写消息。[Git 钩子测试](../../../scripts/git/hooks.spec.ts)覆盖边界内接受／超限拒绝、Unicode 与 CRLF 输入、URL／reference 场景，以及拒绝真实提交时保留 HEAD 和 index。

这些属于机械检查。[依赖准入](./dependency-admission.md)、许可证义务、语义审查和[最终验收](./development-workflow.md#验证与交付)仍适用于交付或获授权提交前。

## 回归归属

[暂存区门禁测试](../../../packages/gates/src/commit/staged.spec.ts)执行真实的 Git 拒绝／接受提交，覆盖 index authority、损坏输入以及 HEAD／index／工作区保持不变。既有 [Git 钩子](../../../scripts/git/hooks.spec.ts)、[发布](../../../scripts/release/publication.spec.ts)、[Tag CLI](../../../scripts/release/check-tag-cli.spec.ts)、[Workflow](../../../scripts/release/workflow.spec.ts)和[隐私](../../../scripts/docs/privacy.spec.ts)测试保留进程与集成边界，并消费该包。包内 ESLint 测试保留已有 parser／规则回归。[根配置测试](../../../packages/gates/src/eslint/__tests__/root-config.spec.ts)使用实际根配置，覆盖内聚产品代码、脚本／测试覆盖顺序、正确性检查、portable path 和既有排除范围。根 `test:tooling` 执行这些测试。

根配置测试中的生产代码规模用例使用 30 秒预算，因为首次真实 lint 还会初始化根配置、Prettier worker 和 TypeScript project service。[Windows / Node 22 失败日志](https://github.com/senaoxi/limina/actions/runs/41402156307/job/125136109658)在该首例耗尽原有 10 秒预算。保留实际 lint 诊断，以及全部规模、正确性、import、path 和忽略范围断言；不得通过禁用 project service 或 lint 规则规避启动成本。其他用例保留默认 10 秒预算，测试池保留两个 worker。本地可用受控的慢配置加载触发此失败，但不证明原生 Windows 耗时。

Fixture 仓库在暂存基线前忽略已安装的 `node_modules`。Git 可能将 Windows 目录 junction 遍历为依赖文件，而 POSIX 目录符号链接本身也可能进入 index。暂存区门禁回归检查 Git 的实际 index 中不存在运行依赖，使提交只测试 fixture 自己持有的输入。真实钩子和暂存空白检查保持启用。
