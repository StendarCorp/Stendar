#!/usr/bin/env bash
set -euo pipefail

url="$1"
sha256="$2"
path="$3"
deadline=$((SECONDS + ${4:-180}))
largest_bytes=67108864

fail() {
  echo "${url} $1" >&2
  exit 1
}

if command -v sha256sum >/dev/null 2>&1; then
  digests=(sha256sum)
elif command -v shasum >/dev/null 2>&1; then
  digests=(shasum -a 256)
else
  fail 'cannot be checked: install sha256sum or shasum.'
fi

is_pinned() {
  [ -f "$1" ] && [ ! -L "$1" ] &&
    printf '%s  %s\n' "${sha256}" "$1" | "${digests[@]}" -c - >/dev/null 2>&1
}

if is_pinned "${path}"; then
  exit 0
fi
if [ -L "${path}" ] || { [ -e "${path}" ] && [ ! -f "${path}" ]; }; then
  fail "was not saved: ${path} is not a regular file. Remove it and try again."
fi
command -v curl >/dev/null 2>&1 || fail 'was not downloaded: install curl.'

mkdir -p "$(dirname "${path}")"
staging="$(mktemp -d "${path}.XXXXXX")"
trap 'rm -rf "${staging}"' EXIT
received="${staging}/received"

exit_code=28
http_code=000
for pause in 0 1 2 4 8 16 32; do
  [ $((deadline - SECONDS)) -gt "${pause}" ] || break
  sleep "${pause}"
  remaining=$((deadline - SECONDS))
  [ "${remaining}" -gt 0 ] || break

  exit_code=0
  http_code="$(
    exec 2>/dev/null
    ulimit -f $((largest_bytes / 1024))
    curl -q --fail --silent --location --connect-timeout 10 --speed-limit 1 --speed-time 10 \
      --max-time "${remaining}" --max-filesize "${largest_bytes}" \
      --write-out '%{http_code}' --output "${received}" "${url}"
  )" || exit_code=$?

  case "${exit_code}:${http_code}" in
    0:*)
      is_pinned "${received}" || fail 'does not match its pinned SHA-256.'
      mv -f "${received}" "${path}"
      is_pinned "${path}" || fail "was not saved at ${path}."
      exit 0
      ;;
    63:* | 153:*) fail "is larger than ${largest_bytes} bytes." ;;
    22:000 | 22:408 | 22:429 | 22:5??) ;;
    22:*) break ;;
  esac
done

fail "was not downloaded: curl ended with exit code ${exit_code} and HTTP status ${http_code}. If this computer needs a proxy or its own certificates, set https_proxy or CURL_CA_BUNDLE, because .curlrc is not read here."
