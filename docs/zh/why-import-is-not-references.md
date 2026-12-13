# 解决项目引用循环

`pnpm exec limina graph check` 报了 `Generated project reference cycle`，可应用在本地明明能跑。为什么会这样？先看报错中提到的几份 `tsconfig`。如果 A 编译需要 B 的声明，B 编译又需要 A 的声明，从空目录开始就找不到先构建哪一个。

先把报错里的路径按顺序连起来。循环可以经过三个甚至更多项目。对相邻的每一对，找到[导入实际指向的文件](./import-resolution-to-declaration-build-graph.md)和显式填写的 `liminaOptions.implicitRefs`。不要直接删除生成的引用。下一次运行会根据相同的输入重新计算它们。

## 为什么函数能正常返回，构建却会互相等待？ {#运行时循环不等于项目引用循环}

假设两个包分别导出 `initA` 和 `initB`，各自有一份选择源码的 `tsconfig.json`，包名解析到对应的 `src/index.ts`。这里并排看两个入口。

::: code-group

```ts [packages/a/src/index.ts]
import { initB } from '@repo/b';

export interface AOptions {
  value: string;
}

export function initA(options: AOptions) {
  initB();
  return options.value;
}
```

```ts [packages/b/src/index.ts]
import { initA } from '@repo/a';

export interface BOptions {
  count: number;
}

export function initB(options?: BOptions) {
  if (options) {
    initA({ value: String(options.count) });
  }
}
```

:::

当两条导入都指向另一份配置负责的实现源码，并且双方都需要对方提供声明时，运行 `pnpm exec limina graph check` 可能看到 `Generated project reference cycle`。即使最后输出的 `.d.ts` 里没有互相导入，编译器检查函数体时也需要知道对方函数的参数和返回值。

顺着函数调用看一次。`initA` 调用 `initB()` 时没传参数，`initB` 里的 `if` 不成立，调用就结束了。但 TypeScript 必须检查两个函数体里的调用，才能知道传参是否正确。把某一行换成 `import type` 也不一定能解决问题，类型本身就可能来自对方的声明。

## 让一个项目只接收它需要的函数

在例子里，B 真正需要的是“有参数时，交给一个能处理字符串的函数”。可以让调用方把这个函数传给它。下面保留从 A 调用 B 的方向，把从 B 到 A 的直接导入去掉。

::: code-group

```ts [packages/b/src/index.ts]
export interface BOptions {
  count: number;
}

export function initB(onValue: (value: string) => void, options?: BOptions) {
  if (options) {
    onValue(String(options.count));
  }
}
```

```ts [packages/a/src/index.ts]
import { initB } from '@repo/b';

export interface AOptions {
  value: string;
}

export function initA(options: AOptions): string {
  initB((value) => initA({ value }));
  return options.value;
}
```

:::

现在 B 只要求回调能接收字符串，构建时不用读取 A 的类型。这个改法改变了 `initB` 的参数，所有调用方都需要一起调整。若 B 没有其他地方依赖 A，也请同步整理 B 的 `package.json`。实际项目里如果不能改公开接口，可以把回调放在内部模块，由上层入口连接两个包。

## 其他循环怎么拆？

| 互相依赖的原因                       | 可以怎么改                                                                                                            |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| 两边只需要同一份接口                 | 把接口放进第三个项目 `contracts`。让 A 和 B 都从它导入类型，并避免 `contracts` 再反向依赖 A 或 B。                    |
| 两个插件在启动时互相注册             | 让应用入口导入两个插件并决定注册顺序。每个插件只导出自己的注册函数。                                                  |
| 两组实现总在一起修改，没必要独立构建 | 如果属于同一个包，可以用同一份源码配置管理。仍然独立的包不能靠扩大一份 `include` 跨包接管文件。                       |
| 原本就有独立维护的类型声明           | 先看[检查器是否读到了这份声明](./import-resolution-to-declaration-build-graph.md#declaration)，并确保在检查前更新它。 |

## 还要检查手写的引用 {#静态-import-看不到的边要显式声明}

即使源码已经不互相导入了，一条过时的 `implicitRefs` 也可能让 B 继续等待 A。先阅读这条配置的 `reason`，检查生成代码和构建步骤是否仍需要它。只在需求确实消失后移除。详见[何时需要补充引用](./import-resolution-to-declaration-build-graph.md#implicit)。

修改后先重新检查项目关系，再让编译器检查包括其他调用方在内的代码。若包清单有变动，请先更新安装。

```sh
pnpm exec limina graph check
pnpm exec limina check
```

最后跑项目自己的测试，尤其要覆盖传入和省略参数两种情况。项目引用不再成环，只能说明构建顺序的问题解决了，函数的行为还要靠这些测试判断。
