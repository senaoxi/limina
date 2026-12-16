# Which config should I edit?

Suppose a report mentions `scripts/tool.ts`. First, find out whether the file **was missed** or **was checked and contains an error**. That distinction tells you which file to open. You may be able to leave your Limina config alone.

## Go from a finding to the right file

| Symptom                                                 | Open first                                                                  | Why                                                                                                                                                                                             |
| ------------------------------------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The script reports `TS2322`                             | `scripts/tool.ts`                                                           | The checker already read that line. Compare the types in the assignment.                                                                                                                        |
| The script reports `LIMINA_PROOF_UNCOVERED_SOURCE_FILE` | The script's intended `tsconfig`                                            | Inspect `files`, `include` and `exclude`. With multiple configs, check [whether the entry reaches it](../concepts.md).                                                                          |
| An entire package seems to be missing                   | The workspace declaration and [`regions.scope`](./regions.md)               | A package must participate before you can select its files.                                                                                                                                     |
| You want to know when checks miss a `.vue` file         | The framework `tsconfig` and [`regions.checkers`](./checkers.md#components) | Once a `source config` activates `vue-tsc`, `.vue` files enter the default [`regions.source`](./source-boundary.md) boundary automatically; also install a tool that understands the component. |
| An import from `@acme/ui` lacks authorization           | The nearest `package.json` to the importing file                            | Usually the package using the dependency should declare it. For shared root dependencies, see [import authorization](./source-checks.md#importauthority).                                       |
| Checks pass but installed types are missing             | The manifest in the output directory                                        | Check whether the type entry points to [the declaration you actually ship](../build-and-package.md).                                                                                            |

Unsure which symptom fits? [Open the saved findings](../built-in-tasks.md#issues) first.

## When should I edit the Limina config?

Start with `defineConfig({})` when [adding Limina to a project](../existing-project.md). The default check already covers files, imports, project references and applicable type checks. Add options as a need arises.

### Change the scope of checks

- To run from another directory, select environment-specific rules or control caching, see [config files, discovery and defaults](./config-file.md).
- Choose packages and decide which subdirectories to handle separately with [`regions.scope`](./regions.md).
- Select files you expect to check with [`regions.source`](./source-boundary.md). To pick the checker as well, see [`regions.checkers`](./checkers.md).
- If a particular file needs to stay in scope without ordinary coverage for a reason, use [`proof.allowlist`](./proof-allowlist.md).

### Apply team conventions on every check

- For cross-package relative paths, shared dependencies or unused files, see [`source`](./source-checks.md).
- To restrict imports in browser code or prevent references between particular projects, see [`graph.rules`](./graph-rules.md). Apply the rule's label to the `tsconfig` that owns the source.

### Arrange steps and inspect deliverables

- Combine build scripts and built-in tasks with [`pipelines`](./pipelines.md). Limit how much work runs in parallel with [`concurrency`](./execution.md).
- Register output directories with [`package.entries`](./package-checks.md#entries). To check packed contents and compare published workspace dependencies, see [`release`](./release-checks.md). Run both checks separately.

## Why is liminaOptions in my tsconfig?

Some settings belong to a specific TypeScript project. For instance, a script can use Node.js modules while a browser app should avoid them. Define a rule once in `limina.config.mjs`, then select it with `liminaOptions.graphRules` in the browser project's `tsconfig`.

Other project-specific choices include [who checks shared declarations](../concepts.md#choose-a-declaration-configuration-context), [references that generated code needs](../import-resolution-to-declaration-build-graph.md#implicit) and [where to emit library files](../build-and-package.md#outputs). Put those settings in the source config you maintain. Running `pnpm exec limina check` prepares the necessary files in `.limina/` again.
