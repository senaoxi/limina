# Initialize a project

Initialization adds Limina configuration, `.gitignore` coverage, and `package.json`
build script/devDependency metadata to an existing package, workspace root, or
bare directory without installing dependencies.

## Sub-features

- `init-yes`: accept default initialization without prompts (`--yes`; no `-y`).
- `init-preserve`: keep source inputs and unrelated scripts when initializing.
- `init-interactive`: answer adoption prompts and the optional skill prompt.

## How to get to it (user POV)

Run `limina init --yes` or `limina init` from the intended package directory.
`limina init` rejects `--profile` and `--profile-output`.

## Driving it with control.py

Preconditions: use Launch with `setup ... --bare`. The package and TypeScript
bridges exist, `.gitignore` ignores only `node_modules/`, and there is no
`limina.config.*` or `.limina` state.

- **Initialize:** `python3 "$CONTROL" drive "$RUN" init limina init --yes`.
  Require exit 0, a created `limina.config.mts`, `.limina/` appended to
  `.gitignore`, and `scripts["limina:build"]` set to `"limina checker build"` in
  `package.json`. Compare captured inputs: `src/index.ts` and `tsconfig.json`
  must be unchanged, while `.gitignore` and `package.json` must show the
  expected updates.
- **Check readiness:** `python3 "$CONTROL" drive "$RUN" init-check limina check`.
  The bare seed lacks typecheck coverage for the new config. Preserve exit 1,
  then run `python3 "$CONTROL" drive "$RUN" init-issues query check --issues --task proof:check --format json`.
  Require `LIMINA_PROOF_UNCOVERED_SOURCE_FILE` identifying `limina.config.mts`;
  report this unmet precondition rather than marking project readiness passed.
- **Cover the generated config:** explicitly add `limina.config.mts` to the
  `include` array in `$WORK/tsconfig.json`, preserving `src/**/*.ts`. Run
  `python3 "$CONTROL" drive "$RUN" init-repaired limina check`, then
  `python3 "$CONTROL" drive "$RUN" init-repaired-issues query check --issues --format json`.
  Require exit 0, a fresh passed run without issues and generated declarations.
  Retain both the failed journey and this input repair in the proof.
- **Existing scripts.** On a fresh bare seed, set `scripts.build` to
  `echo local-build` and `scripts["limina:build"]` to `echo custom-limina-build`
  in `package.json`. Run the same `init --yes` drive and compare the captured
  manifests. Expect `build` to retain its value and `limina:build` to become
  `limina checker build`. The `--yes` flag accepts the overwrite prompt.
- **Interactive entry:** report untested with this recorder (`capture-terminal.py`
  attaches a PTY without sending stdin, so confirmation prompts block until the
  60-second timeout). Use an owned interactive PTY and capture the prompt/action
  sequence if this entry is in scope; do not infer prompt behavior from `--yes`.

## Gotchas

- Init clears the selected root's generated `.limina`; never use it as a repair
  command on a user's active project.
- `--yes` skips optional skill installation. A successful init does not prove
  installation of the consumer skill or dependency packages.
- The bare seed already lists `limina` and `typescript` in `devDependencies` and
  bridges them locally. Missing-`devDependencies` additions, `installRequired`
  output, workspace-root init, missing-`package.json` bootstrap, and fresh-install
  claims need separate fixtures or the packed-consumer smoke path.
- Init always writes `limina.config.mts` without removing any pre-existing
  `limina.config.mjs`, and does not add `limina.config.mts` to the seed's
  source-only tsconfig. The initial readiness failure is a missing coverage
  precondition. Do not suppress the proof rule or omit the failed attempt.
