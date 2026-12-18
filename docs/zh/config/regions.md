# 选择参与检查的包和子目录

仓库里既有要发布的库，也有实验包和带独立 `package.json` 的测试样例。哪些目录应该一起检查？Limina 先从工作区声明找出包，再决定从每个包往下找文件时要在哪里停下。这里把最终参与检查的范围叫作**治理区域**，把参与这次检查的包叫作**激活包**。

如果所有工作区成员都应该参加，一般可以省略 `regions.scope`。要排除某些内容时，先确定你希望保留什么。

| 目的                                           | 使用哪个设置                                                          |
| ---------------------------------------------- | --------------------------------------------------------------------- |
| 一个工作区包由另一套流程负责                   | 用 `regions.scope.exclude` 的 `workspace-package` 规则排除该包。      |
| 外层包不应进入有自己清单的子目录               | 默认会在嵌套清单处停下。需要明确排除时用 `package-scope`。            |
| 隔离一份有问题的 TypeScript 配置，保留包和源码 | 用 `tsconfig` 规则指定确切文件，并处理其他配置中指向它的引用。        |
| 只调整要检查的文件或自动发现的入口             | 分别看[源码边界](./source-boundary.md)和[检查器配置](./checkers.md)。 |

例如，当前工作区包含 `packages/playground`，但这个包由另一套检查流程负责，可以按包目录排除它：

```js
import { defineConfig } from 'limina';

export default defineConfig({
  regions: {
    scope: {
      exclude: [
        {
          kind: 'workspace-package',
          include: ['packages/playground'],
          reason: '这个包由另一套 Limina 运行独立治理。',
        },
      ],
    },
  },
});
```

运行 `pnpm exec limina check`。这次不会检查 `playground` 自己的源码，但如果其他包仍导入被排除的源码，还是会出现越界报告。先确认路径是否选对，再决定是恢复这个包，还是让使用方改用合适的入口。排除父包不会自动排除工作区单独选中的子包。

::: details 配置字段类型

```ts
interface RegionScopeConfig {
  extendNestedPackageScopes?: boolean;
  exclude?: RegionExcludeConfig[];
}

interface RegionExcludeConfig {
  kind: 'workspace-package' | 'package-scope' | 'tsconfig';
  include: string[];
  reason: string;
}
```

:::

## 怎样发现点目录中的 tsconfig？

Limina 从每个激活包的根目录开始查找。工作区将 `.tools` 选为独立包时，Limina 会发现 `.tools/tsconfig.json`，也会从这个包根查找源码。普通包内部的 `.tools`、`.cache` 等点目录默认跳过。单独的 `.` 仍表示当前目录。

如果要检查点目录里的项目，可以用[具名检查器](./checkers.md)选中它的 `tsconfig.json`，也可以从已选中的解决方案配置通过 `references` 引用它。Limina 会沿引用继续查找，同目录下无关的配置仍不参与。嵌套工作区和包边界、精确配置排除及输出根依然有效。

例如，未被选中的 `.cache/tsconfig.json` 即使把 `liminaOptions.outputs.outDir` 声明为 `../generated`，也无法让 `generated/` 中的源码消失。如果引入隐藏配置的解决方案本身落入输出目录，Limina 会重新判断隐藏配置是否仍然可达，再决定是否保留它声明的输出。

## `exclude`

- **类型：** `RegionExcludeConfig[]`
- **默认值：** `[]`

每条规则都必须提供 `kind`、非空 `include` 数组和非空 `reason`。Limina 不会根据路径推断 `kind`。

对于 `workspace-package` 与 `package-scope`，`include` 匹配相对于 `config.rootDir` 的候选根目录路径。`config.rootDir` 外的激活包可以使用 `../`。它不匹配包名、`package.json` 路径、`pnpm-workspace.yaml` 路径、规范化后的物理路径或任意普通文件。

例如，包或包作用域根目录位于 `packages/app/fixtures/local` 时，应使用 `packages/app/fixtures/local`，也可以使用 `packages/**/fixtures/**` 这类根目录通配模式。`**/package.json` 不会命中。

两种包类型的 `kind` 各自只对应一种候选：

- `workspace-package` 从治理根的完整原始成员中选择包根，包括单包项目的根。Limina 会在重叠检查前验证这些规则，再让匹配的包退出源码归属、依赖授权、源码与检查器发现以及生成图。匹配父包不会自动排除未匹配的激活后代，需要时必须显式匹配每个后代。如果工作区根目录本身也是激活包，可以用 `include: ['.']` 只排除根包，工作区和其他激活包不会因此被排除。显式配置的 `package.entries` 仍是独立产物条目，不会被这类规则删除。
- `package-scope` 选择嵌套 `package.json` 的根目录。它既可以选择已扩展的包作用域，也可以选择原本已经停止治理的包作用域。排除后，当前外层包的治理范围在该目录停止，不再向下发现文件。边界下方若另有独立激活的工作区包，它仍从自己的包根启动治理。要让它退出本次运行，须另用 `workspace-package` 排除。

规则只与同 `kind` 的候选匹配。因此，同一个目录即使同时是激活包和嵌套包作用域，这两种身份也不会合并。

每条包类型规则都必须至少命中一个同 `kind` 的候选。`workspace-package` 规则会在激活与重叠检查前，使用完整的原始包候选集合验证；`package-scope` 规则则在嵌套描述文件与输出可见性稳定后验证。描述文件路径、`node_modules`、`.git`、`.limina`、明确配置的输出目录等固定发现忽略项，以及只属于其他 `kind` 的路径，都不能让规则通过匹配验证。同一个候选也不能被多条规则命中；应让模式互不重叠，而不是依赖数组顺序。

### 精确 `tsconfig` 排除

`kind: 'tsconfig'` 接受相对于配置根的精确 `tsconfig.json` 或 `tsconfig.*.json` 文件路径，允许 `../`，不接受目录或通配选择器。它只移除匹配的配置文件，不改变包的激活状态和源码文件治理权限。被排除的文件不存在时不会报错，因此删除隔离的坏文件不会让排除规则失效。包类型的候选命中和重叠规则不应用于该类型。

Limina 先判断一份配置是否被精确排除，再读取其余配置中的 `outputs`。因此，被排除配置中声明的输出目录也不会因为这份声明被排除在源码发现之外。

```js
import { defineConfig } from 'limina';

export default defineConfig({
  regions: {
    scope: {
      exclude: [
        {
          kind: 'tsconfig',
          include: ['packages/app/tools/tsconfig.json'],
          reason: '该配置无法解析；指向它的成员引用已被修剪。',
        },
      ],
    },
  },
});
```

示例不会排除 `packages/app`、兄弟配置或 `tools` 内的源码文件。保留下来的聚合配置引用若仍指向被排除文件，依然是输入问题。持久化及动态配置限制见[迁移](../cli.md#limina-migration)。

### 排除后为什么还有报错

假设你排除了 `playground`，但 `app` 仍导入其中的实现。Limina 会指出越界访问的位置，并在有记录时显示排除原因。项目引用也受这条边界约束。给检查器加 `exclude` 只改变从哪里开始找配置，已经选中的入口仍然可以通过引用找到其他配置。

如果只想减少需要覆盖的文件，保留包本身，改用 [`regions.source.exclude`](./source-boundary.md)。遇到嵌套工作区时，外层包自动停止查找，无需为这个工作区根额外写排除规则。外层工作区单独选中的子包仍会从自己的目录开始检查。

## 为什么没有发现某个包或子目录？

所选配置最近的 `package.json` 确定治理根。如果该根声明了工作区，Limina 按相应包管理器的规则发现成员；否则只包含根包。详见[配置发现与治理根](./config-file.md#治理根)。

Limina 先用完整的包集合验证并应用 `workspace-package` 排除规则，再为剩余的包分别建立治理范围。每个范围从包根目录开始，受包边界约束。包根目录的 `package.json` 用于确定源码归属和依赖授权。

激活包可以位于 `config.rootDir` 外。报告会保留 `../shared` 这类显示路径，归属和冲突判断则使用规范化后的物理目录。

工作区包发现遵循所选包管理器的策略。遍历始终排除以下目录名：

| 包管理器 | 固定忽略目录                         |
| -------- | ------------------------------------ |
| pnpm     | `node_modules`、`bower_components`   |
| npm      | `node_modules`                       |
| Yarn     | `node_modules`、`.git`、`.yarn`      |
| Bun      | `node_modules`、`.git`、`CMakeFiles` |

`test` 和 `tests` 被匹配时是普通候选目录。通配模式的选择语义因包管理器而异：例如 npm 和 Bun 的后续正向模式可以重新包含包，而 pnpm 和 Yarn 保留排除。精确排除一个包不一定排除其后代，需要排除子树时应显式声明。根包清单独立于通配模式加入，包名可以缺省。

Limina 根据治理根的工作区声明和包管理器元信息选择相应策略。`packageManager` 中的版本号不会改变这些选择规则；如果项目依赖某个包管理器版本的特殊发现行为，应对照实际工作区成员检查治理范围。识别方式见[配置文件](./config-file.md#治理根)。

这些受支持的发现规则不证明包管理器的完整配置合法。即使某个包管理器版本允许显式选中元数据目录，Limina 仍保留上表的固定忽略目录。

每个包治理单元内部遵循这些边界规则：

- 默认情况下，遇到嵌套 `package.json` 就从该目录停止治理。
- 嵌套工作区根（`pnpm-workspace.yaml` 或具有自有 `workspaces` 字段的 `package.json`）永远会停止当前包治理单元的遍历。
- 激活的父包不会遍历激活的子包；Limina 会从子包根目录启动独立发现任务。
- 一个目录即使位于工作区根目录下，只要不属于被激活的工作区包，也不会自动进入当前区域。

例如，使用默认配置时：

```text
packages/app/                         受治理，由 packages/app/package.json 归属
packages/app/src/                     受同一个源码所属包管辖
packages/app/fixtures/package.json    嵌套包作用域边界
packages/app/fixtures/src/            不属于当前区域
packages/app/vendor/pnpm-workspace.yaml  工作区硬边界
packages/app/vendor/pkg/              不属于当前区域
```

自动检查器发现不会进入这些已停止的边界。如果显式选中的源码配置拥有或包含边界另一侧的文件，Limina 会报告越界，而不是静默扩大治理区域。

这些停止点只约束当前正在查找文件的包。假设工作区把 `packages/app/vendor/pkg` 也单独列为成员，那么 `app` 不会进入 `vendor`，但 Limina 仍会从 `pkg` 开始查找它自己的文件和检查器入口。工作区根目录外的成员也按同样的方式处理。

默认检查会在 `workspace:validate` 这一步检查包范围。迁移同样要先确定哪些文件可以处理。

建立归属索引前，Limina 会拒绝以下结构问题：

- 应用 `workspace-package` 排除后仍处于激活状态的非根包，如果自身又声明另一个工作区根，会报告 `LIMINA_WORKSPACE_REGION_OVERLAP`；
- 两个词法包根目录如果解析到同一个物理目录，会报告 `LIMINA_WORKSPACE_PACKAGE_IDENTITY_CONFLICT`；
- 不安全的输出归属和无法稳定的输出可见性分别报告 `LIMINA_WORKSPACE_OUTPUT_ROOT_INVALID`、`LIMINA_WORKSPACE_OUTPUT_CYCLE`。

这些都是工作区验证错误。无效包区域不会参与归属、源码发现、生成图、迁移、包选择、发布选择或产物生成。

## `extendNestedPackageScopes`

- **类型：** `boolean`
- **默认值：** `false`

当嵌套 `package.json` 只是用于解析包作用域，但其中源码仍应由外层工作区包治理时，可以把 `regions.scope.extendNestedPackageScopes` 设为 `true`。

只有同时满足以下条件，嵌套 `package.json` 才能被扩展：

1. 当前工作区声明没有把该目录识别为工作区包。
2. 该清单没有自己的 `name` 字段。
3. 该目录不位于嵌套工作区边界内。

`name` 的判断依据是字段是否存在，而不是值是否有效。例如，`"name": ""` 和 `"name": null` 仍然会阻止扩展。

扩展只发生在当前区域内部。Limina 可以连续穿过多层都满足条件的包作用域，但遇到第一个不满足条件的嵌套清单或嵌套工作区边界就会停止。这个选项不能把被激活工作区包之外的普通目录吸收到当前区域。

被扩展的包作用域不会成为新的源码归属方。它的源码继续使用外层工作区包的清单和依赖声明。不过，这个嵌套清单仍然决定最近的包作用域，供相对导入边界检查和 `package.json#imports` 解析使用。

## 怎样设置输出路径才不会漏掉源码？

例如，`packages/app/tsconfig.json` 中的 `liminaOptions.outputs.outDir: "dist"` 和工作区根配置中的 `package.entries[].outDir: "packages/app/dist"` 可以指向同一个目录。填写路径前，先看是从哪里开始算的。

- 源码选择器和所有 `regions.scope` 选择器都相对于 `config.rootDir`，可以包含 `../`；
- `package.entries[].outDir` 相对于 `config.rootDir`，可以指向外部激活包的输出；
- `liminaOptions.outputs.outDir` 相对于声明它的源码 `tsconfig`；
- 问题记录中的路径相对于 `config.rootDir`，必要时保留 `../`；
- Limina 自己使用的生成配置、内部声明和缓存放在 `.limina` 下。外部包在这里使用 `external/<stable-id>/...` 这样的路径，以免 `../` 把文件写到目录外。交付给使用者的文件则写到你指定的输出目录。

**给产物留一个专用目录。** 例如，可以用 `packages/app/dist`、`packages/app/generated` 或 `../shared/dist`。别把 `outDir` 指向项目根或包根。Limina 会把输出目录从源码发现范围中移除，如果把包根当成输出，连源码和配置都可能一起消失。

Limina 还会检查以下几种情况。

- 输出目录不能等于或包含 `config.rootDir`、任何仍然启用的包根，也不能包含 `.limina` 或位于其中。检查会同时考虑配置中的路径和解析符号链接后的实际路径。排除父包后，仍启用的子包继续受保护。
- `package.entries` 声明的输出目录始终按输出处理。某份 `tsconfig` 声明的输出，只有在 Limina 还能找到这份配置、且配置不在上述包输出内时才生效。如果输出目录会隐藏声明它的配置，或者两份配置的输出互相隐藏对方，就会报错。
