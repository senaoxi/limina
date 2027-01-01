# 快速开始

Limina 可以帮你发现一类容易忽略的问题。项目里的 TypeScript 文件越来越多，`tsc` 一直通过，但有没有文件从来没被检查过？

在这个练习里，你会先检查一个函数，再增加一个脚本，比较内部声明构建和完整检查分别能发现什么。最后，给脚本加上一个类型错误，就能分清什么时候该改 `tsconfig`，什么时候该改代码。

想先判断是否适合自己的项目，可以看[Limina 能帮我做什么](./why.md)。想直接在现有仓库里试用，可以跳过练习，从[接入已有项目](./existing-project.md)开始。

## 准备示例项目 {#requirements}

先准备好 Node.js 和 pnpm。本例使用 ES 模块（`import` 和 `export`）。Limina 支持 Node.js `^22.22.3 || ^24.15.0 || >=26.0` 和 TypeScript `>=5.4.0 <5.10.0 || >=6.0.0 <6.1.0`。如果你已经在用 npm、Yarn 或 Bun，也可以继续使用项目原来的包管理器。

### 创建练习目录

找一个不属于其他工作区的目录，在里面创建独立的小项目。这样可以放心修改示例文件。

```sh
mkdir limina-example
cd limina-example
mkdir src scripts
```

### 准备三个文件

接下来的命令都在 `limina-example` 中运行。先创建下面三个文件。`package.json` 说明这是一个使用 ESM 的包，`tsconfig.json` 告诉 TypeScript 此时只从 `src` 选择源码。先让 `scripts` 目录保持为空。

`package.json`：

```json
{
  "name": "limina-example",
  "private": true,
  "type": "module"
}
```

`tsconfig.json`：

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "types": []
  },
  "include": ["src/**/*.ts"]
}
```

`src/index.ts`：

```ts
export function greet(name: string): string {
  return `Hello, ${name}!`;
}
```

这里用 `types: []` 避免自动引入其他包提供的全局类型。现有项目应保留自己需要的类型环境。

### 安装 Limina 和 TypeScript {#install}

在 `limina-example` 目录中运行下面的命令。这里选用兼容的 TypeScript 6.0 系列，避免安装到 Limina 尚不支持的版本。

```sh
pnpm add -D limina@latest typescript@~6.0.3
```

`limina@latest` 会从 npm 安装标记为 `latest` 的 Limina 发行包。`-D` 将两个工具记入 `package.json` 的 `devDependencies`，供开发时使用。接下来用 `pnpm exec limina` 运行这个项目安装的版本。

## 第一次运行检查

在 `package.json` 旁新建这份文件。这里用 `.mjs`，这样示例中的 TypeScript 文件全部是你要检查的业务代码。

`limina.config.mjs`：

```js
import { defineConfig } from 'limina';

export default defineConfig({});
```

`defineConfig({})` 表示采用默认设置。Limina 会找到这里的 `tsconfig.json`，并调用 TypeScript。把 `.limina/` 单独写入 `.gitignore` 的一行，再运行第一次检查。

```sh
pnpm exec limina check
```

看到 `limina check passed` 后，先读摘要中的这几行。

| 任务                | 这个示例中应该看到什么                                                                                  |
| ------------------- | ------------------------------------------------------------------------------------------------------- |
| `proof:check`       | `src/index.ts` 在预期范围内，也确实被项目覆盖。这里的“覆盖”指文件有配置负责检查，与单元测试覆盖率无关。 |
| `checker:build`     | TypeScript 用 Limina 生成的配置构建内部类型声明。即使你只想检查类型，也会看到这项构建。                 |
| `checker:typecheck` | 显示 `disabled`，因为没有 Astro 或 Svelte 目标。普通 TypeScript 检查已经由上一项负责。                  |

`.limina/` 存放生成配置、内部声明、缓存和检查记录。想改检查范围时，请编辑自己的配置。项目原有的生产打包命令仍然保留。

## 看一次检查如何发现遗漏

在项目中新增 `scripts/tool.ts`：

```ts
export const tool = true;
```

先后运行下面两条命令，留意哪一条会提到刚才的脚本。

```sh
pnpm exec limina checker build tsconfig.json
pnpm exec limina check
```

第一条在 `.limina/` 下生成内部声明，构建成功。`tsconfig.json` 只选中了 `src` 里的文件，里面也没有任何代码导入这个脚本，TypeScript 自然不会检查它。

第二条预期会失败。Limina 会把 `scripts/tool.ts` 也列入应该检查的 TypeScript 文件，再和实际覆盖的文件比对。`proof:check` 报告 `LIMINA_PROOF_UNCOVERED_SOURCE_FILE`，提醒你有文件漏掉了。

用下面的命令展开这次检查的问题，找到报告里的 `scripts/tool.ts`。

```sh
pnpm exec limina check --issues --task proof:check --verbose
```

这里要检查这个脚本。只替换 `tsconfig.json` 中的 `include` 字段，保留原来的 `compilerOptions`。

```json
{
  "include": ["src/**/*.ts", "scripts/**/*.ts"]
}
```

现在运行 `pnpm exec limina check`。这次 `scripts/tool.ts` 有了负责它的配置，遗漏报告应该消失。每次修改后都要重新检查。`--issues` 只能读取已经保存的结果。

如果脚本需要另一套类型环境，可以为它[单独准备一份配置](./concepts.md)。对于有意不检查的样例，请[记录覆盖例外](./config/proof-allowlist.md)。

## 再试一次，区分文件遗漏和类型错误

保留刚刚扩大的 `include`，把 `scripts/tool.ts` 的内容改成下面这一行。

```ts
export const tool: number = 'wrong';
```

分别运行这两条命令。第二条预期会失败。

```sh
pnpm exec limina proof check
pnpm exec limina checker build
```

第一条仍会通过，因为有一份配置负责检查这个脚本。第二条调用 TypeScript，报告 `TS2322`，指出字符串不能赋给 `number`。这次要改的是代码。将这一行改为 `export const tool: number = 1;`，再运行 `pnpm exec limina check` 完成练习。

现在你可以用同样的方法检查自己的项目了。先[选择在哪个目录接入](./existing-project.md)，再学会[从检查报告找到出错的文件](./built-in-tasks.md)。
