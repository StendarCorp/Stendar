import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { type CorepackArtifact, corepackArtifact } from '../security/node-artifact.ts';

const retry = 'then run node scripts/ci/install-corepack.ts again';

export function checkCorepackTarball({
  tarball,
  pinned,
}: {
  readonly tarball: Uint8Array;
  readonly pinned: CorepackArtifact;
}): void {
  const integrity = `sha512-${createHash('sha512').update(tarball).digest('base64')}`;
  if (integrity !== pinned.integrity) {
    throw new Error(
      `The corepack@${pinned.version} tarball from the npm registry has integrity ${integrity}, not the ${pinned.integrity} that scripts/security/node-artifacts.json pins, so it was not installed. Do not change the pin to match; ask a maintainer to check the registry.`,
    );
  }
}

function installCorepack(pinned: CorepackArtifact = corepackArtifact()): void {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-corepack-'));
  try {
    const packed = spawnSync(
      'npm',
      ['pack', '--silent', '--pack-destination', directory, `corepack@${pinned.version}`],
      { stdio: ['ignore', 'ignore', 'inherit'] },
    );
    if (packed.error || packed.status !== 0) {
      throw new Error(
        `npm could not download corepack@${pinned.version}, which Node ${process.versions.node} no longer ships. Check that npm is on PATH and can reach its registry, ${retry}.`,
        { cause: packed.error },
      );
    }
    const tarball = join(directory, `corepack-${pinned.version}.tgz`);
    checkCorepackTarball({ tarball: readFileSync(tarball), pinned });
    const installed = spawnSync(
      'npm',
      ['install', '--global', '--ignore-scripts', '--no-audit', '--no-fund', tarball],
      { stdio: 'inherit' },
    );
    if (installed.error || installed.status !== 0) {
      throw new Error(
        `npm could not install the checked corepack@${pinned.version} tarball. Check the npm output above, ${retry}.`,
        { cause: installed.error },
      );
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  const reported = spawnSync('corepack', ['--version'], { encoding: 'utf8' });
  const version = reported.error || reported.status !== 0 ? '' : reported.stdout.trim();
  if (version !== pinned.version) {
    throw new Error(
      `corepack on PATH reports ${version || 'nothing'}, not the pinned ${pinned.version}. Put npm's global bin directory first on PATH, ${retry}.`,
    );
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  installCorepack();
}
