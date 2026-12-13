# 在本地和 CI 运行同一套检查

你刚把 `src/tool.ts` 移到了 `scripts/tool.ts`。在编辑器里打开它时一切正常，但同事在合并代码前，怎样确定这个脚本还在项目的检查范围内？

在[已经接入 Limina 的项目](./existing-project.md)中，把日常检查放进 `package.json`。这样本地开发和持续集成（CI，也就是每次提交后自动运行检查的环境）就能执行同一条命令。

## 在项目脚本中加一行

把 `check:project` 加到项目根目录的 `scripts` 里。保留已有脚本，名称冲突时换一个名字。

```json
{
  "scripts": {
    "check:project": "limina check"
  }
}
```

在同一目录里运行它。pnpm 会使用项目安装的命令。

```sh
pnpm run check:project
```

## 修复时只复查相关部分

如果移动脚本后 `proof:check` 失败，先[打开问题记录](./built-in-tasks.md#issues)，找出漏掉的文件。脚本和原来的源码共用一套编译选项时，把 `scripts/**/*.ts` 加入原配置的 `include`。需要不同的类型时，[给脚本单独的配置](./concepts.md)。

现在可以先复查覆盖，再跑完整检查。

```sh
pnpm exec limina proof check
pnpm run check:project
```

第一条通过，说明覆盖检查的问题解决了。第二条还会检查脚本移动后的相对导入、包依赖和类型。修其他问题时，也能按[报告中的任务名](./built-in-tasks.md#先理解默认检查)找到单独重跑的命令。

## 在 CI 中判断能否合并 {#pull-request}

把 `package.json` 和 `pnpm-lock.yaml` 一起提交。首次安装时，`limina@latest` 让 pnpm 选择 npm 上标记为 `latest` 的版本。之后 CI 按锁文件安装，就能和本地使用同一个版本。

### 在 CI 中安装依赖并运行检查 {#ci-示例}

检出项目并准备好与本地兼容的 Node.js 和 pnpm 后，在项目根目录运行下面的命令。安装时请包含开发依赖，否则 CI 找不到 Limina。

```sh
pnpm install --frozen-lockfile
# 如果检查依赖上游产物或框架生成的类型，在这里运行项目的准备脚本。
pnpm run check:project
```

`--frozen-lockfile` 要求安装时保持锁文件不变。若 pnpm 提示 `ERR_PNPM_OUTDATED_LOCKFILE`，先在本地核对 `package.json` 的改动，运行 `pnpm install`，检查并提交相应的锁文件变更。

让 CI 根据 `pnpm run check:project` 的退出码判断检查是否通过。`--issues` 只用于查看报告，成功读出一份失败报告也可以返回零。

本地和 CI 结果不同时，先比较运行目录、Node.js 和 TypeScript 版本、依赖与生成文件。再对照[任务状态](./built-in-tasks.md#任务状态)。例如本地用的是已生成的 `dist/index.d.ts`，全新检出的工作目录里可能还没有它。先运行提供方的生产构建，再检查依赖它的代码。

## 什么时候才需要流水线？

项目已经有测试和打包脚本时，可以在 CI 中分步运行。检查要用到的上游文件仍然要提前生成。对于不参与类型检查的最终打包步骤，可以让它只在默认检查成功后运行。

如果团队常常忘记先构建再检查包，可以把这两步写在 Limina 的[命名流水线](./config/pipelines.md)里。比如 `pnpm exec limina check publish` 执行你配置的 `pipelines.publish`，其中只会运行你列出的步骤。外部构建命令失败时会跳过余下步骤。某项内置检查失败时，后续步骤仍可能执行。选用前先看每个外部命令的用途。

日常检查到这里就够了。如果还要发包，继续看[如何检查使用者真正拿到的文件](./build-and-package.md)。
