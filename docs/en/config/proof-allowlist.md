# Coverage exceptions and ancestor entries

Proof runs with no exceptions by default. To configure it, set `proof.allowlist`, `proof.requireAncestorEntry`, or both. Standalone `limina proof check` and the `proof:check` pipeline step use the same rules.

## `allowlist`

Give each exception a non-empty `reason` and exactly one of `file` or `glob`. Use paths relative to `config.rootDir` with `/` separators. An active package outside the root can use `../`.

```ts
import { defineConfig } from 'limina';

export default defineConfig({
  proof: {
    allowlist: [
      { file: 'fixtures/pages/[id].ts', reason: 'Literal route fixture' },
      { glob: 'examples/**/*.ts', reason: 'Each example runs its own checks' },
    ],
  },
});
```

`file` treats brackets and other glob characters literally. `glob` matches only uncovered [required files](./source-boundary.md), including paths in admitted hidden directories. It does not start a new scan. A valid exception with no matches is harmless. Remove it when no longer needed so it cannot mask future gaps.

Run `pnpm exec limina proof check`. Check the reported counts for checker coverage and allowed gaps separately. An exception cannot add a file to a compiler, suppress a type error, resolve an ownership conflict, or grant an import.

## `requireAncestorEntry` {#ancestor-entry}

This boolean defaults to `false`. Enable it for tools that search parent directories for `tsconfig.json`. For each nonempty source config, at least one associated entry must sit in or above the common directory of **all direct files**. The entry can be the source config itself or reach it through project references. A closer unrelated `tsconfig.json` has no effect. Separate entries covering different branches cannot be combined.

For example, `app/tsconfig.json` references `app/tsconfig.web.json`, which includes `app/src/a.ts` and, with `allowJs` enabled, `shared/tool.js`. Their common directory is the repository root. The entry under `app` is too low. Add a root `tsconfig.json` that references `./app`, or move the script to a suitable project. An allowlist exception cannot resolve `LIMINA_PROOF_ANCESTOR_ENTRY_MISSING`.

```ts
import { defineConfig } from 'limina';

export default defineConfig({ proof: { requireAncestorEntry: true } });
```
