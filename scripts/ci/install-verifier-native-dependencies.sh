#!/usr/bin/env bash
set -euo pipefail

runner_sources=$1
apt_workspace=$(mktemp -d -t stendar-verifier-apt.XXXXXXXX)
trap 'sudo -n rm -rf -- "$apt_workspace"' EXIT
chmod 0755 "$apt_workspace"
mkdir "$apt_workspace/empty-sources" "$apt_workspace/lists" "$apt_workspace/archives"

packages=(libsecret-1-0 libsecret-1-dev pkg-config)
if [[ $# -eq 2 && $2 == --ccache ]]; then
  packages=(ccache "${packages[@]}")
elif [[ $# -ne 1 ]]; then
  printf 'Expected an APT sources file and optional --ccache.\n' >&2
  exit 1
fi
sources="$apt_workspace/ubuntu.sources"
mirror_list="$apt_workspace/mirrors.txt"
cp -- "$runner_sources" "$sources"

apt_options=(
  -o "Dir::Etc::SourceList=$sources"
  -o "Dir::Etc::SourceParts=$apt_workspace/empty-sources"
  -o "Dir::State::Lists=$apt_workspace/lists"
  -o "Dir::Cache::Archives=$apt_workspace/archives"
  -o Dir::Cache::pkgcache=
  -o Dir::Cache::srcpkgcache=
  -o Acquire::Languages=none
  -o Acquire::Retries=0
  -o Acquire::http::Timeout=10
  -o Acquire::https::Timeout=10
)

mapfile -t runner_lists < <(sed -nE 's@^URIs:[[:blank:]]+mirror\+file:(/[^[:blank:]]+)[[:blank:]]*$@\1@p' "$sources" | sort -u)
mirrors=()
if [[ ${#runner_lists[@]} -eq 1 && -r ${runner_lists[0]} ]]; then
  mapfile -t mirrors < <(
    awk '$1 !~ /^(#|$)/ {
      priority = 999999; entry = $1
      for (field = 2; field <= NF; field++) {
        if ($field ~ /^priority:[0-9]+$/) priority = substr($field, 10) + 0
        else entry = entry "\t" $field
      }
      printf "%d\t%d\t%s\n", priority, NR, entry
    }' "${runner_lists[0]}" | sort -t $'\t' -k1,1n -k2,2n | cut -f3-
  )
fi
write_mirror_list() {
  local position=0 mirror
  for mirror in "$@"; do
    position=$((position + 1))
    printf '%s\tpriority:%d\n' "$mirror" "$position"
  done > "$mirror_list"
}

if [[ ${#mirrors[@]} -ge 2 ]]; then
  write_mirror_list "${mirrors[@]}"
  sed -i -E "s@^URIs:[[:blank:]]+mirror\+file:/[^[:blank:]]+[[:blank:]]*\$@URIs: mirror+file:$mirror_list@" "$sources"
fi

indexes_ready=false
acquire_packages() {
  if [[ $indexes_ready == false ]]; then
    sudo -n timeout --kill-after=5s 60s apt-get "${apt_options[@]}" --error-on=any update || return 1
    indexes_ready=true
  fi
  sudo -n timeout --kill-after=5s 30s apt-get "${apt_options[@]}" --download-only install -y "${packages[@]}"
}

if ! acquire_packages; then
  if [[ ${#mirrors[@]} -lt 2 ]]; then
    printf 'Could not use a fallback mirror order: the runner APT sources need one mirror list with at least two mirrors.\n' >&2
    exit 1
  fi
  write_mirror_list "${mirrors[@]:1}" "${mirrors[0]}"
  printf 'Runner APT acquisition failed or timed out. Retrying with %s first.\n' "${mirrors[1]%%$'\t'*}" >&2
  if ! acquire_packages; then
    printf 'Could not acquire verifier native dependencies from the runner mirror or the Ubuntu archive.\n' >&2
    exit 1
  fi
fi

sudo -n apt-get "${apt_options[@]}" --no-download install -y "${packages[@]}"
