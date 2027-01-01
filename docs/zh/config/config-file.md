# 配置文件

已经有 `tsconfig.json` 了，为什么还要一份 Limina 配置？`tsconfig` 描述一个 TypeScript 项目，Limina 配置告诉工具要一起检查哪些项目、它们之间遵守什么规则。一个仓库可以从一份很小的配置开始。把它放在你想检查的项目的 `package.json` 旁边。

`limina.config.mjs`：

```js
import { defineConfig } from 'limina';

export default defineConfig({});
```

激活区域内的 `.ts` 或 `.mts` 配置文件自身也[需要获得覆盖](../existing-project.md#config-coverage)。

配置模块可以导出对象、`Promise`，或接收 `{ command, mode }` 的函数。`defineConfig` 提供类型提示并保留传入值；实际加载和格式检查由 Limina 完成。各字段的职责见[配置概览](./index.md)。

如果复制配置后看到 `unknown source config field`，先核对报错中的字段名，再用 `pnpm list limina --depth 0` 查看项目实际安装的版本。不同发行版支持的选项可能有差异。比如，[检查跨包相对导入](../monorepo-constraints.md#relative)时，有些版本在默认配置下就能报告问题。

## 命令会读取哪份配置？ {#治理根}

假设你在 `packages/app` 中执行命令。那里有自己的 `limina.config.mjs` 和 `package.json`，仓库根也各有一份。默认会用离你最近的子包配置。如果本次要检查整个工作区，回到根目录运行，或从子包明确指定 `pnpm exec limina --config ../../limina.config.mjs check`。这里假设工作区配置也使用 `.mjs`。

接下来分两步看 Limina 如何确定范围。先找配置文件，再从配置的位置向上找包清单。下文把这份清单所在的目录称为**治理根**。

Limina 先选择配置模块。未指定 `--config` 时，从当前工作目录向上逐目录查找，每个目录依次检查 `limina.config.mts`、`limina.config.mjs`、`limina.config.ts`、`limina.config.js`。随后从所选配置的目录寻找最近的 `package.json`，由它固定治理根。最近清单不可读、不是普通文件、JSON 格式错误或顶层不是对象时，在该位置失败，不跳过它。

只有该根自身的工作区声明决定成员集合。没有声明时，区域排除之前的唯一包就是根包。`{}` 已经足够：名称、版本、包管理器和锁文件都可缺省。包管理器元信息缺失、存在歧义或声明无效，不阻断无需包管理器语义的治理。

在选定根目录内，`pnpm-workspace.yaml` 优先；它可以确定 pnpm，除非显式 `packageManager` 与它冲突。`package.json#workspaces` 则需要明确的 npm、Yarn 或 Bun 包管理器：自身的 `packageManager` 优先，否则使用同目录锁文件。无法确定包管理器依据、存在歧义或声明无效时均失败；即使最终只有根包，有效工作区仍按工作区处理。

Limina 可读取的工作区声明形式包括 pnpm 的 `packages: string[]`（缺省表示没有子包）、npm 的 `workspaces: string[]`，以及 Yarn 或 Bun 的该数组或 `{ packages: string[] }`。包管理器适配器保留各自的成员选择和忽略规则。依赖版本目录（`catalog`）是否合法、依赖能否安装、版本是否可用，以及锁文件是否一致，仍由包管理器负责。

文档中的 `config.rootDir` 指加载器确定的治理根目录，是运行时解析结果，不是供用户填写的配置字段，也不是 TypeScript 的 `compilerOptions.rootDir`。除另有说明外，Limina 配置里的路径都相对这个目录。

选定同一个配置后，从不同目录调用会保持同一个治理根。选择仓库根配置治理其工作区，选择子包配置则使用子包最近的包清单；配置文件所在目录不必就是包根。显式 `--config` 相对于命令的当前工作目录解析。

```sh
pnpm exec limina --config ./limina.config.mjs check
```

工作区成员的发现与排除规则见[治理区域](./regions.md)。

### 问题查询的定位方式

只读 `check --issues` 不导入配置、不解析包管理器成员关系，也不执行检查。显式 `--config` 只作为定位锚点，因此该模块可以已被删除或重命名；其目录向上最近的 `package.json` 仍须存在且有效。没有 `--config` 时，必须能发现当前存在的默认配置。缺少记录不会触发向祖先工作区回退。

## 配置加载器 {#config-loader}

- **类型：** `'native' | 'tsx'`
- **默认值：** `'native'`
- **CLI：** `--config-loader native` 或 `--config-loader tsx`

`native` 加载器会通过当前运行时直接导入配置，并遵循运行时的模块规则。因此，当 Node 把已有的 `limina.config.js` 视为 CommonJS 时，该文件可以使用 CommonJS；`.mts` 和 `.mjs` 使用 ESM。当配置使用了当前运行时无法原生导入的 TypeScript 语法时，使用 `tsx`。`tsx` 加载器使用 `tsx/esm/api`，因此使用前需要在接入工作区安装 `tsx`。

## 默认检查 {#default-governance}

保存后运行 `pnpm exec limina check`。即使配置只返回 `{}`，也会安排[五项默认任务](../built-in-tasks.md#先理解默认检查)。`regions` 决定检查哪些输入和使用哪些检查器。顶层 `graph`、`source` 和 `proof` 用来补充规则，省略它们仍会检查项目引用、源码依赖和覆盖。`source.knip: false` 只关闭可选的 Knip 分析。包检查和发布检查需要单独运行。

配置最外层可以留空。开始写某一组规则后，要提供该组要求的字段。例如，想暂时清空图规则，可以省略 `graph` 或写 `graph: { rules: [] }`，写成 `graph: {}` 会在加载时出错。

- `graph` 需要 `rules`，没有额外规则时可写 `rules: []`。
- `proof` 接受 `allowlist` 和 `requireAncestorEntry`，至少提供其中一项。空的 `allowlist` 不放行任何缺口。
- `source` 至少需要 `knip`、`forbidCrossPackageRelativeImports`、`importAuthority`、`rules` 或 `runtimeModules` 之一。其中 `importAuthority` 需要 `allow`（空集合写成 `allow: {}`），`rules: []` 表示没有额外依赖禁止规则，`runtimeModules: []` 表示关闭默认运行时环境模块豁免。对象形式的 `knip` 至少需要 `root` 或 `workspaces`。

这三个配置域及其内部字段不接受显式 `undefined`；需要使用默认值时，省略对应字段。未知字段、错误的字段类型和空的配置域会在加载时报错；需要结合工作区判断的路径、归属和覆盖问题由相应检查报告。

配置函数和 Promise 会在配置校验、任务选择之前执行。需要按条件省略 `source` 等字段时，可以使用条件对象展开；不要返回 `source: undefined`。动态值应在配置函数中算好，再返回普通数据。

::: details 配置数据有哪些限制

`graph`、`source` 和 `proof` 必须是配置对象自身的数据属性；顶层字段可以是不可枚举属性，内部字段则必须是普通对象或数组上的可枚举数据属性。这些域不接受 getter、setter、Proxy、继承字段或循环结构。校验会保留 `false` 和空集合，不会自动补值或删除字段。Knip 的 `Symbol.toStringTag` 字符串标记只作为元数据，不能让空的 `knip` 对象变为有效配置。

:::

必要准备失败时，依赖它的任务会标记为 `blocked`；没有目标的框架检查会标记为 `disabled`。命名流水线只记录它声明的任务及必要准备。`check --issues` 读取保存的结果，不重新检查；配置加载错误应根据终端输出排查。独立的 `graph check`、`source check` 和 `proof check` 也可以在省略对应顶层配置时执行。

## `mode`

- **类型：** `string`
- **优先级：** `--mode` → `NODE_ENV` → `'default'`

`mode` 把环境名称传给配置函数，具体差异由函数决定。例如，`limina --mode ci check` 让函数收到 `mode: 'ci'`，不会自动启用某套 CI 规则。

假设 CI 机器的内存有限，你希望它一次只运行一个顶层任务，本地仍按默认设置运行。可以让配置函数根据 `mode` 调整[并发数](./execution.md)。

```js
import { defineConfig } from 'limina';

export default defineConfig(({ mode }) => (mode === 'ci' ? { concurrency: { tasks: 1 } } : {}));
```

用 `pnpm exec limina --mode ci check` 运行。这里限制的是同时运行的顶层任务数，默认检查仍然安排同样的五项任务。

## `command`

- **类型：** `'check' | 'graph' | 'package' | 'proof' | 'release' | 'source' | (string & {})`

`command` 表示当前加载配置的命令族。开放字符串类型还容纳 `build`、`migration` 等当前值，不代表这些名称都对应同名顶层命令。

| 调用                                                | 配置函数收到的 `command`                |
| --------------------------------------------------- | --------------------------------------- |
| `check`、`check <name>`                             | `'check'`                               |
| `graph ...`、`source check`、`proof check`          | 对应的 `'graph'`、`'source'`、`'proof'` |
| `package check`、`release check`                    | 对应的 `'package'`、`'release'`         |
| 不带配置路径的 `checker build`、`checker typecheck` | `'check'`                               |
| `checker build <config>`、`build [target]`          | `'build'`                               |
| `limina-migrate`                                    | `'migration'`                           |

包输出条目不仅供包检查和发布检查使用，`outDir` 还会参与工作区输出范围的识别和源码过滤。如果日常检查也需要把目录识别为输出，应在日常检查时保留对应条目。

如果项目不需要在日常检查时声明这些输出，可以按命令族提供条目：

```ts
import { defineConfig } from 'limina';

export default defineConfig(({ command }) => ({
  ...(command === 'package' || command === 'release'
    ? {
        package: {
          entries: [{ name: '@acme/core', outDir: 'packages/core/dist' }],
        },
      }
    : {}),
}));
```

这样日常 `check` 不会收到这些条目，独立的 `package check` 和 `release check` 则要求对应输出已经构建。

命名流水线只以 `command: 'check'` 加载一次配置；其中的 `package:check`、`release:check` 步骤不会重新按自己的命令族加载。要在流水线中使用包输出，须在这次配置求值时返回条目。例如，根据 `mode === 'release'` 提供条目，再运行 `limina --mode release check publish`。外部命令执行后也不会重新求值配置。

## `cache` {#cache}

- **类型：** `boolean | CacheOptions`
- **默认值：** `true`

`cache` 控制 Limina 是否在不同命令运行之间复用分析结果，默认开启。设为 `false` 后，Limina 不会读取或保存持久化分析结果，但会保留已有缓存文件，并照常加载配置和检查运行期间的输入变化。内存缓存、TypeScript／Vue 的 `.tsbuildinfo`、问题记录等其他数据有各自的行为，不受这个开关控制。

对象形式启用缓存，并要求显式包含 `dependencies: string[]`。空数组合法，`{}` 非法；`enabled`、`force` 等未知字段会报错。`limina` 公开导出 `CacheOptions`。

`check` 和 `graph prepare` 可以读取并保存合格的分析事实。`graph check`、`graph export`、`source check` 和 `build` 只能读取。`limina check [pipeline] --force` 跳过本次的持久化复用，通常仍会保存合格的新事实。`cache: false` 时，`--force` 对持久化分析缓存没有额外影响。

`--force` 不删除快照，也不强制检查器重建。该参数不能与只查询结果的 `--issues` 合用。

通常保持默认值就够了。切换分支、移动源码或调整配置后，照常运行 `pnpm exec limina check`。Limina 会重新查找项目和检查器，根据当前文件、配置和工具链判断哪些分析结果可以复用。项目结构变化时，可能要重新分析整个项目。

如果你从归档还原文件，并保留了旧的修改时间，或直接修改了安装目录中的类型文件而没有改变包信息和路径，可以运行一次下面的命令。

```sh
pnpm exec limina check --force
```

这次会重新分析输入。若想知道为什么某条规则没有随外部文件变化而更新，还要看下面的 `cache.dependencies`。

::: details 哪些变化会影响复用

持久化分析不要求锁文件。独立运行时会重新发现配置和聚合入口。复用分析前，Daemon 会一起核对已记录的输入、目录成员和已送达的变更。包清单的文件身份、修改时间、状态变更时间以及包边界变化都会影响关联项目。Limina 还会记录本地类型目录和已安装类型包的清单、链接等信息。能确定影响范围时，普通 TypeScript 项目可以只重新分析受影响的入口。检查器仍可能加载它们依赖的其他文件。

对于路径仍指向原文件的源码，如果修改时间不晚于上次保存分析结果的时间，Limina 可以复用原来的内容标识。保留或回退时间戳的编辑可能绕过这一步的内容检查，因此这类操作后建议使用 `--force`。

:::

### `cache.dependencies` {#cache-dependencies}

- **类型：** `string[]`（对象形式必填）
- **默认值：** 省略 `cache` 或 `cache: true` 时不声明额外文件

如果配置通过 Node 模块系统之外的方式读取本地文件，并且文件内容会影响配置或检查结果，请在 `cache.dependencies` 中声明它。

`cache.dependencies` 作用于整份配置。若要按包关闭 Knip 缓存，或声明只影响特定包 Knip 结果的额外文件，请使用[按包 Knip 缓存配置](./source-checks.md#knip-cache)，其中依赖路径相对于各自的包目录。

例如，在 Limina 配置文件旁创建 `rules.json`：

```json
[
  {
    "from": "apps/web/tsconfig.json",
    "deny": [{ "dep": "node:*", "reason": "浏览器代码不能依赖 Node 内置模块" }]
  }
]
```

下面的 `limina.config.mjs` 用 `fs.readFileSync()` 读取该文件，并将它声明为缓存依赖：

```js
import { defineConfig } from 'limina';
import { readFileSync } from 'node:fs';

const rules = JSON.parse(readFileSync(new URL('./rules.json', import.meta.url), 'utf8'));

export default defineConfig({
  cache: { dependencies: ['./rules.json'] },
  source: { rules },
});
```

如果项目已有 Limina 配置，请将这些字段合并进去。每条规则作用于命中 `from` 的已激活源码配置，详见[源码检查](./source-checks.md#rules)。

把这份配置放进项目后，有几个细节会影响下一次检查。

- `./rules.json` 是相对于 **Limina 配置文件所在目录** 的路径，即使这个目录与工作区根目录不同。可以用绝对路径或 `../`，不能填目录、通配符、URL、空字符串或非字符串值。重复路径会合并。
- 声明一个还不存在的文件也可以，创建、删除或改动符号链接目标都会影响缓存。但示例中的 `readFileSync` 仍要求文件存在。也可以声明一份配置代码不直接读取的文件，用它提示 Limina 何时重新分析。`dependencies: []` 表示没有额外文件。
- 文件修改时间变化后，Limina 会重新计算内容哈希。只改时间、内容相同，仍有机会复用上次结果。内容改变时，即使最后返回的配置相同，也要重新分析。如果修改文件后恢复了原时间戳，运行 `pnpm exec limina check --force`，避免复用旧哈希。

如果 `rules.json` 是脚本生成的，请先让脚本执行完，再启动 Limina。配置执行结束后，Limina 会记录文件内容，并在使用分析结果和保存缓存前再次检查。期间内容或文件指向变化会中断命令，已执行的检查器和写入不会自动重做。这个机制无法捕获配置代码读取文件到登记文件之间的所有变化。

### 何时声明锁文件？

如果希望安装依赖后重新分析，可以声明锁文件。Limina 会在下次检查时按工作区包管理器的选择规则核对成员增删。新增包命中已有通配符时，无需修改锁文件或使用 `--force`。监听目录之外的变更可能不会触发空闲预热。Limina 不监听 `node_modules`，也不会自动用上级工作区的锁文件使分析失效。

如果 Limina 配置与 pnpm 工作区文件位于同一目录，可用 `cache: { dependencies: ['./pnpm-lock.yaml', './pnpm-workspace.yaml'] }` 同时声明这两个文件。任一文件的有效版本变化后，下次调用会重新绑定配置并重新发现成员。配置文件放在子目录时，请按实际位置填写相对路径。如果安装依赖后没有已声明的输入发生变化，可运行 `pnpm exec limina check --force` 重新分析。各个 Checker 仍自行管理增量缓存。

### 哪些外部文件需要自己列出来？

每次启动 CLI 都会重新求值配置。Limina 会在加载阶段观察实际执行的 ESM、CommonJS 和动态导入，以及相应的解析结果。已加载模块或解析关系变化时，缓存会失效；没有执行的动态导入不会因为写在代码里就成为缓存依赖。

自动观察只覆盖能够可靠识别的模块加载，不会发现所有 JavaScript 副作用。通过其他方式读取 JSON、YAML 或文本文件时，请使用 `cache.dependencies`。如果加载器无法提供足够的源码或模块信息，Limina 会重新分析；例如 `tsx` 的 CommonJS 扩展钩子绕过源码观察时就是如此。

已启用的 Yarn PnP 通过实际运行的 PnP API 标识其加载器。Limina 将入口及可选的加载器和数据文件纳入复用校验。无法识别的 Node 启动选项 `--require`、`--import`、`--loader` 及对应的 `NODE_OPTIONS` 覆盖会在配置求值前被拒绝，因为它们可能保留过期的模块解析状态。需要受支持的转换加载时，可使用 `pnpm exec limina --config-loader tsx check`。

配置函数可以在返回数据前执行导入；如果返回的配置仍包含可执行回调或无法可靠识别的值，Limina 不会读取或保存持久化分析结果。观察结束后才加载的模块不在自动依赖范围内。每条 CLI 命令使用新的进程，不提供嵌入进程内的配置热更新保证。

`cache.dependencies` 只描述文件，不能直接记录环境变量、网络请求、时间、随机值或外部服务。可能的话，应让这些输入的影响体现在返回的配置数据中；无法判断缓存是否有效时，使用 `--force` 重新分析。只查询记录的 `check --issues` 仍不执行配置。

## 公开 API

`limina` 根入口在运行时导出 `defineConfig`。配置类型和治理问题类型（如 `LiminaConfig` 和 `GovernanceIssue`）可通过 `import type` 导入。

## 配置结构 {#configuration-structure}

`regions` 的两个可选字段对所有激活包共同生效。

| 字段                                | 用途                                             |
| ----------------------------------- | ------------------------------------------------ |
| [`regions.scope`](./regions.md)     | 决定哪些包参与，以及遇到嵌套包时在哪里停止查找。 |
| [`regions.checkers`](./checkers.md) | 选择项目入口并指定负责的检查器。                 |

假设 `scripts/tsconfig.json` 已经覆盖 `scripts/.tools/` 中的工具。下面的配置允许 Limina 继续查找符合条件的嵌套包作用域，在默认覆盖范围上加上隐藏目录中的工具，并指定 `tsc` 负责脚本项目。

```js
import { defineConfig } from 'limina';

export default defineConfig({
  regions: {
    scope: { extendNestedPackageScopes: true },
    checkers: { tsc: { include: ['scripts/tsconfig.json'] } },
  },
  source: { forbidCrossPackageRelativeImports: true },
});
```

顶层 [`source`](./source-checks.md) 设置导入策略。上例禁止跨包相对导入。Proof 在激活区域清点哪些文件，见[必须覆盖的文件](./source-boundary.md)。

其他顶层字段包括 `graph`、`proof`、`package`、`release`、`pipelines`、`concurrency` 和 `cache`。省略的字段使用各自的默认行为。

配置路径的基准并不完全相同：源码和区域选择器相对于治理根 `config.rootDir`，而 `cache.dependencies` 相对于配置文件所在目录。`package.entries[].outDir` 即使在没有运行包检查时，也会参与输出目录发现和源码过滤。各字段的用途见[配置概览](./index.md)。
