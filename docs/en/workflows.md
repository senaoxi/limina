# Run the same check locally and in CI

You moved `src/tool.ts` to `scripts/tool.ts`. It looks fine in your editor. Before merging, how can your teammates tell whether the project still checks the script?

Once you've [added Limina to the project](./existing-project.md), put the routine check in `package.json`. You can then run the same command locally and in continuous integration (CI), where changes are checked automatically.

## Add a project script

Add `check:project` to `scripts` in the root manifest. Keep your existing scripts and pick another name if this one is taken.

```json
{
  "scripts": {
    "check:project": "limina check"
  }
}
```

Run the script in that directory. pnpm uses the locally installed command.

```sh
pnpm run check:project
```

## Rerun just the part you are fixing

If moving the script fails `proof:check`, [open the issue record](./built-in-tasks.md#issues) and find the path. Add `scripts/**/*.ts` to the original `include` if the script shares the app's compiler settings. If it needs different types, [give it its own config](./concepts.md).

Check coverage first, then run the entire check again.

```sh
pnpm exec limina proof check
pnpm run check:project
```

The first pass tells you the coverage issue is resolved. The second also checks the moved script's relative imports, package dependencies and types. For other findings, [match the task in the report to its standalone command](./built-in-tasks.md#understand-the-default-check-first).

## Decide whether a change is ready to merge {#pull-requests}

Commit `package.json` and `pnpm-lock.yaml` together. On the first install, `limina@latest` selects the release tagged `latest` on npm. CI then installs from the lockfile so it uses the same version as your local project.

### Install dependencies and run the check in CI {#ci-example}

Check out your project, set up compatible Node.js and pnpm versions and run these commands at the project root. Include development dependencies so the check can use Limina.

```sh
pnpm install --frozen-lockfile
# Run project setup here if checks require upstream builds or generated types.
pnpm run check:project
```

`--frozen-lockfile` keeps the lockfile unchanged during installation. If pnpm reports `ERR_PNPM_OUTDATED_LOCKFILE`, review the changes to `package.json` locally, run `pnpm install`, then review and commit the corresponding lockfile changes.

Have CI use the exit code from `pnpm run check:project` to decide whether the check passed. Use `--issues` to read a report. A successful query can return zero while displaying a failed check.

When local and CI results differ, compare working directories, Node.js and TypeScript versions, dependencies and generated files. Then compare [task statuses](./built-in-tasks.md#task-status). For example, a local `dist/index.d.ts` might be absent in a fresh checkout. Run the provider's production build before checking the code that consumes it.

## When is a pipeline useful?

If you already have test and build scripts, you can keep them in separate CI steps. Generate any inputs the check needs first. A final packaging step that provides no inputs to the check can wait for a successful default check.

If people regularly forget to build before checking a package, group those steps in a [named pipeline](./config/pipelines.md). For example, `pnpm exec limina check publish` runs only the steps you list in `pipelines.publish`. A failing external build command skips the remaining steps. A failed built-in check may still allow later steps to run. Review what each external command does.

For day-to-day checking, you can stop here. If you publish packages, [inspect the files your users will receive](./build-and-package.md).
