#!/usr/bin/env bash
set -euo pipefail

url="$1"
destination="$2"
deadline=$((SECONDS + ${3:-180}))
largest_bytes=67108864
longest_pause=32

fail() {
  rm -f "${destination}"
  echo "${url} was not downloaded: $1" >&2
  exit 1
}

receive() (
  ulimit -f $((largest_bytes / 1024)) 2>/dev/null || true
  exec curl --fail --silent --show-error --location \
    --connect-timeout 10 --speed-limit 1 --speed-time 10 --max-time "$1" \
    --max-filesize "${largest_bytes}" --write-out '%{http_code}' --output "${destination}" "${url}"
)

command -v curl >/dev/null 2>&1 || fail 'curl is not installed on this computer'

pause=1
reason='there was no time left'
while remaining=$((deadline - SECONDS)) && [ "${remaining}" -gt 0 ]; do
  exit_code=0
  http_code="$(receive "${remaining}" 2>"${destination}.reason")" || exit_code=$?
  reason="$(sed "s/'.*@/'<REDACTED>@/" "${destination}.reason")"
  rm -f "${destination}.reason"
  [ "${exit_code}" -ne 0 ] || exit 0

  case "${exit_code}:${http_code}" in
    22:408 | 22:429 | 22:5??) ;;
    22:*) break ;;
    63:* | 153:*) fail "it is larger than ${largest_bytes} bytes" ;;
  esac
  [ "${pause}" -le "${longest_pause}" ] && [ $((deadline - SECONDS)) -gt "${pause}" ] || break
  sleep "${pause}"
  pause=$((pause * 2))
done

fail "${reason}"
