# 追踪一条导入，找出项目为什么互相引用

给组件库改了类型，应用为什么还读到旧版本？或者只加了一行 `import`，怎么会出现一条新的项目引用？这两个问题都可以从同一处入手，先找到检查器实际读到的文件。

下面接着用[跨包导入示例](./monorepo-constraints.md)里的 `app` 和 `ui`。应用已经改用公开入口。先读懂这行代码，再看三种不同的结果。

```ts
// packages/app/src/main.ts
import { Button } from '@acme/ui';
```

## 第一步，找到 TypeScript 读到的文件 {#limina-如何判断一条导入是否需要项目引用}

请在已安装[受支持的 TypeScript 版本](./getting-started.md#requirements)的工作区根目录运行下面的命令。它通过 TypeScript API 跟踪应用的模块解析过程，不写入产物。

```sh
node --input-type=commonjs -e "
const ts = require('typescript')
const path = require('node:path').resolve(process.argv[1])
const config = ts.getParsedCommandLineOfConfigFile(path, {}, {
  ...ts.sys,
  onUnRecoverableConfigFileDiagnostic(d) { throw Error(ts.flattenDiagnosticMessageText(d.messageText, ' ')) }
})
for (const d of config.errors) console.error(ts.flattenDiagnosticMessageText(d.messageText, ' '))
ts.createProgram({
  rootNames: config.fileNames,
  options: { ...config.options, traceResolution: true, noEmit: true },
  projectReferences: config.projectReferences
})
" packages/app/tsconfig.json
```

先处理配置错误。再搜索 `@acme/ui`，找到从 `main.ts` 出发的那一次查找，看最后选中了哪个文件。

这里的 `tsconfig.json` 直接包含 `main.ts`。如果你的项目已拆分，请换成[实际选择这个文件的配置](./concepts.md)。使用 Vue 等框架时，还要看[对应检查器](./config/checkers.md)如何处理组件。

| 查找结果                       | 应该继续查什么                                                 |
| ------------------------------ | -------------------------------------------------------------- |
| `packages/ui/src/Button.ts`    | [谁负责给应用构建类型声明](#source)                            |
| `packages/ui/dist/Button.d.ts` | [谁来更新已有的声明文件](#declaration)                         |
| 找不到目标                     | [包是否已安装，入口是否真的存在](#unresolved-workspace-import) |

## 解析到另一份配置负责的源码 {#source}

TypeScript 的项目引用（`references`）可以让使用方读取上游项目生成的类型声明。声明文件（`.d.ts`）告诉使用方有哪些导出、参数和返回值是什么类型。它能让两个项目各自维护自己的编译选项。

在示例中，`ui` 是唯一直接包含 `Button.ts` 的项目。`app` 构建时需要它提供声明，双方又都能用 `tsc` 构建。Limina 因此在为 `app` 生成的配置中引用 `ui`。同一个项目内部两个文件相互导入则无需增加项目引用。

### 看包之间的导入

先检查工作区入口、生成的引用和[团队配置的规则](./config/graph-rules.md)。第二条命令把跨包源码依赖打印为 JSON。

```sh
pnpm exec limina graph check
pnpm exec limina graph export --view source
```

在 `edges` 数组里找从 `pkg:@acme/app` 到 `pkg:@acme/ui` 的那一项。下面摘出其中一条 `evidence` 记录。根据文件名和包名就可以找到对应的导入。

```json
{
  "importer": "packages/app/src/main.ts",
  "resolvedPath": "packages/ui/src/Button.ts",
  "specifier": "@acme/ui"
}
```

导出按**包**汇总，所以同一包里的两份配置即使互相依赖，`edges` 也可能为空。跨包关系的两端都需要有包名。`--view artifact` 只看导入其他包构建产物的关系，`--view all` 同时看两种。只有没有源码配置直接负责、又位于已识别输出目录里的目标，才可能作为产物被记录。目录取名 `dist` 没有这种作用。

### 看真正交给检查器的项目引用

`graph check` 在内存中计算关系，`graph export` 只展示包之间的依赖。要看检查器实际接收的配置，单独运行以下命令。它会刷新 `.limina/` 里的生成文件。

```sh
pnpm exec limina graph prepare
```

打开示例中的 `.limina/tsconfig/checkers/tsc/projects/packages/app/tsconfig.dts.json`。在 `references` 中可以看到 `../ui/tsconfig.dts.json`。这个路径指向 `ui` 的生成配置。平时 `limina check` 会自动做准备工作，不需要你维护这些文件。

如果某个项目无法生成声明，或两边强制指定了不同的构建检查器，先查看[检查器的选择条件](./config/checkers.md)。Astro 和 Svelte 有时只需要等上游检查完成，这样的先后顺序不会写成 TypeScript 项目引用。

## 解析到已有的声明文件 {#declaration}

换一种情况。假设你先[构建了组件库](./build-and-package.md#outputs)，并让工作区的 `packages/ui/package.json` 改用以下 `exports`。注意这里的路径是从 `packages/ui` 算起，指向已经存在的 `dist` 文件。

```json
{
  "name": "@acme/ui",
  "exports": {
    ".": { "types": "./dist/Button.d.ts", "default": "./dist/Button.js" }
  }
}
```

在解析日志里找到 `types` 指向的声明后，按文件的来源决定下一步。

- **声明由打包工具生成**，没有源码配置直接包含它。检查器读到的就是现有文件。即使组件源码改了，应用也可能继续读到旧类型。先[重新构建组件库](./build-and-package.md#outputs)，核对文件路径，再检查应用。Limina 无法从一个声明路径推断是谁生成了它。
- **声明是你手写并放进 `tsconfig` 的源码**。Limina 还要判断该用哪份配置解释声明内部的导入。多份配置共用时，可以[指定 `declarationContexts`](./concepts.md#选择声明的配置上下文)。

如果没有源码配置直接包含这份声明，建图时还要看它实际落在哪个[治理区域](./config/regions.md)。域内声明按使用方的配置继续解析。遇到域外声明，Limina 保留这次解析的结果，停止追踪文件里的导入。普通安装在 `node_modules` 下的声明属于域外。软链接指向已激活的工作区包时，按目标文件的位置判断。

例如，`app` 只通过域外的 `bridge/index.d.ts` 间接引用 `contracts` 的源码。Limina 不会据此生成 `app → contracts`，检查器仍会读取这份声明。如果构建时因此出现 `TS6059` 或 `TS6307`，请先核对解析路径和项目输入。确实需要先构建 `contracts` 时，可以用 [`liminaOptions.implicitRefs`](#implicit) 补充引用。

## 入口找不到，先修哪一边？ {#unresolved-workspace-import}

假设 `ui` 额外导出了 `"./extra": "./src/missing.ts"`，这个文件却不存在。没有源码使用 `@acme/ui/extra` 时，`graph check` 可能通过。一旦应用导入它，检查器找不到对应文件，图检查就可能报告 `LIMINA_GRAPH_WORKSPACE_IMPORT_UNRESOLVED`。导出也可能以 `Unresolved workspace import` 失败，此时拿不到一份完整的依赖图。

1. 看错误里的导入文件和包名。检查 `app/package.json` 的依赖和实际安装的工作区包。
2. 看 `ui/package.json` 的 `exports` 是否提供对应的子路径。没有导出该子路径时，准备阶段就可能报 `is not exported`。如果已经导出，再检查目标文件是否存在，构建产物有没有准备好。
3. 再看第一步的解析日志。检查 `moduleResolution`、`paths` 和包入口的条件分支。运行时能加载 JavaScript，并不保证检查器也能读到类型。

## 还有其他引用错误时

### 入口缺少类型 {#workspace-source-import-uses-package-export-without-a-type-entry}

看到 `Workspace source import uses package export without a type entry`，请为使用到的导出提供可解析的声明或受支持的源码入口。如果只想载入运行时资源，请检查导入方式和[资源模块的处理](./config/source-checks.md)。

### 缺少引用 {#missing-project-reference-for-workspace-import}

遇到 `Missing project reference for workspace import`，先检查提供方和使用方能否从各自的 `tsconfig.json` 入口找到。具名配置如 `tsconfig.lib.json` 需要由[聚合入口](./concepts.md#聚合器配置)列出。再核对实际读到的文件及负责它的配置。

### 有一条无法解释的引用 {#extra-project-reference-not-proven-by-static-imports}

看到 `Extra project reference not proven by static imports`，检查导入和显式配置。`allow.refs` 只能解释已有关系。确实需要构建另一项目、但源码里看不到这条依赖时，才考虑下面的设置。

## 生成的代码才会用到另一个项目 {#implicit}

假设 `app` 的声明构建还需要 `contracts` 的类型，相关导入在稍后生成的代码里。两个包已纳入工作区，各自的 `tsconfig.json` 直接包含源码，使用同一个构建检查器。`app` 的清单已经声明了对 `contracts` 的依赖。在 `packages/app/tsconfig.json` 合并下面的字段。

```json
{
  "liminaOptions": {
    "implicitRefs": [
      {
        "path": "../contracts/tsconfig.json",
        "reason": "Generated routes require types from contracts during declaration build."
      }
    ]
  }
}
```

`path` 从填写这段配置的目录算起。它应指向另一个已参与检查、能生成声明的源码配置。补充引用不会运行生成器、解决模块路径错误或绕过图规则。像 `import('./module.js')` 这样直接写出路径的动态导入已参与分析，无需为它重复添加引用。

## 两份配置在等对方先构建 {#generated-project-reference-cycle}

如果出现 `Generated project reference cycle`，请逐条检查循环里的导入和 `implicitRefs`。先找出是哪两份配置互相需要，再看[怎样拆开项目引用循环](./why-import-is-not-references.md)。调整后重新运行 `pnpm exec limina check`。
