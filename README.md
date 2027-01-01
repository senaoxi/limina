<p align="center">
  <br>
  <br>
  <a href="https://senao.me/repos/limina" target="_blank" rel="noopener noreferrer">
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

English | [简体中文](./README.zh-CN.md)

> Keep TypeScript projects in order

Limina respects the nearest `package.json`, adapts naturally to both single-package projects and workspaces, and builds on the `tsconfig` configurations you already maintain to turn structural boundaries into clear, auditable checks as your project evolves.

## Capabilities

- Manage the TypeScript reference graph, automatically deriving and maintaining project references while respecting the semantics of each project's type checker.
- Govern the project dependency graph, verifying consistency across project references, access boundaries, and declared dependencies.
- Guard source boundaries, detecting cross-package relative imports, unauthorized imports, undeclared dependencies, and source ownership issues.
- Verify check coverage, identifying source files that are uncovered, redundantly covered, or assigned inconsistent check scopes.
- Orchestrate check workflows, integrating build, dependency graph, source boundary, and check coverage checks into local development, CI, or release pipelines.
- Emit JavaScript and declarations with `limina build [target]`. The target defaults to `./tsconfig.json` and must be managed by Limina.
- Supplement pre-publish checks, validating package metadata, type entry points, published artifacts, and packed contents.
- Support incremental governance, reusing analysis results across runs via a persistent analysis cache.

## What Limina Is Not

Limina is not a package manager, bundler, test framework, or release tool, nor does it replace TypeScript or framework type checkers. It operates alongside your existing toolchain, delegating type checking to the checkers already configured in your project while verifying that the project structure those tools rely on remains clear, consistent, and auditable.

[Read the documentation to learn more](https://senao.me/repos/limina)

## Packages

| Package                            | Version (Shared Changelog)                                                                                           | Description                                                          |
| ---------------------------------- | :------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| [limina](packages/limina)          | [![limina version](https://img.shields.io/npm/v/limina.svg?label=%20)](packages/limina/CHANGELOG.md)                 | Core CLI and configuration API for TypeScript project governance     |
| [limina-migrate](packages/migrate) | [![limina-migrate version](https://img.shields.io/npm/v/limina-migrate.svg?label=%20)](packages/limina/CHANGELOG.md) | Standalone CLI tool for migrating existing `tsconfig` configurations |

To try an unreleased change, use the install command from the pull request or the [package preview page](https://pkg.pr.new/~/senaoxi/limina).

## Development

See the [Contributing Guide](./CONTRIBUTING.md) for the development workflow.

[badge-license]: https://img.shields.io/badge/license-MIT-blue.svg
[url-license]: https://github.com/senaoxi/limina/blob/main/LICENSE
[badge-npm-version]: https://img.shields.io/npm/v/limina/latest?color=brightgreen
[url-npm]: https://npmx.dev/package/limina/v/latest
