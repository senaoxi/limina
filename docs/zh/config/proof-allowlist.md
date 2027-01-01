# 覆盖例外和入口祖先约束

Proof 默认检查覆盖，不放行任何缺口。配置 `proof` 时，至少设置 `proof.allowlist` 和 `proof.requireAncestorEntry` 中的一项。单独运行 `limina proof check` 与流水线中的 `proof:check` 使用相同规则。

## `allowlist`

每条例外都要填写非空的 `reason`，并在 `file` 和 `glob` 中二选一。路径相对 `config.rootDir`，使用 `/` 分隔。已激活的外部包可以使用 `../`。

```ts
import { defineConfig } from 'limina';

export default defineConfig({
  proof: {
    allowlist: [
      { file: 'fixtures/pages/[id].ts', reason: '保留路由样例的字面文件名' },
      { glob: 'examples/**/*.ts', reason: '每个示例自行运行检查' },
    ],
  },
});
```

`file` 按字面量匹配，方括号等字符没有特殊含义。`glob` 只匹配[必须覆盖的文件](./source-boundary.md)中还没有检查器覆盖的路径，包括已准入的点目录内的路径。它不会触发新的目录遍历。合法例外暂时没有命中时不会报错。例外失效后建议删掉，避免将来放行意外遗漏。

运行 `pnpm exec limina proof check`，分别查看检查器覆盖数量与例外放行数量。例外不会把文件加入编译器，也不能消除类型错误、解决归属冲突或授予导入权限。

## `requireAncestorEntry` {#ancestor-entry}

该布尔值默认为 `false`。如果项目依赖沿父目录查找 `tsconfig.json` 的工具，可以启用这项约束。对于每份有直接成员的源码配置，至少要有一个关联入口位于**所有直接管辖文件**的最长公共目录或其祖先目录。入口可以是该配置本身，也可以经项目引用到达它。更近但无关的 `tsconfig.json` 不影响结果。两个入口各覆盖一个分支也不能合并通过。

例如，`app/tsconfig.json` 引用 `app/tsconfig.web.json`。后者纳入了 `app/src/a.ts`，还通过 `allowJs` 纳入了 `shared/tool.js`。两个文件的公共目录是仓库根目录，`app` 下的入口位置太深。可以在根目录添加引用 `./app` 的 `tsconfig.json`，也可以把脚本交给合适的项目管辖。配置例外不能解决 `LIMINA_PROOF_ANCESTOR_ENTRY_MISSING`。

```ts
import { defineConfig } from 'limina';

export default defineConfig({ proof: { requireAncestorEntry: true } });
```
