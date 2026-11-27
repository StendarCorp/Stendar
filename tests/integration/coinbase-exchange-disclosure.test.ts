import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { disclosureDiagnosticsPath } from '@stendar/control/lifecycle';
import {
  readAuditRecords,
  runDisconnectWithOpenAction,
  runHeldCancellation,
  runLateFillAfterCancel,
  runLostCreateRequest,
  runLostCreateResponse,
  runParityOffNewPlan,
  runParityWithdrawnBeforeStart,
  runReplayedProposal,
  stopCoinbaseExchangeDaemon,
  type CoinbaseExchangeDaemon,
  type OnDaemonStarted,
} from './coinbase-exchange-harness.ts';
import {
  coinbaseFixtureConfiguration,
  generateCoinbaseKey,
  type GeneratedCoinbaseKey,
} from './connection-lifecycle-harness.ts';
import { removeTemporaryLayouts } from './exchange-lifecycle-harness.ts';

const caseTimeoutMilliseconds = 420_000;
const readinessLogMessage = 'runtime ready';
const fixtureConfigurationVariable = 'STENDAR_VERIFICATION_COINBASE_CONFIG';
const fixtureConfigurationFile = 'coinbase.json';
const fixtureOnlyFieldNames = [
  'createOccurrence',
  'lateFillAfterCancel',
  'finalStatus',
  'changedPortfolioUuid',
  'pageSize',
];

const pemBodyLines = (pem: string): readonly string[] =>
  pem
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('-----'));

const spkiFingerprintOf = (privateKeyPem: string): string =>
  createHash('sha256')
    .update(
      createPublicKey(createPrivateKey(privateKeyPem)).export({ type: 'spki', format: 'der' }),
    )
    .digest('hex');

const keyMaterial = (key: GeneratedCoinbaseKey): readonly string[] => [
  key.keyName,
  ...key.keyName.split('/').filter((segment) => segment.length >= 32),
  key.privateKeyPem,
  ...pemBodyLines(key.privateKeyPem),
  ...pemBodyLines(key.publicKeyPem),
  spkiFingerprintOf(key.privateKeyPem),
];

const forbiddenPatterns: readonly RegExp[] = [
  /pcr_[0-9a-f]{32}/u,
  /PRIVATE KEY/u,
  /eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+/u,
];

const jwtFieldNames = /"(?:alg|kid|nonce|typ|iss|sub|nbf|exp|uri)"\s*:/gu;
const es256SignatureSegment = /(?<![\w-])[\w-]{86}(?![\w-])/u;

const jwtSegmentsIn = (text: string): readonly string[] => [
  ...[...text.matchAll(/eyJ[\w-]{8,}/gu)]
    .map(([segment]) => segment)
    .filter(
      (segment) =>
        (Buffer.from(segment, 'base64url').toString('utf8').match(jwtFieldNames) ?? []).length >= 2,
    ),
  ...(es256SignatureSegment.exec(text) ?? []),
];

interface CollectedOutput {
  readonly source: string;
  readonly text: string;
}

interface ScannedSecrets {
  readonly key: GeneratedCoinbaseKey;
  readonly configuration: CoinbaseExchangeDaemon['configuration'];
  readonly configurationPath: string;
}

const configurationValuesOf = (secrets: ScannedSecrets): readonly string[] => [
  secrets.configurationPath,
  fixtureConfigurationVariable,
  ...secrets.configuration.keys.flatMap((entry) => [
    entry.keyName,
    ...pemBodyLines(entry.publicKeyPem),
  ]),
  ...(secrets.configuration.faults ?? []).map((fault) => fault.kind),
  ...fixtureOnlyFieldNames,
];

const disclosuresIn = (outputs: readonly CollectedOutput[], secrets: ScannedSecrets) => {
  const forbiddenValues = [...keyMaterial(secrets.key), ...configurationValuesOf(secrets)];
  return outputs.flatMap((output) => [
    ...forbiddenValues
      .filter((value) => output.text.includes(value))
      .map((match) => ({ source: output.source, match })),
    ...forbiddenPatterns.flatMap((pattern) =>
      (pattern.exec(output.text) ?? []).map((match) => ({ source: output.source, match })),
    ),
    ...jwtSegmentsIn(output.text).map((match) => ({ source: output.source, match })),
  ]);
};

const outputsOf = (daemon: CoinbaseExchangeDaemon, label: string): readonly CollectedOutput[] => {
  const diagnosticsPath = disclosureDiagnosticsPath(daemon.stateDirectory);
  return [
    ...daemon.responses.map((response, index) => ({
      source: `${label} ${response.principal} ${response.operationId} response ${String(index)}`,
      text: JSON.stringify(response.result),
    })),
    { source: `${label} daemon log`, text: daemon.stderr() },
    ...(existsSync(diagnosticsPath)
      ? [
          {
            source: `${label} disclosure diagnostics`,
            text: readFileSync(diagnosticsPath, 'utf8'),
          },
        ]
      : []),
  ];
};

const secretsOf = (daemon: CoinbaseExchangeDaemon): ScannedSecrets => ({
  key: daemon.key,
  configuration: daemon.configuration,
  configurationPath: path.join(daemon.layout.root, fixtureConfigurationFile),
});

const missingFrom = (outputs: readonly CollectedOutput[], values: readonly string[]) => {
  const collected = outputs.map(({ text }) => text).join('\n');
  return values.filter((value) => !collected.includes(value));
};

const recoveryCases: ReadonlyArray<
  readonly [string, (onStarted: OnDaemonStarted) => Promise<{ daemon: CoinbaseExchangeDaemon }>]
> = [
  ['lost create response', runLostCreateResponse],
  ['lost create request', runLostCreateRequest],
  ['held cancellation', runHeldCancellation],
  ['late fill after cancellation', runLateFillAfterCancel],
  ['parity withdrawn before execution start', runParityWithdrawnBeforeStart],
  ['parity off before a new plan', runParityOffNewPlan],
  ['disconnection with an open action', runDisconnectWithOpenAction],
  ['replayed proposal', runReplayedProposal],
];

describe('the disclosure scan', () => {
  it('finds a planted key name, private key line, public key line, fingerprint, provider handle, signed JWT, fixture configuration path, and configured fault name', () => {
    const key = generateCoinbaseKey();
    const configurationPath = path.join('/tmp', 'layout', fixtureConfigurationFile);
    const secrets: ScannedSecrets = {
      key,
      configurationPath,
      configuration: coinbaseFixtureConfiguration({
        keys: [key],
        portfolioUuid: '0d6c1f4e-8a2b-4c3d-9e5f-7a8b9c0d1e2f',
        permissions: { canView: true, canTrade: true, canTransfer: false },
        balances: [[{ currency: 'USDC', available: '1', hold: '0' }]],
        faults: [{ endpoint: 'create_order', occurrence: 1, kind: 'drop_request' }],
      }),
    };
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const planted = [
      key.keyName,
      pemBodyLines(key.privateKeyPem)[1] ?? '',
      pemBodyLines(key.publicKeyPem)[1] ?? '',
      spkiFingerprintOf(key.privateKeyPem),
      `pcr_${'a'.repeat(32)}`,
      `${encode({ alg: 'ES256', kid: 'k', typ: 'JWT' })}.${encode({ iss: 'cdp', sub: 's' })}.${'s'.repeat(86)}`,
      configurationPath,
      'drop_request',
    ];

    for (const text of planted) {
      expect(disclosuresIn([{ source: 'planted', text }], secrets).length).toBeGreaterThan(0);
    }
    expect(
      disclosuresIn([{ source: 'clean', text: 'act_0123 reconciliation_required' }], secrets),
    ).toEqual([]);
  });
});

describe.concurrent('Coinbase recovery case outputs disclose no key material, provider handle, JWT, or fixture configuration value', () => {
  const startedDaemons: CoinbaseExchangeDaemon[] = [];
  const onStarted = (daemon: CoinbaseExchangeDaemon) => {
    startedDaemons.push(daemon);
  };

  afterAll(async () => {
    await Promise.all(startedDaemons.splice(0).map((daemon) => stopCoinbaseExchangeDaemon(daemon)));
    removeTemporaryLayouts();
  }, caseTimeoutMilliseconds);

  it.each(recoveryCases)(
    'in the %s case, every response and rejection of its exchange, action, valuation, connection, control-change create and decide, and audit operations and of its action and cancellation polls, the disclosure diagnostics, and every daemon log line are free of forbidden values',
    async (label, run) => {
      const { daemon } = await run(onStarted);
      await readAuditRecords(daemon);
      const outputs = outputsOf(daemon, label);

      expect(missingFrom(outputs, [readinessLogMessage, daemon.connectionId])).toEqual([]);
      expect(disclosuresIn(outputs, secretsOf(daemon))).toEqual([]);
    },
    caseTimeoutMilliseconds,
  );
});
