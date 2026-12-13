# 为单个文件记录覆盖例外

看到一条未覆盖报告，先问自己，这个文件原本应该由谁检查？如果是刚写的脚本，通常应该补上 `tsconfig` 的 `include`。如果是完全不属于项目的测试素材，可以调整[源码边界](./source-boundary.md)。

还有一种情况。你想让生成的声明文件继续留在源码范围里，但这次检查确实不需要它。这时可以把**这个文件**写入 `proof.allowlist`，并说明原因。这样下次再漏掉另一个文件，仍然会收到提醒。

## 将例外写入 Limina 配置

例如，假设下面的生成声明文件存在于源码范围内，并且有意不让普通检查覆盖：

```ts
import { defineConfig } from 'limina';

export default defineConfig({
  proof: {
    allowlist: [
      {
        file: 'packages/core/src/generated/runtime.d.ts',
        reason: '由运行时构建步骤生成，本次类型检查不使用该文件。',
      },
    ],
  },
});
```

## 例外如何影响结果

先运行 `pnpm exec limina proof check`。在示例条件下，原本针对 `runtime.d.ts` 的未覆盖报告应该消失。如果看到 `LIMINA_PROOF_ALLOWLIST_INVALID`，请检查路径、文件是否存在、它是否仍在范围内，或是否已经有配置覆盖它。

一旦文件已被正常覆盖，就删除该条目再检查。允许清单不会把文件交给编译器，也不会隐藏类型错误、解决重复归属或授权跨包导入。

## `allowlist`

- **类型：** `Array<{ file: string; reason: string }>`

省略 `proof` 时，Limina 仍会执行覆盖检查，不设置例外。配置 `proof` 时必须声明 `allowlist`，其中 `allowlist: []` 表示没有例外。单独运行 `limina proof check` 或在流水线中添加该步骤时，覆盖检查的规则相同。

### `file`

- **类型：** `string`

`file` 相对于 `config.rootDir`，外部激活包可以使用 `../`。它必须指向源码边界内、尚无检查器或生成图覆盖的现有具体文件，不能用通配模式扩大例外范围。

文件不存在、已在源码边界之外，或无需允许清单就已有覆盖时，条目无效。文件恢复普通覆盖后，应删除对应例外。

### `reason`

- **类型：** `string`，不能为空

说明为什么保留这个文件、为什么当前检查范围不覆盖它。原因应能帮助维护者判断例外是否仍然成立。
