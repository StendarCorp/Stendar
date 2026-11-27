#!/usr/bin/env bash

set -euo pipefail

ROOT="$(git rev-parse --show-toplevel)"
if [[ -f "$HOME/.nvm/nvm.sh" ]]; then
  source "$HOME/.nvm/nvm.sh"
  NODE_BIN="$(dirname "$(nvm which "$(tr -d "[:space:]" < "$ROOT/.nvmrc")")")"
  export PATH="$NODE_BIN:$PATH"
  hash -r
fi

RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)-$$"
EVIDENCE_PARENT="${STENDAR_VERIFY_EVIDENCE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/stendar/verification}"
EVIDENCE_ROOT="$EVIDENCE_PARENT/$RUN_ID"

cleanup_verify_stendar() {
  local cleanup_status=$?
  trap - EXIT INT TERM

  if [[ -d "$SCRATCH_ROOT" && ! -L "$SCRATCH_ROOT" && "$SCRATCH_ROOT" == "${TMPDIR:-/tmp}"/verify-stendar.* ]]; then
    rm -rf -- "$SCRATCH_ROOT"
  else
    printf 'Refusing to remove unverified scratch path: %s\n' "$SCRATCH_ROOT" >&2
    cleanup_status=1
  fi

  printf 'VERIFY_STENDAR_EVIDENCE=%s\n' "$EVIDENCE_ROOT"
  exit "$cleanup_status"
}

SCRATCH_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/verify-stendar.XXXXXXXX")"
trap cleanup_verify_stendar EXIT INT TERM

mkdir -p \
  "$SCRATCH_ROOT/config" \
  "$SCRATCH_ROOT/state" \
  "$SCRATCH_ROOT/cli-state" \
  "$SCRATCH_ROOT/workspace" \
  "$SCRATCH_ROOT/secrets" \
  "$EVIDENCE_ROOT"
chmod 700 "$SCRATCH_ROOT" "$SCRATCH_ROOT/secrets" "$EVIDENCE_ROOT"

cd "$ROOT"

node -p "process.version + ' ' + process.execPath + ' modules=' + process.versions.modules" \
  >"$EVIDENCE_ROOT/00-node-runtime.txt"
node --input-type=module - "$EVIDENCE_ROOT/00-node-runtime.txt" <<'NODE'
import fs from 'node:fs';

const value = fs.readFileSync(process.argv[2], 'utf8');
if (!value.startsWith('v22.') || !value.includes('modules=127')) {
  throw new Error(`verify-stendar requires Node 22 with ABI 127, received ${value.trim()}`);
}
NODE

corepack pnpm exec turbo run build \
  --filter=local-runtime \
  --filter=@stendar/cli \
  --filter=@stendar/mcp \
  --filter=@stendar/verification-venue
corepack pnpm --filter @stendar/verify-stendar build

export STENDAR_VERIFY_SCRATCH="$SCRATCH_ROOT"
export STENDAR_VERIFY_EVIDENCE_ROOT="$EVIDENCE_ROOT"
export STENDAR_VERIFY_SUPPRESS_MARKER=1
export STENDAR_VERIFY_RELEASE_SCRATCH=0
node "$ROOT/tooling/verify-stendar/dist/cli.js" "$@"
