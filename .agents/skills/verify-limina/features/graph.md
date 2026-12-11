# Inspect and prepare the graph

Graph commands validate project relations, materialize internal configuration,
and export package relations for inspection.

## Sub-features

- `graph-check`: validate the current project model.
- `graph-prepare`: write managed graph files.
- `graph-export`: inspect `all`, `source` and `artifact` views.

## How to get to it (user POV)

Use `limina graph check`, `limina graph prepare`, or `limina graph export`.
The default `limina check` also runs graph validation; cover it separately when
claiming both standalone and orchestrated entry points.

## Driving it with control.py

Preconditions: fresh configured seed. Its single package has no cross-package
edge; an empty edges array is expected and is not evidence for edge inference.

- **Validate:** `python3 "$CONTROL" drive "$RUN" graph-check limina graph check`.
  Require exit 0 and `limina graph passed`.
- **Prepare:** `python3 "$CONTROL" drive "$RUN" graph-prepare limina graph prepare`.
  Require exit 0, `limina graph passed`, managed JSON configs under
  `.limina/tsconfig`, `.limina/manifest.json`, and
  `.limina/.state/generated-artifacts/manifest.json` in the after snapshot (plus
  declaration package markers under `.limina/dts` and analysis cache files under
  `.limina/cache` when cache is enabled). Check does not by itself prove
  materialization.
- **Export:** `python3 "$CONTROL" drive "$RUN" graph-all limina graph export --view all --output graph-all.json`.
  Parse `$WORK/graph-all.json` and require the seeded package node and no edges.
  Repeat with labels `graph-source`, `graph-artifact`, matching `--view` and
  `--output` values. Each file must identify its requested view.
  On the `graph-source` drive, add `--profile`. Expect a schema v1 graph
  in `graph-source.json` and a separate
  schema v2 report under `$WORK/.limina/profiles/`. Check
  `invocation.command` is `limina graph export`, `invocation.result` is `passed`,
  and `invocation.cachePolicy` is `read-only` on this seed (all three live under
  `invocation`, not at the top level).
- **Invalid view:** `python3 "$CONTROL" drive "$RUN" graph-invalid limina graph export --view invalid --output invalid.json`.
  Require nonzero exit, a view validation diagnostic and no `invalid.json`.
- **Stdout entry:** omit `--output` with a new label and run with `CI=1` (or
  `TERM=dumb`) and without `--profile`, e.g.
  `CI=1 python3 "$CONTROL" drive "$RUN" graph-stdout limina graph export`, then
  parse the JSON in `$RUN/graph-stdout/terminal.txt`; keep the command result,
  not only the exported file path. Without `CI=1`/`CODEX_CI=1`/`TERM=dumb`,
  Limina clears the interactive PTY screen before printing JSON, and `--profile`
  appends stderr summary lines into the PTY stream.

## Gotchas

- The single-package seed does not cover workspace edges, references, cycles or
  framework ownership. Add real producer/consumer fixtures for those claims.
- `graph check` and `graph prepare` write `.limina/check/invocations/<uuid>.json`
  on failure; `graph export` does not. Do not describe graph checks as
  universally filesystem-pure.
- `--verbose` expands failure details and `--profile` stderr output across graph
  actions; `--profile`/`--profile-output` also apply to `graph check`
  (`read-only`) and `graph prepare` (`read-write`), while `--force` is
  `check`-only and ignored on `graph`.
- Export files go inside the disposable workspace so cleanup cannot remove an
  unrelated file; the helper retains their contents in the action snapshot.
