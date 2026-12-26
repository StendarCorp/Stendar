import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { posixWord } from '@stendar/control/contracts/shell-words';

const repository = fileURLToPath(new URL('../../../', import.meta.url));
const copiedFiles = [
  '.nvmrc',
  'apps/relay/scripts/host-build.ts',
  'scripts/ci/install-corepack.ts',
  'scripts/security/node-artifact.ts',
];
const relayAndPage = '--filter @stendar/relay... --filter @stendar/phone-page...';
const fakeTarball = 'not the registry corepack';
const directories: string[] = [];
const nodeArtifacts = z.looseObject({ corepack: z.looseObject({ version: z.string() }) });

const executable = (path: string, script: string): void => {
  writeFileSync(path, `#!/bin/sh\n${script}`);
  chmodSync(path, 0o755);
};

const integrityOf = (text: string): string =>
  `sha512-${createHash('sha512').update(text).digest('base64')}`;

function hostWithReadOnlySystemCorepack(pinnedIntegrity: string) {
  const host = mkdtempSync(join(tmpdir(), 'relay host build-'));
  directories.push(host);
  const checkout = join(host, 'checkout');
  for (const file of copiedFiles) {
    mkdirSync(dirname(join(checkout, file)), { recursive: true });
    copyFileSync(join(repository, file), join(checkout, file));
  }
  writeFileSync(join(checkout, 'package.json'), '{"type":"module"}\n');
  const artifacts = nodeArtifacts.parse(
    JSON.parse(readFileSync(join(repository, 'scripts/security/node-artifacts.json'), 'utf8')),
  );
  writeFileSync(
    join(checkout, 'scripts/security/node-artifacts.json'),
    JSON.stringify({
      ...artifacts,
      corepack: { ...artifacts.corepack, integrity: pinnedIntegrity },
    }),
  );

  const calls = join(host, 'calls.log');
  writeFileSync(calls, '');
  const log = `>> ${posixWord(calls)}`;
  const probe = `probe=\${HOST_BUILD_PROBE-absent} coverage=\${NODE_V8_COVERAGE-absent}`;
  const registry = join(host, 'registry-bin');
  mkdirSync(registry);
  executable(
    join(registry, 'npm'),
    `echo "npm $1 ${probe}" ${log}
if [ "$1" = pack ]; then printf '%s' '${fakeTarball}' > "$4/corepack-${artifacts.corepack.version}.tgz"; exit 0; fi
mkdir -p "$npm_config_prefix/bin"
cat > "$npm_config_prefix/bin/corepack" <<'SHIM'
#!/bin/sh
if [ -z "\${npm_config_prefix+set}" ]; then prefix=absent
elif [ "$npm_config_prefix/bin/corepack" = "$0" ]; then prefix=own
else prefix=other; fi
echo "pinned $* ${probe} prefix=$prefix" ${log}
if [ "$1" = --version ]; then echo ${artifacts.corepack.version}; exit 0; fi
SHIM
chmod 755 "$npm_config_prefix/bin/corepack"
`,
  );
  const system = join(host, 'system-bin');
  mkdirSync(system);
  for (const name of ['corepack', 'pnpm']) {
    executable(join(system, name), `echo "system ${name} $*" ${log}\nexit 1\n`);
  }
  chmodSync(system, 0o555);

  const temporary = join(host, 'tmp');
  mkdirSync(temporary);
  const coverage = join(host, 'coverage');
  const build = spawnSync(process.execPath, [join(checkout, 'apps/relay/scripts/host-build.ts')], {
    encoding: 'utf8',
    env: {
      HOME: host,
      TMPDIR: temporary,
      HOST_BUILD_PROBE: 'unrelated',
      NODE_V8_COVERAGE: coverage,
      PATH: [registry, system, '/usr/bin', '/bin'].join(delimiter),
    },
  });
  return {
    build,
    calls: readFileSync(calls, 'utf8').split('\n').filter(Boolean),
    coverageFrom: readdirSync(coverage).map((file) => {
      const report = readFileSync(join(coverage, file), 'utf8');
      if (report.includes('/scripts/ci/install-corepack.ts')) return 'the Corepack installer';
      if (report.includes('/apps/relay/scripts/host-build.ts')) return 'the build script';
      return 'another Node process';
    }),
    leftInTemporary: readdirSync(temporary),
    system: readdirSync(system),
  };
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    chmodSync(join(directory, 'system-bin'), 0o755);
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('the relay host build', () => {
  it('installs and builds with the pinned Corepack it installs itself, never the read-only one already on PATH', () => {
    const host = hostWithReadOnlySystemCorepack(integrityOf(fakeTarball));

    expect(host.build.status, host.build.stderr).toBe(0);
    expect(host.calls.filter((call) => !call.startsWith('npm '))).toEqual([
      'pinned --version probe=absent coverage=absent prefix=own',
      `pinned pnpm install --frozen-lockfile ${relayAndPage} probe=absent coverage=absent prefix=absent`,
      `pinned pnpm ${relayAndPage} run build probe=absent coverage=absent prefix=absent`,
    ]);
    expect(host.system).toEqual(['corepack', 'pnpm']);
    expect(host.leftInTemporary).toEqual([]);
  });

  it("gives every step and every process they start none of the host's other variables, Node's coverage setting included, while the build succeeds", () => {
    const host = hostWithReadOnlySystemCorepack(integrityOf(fakeTarball));

    expect(host.build.status, host.build.stderr).toBe(0);
    expect(host.calls).toHaveLength(5);
    expect(host.calls.filter((call) => !call.includes('probe=absent coverage=absent'))).toEqual([]);
    expect(host.coverageFrom).toEqual(['the build script']);
  });

  it('stops before installing packages when the registry serves a Corepack other than the pinned one', () => {
    const host = hostWithReadOnlySystemCorepack(integrityOf('the reviewed corepack'));

    expect(host.build.status).not.toBe(0);
    expect(host.build.stderr).toContain('not the');
    expect(host.calls).toEqual(['npm pack probe=absent coverage=absent']);
    expect(host.leftInTemporary).toEqual([]);
  });
});
