# 限制项目之间的依赖方向

浏览器代码里误写了 `import { readFileSync } from 'node:fs'`，装有 Node 类型的项目可能照样通过类型检查。你可以让 Limina 在代码合并前指出这行导入，并告诉作者为什么浏览器不能读取服务器上的文件。

先看你想限制什么。禁止某类代码导入指定的包或模块，用 `deny.deps`；控制项目可以或禁止引用哪些源码 `tsconfig` 的声明目标，用 `deny.refs` 或 `allow.refs`。所有规则都集中在 `limina.config.*` 中声明，无需修改各个 `tsconfig.json`。

先在 Limina 配置的 `graph.rules` 中添加一条规则：

`limina.config.mjs`：

```js
import { defineConfig } from 'limina';

export default defineConfig({
  graph: {
    rules: [
      {
        from: 'apps/web/tsconfig.json',
        deny: {
          deps: [{ name: 'node:*', reason: '浏览器代码不能依赖 Node 内置模块' }],
        },
      },
    ],
  },
});
```

下面假设 Limina 配置位于工作区根目录，`apps/web` 有自己的 `package.json`，并已被工作区声明纳入（例如 `pnpm-workspace.yaml` 中的 `packages` 覆盖了 `apps/web`）。

这个例子中的 `apps/web/tsconfig.json` 直接包含 `src` 下的浏览器代码，不需要额外添加 `liminaOptions`：

`apps/web/tsconfig.json`：

```jsonc
{
  "include": ["src/**/*.ts"],
}
```

保留项目实际需要的 `compilerOptions`。如果该配置覆盖的文件导入 `node:fs`，运行 `pnpm exec limina graph check` 会报告 `LIMINA_GRAPH_ACCESS_DENIED` 和规则中的原因。移除或调整这条导入后再检查。

默认 `limina check` 也包含图检查。不配置 `graph` 时，图检查仍会执行，但不会添加这些自定义规则。配置 `graph` 时必须声明 `rules`；`rules: []` 表示没有附加规则，`graph: {}` 无效。

在包含 `graph:check` 的流水线（例如默认 `limina check`）中，`graph.rules` 违规会让 `graph:check` 失败，但 `source:check`、`proof:check`、`checker:build` 和 `checker:typecheck` 仍会继续执行，以便一次看到完整诊断。在不含 `graph:check` 的纯检查器命名流水线中，适用的引用规则仍会在编译器执行前检查。

## `rules`

- **类型：** `GraphRule[]`
- **单条结构：** `{ from: string | string[]; allow?: { refs?: GraphRuleReferenceEntry[] }; deny?: { deps?: GraphRuleDependencyEntry[]; refs?: GraphRuleReferenceEntry[] } }`

每条规则都在**已激活的源码配置**全集上匹配（相对于 `config.rootDir` 的 POSIX 路径，不包含 solution 聚合 `tsconfig.json` 和 `.limina/` 生成文件）。

- 必须显式写出 `tsconfig` 文件名或通配符（例如 `'packages/*/tsconfig.json'` 或 `'apps/**/tsconfig.*.json'`），不会对 `'packages/shared'` 这类裸目录做隐式展开。
- 不含通配符的字面量路径如果指向 solution 配置、`.limina/`、目录或缺失/不可达文件，会报告 `LIMINA_GRAPH_CONFIG_INVALID`。
- 含通配符的 glob 若匹配到 0 个已激活源码配置，会输出警告而非错误。
- **单条规则：** 省略 `allow.refs` 时，允许引用除 `deny.refs` 之外的任意已激活源码配置；提供 `allow.refs` 时，仅允许引用命中 `allow.refs` 且未命中 `deny.refs` 的目标（`deny` 始终优先于 `allow`）。
- **多条规则命中同一 `from`：** 所有命中的规则按**逻辑与（AND）**同时生效，且每一条违规规则都会报告。

保留同一行 `node:fs` 导入，可以比较这三次检查：

| 条件                                                   | 运行命令                        | 看这条导入的结果                                    |
| ------------------------------------------------------ | ------------------------------- | --------------------------------------------------- |
| `from` 匹配的是其他源码配置                            | `pnpm exec limina graph check`  | 规则不会作用于 `apps/web/tsconfig.json`             |
| `from` 命中 `apps/web/tsconfig.json`（字面量或 glob）  | `pnpm exec limina graph check`  | 报 `LIMINA_GRAPH_ACCESS_DENIED` 并显示 `reason`     |
| `from` 命中 `apps/web/tsconfig.json`，使用默认源码检查 | `pnpm exec limina source check` | Node 内置模块默认免查包依赖声明，这一步不执行图规则 |

## `deny.deps`

- **类型：** `Array<{ name: string; reason: string }>`

`deny.deps` 禁止源码导入某些包、`#imports` 或 `Node` 内置模块。`name` 可以是包名、`#subpath`（例如 `#server/*`）、`fs`、`node:fs`，也可以用 `node:*` 匹配所有 `Node` 内置模块。

例如，本页开头的规则使用 `node:*`。如果被命中的 `apps/web/tsconfig.json` 覆盖了下面的文件：

```ts
// apps/web/src/load.ts
import { readFileSync } from 'node:fs';
```

这个导入会命中 `graph.rules[0].deny.deps` 中的 `node:*` 规则。也可以按同样的方式增加一条 `name: '@acme/internal-node'`，禁止导入指定的服务端包。处理源码导入或调整规则的 `from` 选择器后，再运行检查。

## `deny.refs`

- **类型：** `Array<{ path: string; reason: string }>`

`deny.refs` 禁止命中的源码项目引用匹配目标的源码 `tsconfig` 声明配置。每个 `path` 都是相对于 `config.rootDir` 的 POSIX 路径或 glob（需显式写出文件名或通配符），适合表达“客户端运行时不能依赖服务端运行时”“公开 API 不能依赖内部工具”这类边界。

示例目录和配置如下：

```text
packages/app/
  package.json
  tsconfig.json
  src/client/tsconfig.lib.json
  src/node/tsconfig.lib.json
  src/client/main.ts
  src/node/read-file.ts
```

`packages/app/tsconfig.json` 作为 solution 入口引用客户端和 Node 两份源码配置：

```jsonc
{
  "files": [],
  "references": [
    { "path": "./src/client/tsconfig.lib.json" },
    { "path": "./src/node/tsconfig.lib.json" },
  ],
}
```

如果没有入口引用这些命名配置，Limina 无法发现目标，字面量 `path` 会报告 `LIMINA_GRAPH_CONFIG_INVALID`。

在 `limina.config.mjs` 中添加规则：

```js
import { defineConfig } from 'limina';

export default defineConfig({
  graph: {
    rules: [
      {
        from: 'packages/app/src/client/tsconfig.lib.json',
        deny: {
          refs: [
            { path: 'packages/app/src/node/tsconfig.lib.json', reason: '客户端不能依赖 Node 源码' },
          ],
        },
      },
    ],
  },
});
```

`packages/app/src/client/tsconfig.lib.json` 和 `packages/app/src/node/tsconfig.lib.json` 都不需要添加图规则元数据：

```jsonc
// packages/app/src/client/tsconfig.lib.json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "types": [],
  },
  "include": ["main.ts"],
}
```

```jsonc
// packages/app/src/node/tsconfig.lib.json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "types": [],
  },
  "include": ["read-file.ts"],
}
```

当 `packages/app/src/client/main.ts` 导入 `../node/read-file.js` 时，NodeNext 会将其解析到 `read-file.ts`。客户端需要 Node 项目提供声明，这条关系命中了 `deny.refs`，报告会显示你配置的 `reason`。

## `allow.refs`

- **类型：** `Array<{ path: string; reason: string }>`

`allow.refs` 作为**白名单**使用，限制命中的 `from` 项目只能引用哪些已激活源码配置。提供 `allow.refs` 时（包括 `[]`，表示禁止所有引用），任何不在 `allow.refs` 匹配集合内的推导引用都会被报告为 `LIMINA_GRAPH_ACCESS_DENIED`。

每个 `path` 都是相对于 `config.rootDir` 的 POSIX 路径或 glob（需显式写出文件名或通配符），指向已激活源码配置。字面量路径若指向 solution 配置、`.limina/` 或未治理/缺失配置，会报告 `LIMINA_GRAPH_CONFIG_INVALID`。同一目标同时命中 `allow.refs` 和 `deny.refs` 时，以 `deny.refs` 为准。

`allow.refs` 不会创建引用，也不会豁免未说明的额外引用。如需补充静态导入分析看不到的真实声明构建关系（例如计算后的运行时导入或生成清单），请在声明它的源码配置中使用 `liminaOptions.implicitRefs`，完整形状见[补充声明关系示例](../import-resolution-to-declaration-build-graph.md#implicit)。
