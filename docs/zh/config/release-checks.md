# 检查将要发布的文件和依赖

假设你准备发布 `@acme/core`。本地测试用到了工作区里刚改好的 `@acme/utils`，但用户可能还只能安装到旧版本。`limina release check` 可以帮你发现这类差异，也会检查打包后是否缺了许可证、夹带本地依赖路径或留下了源码映射。

先在 [`package.entries`](./package-checks.md#entries) 登记要发布的目录，准备好 pnpm，再构建主包和要比较的工作区依赖。下面假设工作区根目录的 `pnpm build` 会完成这些构建。检查命令只打包和检查，不会替你构建、执行 `package check` 或发布版本。

```sh
pnpm build
pnpm exec limina release check --package @acme/core
```

Limina 先读输出目录的 `package.json`。如果清单无效或标记了 `private: true`，这一项可能在打包前就停止。打包使用 `pnpm pack --ignore-scripts`，请把生成文件、复制许可证等步骤放在检查之前。内置检查默认执行，也可以额外启用下文的 `npmPackageJsonLint`。

::: tip 选择条目
没有 `--package` 时，`limina release check` 通过已验证的激活包索引解析当前工作目录，并要求该目录所属包的 `name` 命中配置条目。附近未激活的包清单不能选择条目。传入一个或多个 `--package <name>` 可跳过当前工作目录匹配，并选择每个名称的全部条目。
:::

## 先检查打包文件

::: warning 发布文件要求
发布检查会拒绝私有输出（`private: true`）、缺失 `README.md` 或 `LICENSE.md`、源码映射文件（`.map`）、JavaScript 中的 `sourceMappingURL` 注释，以及不覆盖本地工作区版本的发布依赖范围。
:::

依赖范围遵循常规语义化版本预发布规则：`^1.0.0` 不接受 `1.1.0-beta.1`，而 `^1.1.0-beta.0` 显式接受该预发布系列。这适用于 `dependencies`、`optionalDependencies` 与 `peerDependencies`；本地工作区成员身份不会扩大打包后消费者的版本范围。

源码映射指令检查依据 JavaScript 解析上下文识别真实的行注释和块注释，包括模板插值与正则表达式附近的注释。字符串、模板字面量或正则中的类似指令文本不算指令。无法可靠解析的 JavaScript 会导致发布检查失败，并报告对应文件及解析诊断。

::: warning 本地依赖泄漏
发布检查会拒绝输出清单和打包清单所有依赖区间里泄露的 `workspace:`、`link:`、`file:`、`catalog:`。
:::

## 哪些依赖会与已发布的版本比较

沿着 `core` 使用 `utils` 的例子，可以分三步看报告。

1. **找到源码包。** 输出清单中的 `name` 要能找到已启用的同名源码包 `@acme/core`。找不到时仍检查发布文件和清单，跳过工作区依赖比较。
2. **读取源码包的依赖。** 假设 `core` 源码清单的 `dependencies` 写了 `"@acme/utils": "workspace:*"`。这种写法会让 Limina 继续检查 `utils`。`optionalDependencies` 和 `peerDependencies` 同样适用。只写普通版本范围不会因为本地恰好有同名包而触发比较。`link:` 会报错。注意区分源码清单和输出清单，发布用的清单必须已换成用户能安装的版本范围。
3. **比较依赖的打包文件。** Limina 选取 `name` 为 `@acme/utils` 的第一条输出配置，缺省时取该依赖包下的 `dist`，与注册表里 `utils` 的 `latest` 版本比较。可以用 `release.contentHash.baselineTag` 改标签。这里需要访问注册表。单独选择 `core` 不会自动拿它自己的内容与线上 `core` 做比较。

报告中的 `changed` 表示两边都有这个文件但内容不同，`local-only` 和 `remote-only` 分别表示只在本地或线上出现。未忽略的差异会使检查失败。先看是否漏发了依赖的改动，或打包时漏了文件。

在解包或比较注册表基线的打包文件之前，Limina 会先使用 `dist.integrity` 校验它。若该字段缺失，则回退使用 SHA-1 `dist.shasum`。完整性校验元数据缺失、格式错误或摘要不匹配都会让 `release check` 失败，且不能跳过这项校验。

## `contentHash.baselineTag`

- **类型：** `string | ((args: { importerName: string; dependencyName: string }) => string)`
- **默认值：** `'latest'`

`contentHash.baselineTag` 是对比依赖包输出时作为线上基线的 npm 发布标签。传入函数可以按引用方与依赖包的组合返回不同的基线。

假设 `core` 和 `preview` 都依赖 `utils`，前者要对照 `latest`，后者要对照 `next`。Limina 会分别调用函数，即使已经检查过 `utils`，也会按这次的使用方重新决定标签和忽略规则。函数必须同步返回非空字符串。

## `contentHash.builtinIgnore`

- **类型：** `boolean`
- **默认值：** `false`

默认 `contentHash.builtinIgnore` 是 `false`，不忽略任何内置文件。开启时，内置集合包含根目录下精确名称 `README`、`README.md`、`CHANGELOG.md`、`HISTORY.md`、`CONTRIBUTING.md`、`CODE_OF_CONDUCT.md`、`SECURITY.md`，以及 `docs/` 和 `examples/` 下的路径；其他大小写或位置不会自动加入。

设置 `builtinIgnore: true` 后，内置忽略集只会在 `release.contentHash.ignore` 未配置或忽略函数返回 `undefined` 时作为默认忽略集。

## `contentHash.ignore`

- **类型：** `string[] | ((args: { importerName: string; dependencyName: string }) => string[] | undefined)`

`contentHash.ignore` 可以是包相对通配模式数组，例如 `client/**` 或 `dist/*.wasm`，也可以写成函数并按引用方与依赖包的名称返回通配模式数组。

被忽略的报告会按命中的规则分组，并统计 `changed`、`local-only`、`remote-only` 三类数量。

::: info `[]` 与 `undefined`
对于函数形式，返回 `[]` 表示该依赖包不忽略任何文件，而返回 `undefined` 会在 `builtinIgnore: true` 时回退到内置忽略集。
:::

## `npmPackageJsonLint`

- **类型：** `boolean | { rules?: Record<string, RuleConfig> }`
- **默认值：** `false`

`npmPackageJsonLint: true` 会使用 Limina 的默认发布规则，让 `npm-package-json-lint` 检查打包后的发布清单。对象形式同样会启用集成，并把 `rules` 合并到默认规则上。将单条规则设为 `off` 可以关闭它；设为 `warning` 时会显示问题，但不会让发布检查失败。

`RuleConfig` 可以是 `off`、`warning`、`error`，也可以是所选规则支持的 `[severity, options]` 元组。例如，项目希望显示属性顺序问题，但不让它阻止发布检查时，可以将该规则设为警告：

```ts
import { defineConfig } from 'limina';

export default defineConfig({
  release: {
    npmPackageJsonLint: {
      rules: {
        'prefer-property-order': ['warning', []],
      },
    },
  },
});
```

如果已有包含 `package.entries` 的 Limina 配置，请将上面的 `release` 字段合并进去。`prefer-property-order` 需要数组选项，这里的空数组表示使用工具的默认属性顺序。需要自定义顺序时，可以在数组中填写属性名称。只写 `'warning'` 会使这个规则的配置无效。

`npm-package-json-lint` 是 Limina 的可选对等依赖。需要启用这项集成时，请在运行 Limina 的项目中安装它。以下以 pnpm 工作区根目录为例；单包项目去掉 `-w`：

```sh
pnpm add -D -w npm-package-json-lint@^9.1.0
```

如果已经启用集成但没有安装这个包，`release check` 会失败并给出安装提示。不需要这项集成时，可以省略该字段或显式设为 `false`。Limina 直接读取这里的规则覆盖，不会搜索单独的 `npm-package-json-lint` 配置文件。

## 注册表信任范围与响应体限制 {#registry-authority-与响应体限制}

发布检查的注册表请求必须属于当前生效的注册表信任范围；默认使用 npm 官方注册表（`https://registry.npmjs.org/`）。企业注册表与镜像注册表的元数据和打包文件使用同一 HTTPS 源时受支持。

Limina 在每次发布检查调用中创建一份注册表配置快照，以命令的有效工作目录定位 npm 项目或工作区的 `.npmrc`，不会从待比较的输出目录读取配置。同名键按环境变量、项目 npmrc、用户 npmrc、全局 npmrc 的顺序确定优先级。支持大小写 npm 配置环境变量；两种写法同时存在时，小写优先。`NPM_CONFIG_USERCONFIG` 与 `NPM_CONFIG_GLOBALCONFIG` 可指定对应配置文件。npm 的 `ini` 解析器处理 npmrc 引号与注释，注册表设置支持 `${ENV_VAR}` 插值。插值变量缺失、配置不可读、显式指定的配置文件不存在或所选注册表 URL 无效时，检查失败。

完成同名键合并后，优先使用依赖包匹配的 `@scope:registry`，再使用通用 `registry`。因此，通用 `NPM_CONFIG_REGISTRY` 不会覆盖不同键名的作用域注册表设置。两个键均不存在时，使用 npm 官方默认地址。注册表的路径前缀会被保留，例如 `https://packages.example.com/npm/team/`。

```ini
registry=https://packages.example.com/npm/default/
@team:registry=https://packages.example.com/npm/team/
```

注册表和打包文件 URL 必须是绝对 HTTPS URL，且不得包含凭据、查询参数或片段。打包文件必须与所选注册表同源（协议、主机与有效端口相同）。显式配置的企业内部 HTTPS 注册表可以成为受信任的请求来源。元数据与打包文件请求都拒绝所有重定向，包括同源重定向。跨源 CDN 打包文件、带签名查询参数的 URL 和 HTTP 注册表不在允许范围内。注册表选择能力不包括 `.npmrc` 认证、自定义 CA 或代理配置支持。

元数据响应体上限为 **16 MiB**，打包文件响应体上限为 **128 MiB**。Limina 在 `Content-Length` 有效时检查声明长度，同时累计 HTTP 内容解码后响应流的实际字节数；超限后立即取消读取，不进入解析或完整性校验。限制同样适用于分块传输与 HTTP 压缩响应，恰好达到上限的响应仍可接受。请求超时与打包文件完整性校验也会生效。`LIMINA_RELEASE_REGISTRY` 会报告注册表信任范围无效、打包文件 URL 不允许、元数据或打包文件超限等结构化原因，并包含字节上限及可用的实际读取字节数。

这些上限约束下载响应体，不代表 tar 归档解压后的内容大小或进程总内存上限。下载体积未超限的打包文件，解压后仍可能很大。
