# 检查构建后的包入口和类型

你的测试直接导入 `src/index.ts`，用户安装后却只能读到包里的文件。如果 `exports` 指向 `./index.d.ts`，构建脚本却漏掉了它，你的测试可以全过，用户的编辑器仍然找不到类型。发布前运行 `limina package check`，可以从安装者的角度检查入口和类型，还能查出浏览器产物里残留的 Node 导入。

## 选择要检查的目录和工具

如果还没有用于发布的目录，请先[构建一个示例包](../build-and-package.md)。下面看已有构建脚本的项目怎样选目录和分析器。

先找到准备发布的目录。假设运行项目自己的构建命令后，你会从下面这个 `dist` 目录打包。

```text
packages/core/
  package.json
  src/index.ts
  dist/
    package.json
    index.js
    index.d.ts
```

这里有两份 `package.json`。打开 `dist` 里的那份，看它的入口路径是否能从这个目录找到对应文件。如果 `dist` 里只有编译后的 JavaScript，请先让项目的打包步骤生成完整的包。

把下面的 `package` 字段合并到工作区根目录的 `limina.config.mjs`，让 Limina 知道用哪个名字选择这个目录。

```js
import { defineConfig } from 'limina';

export default defineConfig({
  package: {
    entries: [{ name: '@acme/core', outDir: 'packages/core/dist' }],
  },
});
```

在工作区根先运行项目自己的生产构建，再按条目名称检查输出：

```sh
pnpm build
pnpm exec limina package check --package @acme/core
```

先看报告中三项默认检查的状态。打包时需要可用的 pnpm，Limina 会跳过打包脚本，因此需要提前构建好文件。

| 检查       | 检查哪些文件                                      | 遇到问题先看哪里                                     |
| ---------- | ------------------------------------------------- | ---------------------------------------------------- |
| `publint`  | 打包后的包清单和入口                              | `exports` 指向的文件是否真的打进包里                 |
| `attw`     | 打包后的运行时入口和类型                          | 使用者的解析方式能否找到配套声明                     |
| `boundary` | 整个输出目录下的 JavaScript，包括没被打进包的文件 | 浏览器代码是否导入 Node 模块，相对路径是否越出包目录 |

前两项需要另装工具。看到 `skipped` 时，即使命令成功退出，相应分析也没执行。若 CI 依赖这些结果，务必安装工具并核对报告。

例如，在安装 Limina 的单包项目中，可以安装当前源码版支持的两个分析器：

```sh
pnpm add -D 'publint@^0.3.0' '@arethetypeswrong/core@^0.18.3'
```

如果在 pnpm 工作区根目录安装，请加上 `-w`。安装后重新运行包检查，确认报告中的两项检查已经执行。

如果只打算排查浏览器导入，可以追加 `--tool boundary`。要检查 README、许可证和工作区依赖的发布内容，接着看[发布检查](./release-checks.md)。

## 报告入口或类型错误时，怎么修？

假设构建后留下了错误的类型入口和浏览器产物中的 Node 导入：

```jsonc
// packages/core/dist/package.json
{
  "name": "@acme/core",
  "version": "1.0.0",
  "type": "module",
  "exports": {
    ".": {
      "types": "./missing.d.ts",
      "import": "./index.js",
    },
  },
  "types": "./missing.d.ts",
}
```

```js
// packages/core/dist/index.js
import { readFileSync } from 'node:fs';

export const ok = true;
```

对这个输出运行 `limina package check --package @acme/core` 后，已启用且实际运行的 publint / ATTW 可以报告类型入口问题。具体诊断取决于工具版本和检查入口。根目录下的 `index.js` 默认按浏览器产物处理，因此边界检查也会报告 `node:fs` 导入。如果整个产物条目都面向浏览器，也可以显式设置 `boundary.environment: 'browser'`。

如果 publint 被禁用或因缺失而跳过，导出目标存在性仍未得到检查。边界扫描通过也不能替代类型解析检查；应同时查看每项工具的执行状态。

## `entries`

- **类型：** `PackageEntry[]`

`entries` 列出要检查的构建后包输出。每个条目都是独立的输出产物：多个条目可以同名，一个源码包可以产出多个条目，条目名称也不必等于源码包名。Limina 不会从这段配置推断或校验源码与输出之间的绑定关系。

`--package <name>` 选择全部同名配置条目。不带该选项时，Limina 根据已激活的包确定当前工作目录的归属，也支持 `config.rootDir` 外的路径。

如果所属包有名称，且名称命中配置条目，`package check` 会选择全部同名条目。未命中、所属包没有名称或当前目录不在激活包内时，则选择全部配置条目。附近未激活的 `package.json` 不能用来选择条目。`release check` 要求命中当前工作目录所属的具名激活包，不会回退到全部条目。

## `name`

- **类型：** `string`

`name` 是选择这个输出产物时使用的名称。CLI 的 `--package <name>` 会使用它。如果多个产物使用相同名称，会同时选中它们。

## `outDir`

- **类型：** `string`

`outDir` 相对于 `config.rootDir`，指向消费者实际安装到的构建后包目录，通常是 `packages/*/dist`。它可以包含 `../`，并指向外部激活包的输出。这个目录里应该有发布用的 `package.json`、`JavaScript` 和声明文件。`limina release check` 检查 `README.md`、`LICENSE.md` 和打包文件中的发布内容。

这个输出在工作区发现期间是无条件生效的输出根目录。它必须是专用输出目录：不能等于或包含 `config.rootDir` 或任何激活包根目录，也不能与 Limina 的 `.limina` 命名空间发生任一方向的包含。输出归属无效时，`workspace:validate` 会在包选择或产物操作开始前失败。

::: info 说明
每个 `outDir/package.json` 必须存在，并可解析为具有非空 `name` 的对象。内置清单检查拒绝 `dependencies`、`devDependencies`、`peerDependencies` 和 `optionalDependencies` 中残留的 `workspace:`、`link:`、`file:`、`catalog:` 说明符。可选分析器会补充元数据和解析检查；仅内置检查不等于验证完整 npm 清单。
:::

Limina 也会拒绝在 `exports` 根同时使用子路径键（如 `"."`、`"./foo"`）与条件键（如 `"import"`）。这些声明检查独立于可选工具的选择，不解析或枚举全部导出目标。

打包产物中的导出目标缺失检查委托给 publint。关闭或跳过 publint 时，目标存在性尚未检查，即使其余检查通过，也不能认为完整的发布契约已经通过。ATTW 检查运行时与类型的兼容性，不决定哪些入口应该公开，也不改变消费者图的结果。包检查不会自动选择全部工作区包或扩展 ATTW 的检查入口集合。

## `checks`

- **类型：** `Array<'publint' | 'attw' | 'boundary'>`
- **默认值：** `['publint', 'attw', 'boundary']`

`checks` 控制启用哪些工具：

- `publint`：检查消费者视角的包元数据和导出问题；
- `attw`：用 `Are The Types Wrong` 检查类型解析；
- `boundary`：扫描构建后的 `JavaScript` 导入，检查运行时和依赖边界。

`checks` 先决定基础工具集合。省略 `publint` 或 `attw` 时，保留这个集合。将工具显式设为 `false` 会从集合中移除它，设为 `true` 或对象则会把它加入集合。

CLI 的 `--tool` 只筛选最终已启用的工具，不能重新启用被关闭的工具。筛选后没有检查的条目不会运行。如果全部条目都没有检查，`package check` 会失败。

::: warning 注意
`publint` 和 `@arethetypeswrong/core` 是 Limina 的可选对等依赖。已启用的分析器未安装时，Limina 会把对应检查记为 `skipped`（已跳过），并继续其他包检查；即使用 `--tool` 单独选择它，仅发生跳过也不会让 `package check` 以非零状态退出。如果持续集成必须覆盖这两项检查，应显式安装并校验对应包。
:::

只有分析器包确实未安装时才会跳过。已安装包的入口、初始化、语法或传递依赖发生加载错误时，包检查会失败并保留加载错误。Limina 使用与导入分析器时相同的 ESM 来源和条件判断包是否存在。

## `publint`

- **类型：** `boolean | { strict?: boolean; level?: 'suggestion' | 'warning' | 'error' }`
- **省略时：** 由 `checks` 决定是否启用

`publint: true` 使用 Limina 默认配置启用 `publint`。`publint: false` 会在这个包条目里关闭 `publint`。对象形式会启用 `publint`，并修改传给 `publint` 的选项。

例如，`checks: ['boundary']` 且省略 `publint` 时，只运行边界检查；再添加 `publint: true` 才会同时启用 publint。`attw` 遵循相同规则。

### `publint.strict`

- **类型：** `boolean`
- **默认值：** `true`

`publint.strict` 控制 `publint` 的 `strict` 选项，默认开启。

### `publint.level`

- **类型：** `'suggestion' | 'warning' | 'error'`

`publint.level` 控制传给 publint 的最低消息级别。该级别返回的任何消息都会让此检查失败，包括 `warning`（警告）或 `suggestion`（建议）；它是报告阈值，不是仅警告而不失败的退出策略。

## `attw`

- **类型：** `boolean | { profile?: 'esm-only' | 'node16' | 'strict'; level?: 'warn' | 'error'; ignoreRules?: string[]; entrypoints?: string[]; includeEntrypoints?: string[]; excludeEntrypoints?: (string | RegExp)[]; entrypointsLegacy?: boolean }`
- **省略时：** 由 `checks` 决定是否启用

`attw: true` 使用 Limina 默认配置启用 `Are The Types Wrong`。`attw: false` 会在这个包条目里关闭它。对象形式会启用 `ATTW`，并修改 Limina 过滤选项和 `checkPackage` 入口选项。

### `attw.profile`

- **类型：** `'esm-only' | 'node16' | 'strict'`
- **默认值：** `'esm-only'`

`attw.profile` 控制 `Are The Types Wrong` 的检查配置档，常见值包括 `esm-only`、`node16` 和 `strict`。

### `attw.level`

- **类型：** `'warn' | 'error'`
- **默认值：** `'error'`

`attw.level: 'warn'` 把过滤后剩余的 ATTW 问题作为警告输出，不让此检查失败；默认 `'error'` 会失败。该选项不豁免 ATTW 找不到包类型时的硬失败，也不豁免分析器加载或执行失败。

### `attw.ignoreRules`

- **类型：** `string[]`

`attw.ignoreRules` 按规则名忽略问题，比如 `false-cjs`、`cjs-resolves-to-esm`、`no-resolution` 或 `named-exports`。

### `attw` 的入口选项

以下字段直接传给 ATTW 的 `checkPackage`，入口根使用 `'.'`，子入口可写为 `'./client'`：

| 字段                 | 类型                   | 作用                                                       |
| -------------------- | ---------------------- | ---------------------------------------------------------- |
| `entrypoints`        | `string[]`             | 指定完整入口集合，关闭自动发现，并覆盖下面的包含与排除选项 |
| `includeEntrypoints` | `string[]`             | 在自动发现的入口上补充入口                                 |
| `excludeEntrypoints` | `(string \| RegExp)[]` | 从待检查入口中排除匹配项                                   |
| `entrypointsLegacy`  | `boolean`              | 传递给 ATTW，用于配置它的入口发现行为                      |

自动发现和筛选的具体行为取决于所安装的受支持 ATTW 版本。需要明确覆盖哪些入口时，直接设置 `entrypoints`；Limina 不会替你扩展为全部工作区包或全部导出文件。

## `boundary.environment`

- **类型：** `'browser' | 'node' | (string & {}) | ((relativeFilePath: string) => 'browser' | 'node' | (string & {}))`

`boundary.environment` 可以是字符串或接收输出相对文件路径的函数。未配置时，`node/` 或 `plugin/` 下的文件使用 `'node'`，其余使用 `'browser'`。只有精确的 `'node'` 返回值允许 Node 内置模块，自定义环境字符串不具备该许可。

边界扫描读取整个 `outDir` 的 `.js`、`.mjs` 和 `.cjs`，包括打包清单之外的文件。它检查 ESM 导入、再导出和动态导入中的字面量说明符。对于未被局部变量遮蔽且使用相对路径字面量的 CommonJS `require`，它还检查实际解析位置，包括目录入口。相对请求的书写路径及经过符号链接后的落点都必须位于发布包根目录内。动态计算的目标和所有包内相对文件的存在性超出这项检查的范围。

## `boundary.ignoredExternalPackages`

- **类型：** `string[]`

`boundary.ignoredExternalPackages` 允许导入此字段列出的外部包，即使构建后包清单没有声明它们。
