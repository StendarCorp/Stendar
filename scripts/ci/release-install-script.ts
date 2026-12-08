import {
  releaseTag,
  releaseTarballName,
  releaseTopLevel,
  releaseVersion,
  type ReleaseChannel,
} from './release-plan.ts';

const repositoryPattern = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/u;
const digestPattern = /^[0-9a-f]{64}$/u;

export const releaseInstallScriptName = 'install.sh';

export function releaseInstallScript({
  repository,
  channel,
  beta,
  sha256,
}: {
  readonly repository: string;
  readonly channel: ReleaseChannel;
  readonly beta: string;
  readonly sha256: string;
}): string {
  if (!repositoryPattern.test(repository)) {
    throw new Error(`${repository} is not a GitHub owner/name repository`);
  }
  if (!digestPattern.test(sha256)) {
    throw new Error('the pinned digest must be the tarball SHA-256 in 64 lowercase hex digits');
  }
  const tarball = releaseTarballName(beta);
  return [
    '#!/bin/sh',
    'set -eu',
    '',
    `version='${releaseVersion(beta)}'`,
    `release='${releaseTopLevel(beta)}'`,
    `tarball='${tarball}'`,
    `url='https://github.com/${repository}/releases/download/${releaseTag(channel, beta)}/${tarball}'`,
    `sha256='${sha256}'`,
    '',
    'fail() {',
    '  printf \'Stendar install: %s\\n\' "$1" >&2',
    '  exit 1',
    '}',
    '',
    'main() {',
    '  system=$(uname -s)',
    '  machine=$(uname -m)',
    '  if [ "$system" != Linux ] || [ "$machine" != x86_64 ]; then',
    '    fail "Stendar $version runs on linux-x64, not $system $machine. On Windows 11, run this inside Ubuntu 24.04 in WSL 2."',
    '  fi',
    '  work=$(mktemp -d)',
    '  trap \'rm -rf "$work"\' EXIT',
    "  trap 'exit 1' HUP INT TERM",
    '  if command -v curl >/dev/null 2>&1; then',
    '    curl --proto =https --tlsv1.2 --fail --silent --show-error --location --retry 3 -o "$work/$tarball" "$url"',
    '  elif command -v wget >/dev/null 2>&1; then',
    '    wget -q -O "$work/$tarball" "$url"',
    '  else',
    '    fail "downloading the release needs curl or wget. Install one, such as with sudo apt install curl, then run this command again."',
    '  fi',
    '  actual=$(sha256sum "$work/$tarball")',
    '  actual=${actual%% *}',
    '  if [ "$actual" != "$sha256" ]; then',
    '    fail "$tarball has SHA-256 $actual, not the $sha256 this script pins. Nothing was installed. Download it again, and report the mismatch if it repeats."',
    '  fi',
    '  tar -xzf "$work/$tarball" -C "$work"',
    '  "$work/$release/bin/stendar" install "$@" </dev/null',
    '}',
    '',
    'main "$@"',
    '',
  ].join('\n');
}
