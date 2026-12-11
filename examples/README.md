# Svelte and Astro governance examples

The two private apps share a TypeScript workspace package. Each renders a greeting imported through the package's public entry.

Run the default governance workflow from the repository root.

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm run check
pnpm exec limina check --issues --format json
```

The root script runs Astro sync before invoking `limina check`. When calling the CLI directly, first run `pnpm --filter @limina/example-astro run sync` to generate the Astro types.

| Default task        | What the examples exercise                                   |
| ------------------- | ------------------------------------------------------------ |
| `checker:build`     | Build the shared package's internal TypeScript declarations. |
| `graph:check`       | Validate both apps' edges to the shared workspace package.   |
| `source:check`      | Check import authorization and source usage.                 |
| `proof:check`       | Check source and checker coverage for both framework leaves. |
| `checker:typecheck` | Run `astro check` and `svelte-check` on the app sources.     |

The framework build commands produce each app's static output.

```sh
pnpm --filter @limina/example-astro run build
pnpm --filter @limina/example-svelte run build
```
