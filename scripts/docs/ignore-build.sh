#!/usr/bin/env bash
# Vercel skips the build on exit 0. Only skip after a successful comparison.
previous=${VERCEL_GIT_PREVIOUS_SHA:-}
if [[ ! $previous =~ ^[0-9a-fA-F]{40}$ ]]; then
  echo "Building docs without a previous deployment SHA."
  exit 1
fi

# Compare deployed and candidate trees directly, including after a force push.
# The frozen install reads workspace manifests. VitePress also renders Limina's
# package version, and both privacy scans execute from the gates workspace.
git diff --quiet --no-renames "${previous}^{commit}" HEAD -- \
  docs packages/gates/src/privacy \
  vercel.json .vercelignore scripts/docs/ignore-build.sh \
  package.json ':(glob)packages/*/package.json' ':(glob)examples/*/package.json' smoke/package.json \
  pnpm-lock.yaml pnpm-workspace.yaml .npmrc .pnpmfile.cjs patches \
  tsconfig.base.json || exit 1

echo "Skipping docs build. Site inputs match the previous deployment."
