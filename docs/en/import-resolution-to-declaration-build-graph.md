# Trace an import to a project reference

You changed a library's types, but the app still sees the old version. Or you added one import and a new project reference appeared. Both investigations start with the file the checker actually read.

Use `app` and `ui` from the [workspace example](./monorepo-constraints.md) after switching to the public entry. Start with this line in the app and compare three possible outcomes.

```ts
// packages/app/src/main.ts
import { Button } from '@acme/ui';
```

## Find the file TypeScript reads {#how-limina-decides-whether-an-import-needs-a-project-reference}

Run this from the workspace root with a [supported TypeScript version](./getting-started.md#requirements) installed. The TypeScript API traces module resolution for the app without writing output files.

```sh
node --input-type=commonjs -e "
const ts = require('typescript')
const path = require('node:path').resolve(process.argv[1])
const config = ts.getParsedCommandLineOfConfigFile(path, {}, {
  ...ts.sys,
  onUnRecoverableConfigFileDiagnostic(d) { throw Error(ts.flattenDiagnosticMessageText(d.messageText, ' ')) }
})
for (const d of config.errors) console.error(ts.flattenDiagnosticMessageText(d.messageText, ' '))
ts.createProgram({
  rootNames: config.fileNames,
  options: { ...config.options, traceResolution: true, noEmit: true },
  projectReferences: config.projectReferences
})
" packages/app/tsconfig.json
```

Fix any config errors first. Search the trace for `@acme/ui`, find the lookup starting in `main.ts` and read the final resolved path.

Here `tsconfig.json` includes `main.ts` directly. If you split your project, substitute [the config that selects this file](./concepts.md). With a framework such as Vue, also consider how [its checker](./config/checkers.md) handles components.

| Resolved path                  | Next question                                                                      |
| ------------------------------ | ---------------------------------------------------------------------------------- |
| `packages/ui/src/Button.ts`    | [Which project builds the types the app needs?](#source)                           |
| `packages/ui/dist/Button.d.ts` | [Who updates the existing declaration?](#declaration)                              |
| No target                      | [Is the package installed and does the entry exist?](#unresolved-workspace-import) |

## The import resolves to another project's source {#source}

A TypeScript project reference (`references`) lets a consumer read declarations built by another project. A declaration file (`.d.ts`) describes exports, parameter types and return types. Each project can keep its own compiler settings.

In the example, `ui` is the only project that directly includes `Button.ts`. Building `app` requires declarations from `ui` and both projects can build with `tsc`. Limina therefore adds a reference to `ui` in the config it generates for `app`. Two files importing one another inside a single project need no project reference.

### Inspect imports between packages

Check the workspace entries, generated references and [team rules](./config/graph-rules.md). The second command prints cross-package source dependencies as JSON.

```sh
pnpm exec limina graph check
pnpm exec limina graph export --view source
```

In `edges`, look for the item from `pkg:@acme/app` to `pkg:@acme/ui`. Here's one record from its `evidence` array. The paths identify the import that connects these packages.

```json
{
  "importer": "packages/app/src/main.ts",
  "resolvedPath": "packages/ui/src/Button.ts",
  "specifier": "@acme/ui"
}
```

The export groups dependencies by **package**. Two configs in one package can depend on each other while `edges` remains empty. Both packages on a cross-package link need names. Use `--view artifact` for dependencies on another package's build outputs or `--view all` for both kinds. An artifact target must be outside direct source ownership and inside a recognized output directory. The name `dist` alone has no special meaning.

### Inspect the actual project references

The `graph check` command computes relationships in memory, and `graph export` shows dependencies between packages. To read the configs the checker uses, refresh the generated files under `.limina/` with this command.

```sh
pnpm exec limina graph prepare
```

Open `.limina/tsconfig/checkers/tsc/projects/packages/app/tsconfig.dts.json` in the example. Its `references` include `../ui/tsconfig.dts.json`, the generated config for `ui`. Routine `limina check` runs prepare the files for you. Leave those files to Limina.

If a project can't emit declarations or the two sides explicitly select different build checkers, review [checker selection](./config/checkers.md). Astro and Svelte sometimes only need an upstream check to finish first. This scheduling requirement creates no TypeScript project reference.

## The import resolves to an existing declaration {#declaration}

Now suppose you've [built the library](./build-and-package.md#outputs) and changed `exports` in the workspace manifest at `packages/ui/package.json`. These paths start at `packages/ui` and point to existing files in `dist`.

```json
{
  "name": "@acme/ui",
  "exports": {
    ".": { "types": "./dist/Button.d.ts", "default": "./dist/Button.js" }
  }
}
```

Once the trace shows that the checker selected the declaration under `types`, find out where it came from.

- **A packaging tool generated the declaration** and no source config directly includes it. The checker sees the file on disk. The app may keep seeing old types after the component changes. [Rebuild the library](./build-and-package.md#outputs), check the path and then check the app. A declaration path alone cannot tell Limina which project generated it.
- **You wrote the declaration and included it in a `tsconfig`**. Limina needs to know which settings to use for imports inside it. When several projects share the declaration, [select a context with `declarationContexts`](./concepts.md#choose-a-declaration-configuration-context).

If no source config directly includes the declaration, check its physical location against the [active regions](./config/regions.md). Inside a region, Limina follows imports using the consumer's config. Outside, it records the resolution and stops there. Installed dependencies under `node_modules` are outside the regions. For a symlink to an active workspace package, the target file's location decides.

Suppose `app` reaches source in `contracts` only through an external `bridge/index.d.ts`. Limina won't infer an `app → contracts` reference from that path. The checker still reads the declaration. If the build reports `TS6059` or `TS6307`, check the resolved path and the project's inputs. If `contracts` needs to build first, add the reference with [`liminaOptions.implicitRefs`](#implicit).

## Where to start if an entry is missing {#unresolved-workspace-import}

Suppose `ui` also exports `"./extra": "./src/missing.ts"` but the file doesn't exist. The graph check may pass until someone imports `@acme/ui/extra`. Once the app imports it and the checker can't find it, the graph check can report `LIMINA_GRAPH_WORKSPACE_IMPORT_UNRESOLVED`. An export can also fail with `Unresolved workspace import`, leaving you without a complete graph.

1. Read the importing file and package name in the diagnostic. Check the dependencies in `app/package.json` and the installed workspace package.
2. Check that `exports` in `ui/package.json` exposes that subpath. An unlisted subpath may fail during preparation with `is not exported`. For a listed subpath, look for the target file and any build outputs it needs.
3. Return to the resolution trace. Check `moduleResolution`, `paths` and conditional entries. Loading JavaScript at runtime doesn't guarantee the checker can find types.

## Other project reference errors

### A package entry lacks types {#workspace-source-import-uses-package-export-without-a-type-entry}

For `Workspace source import uses package export without a type entry`, give the consumed export a resolvable declaration or supported source entry. If you're loading a runtime asset, review the import and [asset module handling](./config/source-checks.md).

### A reference is missing {#missing-project-reference-for-workspace-import}

For `Missing project reference for workspace import`, check that both projects are reachable from their respective `tsconfig.json` entries. List named configs such as `tsconfig.lib.json` in [an aggregator](./concepts.md#aggregator-config). Then check the file that actually resolved and the config responsible for it.

### A reference has no apparent source {#extra-project-reference-not-proven-by-static-imports}

For `Extra project reference not proven by static imports`, check the imports and explicit settings. The `allow.refs` option only explains existing relationships. Use the option below if building this project genuinely requires another project and the dependency isn't visible in the source.

## When only generated code imports another project {#implicit}

Suppose the app's declarations also require types from `contracts`, but only code generated later imports them. Both workspace packages have a `tsconfig.json` that directly selects source and uses the same build checker. The app already declares a dependency on `contracts`. Merge these fields into `packages/app/tsconfig.json`.

```json
{
  "liminaOptions": {
    "implicitRefs": [
      {
        "path": "../contracts/tsconfig.json",
        "reason": "Generated routes require types from contracts during declaration build."
      }
    ]
  }
}
```

Resolve `path` relative to the config declaring it. Point to another participating source config that can emit declarations. This setting doesn't run a generator, repair resolution or bypass dependency rules. Literal dynamic imports such as `import('./module.js')` already participate in analysis and need no duplicate reference.

## Two projects each need the other to build first {#generated-project-reference-cycle}

For `Generated project reference cycle`, follow the imports and `implicitRefs` around the cycle. Identify which configs depend on each other, then [break the reference cycle](./why-import-is-not-references.md). Rerun `pnpm exec limina check` after the change.
