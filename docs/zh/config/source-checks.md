# 检查导入和依赖声明

假设你在 `packages/app/src/main.ts` 中写了 `import { format } from '@acme/core'`。编辑器能跳转到 `format`，但如果只有工作区根目录安装了这个包，单独安装 `app` 的人可能拿不到它。`pnpm exec limina source check` 会沿着这行导入找到使用它的包，检查依赖声明。

遇到未授权的导入，先打开 `packages/app/package.json`。如果 `app` 运行时需要 `@acme/core`，通常应把它加入这里的 `dependencies`，再跑一次命令。只有模板、工具脚本等有意共用根目录依赖的代码，才需要考虑下文的 `importAuthority`。

默认的 `limina check` 已包含源码检查。省略 `source` 或写 `source: { knip: false }` 都会检查导入。想进一步找出没人用的工作区依赖和文件，再安装并启用 [Knip](#knip)。

| 字段                                       | 用途                                                      | 未配置时                                  |
| ------------------------------------------ | --------------------------------------------------------- | ----------------------------------------- |
| `source.importAuthority`                   | 为指定源码授予使用治理根依赖声明的权限                    | 通常由使用方的包声明依赖                  |
| `source.rules`                             | 按源码 `tsconfig` 禁止导入包、`#imports` 或 Node 内置模块 | 不额外启用依赖禁止规则                    |
| `source.runtimeModules`                    | 配置豁免裸包依赖授权检查的运行时环境模块                  | Node.js 内置模块与未解析的运行时协议模块  |
| `source.forbidCrossPackageRelativeImports` | 限制相对导入须在同一包作用域内                            | 启用 Knip 时为 `true`，其他情况为 `false` |
| `source.knip`                              | 检查未使用工作区依赖和未使用源码模块                      | 关闭；启用后须安装 `knip`                 |

Source 检查激活的源码配置实际管辖的文件，包括通过 `allowJs` 纳入的 JavaScript。[必须覆盖的文件](./source-boundary.md)只用于 Proof 的检查器覆盖要求。Proof 例外不会授予导入权限。

## 包归属与发现范围

每个激活包都有经过校验的身份，包括外部包和无名包。包根清单提供依赖声明。最近的 `package.json` 决定包作用域，其范围可以更小。

默认情况下，嵌套 `package.json` 会停止外层包的遍历。启用 [`regions.scope.extendNestedPackageScopes`](./regions.md#extendnestedpackagescopes) 后，符合条件的无名嵌套作用域可以继续留在外层区域。其中源码使用外层包的依赖声明，嵌套清单仍负责严格相对导入和 `#imports` 的包作用域。嵌套工作区边界与区域排除的完整规则见[治理区域](./regions.md)。

同一个包里可以有多份 `tsconfig`。区分文件是怎样进入项目的，就能看懂“归属”报错。

- 由 `files`、`include` 或默认规则直接选入的文件叫根文件。源码配置与它的根文件必须归属同一份最近的 `package.json`。一个实现文件只能由一份源码配置直接负责。
- 即使同属一个包，根文件也必须位于[输出目录](./regions.md#output-directories)之外。通过包入口导入时，仍然可以使用输出目录中的声明。
- 同一包作用域里的多份配置可以共用 `.d.ts`、`.d.mts`、`.d.cts` 根文件。如果这些配置都能解释声明里的导入，可用 [`liminaOptions.declarationContexts`](../concepts.md#选择声明的配置上下文) 选出一份。
- 通过 `import` 或相对路径形式的 `compilerOptions.types` 读到文件，不会让导入方自动拥有它。相对类型路径可以指向其他已启用包里的声明。若目标所在区域被排除或停止遍历，即使无需生成项目引用，准备项目图时也会报错。

普通叶子配置本身及其每个直接 root 都按 TypeScript 使用的路径和物理路径校验最近清单。即使当前 root 集为空，配置也须有唯一绑定。指向整个包的目录链接可以满足这一条件。若链接只暴露另一包的源码子目录，编译器可能采用链接所在包的模块格式或 `#imports`，图准备会拒绝这种归属。

## 相对导入

设置 `source.forbidCrossPackageRelativeImports: true` 后，导入方和目标必须共享最近的 `package.json`。这也适用于类型导入、字面量 CommonJS 调用和三斜杠 path 引用。`package.json#imports` 中的相对目标始终必须留在声明作用域内，导入已停止或排除的区域也始终报错。

`source.knip: true` 和 Knip 配置对象都会自动启用此限制。显式写 `false` 会触发配置冲突，Knip 启动前就会报错。请移除 `false` 或关闭 Knip。关闭 Knip 后，默认允许激活区域内的普通相对导入跨包。

两种导入方式的差别见[跨包导入示例](../monorepo-constraints.md#relative)。

## 工作区包的公开子路径 {#workspace-subpaths}

当 `app` 导入 `@acme/core/helper`，除了要有依赖授权，`@acme/core` 还必须在 `exports` 中公开 `./helper`。未声明 `exports`、仅导出包根或屏蔽该子路径，都会触发 `LIMINA_SOURCE_PACKAGE_SUBPATH_NOT_EXPORTED`，即使 TypeScript 能通过 `paths` 找到文件。关闭 Knip 后，此项仍然生效。包根导入、同包自引用和第三方包导入沿用其他检查。

精确键优先。没有精确键时，取最具体的通配模式。命中 `null` 就禁止访问，即使更宽泛的模式允许访问也一样。条件对象或数组中有一个有效目标就满足公开性要求。编译器和运行环境仍按各自条件解析。

```json
{
  "name": "@acme/core",
  "exports": {
    "./helper": "./src/helper.ts",
    "./internal/*": null,
    "./*": "./src/*.ts"
  }
}
```

## 资源模块导入

`source:check` 会检查 CSS、SVG、YAML、文本等资源文件是否存在，以及导入是否符合包授权和边界规则。缺少资源文件时会报告 `LIMINA_SOURCE_RESOURCE_MODULE_NOT_FOUND`。资源的类型是否可用由检查器负责，需要类型诊断时，还应运行相应的类型检查。

例如，给 `*.svg` 写了 TypeScript 环境声明，只能说明类型系统认识这类导入，不能证明某个 SVG 文件实际存在。反过来，文件存在也不能证明类型完整或构建工具支持处理它。资源导入本身不会产生声明提供者或项目引用，资源缺失也不会阻止 `graph prepare`。如果检查器将导入解析到实际实现文件，该实现仍按普通治理规则处理。

导入路径会保持原样：对于 `./foo.svg?raw` 和 `./foo.svg#fragment`，Limina 不会去掉后缀后检查 `./foo.svg`，也不会仅根据资源扩展名报告文件缺失。`package.json#imports` 的 `#assets/logo.svg` 保留完整的映射键名。

Limina 不定义运行环境如何处理这些查询参数。环境声明也不能证明虚拟模块或框架注入模块在运行时存在，Limina 不会把它们当成缺失的物理资源。

## `importAuthority`

`source.importAuthority` 用于处理源码所属包没有直接声明、但需要使用工作区根目录依赖的情况。

对于 `import ... from 'foo'` 这类直接用包名的导入，Limina 通常从使用方的 `dependencies`、`devDependencies`、`peerDependencies` 或 `optionalDependencies` 中找包名。授权规则可以让特定文件使用根目录相同字段中已声明的依赖。空授权集合写作 `importAuthority: { allow: {} }`。

有一种容易混淆的情况。对于 `import type { Foo } from 'foo'` 这样的纯类型导入，如果 TypeScript 找到的是 `@types/foo` 提供的声明，或者没有解析到任何物理文件，Limina 也会看使用方是否获准使用 `@types/foo`。如果找到的是 `foo` 自带的声明，只声明 `@types/foo` 仍然不够。即使授权通过，缺少实际类型时编译器仍可能报 `TS2307`。

这里的“源码导入”包括 Limina 能收集到的静态导入、类型导入、再导出、字面量动态导入及受支持的 CommonJS 调用。虚拟模块、`URL` / `data` / `file` 说明符、注释中的说明符，以及命中 [`source.runtimeModules`](#runtimemodules) 的模块不按普通裸包依赖处理。

例如，`packages/create-app` 是工作区成员，包名为 `@example/create-app`。它的 `templates/react` 中有需要检查的模板源码。`react` 和 `react-dom` 已声明在工作区根目录的 `package.json` 中，但没有声明在这个包自己的清单中。可以在工作区根目录的 Limina 配置中授予这些模板使用根依赖声明的权限。已有配置时，请将 `importAuthority` 合并到 `source` 中：

```js
import { defineConfig } from 'limina';

export default defineConfig({
  source: {
    importAuthority: {
      allow: {
        '@example/create-app': [
          {
            include: ['packages/create-app/templates/react/**'],
            workspaceRootDependencies: ['react', 'react-dom'],
            reason: 'React 模板源码使用工作区根目录声明的依赖。',
          },
        ],
      },
    },
  },
});
```

```ts
interface SourceImportAuthorityConfig {
  allow: Record<string, SourceImportAuthorityWorkspaceRootGrant[]>;
}

interface SourceImportAuthorityWorkspaceRootGrant {
  include?: string[];
  workspaceRootDependencies: string[];
  reason: string;
}
```

`allow` 的键名必须对应当前治理区域内的源码所属包。具名工作区包使用包名；没有 `name` 的包使用相对于 `config.rootDir` 的包目录路径，必要时包含 `../`。

`include` 可选，路径相对于 `config.rootDir`，可以包含 `../`。它只能过滤键名对应包中已受治理的源码。省略时，授权适用于这个包下所有被 Limina 管辖的源码模块。

`workspaceRootDependencies` 不是直接导入允许清单。当源码所属包和 `include` 范围都匹配时，它说明哪些包名可以使用工作区根目录清单中的依赖声明。Limina 仍然要求根清单实际声明这个包。如果源码所属包和根目录之间的工作区包清单也声明了同一个包，根目录授权不会绕过这个中间清单。

用于源码归属方运行时的导入，优先在该归属方自己的清单中声明依赖。

## `rules`

- **类型：** `SourceRule[]`
- **单条结构：** `{ from: string | string[]; deny: Array<{ dep: string; reason: string }> }`

`source.rules` 在 `source:check` 中禁止命中的源码项目导入指定的包、`package.json#imports` 说明符或 Node.js 内置模块。没有额外规则时可写 `rules: []`。如需限制源码 `tsconfig` 之间的 TypeScript 项目引用关系，请使用 [`graph.rules`](./graph-rules.md)。

```js
import { defineConfig } from 'limina';

export default defineConfig({
  source: {
    rules: [
      {
        from: 'apps/web/tsconfig.json',
        deny: [
          {
            dep: 'node:*',
            reason: '浏览器代码不能依赖 Node 内置模块。',
          },
          {
            dep: '@acme/internal-node',
            reason: '浏览器代码不能导入仅限服务端使用的包。',
          },
          {
            dep: '#server/*',
            reason: '浏览器代码不能导入服务端专用子路径别名。',
          },
        ],
      },
    ],
  },
});
```

`from` 与 [`graph.rules`](./graph-rules.md#rules) 共用同一套选择器语义，在**已激活的源码配置**全集上匹配（相对于 `config.rootDir` 的 POSIX 路径，不包含 solution 聚合 `tsconfig.json` 和 `.limina/` 生成文件）。

- 必须显式写出 `tsconfig` 文件名或通配符（例如 `'apps/*/tsconfig.json'` 或 `'packages/**/tsconfig.*.json'`），不会对裸目录做隐式展开。
- 不含通配符的字面量路径若指向 solution 配置、`.limina/`、目录或缺失/不可达配置，或 `deny` 条目不合法，会报告 `LIMINA_SOURCE_RULE_INVALID`。
- 含通配符的 glob 若匹配到 0 个已激活源码配置，会输出警告而非错误。
- 多条规则命中同一源码配置时，按**逻辑与（AND）**同时生效，且每一条违规规则都会报告。

每条 `deny` 中的 `dep` 必须是包根名（同时匹配包根与其子路径，例如 `zod` 会匹配 `zod/v4`）、`package.json#imports` 模式（例如 `#server/*`）、Node 内置模块（例如 `fs` 或 `node:fs`，以当前 Node 运行时的 `module.isBuiltin()` 为准，仅带前缀的内置模块如 `node:test` 必须写 `node:` 前缀），或用于匹配所有 Node 内置模块的 `node:*`。Limina 会同时检查原始导入说明符和解析目标所属的包名，因此通过相对路径或子路径别名绕道引用被禁止的工作区包或 `node_modules` 包也会报告 `LIMINA_SOURCE_DEPENDENCY_DENIED`。

`source.rules` 独立于 `source.runtimeModules` 执行：默认或自定义配置的 `runtimeModules` 豁免不会绕过 `source.rules` 的禁止规则。

## `runtimeModules`

- **类型：** `string[]`
- **默认值：** 省略（使用默认运行时环境模块集合）

`source.runtimeModules` 用于声明由宿主运行时提供的环境模块，在 `source:check` 中直接豁免裸包 `package.json` 依赖授权检查。命中的导入会直接放行，不要求包清单中声明对应的运行时依赖或 `@types/*` 类型包。

省略 `source.runtimeModules` 时使用默认集合；显式配置数组会替换默认集合。若要保留默认集合并追加自定义模块，可在数组中写入 `'...'`（最多出现一次）；写为 `runtimeModules: []` 则关闭默认的运行时环境模块豁免。

::: details 默认 `runtimeModules` 集合

- **Node.js 内置模块：** 当前运行 Limina 的 Node.js 进程中 `node:module` 的 `isBuiltin()` 认定的内置模块说明符（例如 `node:fs`、`fs`、`node:fs/promises`，以及仅带前缀生效的 `node:test`，裸写 `test` 不会命中）。
- **未解析的运行时协议模块：** 匹配 `/^[a-zA-Z][a-zA-Z0-9+.-]*:/` 且模块解析未得到物理文件的说明符（例如 `cloudflare:workers`、`bun:sqlite`）。

:::

例如，在 VS Code 插件工作区中保留默认运行时模块，同时放行宿主注入的 `vscode` 模块：

```js
import { defineConfig } from 'limina';

export default defineConfig({
  source: {
    runtimeModules: ['...', 'vscode'],
  },
});
```

也可以用 `['node:*']` 替换默认集合。这样 `node:fs` 会匹配，裸写的 `fs` 不再享受这条豁免，继续按其他适用规则判断。若要禁止浏览器代码使用 Node 内置模块，请使用 [`source.rules`](#rules)。

```js
import { defineConfig } from 'limina';

export default defineConfig({
  source: {
    runtimeModules: ['node:*'],
  },
});
```

数组元素必须是非空的正向裸包或协议模块说明符字符串（或 `'...'`）。通配模式匹配完整导入说明符，且 `*` 可以跨 `/` 匹配，因此 `node:*` 同时匹配 `node:fs` 和 `node:fs/promises`；精确字符串如 `'vscode'` 只匹配 `'vscode'`（需要同时匹配子路径时可写 `'vscode/**'`）。反向模式（`!` 开头）、相对或绝对路径、`#imports`、`URL` / `data` / `file` 说明符、重复的 `'...'`，以及全通配模式（如 `'*'` 或 `'**/*'`）都会在配置加载阶段报错。

自定义 `runtimeModules` 规则仅在模块未解析到物理文件，或解析到独立类型包提供的声明文件（例如 `node_modules/@types/vscode/index.d.ts`）时生效。它不会绕过治理区域边界、工作区包依赖，或 `node_modules` 中真实安装的运行时三方包（例如未在清单中声明却自带 `.d.ts` 的 `zod`）。

打包器与框架虚拟模块（`virtual:*`、`\0*`、`astro:*`、`$app/*`、`$env/*`、`$service-worker`）、`URL` / `data` / `file` 说明符以及注释中的说明符，独立于 `source.runtimeModules` 保持豁免。`source.runtimeModules` 不影响 TypeScript 项目引用推导、[`source.rules`](#rules) 的依赖禁止规则（例如禁止前端项目引入 `node:*`）、[`package.entries[].boundary`](./package-checks.md)，也不替代类型检查器诊断。

## `knip`

- **类型：** `boolean | SourceKnipCheckConfig`
- **默认值：** 关闭（省略 `source.knip` 或写为 `false`）

`source.knip` 控制 `source:check` 中由 `Knip` 驱动的部分：未使用工作区依赖和未使用源码模块。

::: warning 注意
`knip` 是 Limina 的可选对等依赖。如果启用了 `source.knip`，但运行 Limina 的工作区没有安装 `knip`，`source check` 会在源码分析开始前以缺少对等依赖错误失败。关闭 `source.knip` 时，Limina 不会解析或运行 Knip。如果持续集成需要覆盖未使用依赖和未使用模块检查，应显式安装并校验 `knip`。
:::

例如，在安装 Limina 的单包项目中安装当前源码版支持的 Knip：

```sh
pnpm add -D 'knip@^6.0.0'
```

在 pnpm 工作区根目录安装时，请加上 `-w`。然后在 Limina 配置中启用它。如果已有配置，请将 `source` 字段合并进去：

```js
import { defineConfig } from 'limina';

export default defineConfig({
  source: { knip: true },
});
```

运行 `pnpm exec limina source check` 查看结果。分析结果取决于项目入口。报告文件未使用时，应先判断它是否由测试运行器、生成代码或其他工具加载，再决定如何处理。

### Knip 报告未使用，能直接删文件吗？

先看看从哪些文件开始分析。比如测试运行器会自己查找测试文件，业务源码里通常没有对应的 `import`。这时可以给运行器实际加载的文件补上 `entry`。如果依赖由生成代码加载，清楚原因后再决定是否需要 `ignoreDependencies`。

治理根包无论是否具名，都使用 `source.knip.root` 配置。根包必须已经激活，这项配置不能重新激活已排除的根包。

`source.knip.workspaces` 的键名是已激活的具名非根工作区包名称，例如 `@acme/app`。未知或已排除的名称会让 `source check` 失败。根包请配置在 `root` 下，不能在 `workspaces` 中使用 `"."` 或根包名称。相对目录也不是这里支持的键名。没有名称的非根包仍有源码归属，但不能通过包名配置这个选项。

Limina 会把参与检查的源码自动交给 Knip，并固定传入 `--no-gitignore`，使 `.gitignore` 规则既不会隐藏受管文件，也不会触发 Knip 缓存失效；通常无需另外填写 `project`。例如，下面的 `@acme/app` 需要补充测试入口，并说明为什么有一项依赖和一个文件仍然需要保留。请根据项目实际情况选用这些字段。

```js
import { defineConfig } from 'limina';

export default defineConfig({
  source: {
    knip: {
      workspaces: {
        '@acme/app': {
          entry: [
            {
              files: ['packages/app/src/**/*.spec.ts'],
              reason: 'Vitest 会直接加载测试模块。',
            },
          ],
          ignoreDependencies: [
            {
              dep: '@acme/runtime',
              reason: '由入口图之外的生成代码加载。',
            },
          ],
          ignoreFiles: [
            {
              file: 'packages/app/src/generated/runtime.ts',
              reason: '框架会加载这个生成的运行时模块。',
            },
          ],
        },
      },
    },
  },
});
```

### `root.entry` / `workspaces[pkg].entry`

- **类型：** `Array<{ files: string[]; reason: string }>`

使用 `entry` 声明包自己的入口，例如由测试运行器发现的 `*.spec.ts`。显式列表会替换该字段的推导模式，请保留仍然需要的模式。Knip 还可以从清单、脚本和插件中发现入口。

`entry` 配置必须使用相对于 `config.rootDir` 的正向通配模式，且必须位于 `root` 或 `workspaces[pkg]` 对应的包目录内，并提供非空 `reason`。外部激活包使用 `../`；模式仍然只能过滤对应源码归属方已发现的源码模块集合。

### `root.ignoreDependencies` / `workspaces[pkg].ignoreDependencies`

- **类型：** `Array<{ dep: string; reason: string }>`

`source check` 会验证 `package.json` 中声明的工作区依赖能从导入方包的公开入口图触达。这个规则适用于每个工作区包，包括工作区根目录。

如果依赖确实由生成代码、运行时字符串或 `Knip` 看不见的路径使用，可以添加带原因的忽略条目：治理根包写在 `source.knip.root`，具名非根包写在 `source.knip.workspaces[pkg]`。

这个设置只处理 Knip 的“未使用”报告。它不会给源码增加导入权限，也不会让缺少声明的依赖通过检查。

忽略条目的 `dep` 必须是已存在的工作区包，并且这个依赖关系仍然声明在 `root` 或 `workspaces[pkg]` 对应的导入方包清单中。确实需要保留时，把 `reason` 写在配置旁；不再需要时，应该删除依赖。

### `root.ignoreFiles` / `workspaces[pkg].ignoreFiles`

- **类型：** `Array<{ file: string; reason: string }>`

`ignoreFiles` 只用于确实要保留、但 `Knip` 看不见的源码模块。

忽略条目必须使用相对于 `config.rootDir` 的文件路径，并提供非空 `reason`。路径可以包含 `../`，但该文件还必须属于 `root` 或 `workspaces[pkg]` 对应包的已知源码模块集合。

::: details Knip 配置的 TypeScript 类型

写 `knip: true` 时，Limina 使用自动生成的默认 `Knip` 配置。省略该选项或写 `knip: false` 时，会关闭这些 `Knip` 驱动的检查。对象形式会启用检查，并且至少声明 `root` 或 `workspaces` 之一，也可同时声明。治理根包使用 `{ root: {} }`，不需要额外规则时也可使用 `{ workspaces: {} }`：

```ts
interface SourceKnipEntryConfig {
  files: string[];
  reason: string;
}

interface SourceKnipIgnoredDependencyConfig {
  dep: string;
  reason: string;
}

interface SourceKnipIgnoredFileConfig {
  file: string;
  reason: string;
}

interface SourceKnipCacheOptions {
  dependencies: string[];
}

interface SourceKnipWorkspaceConfig {
  cache?: boolean | SourceKnipCacheOptions;
  entry?: SourceKnipEntryConfig[];
  ignoreDependencies?: SourceKnipIgnoredDependencyConfig[];
  ignoreFiles?: SourceKnipIgnoredFileConfig[];
}

type SourceKnipCheckConfig =
  | { root: SourceKnipWorkspaceConfig; workspaces?: Record<string, SourceKnipWorkspaceConfig> }
  | { root?: SourceKnipWorkspaceConfig; workspaces: Record<string, SourceKnipWorkspaceConfig> };
```

`source.knip` 只接受 `true`、`false` 或上面的对象形式。空对象、`null`、数组、标量、未知字段，以及不是对象的 `root` 或 `workspaces` 值，都会被判定为无效配置。

:::

### 继承 `config.rootDir` 下的 `knip.json`

启用 `source.knip` 后，Limina 会检查 `config.rootDir`（即最近 `package.json` 所在的治理根目录）下是否存在静态的 `knip.json`。子包目录或祖先目录里的 `knip.json` 会被忽略。如果 `config.rootDir/knip.json` 不存在，Limina 继续使用默认生成配置；如果它存在但不可读、不是普通文件（如目录或悬空软链）、JSON 语法非法、`workspaces` 结构不是普通对象，或者 `ignoreWorkspaces` 不是字符串数组，`source check` 会在启动 Knip 前直接报告 `LIMINA_SOURCE_KNIP_CONFIG_INVALID`。

Limina 对每个已激活的工作区按严格的分层优先级融合配置：

1. **`source.knip.root` 或 `source.knip.workspaces[pkg]` 中已显式填写的字段**（`entry`、`ignoreDependencies`、`ignoreFiles`）优先级最高，禁止被 `knip.json` 覆盖，包括显式传入空数组（如 `ignoreDependencies: []`、`ignoreFiles: []`）。
2. **`config.rootDir/knip.json`** 补充该工作区其余字段（包括 `eslint`、`prettier`、`vitest` 等 Knip 插件配置、`paths`、`ignore`，以及 `source.knip` 中未填写的 `entry`、`ignoreDependencies`、`ignoreFiles`）。在包含 `workspaces` 的 monorepo `knip.json` 中，会按 Knip 的匹配规则命中精确相对路径或通配键（如 `packages/*`）；在不含 `workspaces` 的单包 `knip.json` 中，顶层工作区字段直接作用于治理根包。
3. **Limina 默认值**提供能够从清单和构建产物推导的入口、用作 `project` 的直接管辖实现文件，以及适用的根依赖例外。

以下两个字段只在 `knip.json` 中配置。

- **`project`**：默认由 Limina 提供受治理的源码集合；当 `config.rootDir/knip.json` 为该工作区显式配置 `project` 时，直接覆盖 Limina 默认 `project`。
- `ignoreWorkspaces` 跳过匹配的工作区。即使列表为空，运行时也会把选中的包和兄弟包隔离。

工作区激活范围与结果文件边界仍受 Limina 的 `regions.scope` 约束，`knip.json` 无法激活已排除的工作区，也不会报告激活区域之外的文件。

### 包边界和增量复用 {#package-reuse}

Limina 在治理根目录按激活的工作区包分别运行 Knip，保留根脚本等根目录上下文，并隔离兄弟包。没有 `exports` 的应用也需要真实入口。即使 `app` 的脚本调用了 `../tools/src/generate.ts`，`tools` 仍可能把该文件报为未使用。若它是独立工具，请在根 `knip.json` 中为提供方工作区声明入口。这里的路径相对该工作区。

```json
{
  "workspaces": {
    "packages/tools": { "entry": ["src/index.ts", "src/generate.ts"] }
  }
}
```

有效的 `workspaceRootDependencies` 授权会让根包跳过对匹配的工作区依赖声明的未使用检查。子包自己的同名依赖仍要检查，每条导入也仍须获得授权。只要授权还在，即使最后一处使用已经消失，Knip 也可能不会提醒清理这条根依赖。请及时删除过期授权。

工作区 Daemon 会在内存中记录哪些包已完整通过 Knip 检查。Limina 会自动跟踪受管源码、源码 `tsconfig` 和相关的 `package.json`。只改包内普通源码时，通常只重跑该包，并复用 `.limina/cache/knip-v1` 下该包的 Knip 缓存。若受管源码 `tsconfig` 或影响它的包清单失效，Limina 会先清理该包的 Knip 缓存再重跑。修改根 `knip.json` 会清除所有包的完成标记和 Knip 缓存。[`concurrency.packageEntries`](./execution.md) 限制并发，Knip 最多同时运行四个进程。

### `root.cache` / `workspaces[pkg].cache` {#knip-cache}

- **类型：** `boolean | { dependencies: string[] }`
- **默认值：** `true`（尊重顶层 `cache` 配置与 `--force`，不添加额外文件依赖）

`source.knip.root.cache` 只对治理根包生效。具名非根包使用 `source.knip.workspaces[packageName].cache`。

当某个包的 Knip 插件依赖动态扫描、通配发现或无法静态穷举的输入时，可以设为 `cache: false`。对声明了 `cache: false` 的包，Limina 会在运行 Knip 前先删除该包在 `.limina/cache/knip-v1` 下的缓存目录，跳过该包的结论与 Daemon 完成态复用，并在调用 Knip 时不传入 `--cache`；兄弟包仍照常复用缓存。

显式写入 `cache: true` 或 `cache: { dependencies: [...] }` 仅在全局缓存启用时参与复用，不会覆盖顶层 `cache: false` 或 `pnpm exec limina check --force`。对象形式必须声明 `dependencies`（空对象 `cache: {}` 无效）；写成 `dependencies: []` 时不添加额外文件。

若希望保持缓存启用同时追踪插件读取的额外文件，请在每个受影响的包里分别列出确切文件。例如，某个插件为根包和位于 `packages/app` 的 `@acme/app` 读取同一份 `tools/entries.json`，Vite 还会读取应用的 `index.html`，而 `@acme/docs` 存在动态资源扫描需要关闭缓存：

```js
import { defineConfig } from 'limina';

export default defineConfig({
  source: {
    knip: {
      root: { cache: { dependencies: ['./tools/entries.json'] } },
      workspaces: {
        '@acme/app': {
          cache: { dependencies: ['./index.html', '../../tools/entries.json'] },
        },
        '@acme/docs': { cache: false },
      },
    },
  },
});
```

`cache.dependencies` 中的相对路径以**使用该文件的包目录**为起点。请逐一填写确切的文件路径，可以使用绝对路径和 `../`。Limina 会合并重复路径，拒绝目录、通配模式和 URL。也可以预先声明尚不存在的文件。

这样，只改 `packages/app/index.html` 里的模块入口路径，就会让应用的 Knip 结果和缓存失效。创建、修改或删除 `tools/entries.json` 会让两个包的结果和缓存都失效。普通源码改动通常可以复用 Knip 缓存。若把受管源码也列为缓存依赖，修改它就会清理使用方的 Knip 缓存。

启用 `source.knip` 会自动启用 [`source.forbidCrossPackageRelativeImports`](#相对导入)。这条规则只约束 Limina 检查的相对导入。Limina 不会扫描包内的所有额外资源，也不会追踪工具间接读取的文件。即使文件就在同一个包里，也要逐一声明，或直接对该包设置 `cache: false`。如果插件在首选文件缺失时会改用备用文件，请把两个候选文件都列出来。

升级时，请检查插件读取的 HTML 入口、JSON 或 YAML 配置和 `.env` 文件。即使始终关闭 Daemon，也需要声明这些输入（或对相关包关闭缓存）。独立检查不再把包内的所有资源都计入缓存键。漏配时，修改文件后检查仍可能沿用上一次的成功结果。

这些配置只控制缓存复用，不会激活空包，不改变源码归属，不授予导入权限，也不会将文件设为 Knip 入口。若漏配文件导致复用了过期结果，请在每个受影响的包里补上声明（或设为 `cache: false`），然后从工作区根目录运行 `pnpm exec limina check --force`。

影响整份配置的文件请用顶层 [`cache.dependencies`](./config-file.md#cache-dependencies) 声明，路径相对于 Limina 配置文件所在目录。修改列出的文件也可能让无关包重新检查。

### 包入口指向 dist，怎样找到原来的源码？

Limina 用包级解决方案汇总该包的激活源码配置，包括没有构建脚本的项目。运行时用临时配置把所选引用交给 Knip，单独检查不依赖先前的 `graph prepare`。只需检查依赖的包可以没有源码项目。

静态构建脚本可以补充产物映射。例如，在包清单中加入以下配置。

```json
{
  "scripts": {
    "build": "limina build tsconfig.json"
  }
}
```

`<config>` 相对于这个包目录，必须是工作区内的 JSON 文件。使用 Limina 托管构建时，脚本必须指向 Limina 管理且存在输出构建模块的配置。使用原始构建时，脚本必须带上 `--raw --preset <tsc|tsgo|vue-tsc>`，配置还必须留在所属包目录里，并且不能指向生成的 `.limina` 配置。

脚本需要直接写出命令和配置路径，例如 `limina build tsconfig.json`、`limina build tsconfig.dts.json --raw --preset tsgo`、`pnpm limina build tsconfig.json` 或 `pnpm exec limina build tsconfig.json`。像 `limina build $CONFIG` 这样的动态 shell 脚本不受支持。npm、Yarn 或 Bun 项目也可以直接使用 `limina build`，但不支持在这里使用它们的命令包装形式。

包清单中的 `exports`、`main` 和 `bin` 等字段、脚本及插件都能提供入口。请检查 Knip 能否找到每个独立的应用或工具。宽泛的导出模式仍可能漏掉实际入口。

Limina 生成 Knip 项目匹配模式时会转义文件名中的特殊字符。Knip 还会自行读取原始清单和导入。在 Knip 6.38 中，直接导出 `./src/[id].ts` 可能同时匹配 `src/i.ts`，通过相对路径导入 `./!note.js` 后，`!note.ts` 也可能仍被报为未使用。删除文件前请直接核对这些路径。

当包入口指向构建产物时，`Knip` 可能需要一个能说明 `rootDir` / `outDir` 的 `tsconfig`，才能把这些产物映射回源码文件。托管模式下，把这个布局写在源码叶子的 `liminaOptions.outputs` 中，再让包里的静态 `limina build <config>` 脚本指向托管源码配置或聚合配置。如果使用包内手写构建 `tsconfig`，则使用 `limina build <config> --raw --preset <checker>`。

此例中，`package.json` 暴露构建后的文件，选中的源码 `tsconfig` 描述对应的源码树。`@example/utils` 的导出如下：

```json
{
  "exports": {
    "./env": "./dist/src/env.js"
  }
}
```

同时让源码叶子描述源码到产物的布局：

```json
{
  "liminaOptions": {
    "outputs": {
      "rootDir": ".",
      "outDir": "./dist"
    }
  },
  "compilerOptions": {
    "module": "ESNext"
  },
  "include": ["src/**/*.ts"]
}
```

布局匹配时，`utils/dist/src/env.js` 可以对应 `utils/src/env.ts`。Limina 将受管产物入口映射回源码时，需要已选中的生成 Knip 配置、该配置引用的生成输出项目中明确的 `rootDir` / `outDir`、位于输出根内的包清单目标，以及已属于该源码归属方受检查源码模块集合的候选。仅有目录选项不保证每个产物入口都可达；原始配置和默认配置还依赖 Knip 自身解析。

配合前面的 `"build": "limina build tsconfig.json"` 包脚本，Limina 才会选择该配置作为包入口分析的依据。

如果推导出的 `Knip tsconfig` 未能说明 `outDir` / `rootDir`，`Knip` 可能看到 `dist` 入口却找不到对应源码，进而将源码文件报告为未使用模块。遇到这种情况，优先修正 `liminaOptions.outputs`，或使用显式原始构建的 `limina build <config> --raw --preset <checker>` 包内配置，而不是为了让 `Knip` 通过而给 `package.json` 补只给工具看的导出条件。
