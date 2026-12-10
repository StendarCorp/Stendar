#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "$0")/../../../.." && pwd)"
exec bash "$root/tooling/verify-stendar/verify-stendar.sh" "$@"
