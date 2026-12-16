#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"

# Prefer a project-local toolchain when present.
if [[ -x .tools/node_modules/.bin/node && -x .tools/node_modules/.bin/npm ]]; then
  export PATH="$PWD/.tools/node_modules/.bin:$PATH"
fi
if ! command -v node >/dev/null || ! command -v npm >/dev/null; then
  echo "Install Node.js 22 or 24 and npm to build the extension." >&2
  exit 1
fi

if [[ ! -x node_modules/.bin/vsce || ! -x node_modules/.bin/esbuild || ! -x node_modules/.bin/tsc ]]; then
  npm ci --include=dev --no-audit --no-fund
fi

output=$(node -p 'const { name, version } = require("./package.json"); name + "-" + version + ".vsix"')

# vsce runs vscode:prepublish before writing the archive.
npm run package -- --out "$output"
printf 'Built %s/%s\n' "$PWD" "$output"
