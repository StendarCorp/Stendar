import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { matching } from '../../tests/matchers.js';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const traceDirectory = mkdtempSync(resolve(tmpdir(), 'stendar-control-entrypoints-'));
const loaderPath = resolve(traceDirectory, 'trace-loader.mjs');
writeFileSync(
  loaderPath,
  'export async function resolve(specifier, context, nextResolve) { const result = await nextResolve(specifier, context); process.stderr.write(`STENDAR_RESOLVE ${specifier} ${result.url}\\n`); return result; }\n',
);
const browserSafeEntrypoints = [
  '@stendar/control/contracts/decision-material',
  '@stendar/control/contracts/paired-phone',
  '@stendar/control/contracts/relay-wire',
];
const contractEntrypoints = [
  '@stendar/control/contracts',
  ...browserSafeEntrypoints,
  '@stendar/control/contracts/domain-envelopes',
  '@stendar/control/contracts/persistence-checks',
  '@stendar/control/contracts/shell-words',
  '@stendar/control/contracts/signed-cursor',
  '@stendar/control/actions',
  '@stendar/control/audit',
  '@stendar/control/authority',
  '@stendar/control/authority/approval-settings',
  '@stendar/control/authority/control-changes',
  '@stendar/control/authority/decisions',
  '@stendar/control/authority/emergency',
  '@stendar/control/authority/messaging',
  '@stendar/control/authority/policy',
  '@stendar/control/authority/proposals',
  '@stendar/control/authority/standing-authorizations',
  '@stendar/control/authority/reservations',
  '@stendar/control/authority/capability-controls',
  '@stendar/control/authority/valuation-settings',
  '@stendar/control/books',
  '@stendar/control/books/operations',
  '@stendar/control/connectors',
  '@stendar/control/governance',
  '@stendar/control/governance/operations',
  '@stendar/control/identity',
  '@stendar/control/identity/ceremony',
  '@stendar/control/coordination',
  '@stendar/control/doctor',
  '@stendar/control/lifecycle',
  '@stendar/control/lifecycle/operations',
  '@stendar/control/resources',
];
const forbiddenModulePatterns = [
  '/assembly.js',
  'better-sqlite3',
  'keytar',
  'node:fs',
  'node:child_process',
  'node:http',
  'node:https',
];
const assemblyEntrypoints = [
  '@stendar/control/contracts/assembly',
  '@stendar/control/actions/assembly',
  '@stendar/control/actions/operations',
  '@stendar/control/audit/assembly',
  '@stendar/control/authority/assembly',
  '@stendar/control/authority/approval-settings/assembly',
  '@stendar/control/authority/control-changes/assembly',
  '@stendar/control/authority/assignments/assembly',
  '@stendar/control/authority/decisions/assembly',
  '@stendar/control/authority/emergency/assembly',
  '@stendar/control/authority/messaging/assembly',
  '@stendar/control/authority/messaging/operations',
  '@stendar/control/authority/policy/assembly',
  '@stendar/control/authority/proposals/assembly',
  '@stendar/control/authority/reservations/assembly',
  '@stendar/control/authority/standing-authorizations/assembly',
  '@stendar/control/authority/capability-controls/assembly',
  '@stendar/control/authority/valuation-settings/assembly',
  '@stendar/control/authority/operations',
  '@stendar/control/authority/financial-operations',
  '@stendar/control/authority/provider-operations',
  '@stendar/control/books/assembly',
  '@stendar/control/connectors/assembly',
  '@stendar/control/governance/assembly',
  '@stendar/control/identity/assembly',
  '@stendar/control/identity/enrollment/assembly',
  '@stendar/control/identity/recovery/assembly',
  '@stendar/control/identity/throttle/assembly',
  '@stendar/control/identity/sessions/assembly',
  '@stendar/control/identity/credentials/assembly',
  '@stendar/control/identity/operations',
  '@stendar/control/coordination/action-worker',
  '@stendar/control/coordination/assembly',
  '@stendar/control/coordination/cancellation',
  '@stendar/control/coordination/card-decision',
  '@stendar/control/coordination/commitment',
  '@stendar/control/coordination/connection-observation',
  '@stendar/control/coordination/connector-revisions',
  '@stendar/control/coordination/emergency-stop',
  '@stendar/control/coordination/expiry',
  '@stendar/control/coordination/enrollment-commit',
  '@stendar/control/coordination/execution-start',
  '@stendar/control/coordination/financial-support',
  '@stendar/control/coordination/messaging-channel',
  '@stendar/control/coordination/messaging-decision',
  '@stendar/control/coordination/messaging-delivery',
  '@stendar/control/coordination/outcome-recording',
  '@stendar/control/coordination/owner-programs',
  '@stendar/control/coordination/paired-phone',
  '@stendar/control/coordination/paired-phone-decision',
  '@stendar/control/coordination/plan-storage',
  '@stendar/control/coordination/proposal-acceptance',
  '@stendar/control/coordination/proposal-decision',
  '@stendar/control/coordination/reconciliation',
  '@stendar/control/coordination/restart-classification',
  '@stendar/control/doctor/assembly',
  '@stendar/control/lifecycle/assembly',
  '@stendar/control/resources/assembly',
  '@stendar/control/resources/process-signal',
  '@stendar/control/resources/protected-secret-custody',
  '@stendar/control/resources/state-file',
  '@stendar/control/resources/termination',
];
const releasedResourcesExports = [
  'InvalidTrustRecord',
  'PASSPHRASE_SCRYPT_LEGACY_PROFILE_ID',
  'PASSPHRASE_SCRYPT_PROFILE_ID',
  'ProtectedSecretAlreadyExists',
  'ProtectedSecretMissing',
  'ProtectedSecretProvenanceMissing',
  'ResourceUnavailable',
  'StorageInitializationError',
  'StorageOpenError',
  'StorageSettingError',
  'StorageTransactionError',
  'UnsupportedKeyAlgorithm',
  'defectOnRejection',
  'derivationProfileNamed',
  'isObservedTrustedClockCheckpoint',
  'monotonicEpoch',
  'observedTrustedClockCheckpoint',
  'passphraseDerivationProfiles',
  'runtimeInstanceId',
  'storageTransactionError',
];
const providerTransportAndSecretEffectExports = [
  'PROVIDER_REQUEST_TIMEOUT_DEFAULT_MILLISECONDS',
  'PROVIDER_RESPONSE_MAXIMUM_BYTES',
  'ProviderTransportNotSent',
  'ProviderTransportUncertain',
  'SECRET_EFFECT_KINDS',
  'SECRET_EFFECT_STATES',
  'isAllowedSecretEffectMove',
  'isTerminalSecretEffectState',
  'leaveSecretEffectForRecovery',
  'providerRequestHost',
  'providerRequestTarget',
  'secretEffectRecoveryStep',
];
const readSnapshotExports = ['ReadSnapshot', 'Unchanged'];

const secretHolderExports = ['SECRET_REDACTION_MARKER', 'Secret', 'SecretWiped'];

const logAnnotationExports = [
  'annotateLog',
  'closedLogAnnotations',
  'identifierLogAnnotation',
  'listedLogAnnotation',
  'LOG_ERROR_CODES',
  'LOG_ERROR_TAGS',
  'logErrorTag',
  'REGISTERED_SWEEPS',
  'SWEEP_LOGS',
  'UNCLASSIFIED_LOG_ERROR',
];

const processTimerAndNetworkResourceTypes = [
  'Immediate',
  'Timeout',
  'PROCESSWRAP',
  'PIPEWRAP',
  'PIPESERVERWRAP',
  'PIPECONNECTWRAP',
  'TCPWRAP',
  'TCPSERVERWRAP',
  'TCPCONNECTWRAP',
  'UDPWRAP',
  'UDPSENDWRAP',
  'GETADDRINFOREQWRAP',
  'GETNAMEINFOREQWRAP',
  'QUERYWRAP',
  'DNSCHANNEL',
  'TLSWRAP',
  'HTTPCLIENTREQUEST',
  'HTTPINCOMINGMESSAGE',
  'SIGNALWRAP',
  'WORKER',
];

const runInFreshProcess = (script: string) =>
  spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: packageRoot,
    encoding: 'utf8',
    timeout: 15_000,
  });

describe('control contract entrypoints', () => {
  afterAll(() => {
    rmSync(traceDirectory, { recursive: true, force: true });
  });

  it('load without assembly, SQLite, secret storage, process management, or HTTP servers', () => {
    for (const entrypoint of contractEntrypoints) {
      const child = spawnSync(
        process.execPath,
        [
          '--experimental-loader',
          loaderPath,
          '--input-type=module',
          '--eval',
          `await import(${JSON.stringify(entrypoint)}); process.stdout.write(JSON.stringify(process.moduleLoadList));`,
        ],
        {
          cwd: packageRoot,
          encoding: 'utf8',
          timeout: 15_000,
        },
      );
      expect(child.status, child.stderr).toBe(0);
      const loadedModules = JSON.parse(child.stdout) as string[];
      const resolvedModules = child.stderr
        .split('\n')
        .filter((line) => line.startsWith('STENDAR_RESOLVE '));
      for (const pattern of forbiddenModulePatterns) {
        expect(
          [...loadedModules, ...resolvedModules].some((moduleName) => moduleName.includes(pattern)),
          entrypoint,
        ).toBe(false);
      }
    }
  }, 90_000);

  it.each(browserSafeEntrypoints)(
    'resolve %s to its own zod-only contract files and zod alone, with no Node builtin, so a browser page can import it',
    (entrypoint) => {
      const child = spawnSync(
        process.execPath,
        [
          '--experimental-loader',
          loaderPath,
          '--input-type=module',
          '--eval',
          `await import(${JSON.stringify(entrypoint)});`,
        ],
        { cwd: packageRoot, encoding: 'utf8', timeout: 15_000 },
      );
      expect(child.status, child.stderr).toBe(0);
      const contractsUrl = pathToFileURL(resolve(packageRoot, 'dist/contracts')).href;
      const zodOnlyFiles = ['decision-material', 'paired-phone', 'relay-wire'].map(
        (name) => `${contractsUrl}/${name}.js`,
      );
      const outsideZod = [
        ...new Set(
          child.stderr
            .split('\n')
            .filter((line) => line.startsWith('STENDAR_RESOLVE '))
            .map((line) => line.split(' ').at(-1) ?? '')
            .filter((url) => !url.includes('/node_modules/zod/')),
        ),
      ];
      expect(outsideZod).toContain(`${contractsUrl}/${entrypoint.split('/').at(-1) ?? ''}.js`);
      expect(outsideZod.filter((url) => !zodOnlyFiles.includes(url))).toEqual([]);
    },
    30_000,
  );

  it('expose the provider transport, secret-effect, read-snapshot, secret holder and log annotation contracts from the built resources entrypoint beside its released exports', () => {
    const child = runInFreshProcess(
      `const loaded = await import('@stendar/control/resources'); process.stdout.write(JSON.stringify(Object.keys(loaded)));`,
    );
    expect(child.status, child.stderr).toBe(0);
    expect((JSON.parse(child.stdout) as string[]).sort()).toEqual(
      [
        ...releasedResourcesExports,
        ...providerTransportAndSecretEffectExports,
        ...readSnapshotExports,
        ...secretHolderExports,
        ...logAnnotationExports,
      ].sort(),
    );
  });

  it('export from the built lifecycle operations entrypoint the lifecycle.status contract that the status factory registers', () => {
    const child = runInFreshProcess(
      [
        `const { lifecycleStatusContract } = await import('@stendar/control/lifecycle/operations');`,
        `const { makeLifecycleStatusOperation } = await import('@stendar/control/lifecycle/assembly');`,
        `const registered = makeLifecycleStatusOperation({ activations: [], occupancyHeld: () => false, readClock: () => 'trusted', readEnrollment: () => 'initialized' });`,
        `process.stdout.write(JSON.stringify({ operationId: lifecycleStatusContract.operationId, same: registered.contract === lifecycleStatusContract }));`,
      ].join('\n'),
    );
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual({ operationId: 'lifecycle.status', same: true });
  });

  it('start no process, timer, or network handle when the built resources entrypoint loads', () => {
    const child = runInFreshProcess(
      [
        `import { createHook } from 'node:async_hooks';`,
        `const stdioOpenedBeforeHook = [process.stdout, process.stderr];`,
        `const created = [];`,
        `const hook = createHook({ init: (_id, type, _trigger, resource) => { created.push({ type, resource }); } }).enable();`,
        `await import('@stendar/control/resources');`,
        `let settle;`,
        `await new Promise((settled) => { settle = setImmediate(settled); });`,
        `hook.disable();`,
        `const types = created.filter((entry) => entry.resource !== settle).map((entry) => entry.type);`,
        `process.stdout.write(JSON.stringify(types.filter((type) => ${JSON.stringify(processTimerAndNetworkResourceTypes)}.includes(type))));`,
      ].join('\n'),
    );
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual([]);
  });

  it('have a distinct assembly entrypoint in the package export map', () => {
    const packageJson = JSON.parse(readFileSync(resolve(packageRoot, 'package.json'), 'utf8')) as {
      readonly exports: Readonly<Record<string, unknown>>;
    };
    expect(Object.keys(packageJson.exports).sort()).toEqual(
      [...contractEntrypoints, ...assemblyEntrypoints]
        .map((entrypoint) => entrypoint.replace('@stendar/control', '.'))
        .sort(),
    );
    expect(readdirSync(resolve(packageRoot, 'dist'))).toEqual(
      matching.arrayContaining([
        'actions',
        'audit',
        'authority',
        'contracts',
        'books',
        'connectors',
        'governance',
        'coordination',
        'identity',
        'lifecycle',
        'resources',
      ]),
    );
  });
});
