# 选择检查器，检查框架组件

如果你平时运行 `tsc -p tsconfig.json`，可以先省略 `regions.checkers`，直接运行 `pnpm exec limina check`。Limina 会在已启用的[区域](./regions.md)中寻找 `tsconfig.json`。普通 TypeScript 项目默认交给 `tsc`。

加入 Vue、Astro 或 Svelte 组件后，先拿一个文件（比如 `apps/web/src/Button.vue`）依次看两件事：

1. 哪份 `tsconfig` 负责它？检查那份配置的 `files` 或 `include`。
2. 用什么工具读懂它？在那份配置里直接写 `src/**/*.vue` 可以让 Limina 选择 `vue-tsc`，也可以用下文的 `regions.checkers` 指定工具。

一旦有受管源码配置持有 Vue、Astro 或 Svelte 语义权威，Limina 会自动把该框架的主组件后缀（`.vue`、`.astro` 或 `.svelte`）纳入默认的 [`regions.source`](./source-boundary.md) 边界；只有需要收窄或替换默认范围时才需要手写 `regions.source`。

这样就能分清漏选文件和选错工具两种问题。只想给某个应用指定检查器、切换到 `tsgo` 或排除自动发现的入口时，再改 `regions.checkers`。

Limina 支持以下固定名称：

| 配置键         | 适用场景                 | 生成内部声明文件 |
| -------------- | ------------------------ | ---------------- |
| `tsc`          | TypeScript 项目          | 是               |
| `tsgo`         | 使用原生 TypeScript 构建 | 是               |
| `vue-tsc`      | Vue 和 TypeScript 项目   | 是               |
| `svelte-check` | Svelte 项目的类型检查    | 否               |
| `astro`        | Astro 项目的类型检查     | 否               |

下面以 Vue 为例。如果只想换掉普通 TypeScript 的构建工具，可以直接跳到[改用 tsgo](#tsgo)。要让某个入口固定使用一种检查器，请看[手动选择](#named-入口约束与-solution-closure)。

## 把框架组件加入检查 {#components}

当工作区中至少有一份受管源码配置持有 `vue-tsc`、`astro` 或 `svelte-check` 语义权威时，默认的 `regions.source` 边界会自动追加 `**/*.vue`、`**/*.astro` 或 `**/*.svelte`。如果显式配置了不含 `...` 的 `regions.source.include`，则仍需手动补齐框架通配模式，让 `regions.source` 与 `tsconfig` 描述的范围一致。

例如，已有 Vue 和 TypeScript 的单包项目想让 `src/App.vue` 参与检查，可以按以下步骤操作：

1. 在检查器的执行作用域安装受支持的 `vue-tsc`。以下版本适用于当前源码版本。如果项目是 pnpm 工作区，安装位置还应符合项目的依赖管理方式：

   ```sh
   pnpm add -D vue-tsc@3.2.4
   ```

2. 让负责 Vue 源码的 `tsconfig` 包含组件。以下片段只展示 `include`，请保留现有编译选项和其他必要模式。如果 `tsconfig.json` 是聚合入口，应修改它引用的 Vue 源码配置：

   ```json
   {
     "include": ["src/**/*.ts", "src/**/*.vue"]
   }
   ```

然后运行 `pnpm exec limina check`，检查报告中的覆盖结果和 `vue-tsc` 构建结果。由于 `src/**/*.vue` 会选定 `vue-tsc`，Limina 会自动将 `**/*.vue` 纳入默认源码边界，无需额外手写 `regions.source`。Vue 使用 `checker:build`。没有 Astro 或 Svelte 目标时，`checker:typecheck` 显示 `disabled` 并不表示 Vue 检查被跳过。

::: details Vue 检查失败时

如果 `proof:check` 报告 `App.vue` 未被覆盖，先检查负责 Vue 源码的 `tsconfig` 是否包含该文件。如果报告源码边界不一致，则对照 `regions.source` 和 `tsconfig` 包含的文件。覆盖检查通过，并不代表组件的类型检查也已通过。

如果 `checker:build` 失败，但摘要没有显示具体编译错误，可以运行 `pnpm exec limina checker build`，重新执行内部声明构建并查看检查器输出。这个命令可能写入 `.limina/`，不会执行生产构建。详见[故障排查](../troubleshooting.md#checker-build-diagnostics)。

:::

Astro 或 Svelte 项目只需让各自的框架配置覆盖相应文件以获得检查器归属，激活后 `**/*.astro` 或 `**/*.svelte` 同样会自动进入默认源码边界。它们需要不同的检查器依赖；依赖框架生成类型的项目应在检查前运行对应的同步步骤。依赖位置、受支持版本和前置步骤见[检查器配置](#框架前置条件)。`regions.source` 不会单独改变框架检查器自己的文件选择。

## 框架前置条件

使用框架检查器前，除了安装 Limina，还需要在对应的执行作用域提供检查器及其依赖。这里的执行作用域是 Limina 查找检查器依赖的包范围。缺少依赖时，可以参考错误信息给出的作用域。版本需要落在 Limina 支持的范围内。安装 Limina 不会替每个框架项目安装这些依赖。

- **Vue：**在 `vue-tsc` 的构建执行作用域安装受支持的 `vue-tsc`。如果遇到工具链兼容问题，参见下方的 [Vue 说明](#vue-语义-import-分析)。
- **Astro：**每个由 Astro 检查器负责的包需要 `astro`（或所属叶子包自身名为 `astro`）、`@astrojs/check` 和 `typescript`。Limina 运行的是 `astro check --noSync --root <leaf> --tsconfig <source-config>`（当所属叶子包本身就是 `astro` 时为 `astro-check --root <leaf> --tsconfig <source-config>`），不会替项目执行 `astro sync`。如果项目依赖 `.astro/types.d.ts` 等生成类型，请先在检查前运行对应的同步步骤（例如配置为流水线命令步骤）。
- **Svelte：**每个由 Svelte 检查器负责的包需要 `svelte-check`、`svelte2tsx`、`svelte` 和 `typescript`。Limina 运行 `svelte-check --workspace <leaf> --tsconfig <source-config>`，不会替项目执行 SvelteKit 同步，也不会启用增量模式、写入 `.svelte-check` 缓存或覆盖输出格式。

`@astrojs/check`、`vue-tsc`、`svelte-check`、`svelte2tsx` 和 `@typescript/native-preview` 都是 Limina 的可选对等依赖。`typescript` 是必需的运行时对等依赖。框架依赖缺失时，Limina 会在启动对应检查器进程前报错。Astro 与 Svelte 的命令和运行时从负责源码配置的包解析。其他外部检查器从目标实际执行的作用域解析。

Astro 和 Svelte 检查器负责类型检查，不生成声明项目。如果某些 TypeScript 源码还需要生成声明，应将这部分源码放入由 `tsc`、`tsgo` 或 `vue-tsc` 负责的独立配置。更多执行方式见[检查报告中的任务](../built-in-tasks.md)。

`limina checker typecheck` 有适用目标且准备成功时，每次都会重新运行 Astro 和 Svelte 检查，不是监听模式。如果没有这两类检查目标，它会记录 `disabled` 并正常退出。这表示没有适用工作，不代表框架检查已经执行。命令在判断是否有目标之前仍会检查工作区并准备生成图，因此这些步骤也可能先报错。

## 自动发现 {#automatic-discovery}

即使配置了具名检查器，Limina 也会继续自动发现入口。对于没有显式选择的源码配置，Limina 根据下文列出的直接声明判断归属。普通 TypeScript 项目默认由 `tsc` 执行，声明构建关系或 `auto.useTsgo` 可以决定采用其他构建检查器。

### 根据哪份配置选择框架？ {#框架推导}

手动指定检查器时，Limina 按所选工具的规则分析源码。否则，它会查看直接包含源码的那份配置。即使下面有几项条件同时指向 Vue，也只算选中一种框架。

| 配置命中的不同框架检查器数量 | 源码分析语义 | 执行检查器                                       |
| ---------------------------- | ------------ | ------------------------------------------------ |
| 零个                         | TypeScript   | 稍后根据声明构建关系或 TypeScript 默认值选择。   |
| 一个                         | 选定的框架   | 该框架的检查器。                                 |
| 多个                         | TypeScript   | 同样留待后续选择。最终报告中会列出归属歧义警告。 |

多个 Vue 设置只算一个 `vue-tsc` 选择，Vue 和 Astro 的设置则算两个。当执行检查器待定时，声明构建关系可能要求项目与另一个项目共用 `vue-tsc`。没有这类要求时，`auto.useTsgo` 决定使用 `tsc` 还是 `tsgo`。

在源码配置中直接声明下列设置，即可表达对应框架的归属。

| 检查器         | 直接触发条件                                                                                                                                                                                                                                                                          |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `astro`        | `extends` 项为 `astro/tsconfigs/base`、`astro/tsconfigs/strict` 或 `astro/tsconfigs/strictest`，可带 `.json`；`compilerOptions.types` 项精确为 `astro/client` 或 `astro/env`；`compilerOptions.plugins` 项名称精确为 `@astrojs/ts-plugin`；或 `files`、`include` 项以 `.astro` 结尾。 |
| `vue-tsc`      | `vueCompilerOptions` 对象，包括 `{}`；或 `files`、`include` 项以 `.vue` 结尾。                                                                                                                                                                                                        |
| `svelte-check` | `extends` 项末尾路径段为 `.svelte-kit/tsconfig` 或 `.svelte-kit/tsconfig.json`；或 `files`、`include` 项以 `.svelte` 结尾。                                                                                                                                                           |

如果项目过去依靠组件文件或导入选择框架，可以指定具名检查器，也可以在源配置中添加对应选择器。例如，保留 `src/**/*`，再加上 `src/**/*.vue`，即可表达 Vue 归属并保留项目的其他输入。请安装[框架所需工具](#框架前置条件)；对应框架检查器激活后，其主组件后缀会自动进入默认源码边界，除非你配置了不含 `...` 的 `regions.source.include`。

直接声明 Astro preset 可以让纯 TypeScript 项目使用 `astro`。即使尚无匹配文件，`**/*.vue` 也能选定 `vue-tsc`。选择器必须以完整框架后缀结尾。在 `**/*` 或 `**/*.{ts,vue}` 范围内新增组件、导入组件或安装框架包，均不会改变检查器选择。

每份源码配置独立选定检查器。把框架选项只写在共享配置或聚合入口里，无法为其他配置选择检查器。请在实际选择源码的配置里直接填写相应选项，或在 Limina 中指定检查器。选定之后，工具链仍按自身规则处理继承、有效选项和实际根文件。

如果配置只匹配 Vue 组件，普通 TypeScript 可能找不到任何文件。Vue 工具仍有机会找到这些组件。反过来，指定 `tsc` 并不会让它自动理解 `.vue` 文件。即使生成项目引用成功，类型检查也可能报 `TS2307`。

### 同时识别出多个框架怎么办

假设一份配置同时写了 `src/**/*.vue` 和 `src/**/*.svelte`。在没有明确指定检查器时，`limina check` 的 Warnings 区会列出 `LIMINA_GRAPH_FRAMEWORK_INFERENCE_AMBIGUOUS`、配置路径和候选检查器。Limina 先按 TypeScript 规则分析导入，再根据声明依赖和默认设置选构建工具。独立命令把这条警告写到标准错误，便于将图的 JSON 输出另存为文件。

警告本身不改变退出状态。如果两个框架都要检查，可以让它们各有一份源码配置。如果其中一个模式已过时，就删掉它。只有一个框架被选中却缺少对应工具时，需要先安装工具，Limina 不会自动改用 `tsc`。

### 改用 tsgo {#tsgo}

如果希望普通 TypeScript 项目默认使用 `tsgo`，可以单独设置：

```ts
import { defineConfig } from 'limina';

export default defineConfig({
  regions: { checkers: { auto: { useTsgo: true } } },
});
```

`useTsgo` 默认为 `false`。设为 `true` 后，尚未因框架或声明构建关系确定检查器的普通 TypeScript 项目默认使用 `tsgo`。它不会把 Astro 或 Svelte 项目改成 `tsgo`。使用前需要在检查器的执行作用域安装受支持的 `@typescript/native-preview`。

**切换前先看项目使用的 TypeScript 版本。** 即使选了 `tsgo`，Limina 仍用项目提供的 `typescript`（支持 5.4 到 5.9 和 6.0）解析导入、判断哪些项目需要互相引用。执行构建的 `tsgo` 可能选到另一份类型文件，或报告不同的错误。

例如，包用 `typesVersions` 给不同版本提供不同声明时，TypeScript 6.0 和 7.0 可能走不同分支。切换后请运行 `pnpm exec limina checker build`，比较实际诊断和项目需要的输出。如果要用同一套 TypeScript 规则分析和构建，保留 `tsc`。

### 跳过一个自动发现的入口

如果只想从自动发现的入口中排除 `packages/playground/tsconfig.json`，则可以单独使用 `exclude`：

```ts
import { defineConfig } from 'limina';

export default defineConfig({
  regions: {
    checkers: {
      auto: { exclude: ['packages/playground/tsconfig.json'] },
    },
  },
});
```

路径和模式相对于 `config.rootDir`。这只排除**自动发现入口**：具名检查器仍可选择该入口，其他已选入口的项目引用也仍可到达它。这不等同于从期望覆盖的源码中排除文件。排除源码文件的方法见[源码边界](./source-boundary.md)。

如果没有其他已选入口覆盖 playground 的源码，`proof:check` 可能报告这些文件未被覆盖。可以为它们选择合适的检查器入口。如果这些文件不应属于本次治理，也可以调整源码范围。调整时还要检查其他已选配置是否仍包含这些文件。

## 为入口指定检查器 {#named-入口约束与-solution-closure}

如果需要明确指定某个入口，可以使用检查器名称作为键。下面假设 `apps/web` 是已纳入治理的工作区包，且已在检查器执行作用域安装受支持的 `vue-tsc`。以下配置让它的入口使用 `vue-tsc`：

```ts
import { defineConfig } from 'limina';

export default defineConfig({
  regions: {
    checkers: {
      'vue-tsc': {
        include: ['apps/web/tsconfig.json'],
      },
    },
  },
});
```

`apps/web/tsconfig.json` 会按指定的 `vue-tsc` 处理。其他没有被具名规则选中的入口仍由自动发现处理。如果 Web 入口是聚合配置，这项指定也适用于它引用到的所有终端源码配置。

由于 `vue-tsc` 已激活，省略 `regions.source.include` 或其中包含 `...` 时，Limina 会自动将 `**/*.vue` 纳入默认源码边界。它不会改变 `tsconfig` 的文件列表：负责 Vue 的源码配置仍需包含这些组件。如果你只需要收窄到特定目录的 `.vue` 文件，再额外配置 [`regions.source`](./source-boundary.md)。

每个具名检查器都使用相同的字段：

| 字段      | 作用                                                      |
| --------- | --------------------------------------------------------- |
| `include` | 必填的非空字符串数组，选择要交给该检查器的入口。          |
| `exclude` | 可选的字符串数组，从该检查器的 `include` 结果中移除入口。 |

例如，`include: ['apps/*/tsconfig.json']` 可以选择多个应用入口，再用 `exclude: ['apps/playground/tsconfig.json']` 将其中一个从该检查器的范围移除。移除后，这个入口仍可能被自动发现或其他具名规则选中。这与 `auto.exclude` 的作用不同。两种排除方式都不会截断已选入口的有效引用。

要检查点目录中的项目，可以设置 `regions.checkers.tsc.include: ['.tools/**/tsconfig.json']`。这会选中 `.tools/tsconfig.json` 和 `.tools/scripts/tsconfig.json`。要同时选中 `.tools/.cache/tsconfig.json`，需要再写出这条路径。自动发现从各激活包根开始。具名检查器和[源码选择](./source-boundary.md#dot-segments)使用相同的点路径段匹配规则。`include` 中的 `!**/scripts/**` 等反向模式会从正向选择结果中移除匹配项。反向模式和 `exclude` 都能匹配隐藏路径。

选择器的路径相对于 `config.rootDir`。它们只直接选择默认名称的 `tsconfig.json`，不能直接选择 `tsconfig.lib.json` 或 `tsconfig.test.json` 等其他名称。后者需要由已选入口通过项目引用纳入。对于已激活的外部包，路径可以使用 `../`。选择器不能激活区域或跨越工作区边界。

同一个直接入口不能同时由两个不同的具名检查器选中。即使入口不同，如果它们最终引用了同一份源码配置，也不能对那份配置指定不同的检查器。出现冲突时，图准备会失败。只配置框架检查器是允许的，无需为了补齐配置而为其他项目指定 `tsc`。

### 聚合配置如何影响选择

有些 `tsconfig.json` 不直接检查源码，只通过 `references` 组织其他配置。本文称它为**聚合配置**，被最终找到并负责源码的配置称为**源码配置**。例如：

```text
apps/web/tsconfig.json          聚合入口
├── tsconfig.app.json           Vue 源码配置
└── tsconfig.node.json          普通 TypeScript 源码配置
```

如果这个入口由自动发现选中，Limina 会分别确定两个源码配置的检查器。假设它们不需要为彼此构建声明，也没有通过其他声明依赖连在一起，前者可以使用 `vue-tsc`，后者可以使用 `tsc`。它们属于同一个聚合配置，本身不会要求它们使用同一个检查器。

如果你像前面的例子一样，通过 `vue-tsc.include` 显式选择这个聚合入口，则两个源码配置都必须使用 `vue-tsc`。显式选择会约束整个引用链，不会被框架配置、实际文件或自动发现改写。

Limina 会递归展开嵌套的聚合配置，并对重复到达的源码配置去重。默认 `tsconfig.json` 可以直接引用 `tsconfig.node.json` 这样的源码配置。如果引用链中还有一层聚合配置，中间那层也必须叫 `tsconfig.json`，例如 `tsconfig.json → packages/lib/tsconfig.json → packages/lib/tsconfig.lib.json`。声明了引用的命名配置不能充当中间聚合配置。

合法的空聚合配置可以保留，但它没有检查器归属或构建目标。对它运行 `limina checker build <config>` 不会启动检查器。

## 为什么实际运行的工具和预期不同？ {#framework-ownership-与-dependency-boundary}

理解检查器归属时，可以把两个问题分开看：

1. **如何理解源码中的导入？** Limina 根据项目的 TypeScript 或框架语义分析依赖。
2. **最终由哪个检查器执行构建或类型检查？** 这还会受到声明构建关系的影响。

例如，一个普通 TypeScript 项目需要 Vue 项目先生成声明时，两者可能都由 `vue-tsc` 构建。普通 TypeScript 项目的导入仍按其原本确定的 TypeScript 语义分析。

显式选择 `astro` 时，检查器覆盖 TypeScript 和 `.astro` 文件；`svelte-check` 覆盖 TypeScript 和 `.svelte` 文件；`vue-tsc` 覆盖 TypeScript 和检查器实际识别的 Vue 扩展。选择一种框架检查器不会让它自动覆盖其他框架的文件。若源码位于覆盖证明的源码范围内，但负责该配置的检查器无法处理它，`limina proof check` 会报告 `LIMINA_PROOF_UNCOVERED_SOURCE_FILE`；文件的存在本身不会使 `graph prepare` 直接失败。

框架工具常会先把组件转成 TypeScript，再分析其中的导入。Limina 只用能定位到原始源码的导入建立源码依赖。遇到位置不明确或工具版本不兼容的错误时，先看诊断提到的组件和包，再核对下文的工具要求。

想进一步了解导入、声明构建和执行顺序之间的关系，可以阅读[追踪导入和项目引用](../import-resolution-to-declaration-build-graph.md)。

### 需要一起构建的项目 {#声明依赖与检查器-identity}

假设 `app` 编译前需要 `ui` 先生成 `.d.ts`。Limina 先构建 `ui`，再构建 `app`。通过这种声明依赖连在一起的项目要使用同一个构建检查器。

- 如果 `ui` 已选择 `vue-tsc`，而 `app` 没有指定工具，Limina 可以用 `vue-tsc` 构建两者。
- 如果整组都没有指定工具，默认使用 `tsc`，设置 `auto.useTsgo` 后使用 `tsgo`。
- 如果明确给 `app` 指定了 `tsc`、给 `ui` 指定了 `vue-tsc`，`limina graph prepare` 会报冲突。先检查 `include` 是否选中了范围过大的聚合入口，再移除不必要的指定。

选择声明上下文或补充有效的 `liminaOptions.implicitRefs` 也可能形成这样的依赖。只读取一份已有声明，或被同一份聚合配置列出，未必需要一起构建。

框架工具有时只要求另一个任务先完成。这种顺序可以跨检查器，也不会生成 TypeScript 项目引用。只有这类顺序形成循环时，相关任务可以编为一组。互相等待对方生成声明的循环仍会失败。

## Vue 的版本与常见检查器错误 {#vue-语义-import-分析}

Limina 使用项目的 `vue-tsc` 工具链分析 `.vue` 文件中的依赖。由于 Vue 工具链会转换组件中的代码，报告里的导入路径有时可能与源码写法不同。例如，源码写的是 `<script src="./entry.ts">`，报告可能显示 `./entry.js`，但文件和行号仍指向原来的 `.vue` 文件。

Vue 适配器仅对直接对等依赖做版本范围约束：

| `vue-tsc` 对等依赖范围 | TypeScript 对等依赖范围 |
| ---------------------- | ----------------------- |
| `^2.2.0`               | 5.4.x–5.9.x 或 6.0.x    |
| `^3.2.0`               | 5.4.x–5.9.x 或 6.0.x    |

对 `vue-tsc`（`^2.2.0 || ^3.2.0`），运行时版本判断允许各受支持主版本内满足范围的预发布版本（例如 `3.5.0-beta.1`），同时拒绝下一主版本的预发布版本（例如 `3.0.0-alpha.0` 和 `4.0.0-alpha.0`）。所选的 `vue-tsc` 与 `typescript` 版本彼此之间也需满足兼容要求。

`@vue/language-core` 和 `@volar/typescript` 是 `vue-tsc` 的内部间接依赖，不需要为了 Limina 单独安装，Limina 也不对它们做版本号限制，而是直接从 `vue-tsc` 解析并校验其运行时 API 形态：

- 遇到 `Missing external checker` 或 `Unsupported external checker`，请检查执行作用域中的 `vue-tsc` 是否存在、版本是否受支持。
- 遇到 `Unsupported vue-tsc toolchain`，请在该作用域升级、降级或重新安装受支持的 `vue-tsc`，以修复不受支持的对等依赖版本或不兼容的内部 API 形态。

Vue 工具链使用的 TypeScript 从 `vue-tsc` 解析，不要求与 Limina 自身使用的 TypeScript 是同一份物理安装。工具链不受支持时，项目的 Vue 依赖分析会失败，不会改用近似解析。独立导入 API 也不能脱离项目上下文处理 `.vue` 文件。

重复脚本块或 `<script setup src>` 等 Vue 单文件组件结构问题由 Vue 检查器和编辑器工具负责。Limina 负责自身依赖分析中的源码位置、解析和图问题。

## Astro 的版本与组件导入 {#astro-语义-import-解析}

Limina 使用 Astro 工具链理解 `.astro` 文件中的导入，再根据真实源码依赖安排其他项目的检查或构建。比如 `A.astro` 导入 `B.vue` 时，`A.astro` 中的导入由 Astro 工具链分析。只有继续分析 `B.vue` 自身时才使用 Vue 工具链。

Astro 检查器不生成声明文件，但跨项目导入仍可能影响执行顺序。生成文件中的导入必须能够可靠对应到用户源码，才能用于建立源码依赖。映射有误、存在歧义或工具链不兼容时，Limina 会停止并报告问题。

Astro 适配器仅对直接对等依赖与 Astro 框架契约做版本范围约束：

| 组件                                      | 支持范围                              |
| ----------------------------------------- | ------------------------------------- |
| Astro                                     | `>=7.0.0 <8.0.0`                      |
| `@astrojs/check`                          | `>=0.9.6 <0.10.0`                     |
| 项目和 `@astrojs/check` 可见的 TypeScript | `>=5.4.0 <5.10.0` 或 `>=6.0.0 <6.1.0` |

Astro `7.0.0` 是支持范围的下限，不是唯一支持的版本。对 `@astrojs/check`，运行时版本判断允许满足范围的预发布版本，例如 `0.9.7-beta.1` 和 `0.10.0-beta.1`。安装时还需满足各依赖包自身的对等依赖要求。

若提示 Astro 工具链不兼容，请先检查出错包实际使用的 `@astrojs/check` 及其依赖是否完整。Limina 会从各自所属的包加载它们，无法用工作区根目录里另一套安装来补齐。

## Svelte 组件中的 TypeScript 和预处理 {#svelte-语义-dependency-分析}

Limina 从 Svelte 项目所在包解析 `svelte/compiler`、`svelte2tsx` 和 TypeScript，并使用转换后的 TypeScript 表示分析组件依赖。只有能可靠对应到原始组件源码的依赖才用于建立项目关系。源码映射不完整或不明确时，分析会报错。

这一步不会加载 `svelte.config.js`，也不会运行预处理或默认语言钩子。它只识别显式的 `lang="ts"` 或 `lang="typescript"` 作为转换输入。如果项目依赖其他预处理行为，不应假设这一步会执行它们。Svelte 类型检查命令本身仍按上文所述运行。

## 生成图与生成清单 {#生成图与-manifest}

通常无需手动生成检查器配置：受 Limina 管理的构建、类型检查和流水线会在需要时准备它们。如果需要单独刷新磁盘上的文件，可以在项目中运行 `limina graph prepare`。该命令会生成 `.limina/manifest.json` 和检查器配置。图检查、源码检查与覆盖证明检查只在内存中计算图。

如果想对照生成配置里的 `references` 和源码导入，参考[查看实际项目引用](../import-resolution-to-declaration-build-graph.md#source)。有计划向用户交付文件时，另看[库文件输出配置](../build-and-package.md#outputs)。
