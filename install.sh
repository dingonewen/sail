#!/usr/bin/env bash
set -euo pipefail

if ! command -v node >/dev/null 2>&1 || ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) < 22 ? 1 : 0)'; then
  echo "Sail requires Node.js 22 or later." >&2
  exit 1
fi

if ! command -v pnpm >/dev/null 2>&1; then
  echo "Install pnpm before building Sail from source." >&2
  exit 1
fi

repo_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
cd -- "$repo_dir"
if [[ ! -f pnpm-workspace.yaml || ! -f packages/cli/package.json ]]; then
  echo "Run this script from a Sail source checkout." >&2
  exit 1
fi

pnpm install --frozen-lockfile
pnpm build

printf 'Sail is ready. Run it from your project directory:\n'
printf '  node %q\n' "$repo_dir/packages/cli/dist/main.js"
