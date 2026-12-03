#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VF_DIR="${HOME}/.local/share/veriforge"
export PATH="${VF_DIR}/bin:${PATH}"

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js not found. Installing Node.js LTS..."
  OS="$(uname -s)"
  ARCH="$(uname -m)"
  if [ "${OS}" = "Darwin" ] && command -v brew >/dev/null 2>&1; then
    brew install node
  else
    mkdir -p "${VF_DIR}"
    NODE_VER="v22.14.0"
    NODE_OS="linux"
    [ "${OS}" = "Darwin" ] && NODE_OS="darwin"
    NODE_ARCH="x64"
    if [ "${ARCH}" = "arm64" ] || [ "${ARCH}" = "aarch64" ]; then NODE_ARCH="arm64"; fi
    curl -fsSL "https://nodejs.org/dist/${NODE_VER}/node-${NODE_VER}-${NODE_OS}-${NODE_ARCH}.tar.gz" | tar -xz -C "${VF_DIR}"
    export PATH="${VF_DIR}/node-${NODE_VER}-${NODE_OS}-${NODE_ARCH}/bin:${PATH}"
  fi
fi

exec node "${SCRIPT_DIR}/bin/local-llm.mjs" "$@"
