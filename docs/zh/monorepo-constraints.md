# 让应用通过公开入口使用组件库

一个仓库里有两个包，应用 `app` 和组件库 `ui`。应用里有人写了 `../../ui/src/Button.js`。今天能找到这个文件，明天组件库一移动目录，应用也得跟着改。团队希望以后都从 `@acme/ui` 导入，让组件库可以独立整理自己的源码。

用这个例子可以分清三个问题。包管理器要知道两个包的关系，TypeScript 要能找到类型，Limina 还能提醒你哪些代码绕过了公开入口。

## 准备一个有两个包的工作区

如果已有 pnpm 工作区，可以对照示例阅读，保留现有配置。想从头练习，请先准备好[所需环境](./getting-started.md#requirements)，在其他工作区以外新建一个空目录 `limina-workspace`。进入这个目录，运行 `pnpm init` 创建根目录的 `package.json`。

下面是练习完成后的目录结构。我们先创建根目录的文件，再分别准备两个包。

```text
package.json
pnpm-workspace.yaml
limina.config.mjs
packages/
  app/
    package.json
    tsconfig.json
    src/main.ts
  ui/
    package.json
    tsconfig.json
    src/Button.ts
```

在根目录的 `pnpm-workspace.yaml` 里选中这两个包。如果项目已有工作区配置，保留其他成员。

```yaml
packages:
  - 'packages/*'
```

在工作区根目录安装 Limina 和 TypeScript。`-w` 表示将依赖安装在工作区根目录，供两个包共用。

```sh
pnpm add -D -w limina@latest typescript@~6.0.3
```

在根目录新建 `limina.config.mjs`，先使用默认设置。将 `.limina/` 加到 `.gitignore`。

```js
import { defineConfig } from 'limina';

export default defineConfig({});
```

## 声明公开入口和依赖

按照上面的目录结构创建 `packages/ui/src` 和 `packages/app/src`。

在 `packages/ui/package.json` 里用 `exports` 声明公开入口。这里的 `"."` 表示通过包名本身导入时读哪个文件。为了观察类型检查过程，这个工作区直接使用 TypeScript 源码。实际运行应用仍需要能处理这种入口的工具。

```json
{
  "name": "@acme/ui",
  "type": "module",
  "version": "1.0.0",
  "exports": { ".": "./src/Button.ts" }
}
```

在 `packages/app/package.json` 声明应用依赖这个工作区包。`workspace:*` 让 pnpm 使用本地的 `@acme/ui`。

```json
{
  "name": "@acme/app",
  "type": "module",
  "private": true,
  "dependencies": { "@acme/ui": "workspace:*" }
}
```

两个包的 `tsconfig.json` 都直接选择自己目录下的源码。把下面的配置分别放在 `packages/app` 和 `packages/ui` 中。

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

## 先试一条能找到文件的相对导入

为方便观察，组件库只导出一个字符串。把下面的代码分别写进两个文件。

```ts
// packages/ui/src/Button.ts
export const Button = 'ok';
```

```ts
// packages/app/src/main.ts
import { Button } from '../../ui/src/Button.js';

export const label = Button;
```

两个包都准备好了。回到工作区根目录运行安装命令，让 pnpm 根据 `workspace:*` 链接本地包，再运行源码检查。后面的命令也都在这里执行。

```sh
pnpm install
pnpm exec limina source check
```

在这里，TypeScript 按 `NodeNext` 解析 `Button.js`，能找到 `Button.ts`。但 `app` 直接指向了 `ui` 的内部目录。即使 `app` 已经正确声明了依赖，移动文件也可能让这行代码失效。

## 看懂跨包提示，改用包名 {#relative}

启用 Knip 时会同时启用跨包相对导入限制。关闭 Knip 后，这项限制可以单独配置。

- **已经看到 `LIMINA_SOURCE_RELATIVE_IMPORT_ESCAPES_SCOPE`**，说明 Limina 已经指出了这条导入。保留当前配置，直接[改用包名](#use-package-name)。
- **检查通过了**，如果你希望 Limina 拦下这类导入，请在根目录的 `limina.config.mjs` 里启用下面的规则。

::: details 检查通过时，怎样要求应用使用公开入口？

把下面的 `source` 字段合并到现有配置中。

```js
import { defineConfig } from 'limina';

export default defineConfig({
  source: { forbidCrossPackageRelativeImports: true },
});
```

再运行 `pnpm exec limina source check --verbose`，这次应该看到 `LIMINA_SOURCE_RELATIVE_IMPORT_ESCAPES_SCOPE`。如果出现 `unknown source config field` 并指向这个选项，说明安装的版本不支持这个开关。撤回刚添加的字段，用原配置检查。

:::

### 改用包名 {#use-package-name}

对照导入文件和目标文件各自最近的 `package.json`。前者属于 `app`，后者属于 `ui`，相对路径跨过了两个包的边界。`app` 已经声明依赖 `@acme/ui`，因此可以通过它公开的入口访问 `Button`。

修改 `packages/app/src/main.ts`，用已经声明好的包名，保留其他代码。

```ts
import { Button } from '@acme/ui';

export const label = Button;
```

运行这两条命令。第一条复查导入，第二条还会检查项目引用、文件覆盖和类型。

```sh
pnpm exec limina source check
pnpm exec limina check
```

这次应该通过了。以后即使 `Button.ts` 移到了别的目录，只要 `ui` 更新自己的 `exports` 并保持导出不变，`app` 的这行导入就能继续使用。

## 换成包名后仍有报错？

- `LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED` 表示导入缺少适用的依赖声明或授权。先找导入文件最近的 `package.json`。本例要改的是 `app` 的清单，只在根目录安装不一定够。详见[导入授权](./config/source-checks.md#importauthority)。
- `LIMINA_GRAPH_WORKSPACE_IMPORT_UNRESOLVED` 表示检查器没有找到这个工作区入口。看看 `exports` 指向的文件是否存在，安装后本地包是否已链接，再[追踪这条导入](./import-resolution-to-declaration-build-graph.md)。
- 如果团队要禁止某类包之间的依赖，即便写的是包名也不允许，请给源码配置加上[依赖规则](./config/graph-rules.md)。想进一步检查清单里的依赖是否还被用到，则可以[开启 Knip 分析](./config/source-checks.md#knip)。

这里只练习了应用用到的入口。如果 `ui` 还声明了一个没人导入的 `./extra`，即使它指向不存在的文件，图检查也可能通过。面向其他项目发布时，还要[检查打包后的入口和类型](./build-and-package.md)。
