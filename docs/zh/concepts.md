# 给应用和脚本分别配置 TypeScript

假设你已完成[快速开始](./getting-started.md)。现在 `src/index.ts` 和 `scripts/tool.ts` 都能被检查。只要两边需要的类型相同，保留一份 `tsconfig.json` 就够了。

接下来让应用运行在浏览器里，脚本只做数据计算。你希望应用能用 `document.title`，脚本如果误用了它，编辑器和检查命令都能提醒你。把 `DOM` 加进双方共用的配置，就会错过这个错误。

下面只改项目根目录的 TypeScript 配置，保留 `limina.config.mjs` 的默认设置。

## 把两边都需要的选项放在一起

创建 `tsconfig.base.json`。先把原来的通用选项移到这里，分别留给应用和脚本决定读哪些文件、有哪些全局类型。

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "types": []
  }
}
```

## 让每份配置负责一组文件 {#源码配置}

新建 `tsconfig.app.json`。`extends` 让它继承上面的设置，`lib` 加入浏览器类型，`include` 只选择 `src` 下的 TypeScript 文件。

```json
{
  "extends": "./tsconfig.base.json",
  "compilerOptions": { "lib": ["ES2022", "DOM"] },
  "include": ["src/**/*.ts"]
}
```

再新建 `tsconfig.scripts.json`。这里保留 JavaScript 标准库的类型，去掉浏览器才有的类型。

```json
{
  "extends": "./tsconfig.base.json",
  "compilerOptions": { "lib": ["ES2022"] },
  "include": ["scripts/**/*.ts"]
}
```

这两份直接选中文件的配置，在 Limina 中叫**源码配置**，也称叶子配置。实际项目中，如果脚本需要 `process`，可以在安装兼容的 `@types/node` 后，只给脚本配置加上 `"types": ["node"]`，让应用保持原来的类型环境。

## 让一次检查找到两个项目 {#聚合器配置}

新建文件本身不会让 Limina 自动选择它们。默认情况下，它在参与检查的包里查找 `tsconfig.json`。把原来的 `tsconfig.json` **整个替换**成下面的内容。

```json
{
  "files": [],
  "references": [{ "path": "./tsconfig.app.json" }, { "path": "./tsconfig.scripts.json" }]
}
```

这份配置叫**聚合配置**。`references` 列出从这个入口能找到的项目。它们出现在同一张清单里，并不表示应用依赖脚本。`extends` 只共享选项，所以不用把 `tsconfig.base.json` 加进来。

聚合配置必须叫 `tsconfig.json`，自己不选源码。保留旧的 `include` 或从其他配置继承它，仍可能选中文件，即便写了 `files: []`。直接选择源码的两份配置中也不要写 `references`，包括空数组。涉及旧项目引用时，先看[怎样保留已有关系](./existing-project.md#已有项目引用时先迁移)。

## 试着在两个地方访问浏览器

在项目根目录运行 `pnpm exec limina check`。保留上个练习修好后的文件，先看检查能否通过。然后在 `src/index.ts` 末尾加上一行。

```ts
export const title = document.title;
```

再运行检查，应用仍然能通过。把同一行也加到 `scripts/tool.ts` 末尾，分别运行下面两条命令。

```sh
pnpm exec limina proof check
pnpm exec limina checker build
```

两个文件都有配置负责，所以第一条通过。第二条会在脚本里报告找不到 `document`。这就是拆分的好处，脚本误用了浏览器的功能，在执行前就能发现。删掉脚本里刚加的那一行，再跑 `pnpm exec limina check`。

这也解释了为什么不该只运行 `tsc -p tsconfig.json`。现在入口自己没有源码。要单独看脚本，可以运行 `pnpm exec tsc --noEmit -p tsconfig.scripts.json`。要同时检查两组文件和它们之间的关系，运行 `pnpm exec limina check`。

## 拆分后还有遗漏或重复怎么办？

- 新增了 `tsconfig.test.json`，测试文件仍未覆盖。检查 `tsconfig.json` 的成员列表，再看新配置的 `include`。文件名里的 `test` 不会让它自动加入。
- 看到同一份实现文件被两份配置直接选中。缩小各自的范围。两边都需要的函数可以放到第三份源码配置中，使用方照常导入它。Limina 会根据[实际读到的文件](./import-resolution-to-declaration-build-graph.md)生成检查器需要的引用。无需修改 `.limina/`。
- 共用的是手写的 `.d.ts` 声明文件。它可以被多份配置包含，但还需要判断该用哪套选项解释它里面的导入。

## 多份配置共用一个声明文件时 {#选择声明的配置上下文}

`.d.ts` 里也可以有导入。例如 `api.d.ts` 引用了 `./model.js`，两份 `tsconfig` 可能用不同的选项解析这条路径。**声明上下文**就是用来解释这份声明里导入的那份配置。

下面的例子使用 TypeScript 6.0.3。若使用 5.9.0–5.9.2，请先查看下方的版本限制。这几版没有提供跨项目核对声明所需的映射信息，反复修改 `declarationContexts` 也无法补齐。

假设一个包里有两份源码配置。`tsconfig.json` 用 `files: []` 和 `references` 组织它们，两份配置都在包根目录。

| 源码配置          | `files` 直接列出的文件         |
| ----------------- | ------------------------------ |
| `tsconfig.a.json` | `src/index.ts`、`src/api.d.ts` |
| `tsconfig.b.json` | `src/b.ts`、`src/api.d.ts`     |

两份实现文件都可以写 `import type { Api } from './api.js'` 来读取 `api.d.ts` 导出的类型。只由 A 直接包含声明时，Limina 可以自动选 A。像表中这样两份配置都包含它时，`pnpm exec limina check` 可能提示 `Choose a declaration context`。如果 A 的设置才是这份声明需要的，在 `tsconfig.b.json` 里合并下面的字段，保留原来的文件列表。

```json
{
  "liminaOptions": {
    "declarationContexts": [{ "file": "./src/api.d.ts", "config": "./tsconfig.a.json" }]
  }
}
```

再运行一次 `pnpm exec limina check`。这次所有使用这份声明的项目都采用 A 解释它。B 自己的 `b.ts` 仍按 B 的选项检查。即使没有代码导入它，直接列出的声明文件本身也是项目输入。`.d.mts` 和 `.d.cts` 同样适用。

`file` 和 `config` 都相对于写下这个选项的源码配置，必须是具体路径。选中的配置必须在管理范围内、直接覆盖这份声明，且不能是聚合配置。多个使用方不能指定相互冲突的选择。覆盖信息不完整时，Limina 无法可靠选择。

这项设置也不会允许 A 和 B 同时直接包含 `src/index.ts`，或让一个包直接接管另一个包的文件。它只解决共用声明时该用哪份配置的问题。

::: details 声明检查和工具链的具体要求

选择 A 后，Limina 还要核对 B 实际读取的声明是否由 A 负责，以及声明内部的导入在两边是否一致。遇到冲突时先检查两边的文件列表和实际使用的 TypeScript 版本。

| TypeScript 版本     | 核对声明时的限制                                                                                                                                                |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 5.4–5.8             | 沿项目引用查找时，每个相关文件只能对应一份配置                                                                                                                  |
| 5.9.0–5.9.2         | 项目引用映射缺少声明文件信息，无法据此核对跨项目声明，符合条件的实现文件仍可检查                                                                                |
| 5.9.3、6.0.2、6.0.3 | Limina 把普通引用和 `implicitRefs` 排在前面，直接指向选定声明项目的引用排在后面。每组按路径排序。两者重合时归在后一组。若按此顺序仍选中了其他项目，需要消除重叠 |

使用 `noResolve` 时，即使解析器找到了某个文件，模块导入和单个文件里被抑制的 path 或 type 引用也不会仅凭这次解析产生项目引用。配置选入的根文件、显式设置或自动发现的类型入口仍各自参与分析。

如果一份已加载的声明没有受管配置直接覆盖，使用它的项目要能通过已有根文件或项目引用找到必要的实现文件。所需 JSON 也必须在生成配置的根文件列表内。缺少这些输入时，[覆盖例外](./config/proof-allowlist.md)不能让编译器获得它们。

`tsc` 和 `vue-tsc` 遵循相同的声明规则。覆盖检查器命令或使用自定义 Vue 插件会限制跨项目选择声明配置的能力。Vue 插件仍可参与本地分析。Astro 和 Svelte 也能检查自己项目里的声明，但不能借用 TypeScript 或 Vue 的解析结果完成这项跨项目映射。

最后，选择 A 不会改写 A 的 `skipLibCheck`、`skipDefaultLibCheck` 或 `noCheck`，也不会让 B 换用 A 的类型检查选项。构建检查器和输出仍需兼容。增量构建可能复用上次结果。

:::
