# Preview source migration

The separate migration CLI plans TypeScript configuration updates and creations
(such as splitting mixed default `tsconfig.json` files into a pure solution plus
sibling `tsconfig.source*.json` and removing native source-to-solution
references within activated `tsconfig.json` entry closures) before an explicitly
authorized apply with fresh-process input verification.

## Sub-features

- `migration-preview`: inspect the proposed create/update counts without applying the plan.
- `migration-apply`: persist authorized edits and inspect the resulting project.
- `migration-interactive`: confirm scope, dirty-worktree, or hardlink prompts interactively.

## How to get to it (user POV)

Use `limina-migrate --dry-run --yes` for preview, or `limina-migrate --yes` for
application (also accepts `--config <path>`, `--config-loader <native|tsx>`,
`--mode <mode>`, `--version`, and `--help`). Omitting `--yes` uses the scope
prompt. The deprecated `limina migration` forwarder is a separate entry that can
download a tool via `npx` when no matching local `limina-migrate` is installed
(`limina migration --help` prints `limina`'s own deprecated help without forwarding).

## Driving it with control.py

Preconditions: fresh configured seed, trusted neutral config, built migration
CLI and TypeScript bridge. The preview needs no Git repository. `limina-migrate`
also supports config-free defaults mode (creating `limina.config.mjs` only when
isolation needs `scope.regions.exclude`), though a config file is still required
for a follow-up `limina check`.

- **Preview:** `python3 "$CONTROL" drive "$RUN" preview migrate --dry-run --yes`.
  Require exit 0 and check the planned create/update counts in `Write Plan Summary (planned)`.
  Compare `$RUN/preview/before/inventory.json` and `after/inventory.json`
  byte-for-byte; inspect the copied source config and confirm no
  `.limina/migration/latest.json` audit file was written. This proves filesystem
  behavior only for the trusted seed (the single-leaf seed plans `create: 0; update: 1`;
  add a mixed default `tsconfig.json` fixture to exercise split-file creation).
- **Apply entry:** the default seed is not a Git repository, so apply requires
  initializing an isolated clean Git repo inside `$WORK` first. Initialize Git
  in `$WORK`, append `.verify-limina-owner` to `$WORK/.git/info/exclude`
  (otherwise `git status --porcelain=v1 --untracked-files=all` reports it as
  untracked and triggers a dirty-worktree prompt that blocks the non-interactive
  PTY until the 60-second timeout), commit the seed files, record the initial
  `HEAD` and clean `git status`, then drive
  `python3 "$CONTROL" drive "$RUN" apply migrate --yes`. Compare the planned and
  actual modified counts, verify `$RUN/apply/after/files/.limina/migration/latest.json`
  reports `result.inputConsumable: true` and `verification.consumable: true`,
  and run a subsequent ordinary `python3 "$CONTROL" drive "$RUN" post-check limina check`;
  preview success does not substitute for these steps.
- **Interactive/forwarder entries:** report untested unless separately driven
  with an interactive PTY writer (prompts in `control.py`'s PTY time out at 60s)
  or outside this checkout. Inside this checkout, `node_modules/limina-migrate`
  resolves `limina migration` to the workspace source launcher rather than the
  built `dist` or `npx` fallback; do not use the deprecated forwarder as an
  implicitly offline preview command.

## Gotchas

- `--yes` confirms scope; it does not approve dirty-worktree or hardlink writes.
- A dry run skips migration-controlled writes and audit publication (both
  success and failure), whereas a failed non-dry-run apply still writes
  `.limina/migration/latest.json`. Config modules and third-party code can still
  execute side effects during loading; do not generalize the seed's unchanged
  files to all configs, network, browser or Git-ref behavior.
- Apply verification uses the migration tool's embedded implementation. It is
  not a full run of the project's installed Limina or production build.
