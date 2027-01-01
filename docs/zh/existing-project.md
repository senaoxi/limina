# 在现有项目中接入 Limina

假设你的项目已经能运行 TypeScript 检查。第一次接入的目标是让 Limina 用现有的配置检查一次，看看哪些源码没有被检查、哪些导入有问题。保留原有的构建和测试脚本，方便比较两次结果。

## 选好检查的目录

找到平时安装依赖的 `package.json`。单包项目就在它旁边放配置。要一起检查多个工作区包，在声明工作区的根目录安装和配置 Limina。比如，要检查 `packages/app` 和 `packages/ui` 之间的导入，就把配置放在两者共同的工作区根。

Limina 从所选配置向上找最近的 `package.json`，再读取这个包自己的工作区声明。在子包放配置不会自动检查父工作区。已有配置时，先看[配置查找顺序](./config/config-file.md#治理根)，同一目录的 `limina.config.mts` 会优先于 `limina.config.mjs`。

## 在项目中安装 Limina {#install-package}

先对照[环境要求](./getting-started.md#requirements)检查 Node.js 和 TypeScript 版本。如果项目已有兼容的 TypeScript，在刚才选好的目录里只需安装 Limina。按项目结构选择下面一条命令。

::: code-group

```bash [pnpm 单包]
pnpm add -D limina@latest
```

```bash [pnpm 工作区根目录]
pnpm add -D -w limina@latest
```

:::

`-D` 把 Limina 加入开发依赖。工作区命令中的 `-w` 告诉 pnpm 把它写入根目录的 `package.json`，这样整个工作区可以共用一份安装。

## 先用默认配置 {#最小手动配置}

如果已有 Limina 配置，沿用它就好。否则，在选好的目录新建 `limina.config.mjs`，将下面的内容写进去。选用 `.mjs` 可以让配置文件本身留在默认的 TypeScript 检查范围以外。

```js
import { defineConfig } from 'limina';

export default defineConfig({});
```

把 `.limina/` 加到 `.gitignore`。这个目录会保存生成的配置、内部声明、缓存和检查记录。手动创建配置后就可以继续。如果希望工具帮你创建配置，请先看[初始化会修改哪些文件](#initializer)，两种方式选一种即可。

看看项目的 `tsconfig.json`，按实际情况选择下一步。

- **只有一份配置，直接包含源码，没写 `references`**，可以直接[运行检查](#run)。
- **有多份配置**，先看入口能否找到[每份负责源码的配置](./concepts.md)。如果写了 `references`，请对照下表。
- **要检查 Vue、Astro 或 Svelte 组件**，还要[准备框架检查器和文件范围](./config/checkers.md#components)，再运行检查。

## 已经有项目引用，哪些能保留？ {#已有项目引用时先迁移}

先找出写着 `references` 的配置。在安装了 TypeScript 的目录里运行下面的只读命令。逐份检查时，把末尾的 `tsconfig.json` 换成对应的配置路径。

```sh
node --input-type=commonjs -e "
const ts = require('typescript')
const path = require('node:path').resolve(process.argv[1])
const config = ts.getParsedCommandLineOfConfigFile(path, {}, {
  ...ts.sys,
  onUnRecoverableConfigFileDiagnostic(d) { throw Error(ts.flattenDiagnosticMessageText(d.messageText, ' ')) }
})
for (const d of config.errors) console.error(ts.flattenDiagnosticMessageText(d.messageText, ' '))
console.log(JSON.stringify({ options: config.options, files: config.fileNames }, null, 2))
" tsconfig.json
```

先处理命令报告的配置错误。TypeScript API 会打印解析后的编译选项，包括继承的设置，并在 `files` 中列出根文件。即使原配置写着 `files: []`，本文件或继承来的 `include` 仍可能选中源码。框架组件还要看对应检查器实际读入的文件。

| 你看到的配置                                                     | 如何处理                                                                   |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------- |
| 名为 `tsconfig.json`，没有根文件，直接用 `references` 列出子项目 | 可以保留这种[聚合配置](./concepts.md#聚合器配置)，继续逐个查看它引用的文件 |
| 名为 `tsconfig.solution.json` 等其他名字，只负责引用子项目       | 不能直接用作中间聚合配置，先预览迁移                                       |
| 直接包含源码，同时写了 `references`，即使是空数组                | 先预览迁移，核对哪些引用要保留，别直接删除                                 |

例如，`tsconfig.lib.json` 可以作为包含源码的子项目，前提是从选中的 `tsconfig.json` 能找到它。上表第二行针对的是只负责组织其他项目的配置。

预览时迁移工具不写项目文件，但配置模块本身仍会执行。请先读过项目的配置，只在信任的项目中运行。

需要迁移时，再单独安装 `limina-migrate`。在 pnpm 工作区根目录运行下面两条命令，先安装工具，再预览改动。单包项目安装时去掉 `-w`。

```sh
pnpm add -D -w limina-migrate@latest
pnpm exec limina-migrate --dry-run --yes
```

先阅读预览中的范围和写入计划。如果计划包含意料之外的包、出现阻塞项，或提示依赖比较不完整，先停下核对配置、生成文件和原有引用的用途。分析没有看到某条依赖，不能作为删除原引用的理由。

正式写入要求目标位于 Git 工作树中。先保存当前改动，确认预览符合预期后再运行 `pnpm exec limina-migrate`。用 `git diff` 和 `.limina/migration/latest.json` 核对变更，再运行下面的检查。迁移不会替代完整检查，也不保证与原生 `tsc -b` 等价。适用条件、写入和恢复方式见[迁移说明](./cli.md#limina-migration)。

## 运行检查，比较结果 {#run}

在放置配置的目录执行下面的命令。

```sh
pnpm exec limina check
```

如果报告 `limina check passed`，检查一下[实际执行了哪些任务](./built-in-tasks.md)，尤其是你期望的框架检查器。接下来可以[把这条命令加入项目脚本](./workflows.md)。

第一次报错很常见。比如 `proof:check` 指向 `scripts/build.ts` 时，先看原来的 `include` 是否只写了 `src`。从[报错找到修复方法](./troubleshooting.md)，改动后重新运行同一条命令。包和发布检查需要[另行准备产物](./build-and-package.md)。

## 可选，用 init 创建配置 {#initializer}

如果还没有手动创建配置，希望同时生成脚本和忽略规则，可以选择这个方式。

::: warning 初始化会修改项目文件
`limina init` 可能创建或修改 `limina.config.mts`、`.gitignore`、`package.json` 和依赖，还会删除根目录的 `.limina/`，包括已有检查和迁移记录。新建的 `.mts` 配置也会优先于同目录已有的 `.mjs` 配置被发现。请先查看并保存需要保留的内容。`--yes` 会接受核心初始化确认，包括覆盖已有配置或冲突脚本。
:::

在选定的项目目录执行：

```sh
pnpm exec limina init
```

初始化会向上查找最近的 `package.json`，并在其旁边创建配置，不会添加工作区声明或改写源码 `tsconfig`。如果它修改了依赖或创建了包清单，按提示重新安装依赖。生成的 `limina:build` 脚本执行 Limina 的内部声明构建，不是生产打包命令。其他初始化行为见[命令行参考](./cli.md#limina-init)。

## 如果配置文件自身被报告为未覆盖 {#config-coverage}

已有 `limina.config.mts` 时，直接检查这份文件的归属即可，无需重新初始化。

激活区域内的 `limina.config.mts` 本身也[需要获得覆盖](./config/source-boundary.md)。把它纳入合适的 `tsconfig` 后再运行检查。`.mjs` 不在必须覆盖的 TypeScript 后缀内。

如果这份配置有意交给其他任务检查，请在 `limina.config.mts` 里写下例外和原因。

```ts
import { defineConfig } from 'limina';

export default defineConfig({
  proof: {
    allowlist: [{ file: 'limina.config.mts', reason: '由工具链流水线单独检查' }],
  },
});
```

运行 `pnpm exec limina proof check`，查看有多少缺口由[例外](./config/proof-allowlist.md)放行。
