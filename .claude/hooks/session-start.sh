#!/usr/bin/env bash

if [ "${CLAUDE_CODE_REMOTE:-}" != "true" ]; then
  exit 0
fi

project_dir="${CLAUDE_PROJECT_DIR:-$(cd "$(dirname "$0")/../.." 2>/dev/null && pwd)}"
if ! cd "$project_dir" 2>/dev/null; then
  echo "session-start: cannot cd to project dir '$project_dir'" >&2
  exit 0
fi

if ! command -v corepack >/dev/null 2>&1; then
  node scripts/ci/install-corepack.ts >&2 || echo "session-start: node scripts/ci/install-corepack.ts failed" >&2
fi

install_stamp="node_modules/.claude-session-start-install-stamp"
if [ ! -f "$install_stamp" ] || { [ -f pnpm-lock.yaml ] && [ pnpm-lock.yaml -nt "$install_stamp" ]; }; then
  if corepack pnpm install --frozen-lockfile >&2; then
    mkdir -p node_modules
    if ! touch "$install_stamp"; then
      echo "session-start: could not record install success" >&2
    fi
  else
    echo "session-start: corepack pnpm install --frozen-lockfile failed" >&2
  fi
fi

if [ "$(git rev-parse --is-shallow-repository 2>/dev/null)" = "true" ]; then
  if ! git fetch --unshallow origin '+refs/heads/main:refs/remotes/origin/main' >&2; then
    echo "session-start: git fetch --unshallow origin +refs/heads/main:refs/remotes/origin/main failed" >&2
  fi
fi

exit 0
