#!/usr/bin/env bash
set -euo pipefail

runner_sources=$1
apt_workspace=$(mktemp -d -t stendar-verifier-apt.XXXXXXXX)
trap 'sudo -n rm -rf -- "$apt_workspace"' EXIT
chmod 0755 "$apt_workspace"
mkdir "$apt_workspace/empty-sources"

packages=(libsecret-1-0 libsecret-1-dev pkg-config)

prepare_attempt() {
  local directory=$1
  mkdir -p "$directory/lists" "$directory/archives"
  apt_options=(
    -o "Dir::Etc::SourceList=$directory/ubuntu.sources"
    -o "Dir::Etc::SourceParts=$apt_workspace/empty-sources"
    -o "Dir::State::Lists=$directory/lists"
    -o "Dir::Cache::Archives=$directory/archives"
    -o Dir::Cache::pkgcache=
    -o Dir::Cache::srcpkgcache=
    -o Acquire::Retries=0
    -o Acquire::http::Timeout=10
    -o Acquire::https::Timeout=10
  )
}

acquire_packages() {
  sudo -n timeout --kill-after=5s 60s apt-get "${apt_options[@]}" --error-on=any update &&
    sudo -n timeout --kill-after=5s 30s apt-get "${apt_options[@]}" --download-only install -y "${packages[@]}"
}

primary="$apt_workspace/runner"
prepare_attempt "$primary"
cp -- "$runner_sources" "$primary/ubuntu.sources"

if ! acquire_packages; then
  fallback="$apt_workspace/archive"
  prepare_attempt "$fallback"
  archive_uri=https://archive.ubuntu.com/ubuntu/
  sed -E "s@^URIs:[[:blank:]]+(mirror\+file:/etc/apt/apt-mirrors\.txt|https?://([[:alnum:]-]+\.)*archive\.ubuntu\.com/ubuntu/?)[[:blank:]]*\$@URIs: $archive_uri@" \
    "$primary/ubuntu.sources" > "$fallback/ubuntu.sources"
  if ! grep -Fxq "URIs: $archive_uri" "$fallback/ubuntu.sources"; then
    printf 'Could not use the Ubuntu archive fallback with the runner APT sources.\n' >&2
    exit 1
  fi
  printf 'Runner APT acquisition failed or timed out. Retrying with %s\n' "$archive_uri" >&2
  if ! acquire_packages; then
    printf 'Could not acquire verifier native dependencies from the runner mirror or the Ubuntu archive.\n' >&2
    exit 1
  fi
fi

sudo -n apt-get "${apt_options[@]}" --no-download install -y "${packages[@]}"
