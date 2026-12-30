# Build with the checker

Users can build internal declarations, execute framework checking, or request
user-facing output builds with a different output contract.

## Sub-features

- `checker-build`: compile internal declaration entries with the real compiler.
- `checker-failure`: surface a source type error and recover after repair.
- `checker-typecheck`: run applicable framework leaves.
- `artifact-build`: build the output projects selected by a managed target.

## How to get to it (user POV)

Use `limina checker build`, `limina checker build <config> --preset tsc`,
`limina checker typecheck` or `limina build [target]`. `limina check` includes internal
checker work. These entry points do not have interchangeable output contracts.

## Driving it with control.py

Preconditions: fresh configured seed with its local `limina` and `typescript`
bridges (`limina` invokes `typescript/bin/tsc` through Node module resolution).

- **Build:** `python3 "$CONTROL" drive "$RUN" checker limina checker build`.
  Require exit 0 and a declaration under `.limina/dts` exporting
  `answer: number`; inspect the after snapshot rather than accepting a pass line.
- **Break the type:** `printf 'export const answer: number = "wrong";\n' > "$WORK/src/index.ts"`.
  Run `python3 "$CONTROL" drive "$RUN" checker-error limina checker build`.
  Require nonzero exit and TS2322 identifying the source; pre-existing output
  files alone must not turn a failed build into success.
- **Repair:** `printf 'export const answer: number = 42;\n' > "$WORK/src/index.ts"`.
  Run with label `checker-repaired`; require exit 0 and the declaration again.
- **Framework entry:** `python3 "$CONTROL" drive "$RUN" framework limina checker typecheck`.
  The seed has no framework targets: it still materializes `.limina/` artifacts
  and then reports a disabled result (`no framework targets`), which does not
  prove framework checking. Add a real supported framework fixture first.
- **Select the checker target.** On a fresh seed run
  `python3 "$CONTROL" drive "$RUN" explicit limina checker build tsconfig.json --preset tsc`.
  Require the same internal declaration and check that `src/index.js` is absent.
- **Check build admission.** Run
  `python3 "$CONTROL" drive "$RUN" no-outputs limina build` on the unmodified
  config. Expect exit 1 and a diagnostic about missing `liminaOptions.outputs`.
  Try `build --raw`, `build --preset tsc`, `build --watch` and `build -w`
  individually with fresh labels. Require a nonzero exit and a migration
  hint for each removed option. Check that `src/index.js` is absent.
- **Declare an output directory.** In a fresh seed, add
  `"liminaOptions": {"outputs": {"rootDir": "./src", "outDir": "./dist"}}`
  at the top level of `tsconfig.json`. Run
  `python3 "$CONTROL" drive "$RUN" managed limina build tsconfig.json`.
  Require exit 0, `dist/index.js` exporting `answer`, `dist/index.d.ts`
  exporting `answer: number`, and no `src/index.js` (managed builds also copy
  local `.d.ts`/`.d.cts`/`.d.mts` inputs inside `rootDir` into `outDir`).
  Check that the live tree reaches the selected `tsc: tsconfig.json` entry
  and declaration publication. Expect one `Limina build summary` after Flow
  closes. Introduce the type error above and run `limina build --verbose`.
  Require exit 1, a readable TS2322, the failed entry, and the invocation query.
  Repair the source and verify that the next build succeeds.
  See the [build contract](../../../../skills/limina/references/cli.md#build-targets)
  for supported targets.

## Gotchas

- Internal `.limina/dts` declarations are not the production bundle.
- An omitted target selects the working directory's `tsconfig.json`. Select a
  managed named leaf explicitly when the parent solution spans multiple Checkers.
- Checker watch mode requires an owned live process and termination evidence, and is
  outside this finite recorder. The default seed does not prove tsgo/vue-tsc.
