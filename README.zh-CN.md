<p align="center">
  <br>
  <br>
  <a href="https://senao.me/repos/limina/zh" target="_blank" rel="noopener noreferrer">
    <img width="180" src="https://senao.me/repos/limina/logo.svg" alt="limina logo">
  </a>
  <br>
  <br>
  <br>
</p>

<div align="center">

[![MIT licensed][badge-license]][url-license]
[![NPM version][badge-npm-version]][url-npm]
[![CodSpeed Badge](https://img.shields.io/endpoint?url=https://codspeed.io/badge.json)](https://codspeed.io/senaoxi/limina)
[![pkg.pr.new](https://pkg.pr.new/badge/senaoxi/limina?style=flat&color=000&logoSize=auto)](https://pkg.pr.new/~/senaoxi/limina)

</div>

[English](./README.md) | 简体中文

> 让 TypeScript 项目保持井然有序

Limina 尊重最近的 `package.json`，自然适配单包项目与工作区，基于你已在维护的 `tsconfig` 配置，在项目演进过程中把结构边界变成清晰、可审查的检查。

## 能力概览

- 管理 Typescript 引用图，尊重项目所属检测器的语义自动推导并维护项目引用。
- 治理项目依赖图，检查项目引用、访问边界和依赖声明是否一致。
- 保护源码边界，发现跨包相对导入、未授权导入、漏写依赖和源码归属问题。
- 确认检查覆盖，找出未覆盖、重复覆盖或检查范围不一致的源码文件。
- 编排检查流程，将构建、依赖图、源码边界和检查覆盖组合进本地开发、CI 或发布流程。
- 用 `limina build [target]` 生成 JavaScript 和声明文件。目标必须由 Limina 管理，默认为 `./tsconfig.json`。
- 补充发布前检查，验证包的元数据、类型入口、发布产物和打包内容。
- 支持增量治理，借助持久化分析缓存跨次复用分析结果。

## Limina 不是什么

Limina 不是包管理器、打包器、测试框架或发布工具，也不会替代 TypeScript 或框架检查器。它与现有工具链配合运行，将类型检查委托给项目已有的检查器，并验证这些工具所依赖的项目结构保持清晰、一致、可审查。

[阅读文档了解更多](https://senao.me/repos/limina/zh)

## 发布包

| 包                                 | 版本（共享变更日志）                                                                                                 | 说明                                     |
| ---------------------------------- | :------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| [limina](packages/limina)          | [![limina version](https://img.shields.io/npm/v/limina.svg?label=%20)](packages/limina/CHANGELOG.md)                 | TypeScript 项目治理核心 CLI 与配置 API   |
| [limina-migrate](packages/migrate) | [![limina-migrate version](https://img.shields.io/npm/v/limina-migrate.svg?label=%20)](packages/limina/CHANGELOG.md) | 迁移现有 `tsconfig` 配置的独立命令行工具 |

要试用尚未正式发布的改动，请使用对应 PR 或[包预览页面](https://pkg.pr.new/~/senaoxi/limina)提供的安装命令。

## 开发

开发流程见[贡献说明](./CONTRIBUTING.md)。

[badge-license]: https://img.shields.io/badge/license-MIT-blue.svg
[url-license]: https://github.com/senaoxi/limina/blob/main/LICENSE
[badge-npm-version]: https://img.shields.io/npm/v/limina/latest?color=brightgreen
[url-npm]: https://npmx.dev/package/limina/v/latest
