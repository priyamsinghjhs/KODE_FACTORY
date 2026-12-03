#!/usr/bin/env bash
set -euo pipefail
cd /app
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
git apply --whitespace=nowarn "${SCRIPT_DIR}/fix.patch"
if [ -f package.json ] && grep -q '"build"' package.json; then pnpm build; fi
