# 构建和检查发布包

你的库在仓库里可以正常导入，装到另一个项目后，编辑器却找不到类型。先看一眼使用者拿到的文件。假如 `package.json` 写的是 `./Button.d.ts`，实际生成的是 `./src/Button.d.ts`，只检查源码可能发现不了这处路径差异。

下面继续用[跨包导入练习](./monorepo-constraints.md)里的 `@acme/ui` 演示。假设包位于 `packages/ui`，入口是 `src/Button.ts`，要发布的是 `packages/ui/dist` 里的内容。除最后的安装测试外，所有命令都在[接入了 Limina 的工作区根目录](./existing-project.md)执行。

## 先决定谁来生成文件

| 你的目标                                 | 选择                                                                                                           |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| 只想看代码有没有类型错误                 | 运行 `pnpm exec limina check`。其中的 `checker:build` 会生成供内部检查使用的声明，项目的 `dist` 仍需单独构建。 |
| 已有自己的打包脚本                       | 继续使用它。比如运行 `pnpm build` 后，直接[检查输出目录](#inspect)。                                           |
| 想让 Limina 调用 TypeScript 为库生成文件 | 按下节配置 `liminaOptions.outputs`，再运行 `limina build`。                                                    |

## 用 TypeScript 生成库文件 {#outputs}

在本例中，`packages/ui/tsconfig.json` 直接包含 `src` 下的源码，使用支持输出 JavaScript 和声明文件的编译选项。把下面的字段合并到这份配置中。若你使用[聚合配置](./concepts.md#聚合器配置)，请把字段放在真正包含源码的那份配置里，下面的命令也换成相应路径。

```json
{
  "liminaOptions": {
    "outputs": {
      "rootDir": "src",
      "outDir": "dist"
    }
  }
}
```

这个项目一旦纳入检查，Limina 就会把 `dist` 视为[输出目录](./config/regions.md#output-directories)，即使还没执行构建。请把手写声明放在源码目录里。如果 `include` 也会选中 `dist` 里的文件，请收窄匹配范围。

这两个目录相对于声明它们的配置。先确认需要输出的源码都在 `src` 下。如果 `ui` 构建时要引用另一个由 Limina 管理的项目，那个项目也要声明 `outputs`，并与 `ui` 使用同一个构建检查器。运行下面的命令会写入输出目录，请先查看其中是否有需要保留的文件。

```sh
pnpm exec limina build packages/ui/tsconfig.json
```

现在打开 `packages/ui/dist`。`rootDir` 决定输出路径从哪一层算起。

| 设置                                          | `src/Button.ts` 对应的声明 |
| --------------------------------------------- | -------------------------- |
| `"rootDir": "src"`                            | `dist/Button.d.ts`         |
| `"rootDir": "."` 或本例中只写 `"outputs": {}` | `dist/src/Button.d.ts`     |

默认的 `rootDir` 是源码配置所在目录，`outDir` 是它下面的 `dist`。`target` 优先使用源码配置的 `compilerOptions.target`，缺省用 `ESNext`。`declarationMap` 默认关闭。打开它会生成 `.d.ts.map`，发布检查会拒绝打进包里的 `.map` 文件。

这种构建将 JavaScript 和声明放在一个输出目录下。需要分开输出、打包框架应用或复制其他文件时，保留项目自己的构建流程。选择受管构建目标的其他方式见[命令行参考](./cli.md#limina-build-target)。

## 把输出目录当作安装后的包来看 {#inspect}

构建完代码，还要由项目准备包清单、说明和许可证等文件。假设 `dist` 里的清单把入口指向 `./Button.js`，把类型指向 `./Button.d.ts`，那就检查这些文件能否从同一目录找到。

```text
packages/ui/dist/
  package.json
  Button.js
  Button.d.ts
  README.md
  LICENSE.md
```

例如，把下面的发布清单写到 `packages/ui/dist/package.json`。保留源码目录里用于工作区开发的 `packages/ui/package.json`。两份清单的入口分别从各自的目录算起。在 `dist` 下放入项目的 `README.md` 和 `LICENSE.md`。示例假设组件库使用 MIT 许可证。接入自己的包时，`license` 应与项目实际采用的许可证一致。

```json
{
  "name": "@acme/ui",
  "version": "1.0.0",
  "license": "MIT",
  "type": "module",
  "exports": {
    ".": { "types": "./Button.d.ts", "import": "./Button.js" }
  }
}
```

在工作区的 `limina.config.mjs` 中合并下面的 `package` 字段。这里的 `outDir` 从工作区根算起。`outputs` 告诉编译器往哪写，`package.entries` 告诉检查命令到哪读。即使使用其他工具构建，也可以登记这个目录。

```js
import { defineConfig } from 'limina';

export default defineConfig({
  package: {
    entries: [{ name: '@acme/ui', outDir: 'packages/ui/dist' }],
  },
});
```

## 按顺序读两份报告

两项检查打包时都需要 pnpm。这个例子要核对包入口和类型，所以先在工作区根目录安装两个[可选分析器](./config/package-checks.md)。如果已经装好了兼容的版本，可以跳过安装。

```sh
pnpm add -D -w 'publint@^0.3.0' '@arethetypeswrong/core@^0.18.3'
```

先运行第一条命令。解决它报告的问题后，再运行第二条。示例中的 `ui` 没有依赖其他工作区包。如果你的包需要比较工作区依赖，还要先构建对应包，并准备访问注册表。

```sh
pnpm exec limina package check --package @acme/ui
pnpm exec limina release check --package @acme/ui
```

1. 先看 `package check`。入口是否指向打包后存在的文件？声明和 JavaScript 是否匹配？如果 `publint` 或 `attw` 显示 `skipped`，请先检查工具安装情况。这时即使退出码为零，对应分析也没有执行。
2. 再看 [`release check`](./config/release-checks.md)。许可证等文件是否打进包里？有没有不应发布的文件？工作区依赖是否符合发布要求？

例如，`dist` 里有 `LICENSE.md`，清单却没写 `license`，`publint` 可能会指出这一点。反过来，只填了 `license` 却没有把 `LICENSE.md` 打进包里，发布检查仍会失败。

这两条命令都不会发布包。修正构建脚本或清单后，重新构建再检查。

## 最后，在工作区外试装

要试装这个示例，可以自己打出一个压缩包。在工作区根运行下面的命令。`--dir` 选择真正要发布的目录，`../../..` 从 `packages/ui/dist` 回到工作区根目录，压缩包会写到这里。运行前请先移走需要保留的同名文件。

```sh
pnpm --dir packages/ui/dist pack --ignore-scripts --pack-destination ../../..
```

把输出的 `acme-ui-1.0.0.tgz` 移到**工作区以外的空目录**。进入新目录执行下面的命令。若包名或版本有变化，请换成刚才打印的文件名。

```sh
pnpm init
pnpm add ./acme-ui-1.0.0.tgz
node --input-type=module -e "import { Button } from '@acme/ui'; console.log(Button)"
```

如果终端打印 `ok`，说明 Node.js 从安装包里读到了 JavaScript。再检查类型。请在同一个试装目录里新建 `index.mts`。`.mts` 告诉 TypeScript 以 ES 模块的方式读取这个文件。

```ts
import { Button } from '@acme/ui';

export const label: string = Button;
```

安装练习使用的 TypeScript，再按 Node.js 的模块规则检查这个文件。

```sh
pnpm add -D typescript@~6.0.3
pnpm exec tsc --noEmit --module NodeNext --strict index.mts
```

没有报错时，把 `string` 改成 `number` 再运行第二条命令。这个示例的 `Button` 是字符串，应该看到 `TS2322`。改回 `string` 后再次通过，就能看出安装后的类型信息确实起了作用。
