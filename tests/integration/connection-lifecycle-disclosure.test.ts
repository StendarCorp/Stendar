import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { disclosureDiagnosticsPath } from '@stendar/control/lifecycle';
import {
  faultChangedPortfolioUuid,
  faultPortfolioUuid,
  faultSnapshotAmounts,
  faultSnapshots,
  freshDurableIdentity,
  fulfillInputOf,
  fulfillmentFaultRows,
  invokeAsAgent,
  invokeAsHuman,
  invokeRawAsAgent,
  invokeRawAsHuman,
  listHumanBalances,
  neverServedCurrency,
  observationFaultRows,
  recoverAsAgent,
  runFulfillmentFault,
  runLostResponses,
  runObservationFault,
  type FaultFixture,
  type FixtureDaemon,
  type FixtureResponse,
  type GeneratedCoinbaseKey,
} from './connection-lifecycle-harness.ts';
import {
  issueAgentCredential,
  outputOf,
  recordOf,
  removeTemporaryLayouts,
  stopDaemon,
  textField,
} from './exchange-lifecycle-harness.ts';

const testTimeoutMilliseconds = 300_000;
const auditPageLimit = 50;
const keyNameMaximumCharacters = 256;
const privateKeyPemMaximumCharacters = 8_192;
const readinessLogMessage = 'runtime ready';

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

const shownAmountsOf = (
  balances: readonly Readonly<Record<string, unknown>>[],
): readonly string[] =>
  balances
    .flatMap((balance) => [balance.available, balance.held])
    .filter((amount): amount is string => typeof amount === 'string' && amount !== '0');

const forbiddenValuesOf = (input: {
  readonly fixture: FaultFixture;
  readonly extraKeys: readonly GeneratedCoinbaseKey[];
}): readonly string[] => [
  ...[input.fixture.key, input.fixture.secondKey, ...input.extraKeys].flatMap(keyMaterial),
  faultChangedPortfolioUuid,
  input.fixture.configurationPath,
  neverServedCurrency,
  ...(input.fixture.configuration.faults ?? []).map((fault) => fault.kind),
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

type CollectedOutput = {
  readonly source: string;
  readonly text: string;
} & (
  | { readonly kind: 'response'; readonly response: FixtureResponse }
  | { readonly kind: 'log' | 'diagnostic' }
);

interface Disclosure {
  readonly source: string;
  readonly match: string;
}

interface OutputValue {
  readonly path: readonly (string | number)[];
  readonly value: unknown;
}

const outputValues = (value: unknown, path: OutputValue['path'] = []): readonly OutputValue[] => {
  if (Array.isArray(value)) {
    return value.length === 0
      ? [{ path, value }]
      : value.flatMap((item: unknown, index) => outputValues(item, [...path, index]));
  }
  const record = recordOf(value);
  return record === undefined || Object.keys(record).length === 0
    ? [{ path, value }]
    : Object.entries(record).flatMap(([key, item]) => outputValues(item, [...path, key]));
};

const fixtureCurrencies: readonly string[] = [
  ...new Set(faultSnapshots.flatMap((snapshot) => snapshot.map(({ currency }) => currency))),
];
const restrictedValues = [
  faultPortfolioUuid,
  'DEFAULT',
  ...fixtureCurrencies,
  ...faultSnapshotAmounts,
];
const restrictedFields = new Set([
  'providerAccountRef',
  'accountKind',
  'booksAccountId',
  'settlementAsset',
  'permissions',
  'canView',
  'canTrade',
  'canTransfer',
  'can_view',
  'can_trade',
  'can_transfer',
  'portfolio',
  'portfolioUuid',
  'changedPortfolioUuid',
  'pageSize',
  'faults',
  'keys',
  'balances',
  'accountId',
  'asset',
  'currency',
  'available',
  'held',
  'hold',
]);
const metadataAssignment = new RegExp(
  String.raw`(?:^|[^\w])(?:${[...restrictedFields].join('|')})(?:\\*["'])?\s*[:=]`,
  'u',
);

const allowedConnectionField = (input: {
  readonly principal: 'human' | 'agent';
  readonly path: OutputValue['path'];
  readonly value: unknown;
  readonly fixture: FaultFixture;
}): boolean => {
  const field = input.path.join('.');
  const accountFields: Readonly<Record<string, unknown>> =
    input.principal === 'human'
      ? {
          'accountBinding.providerAccountRef': faultPortfolioUuid,
          'accountBinding.accountKind': 'DEFAULT',
          'accountBinding.booksAccountId': `coinbase:fixture:${faultPortfolioUuid}`,
          settlementAsset: 'USD',
          'permissions.canView': input.fixture.configuration.permissions?.canView,
          'permissions.canTrade': input.fixture.configuration.permissions?.canTrade,
          'permissions.canTransfer': input.fixture.configuration.permissions?.canTransfer,
        }
      : {
          providerAccountRef: faultPortfolioUuid,
          accountKind: 'DEFAULT',
          accountId: `coinbase:fixture:${faultPortfolioUuid}`,
          settlementAsset: 'USD',
          canTrade: input.fixture.configuration.permissions?.canTrade,
        };
  if (Object.hasOwn(accountFields, field)) return input.value === accountFields[field];
  return (
    input.principal === 'human' &&
    field === 'permissions.observedAt' &&
    typeof input.value === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(input.value)
  );
};

const allowedMetadata = (
  response: FixtureResponse,
  item: OutputValue,
  fixture: FaultFixture,
): boolean => {
  if (
    response.method !== 'invoke' ||
    response.principal === 'other-agent' ||
    recordOf(response.result)?.kind !== 'normalized-result'
  )
    return false;
  const output = outputOf(response.result);
  const path = item.path;
  if (path[0] !== 'output') return false;
  const listedItem = path[1] === 'items' && typeof path[2] === 'number';
  if (
    response.principal === 'human' &&
    response.operationId === 'books.balances.list' &&
    output?.kind === 'listed' &&
    listedItem &&
    path.length === 4
  ) {
    if (path[3] === 'accountId') return item.value === `coinbase:fixture:${faultPortfolioUuid}`;
    if (path[3] === 'asset')
      return typeof item.value === 'string' && fixtureCurrencies.includes(item.value);
    return (
      (path[3] === 'available' || path[3] === 'held') &&
      typeof item.value === 'string' &&
      (item.value === '0' || faultSnapshotAmounts.includes(item.value))
    );
  }
  const single =
    path[1] === 'connection' &&
    ((response.operationId === 'connections.read' &&
      output?.kind === 'visible' &&
      output.view === response.principal) ||
      (response.principal === 'human' &&
        output?.kind === 'accepted' &&
        ['connections.enrollment-request.fulfill', 'connections.disconnect'].includes(
          response.operationId,
        )));
  const listed =
    response.operationId === 'connections.list' &&
    output?.kind === 'listed' &&
    output.view === response.principal &&
    listedItem;
  return (
    (single || listed) &&
    allowedConnectionField({
      principal: response.principal,
      path: path.slice(single ? 2 : 3),
      value: item.value,
      fixture,
    })
  );
};

const metadataDisclosuresIn = (
  output: CollectedOutput,
  fixture: FaultFixture,
): readonly Disclosure[] => {
  const values =
    output.kind === 'response'
      ? outputValues(output.response.result).filter(
          (item) => !allowedMetadata(output.response, item, fixture),
        )
      : [{ path: [], value: output.text }];
  return values.flatMap(({ path, value }) => {
    const text = [
      ...path.filter((field) => typeof field === 'string'),
      typeof value === 'string' ? value : (JSON.stringify(value) ?? ''),
    ].join(' ');
    return [
      ...restrictedValues
        .filter((term) => text.includes(term))
        .map((match) => ({ source: output.source, match: `${path.join('.')}: ${match}` })),
      ...(path.some((field) => typeof field === 'string' && restrictedFields.has(field))
        ? [{ source: output.source, match: `${path.join('.')}: unauthorized metadata field` }]
        : []),
      ...(metadataAssignment.test(text)
        ? [{ source: output.source, match: `${path.join('.')}: metadata assignment` }]
        : []),
    ];
  });
};

const disclosuresIn = (
  outputs: readonly CollectedOutput[],
  input: { readonly fixture: FaultFixture; readonly extraKeys: readonly GeneratedCoinbaseKey[] },
): readonly Disclosure[] => {
  const forbiddenValues = forbiddenValuesOf(input);
  return outputs.flatMap((output) => [
    ...forbiddenValues
      .filter((value) => output.text.includes(value))
      .map((match) => ({ source: output.source, match })),
    ...forbiddenPatterns.flatMap((pattern) =>
      (pattern.exec(output.text) ?? []).map((match) => ({ source: output.source, match })),
    ),
    ...jwtSegmentsIn(output.text).map((match) => ({ source: output.source, match })),
    ...metadataDisclosuresIn(output, input.fixture),
  ]);
};

const outputsOf = (daemon: FixtureDaemon, label: string): readonly CollectedOutput[] => {
  const diagnosticsPath = disclosureDiagnosticsPath(daemon.stateDirectory);
  return [
    ...daemon.responses.map((response, index) => ({
      kind: 'response' as const,
      response,
      source: `${label} ${response.principal} ${response.method} ${response.operationId} response ${index}`,
      text: JSON.stringify(response.result),
    })),
    { kind: 'log', source: `${label} daemon log`, text: daemon.stderr() },
    ...(existsSync(diagnosticsPath)
      ? [
          {
            kind: 'diagnostic' as const,
            source: `${label} disclosure diagnostics`,
            text: readFileSync(diagnosticsPath, 'utf8'),
          },
        ]
      : []),
  ];
};

const missingFrom = (
  outputs: readonly CollectedOutput[],
  values: readonly string[],
): readonly string[] => {
  const collected = outputs.map(({ text }) => text).join('\n');
  return values.filter((value) => !collected.includes(value));
};

const readWholeAudit = async (fixture: FaultFixture): Promise<void> => {
  let cursor: string | null = null;
  do {
    const page = await invokeAsHuman({
      daemon: fixture.daemon,
      human: fixture.human,
      operationId: 'audit.read',
      operationInput: { limit: auditPageLimit, ...(cursor === null ? {} : { cursor }) },
    });
    cursor = typeof page.nextCursor === 'string' ? page.nextCursor : null;
  } while (cursor !== null);
};

const finishWithShownBalances = async (fixture: FaultFixture) => {
  await readWholeAudit(fixture);
  const balances = await listHumanBalances(fixture.daemon, fixture.human);
  await stopDaemon(fixture.daemon);
  return balances;
};

describe('M4 fault and lost-response outputs disclose no key material or fixture configuration', () => {
  const startedDaemons: FixtureDaemon[] = [];
  const track = (daemon: FixtureDaemon) => {
    startedDaemons.push(daemon);
  };

  afterEach(async () => {
    await Promise.all(startedDaemons.splice(0).map((daemon) => stopDaemon(daemon)));
    removeTemporaryLayouts();
  }, testTimeoutMilliseconds);

  it.each(Object.entries(fulfillmentFaultRows))(
    'the %s fulfillment fault row discloses no key material and confines fixture metadata to authorized connection and human balance DTO fields',
    async (_name, row) => {
      const evidence = await runFulfillmentFault(row, track);
      await finishWithShownBalances(evidence.fixture);
      const outputs = outputsOf(evidence.fixture.daemon, 'fulfillment fault');

      expect(missingFrom(outputs, [readinessLogMessage, evidence.requestId])).toEqual([]);
      expect(
        disclosuresIn(outputs, {
          fixture: evidence.fixture,
          extraKeys: [evidence.submittedKey],
        }),
      ).toEqual([]);
    },
    testTimeoutMilliseconds,
  );

  it.each(Object.entries(observationFaultRows))(
    'the %s observation fault row discloses no key material and confines fixture metadata to authorized connection and human balance DTO fields',
    async (_name, row) => {
      const evidence = await runObservationFault(row, track);
      await finishWithShownBalances(evidence.fixture);
      const outputs = outputsOf(evidence.fixture.daemon, 'observation fault');

      expect(
        missingFrom(outputs, [readinessLogMessage, evidence.connectionId, faultPortfolioUuid]),
      ).toEqual([]);
      expect(disclosuresIn(outputs, { fixture: evidence.fixture, extraKeys: [] })).toEqual([]);
    },
    testTimeoutMilliseconds,
  );

  it(
    'lost-response replays, recoveries, hostile rejections and other principals disclose no key material or fixture metadata outside authorized connection and human balance DTO fields',
    async () => {
      const evidence = await runLostResponses(track);
      const { fixture } = evidence;
      const { daemon, human } = fixture;
      const fulfillWith = (operationInput: Readonly<Record<string, unknown>>) =>
        invokeRawAsHuman({
          daemon,
          human,
          operationId: 'connections.enrollment-request.fulfill',
          operationInput,
          durable: freshDurableIdentity('hostile-fulfill'),
        });

      const oversizedKeyName = await fulfillWith({
        ...evidence.fulfillInput,
        keyName: `${fixture.key.keyName}/${'x'.repeat(keyNameMaximumCharacters)}`,
      });
      const oversizedPrivateKey = await fulfillWith({
        ...evidence.fulfillInput,
        privateKeyPem: `${fixture.key.privateKeyPem}${'A'.repeat(privateKeyPemMaximumCharacters)}`,
      });
      const conflictingReplay = await invokeAsHuman({
        daemon,
        human,
        operationId: 'connections.enrollment-request.fulfill',
        operationInput: fulfillInputOf({
          requestId: evidence.requestId,
          claimId: textField(evidence.fulfillInput, 'claimId'),
          key: fixture.secondKey,
        }),
        durable: evidence.fulfillIdentity,
      });
      const connectionId = textField(recordOf(evidence.fulfillReplay.record), 'recordId');
      const humanRead = await invokeAsHuman({
        daemon,
        human,
        operationId: 'connections.read',
        operationInput: { connectionId },
      });
      const humanList = await invokeAsHuman({
        daemon,
        human,
        operationId: 'connections.list',
        operationInput: {},
      });
      const agentRead = await invokeAsAgent({
        daemon,
        secret: evidence.agentSecret,
        operationId: 'connections.read',
        operationInput: { connectionId },
      });
      const agentList = await invokeAsAgent({
        daemon,
        secret: evidence.agentSecret,
        operationId: 'connections.list',
        operationInput: {},
      });
      const agentBalances = await invokeRawAsAgent({
        daemon,
        secret: evidence.agentSecret,
        operationId: 'books.balances.list',
        operationInput: {},
      });
      const otherSecret = await issueAgentCredential({
        daemon,
        human,
        scopes: ['connections:request'],
      });
      const otherConnectionReads = await Promise.all([
        invokeRawAsAgent({
          daemon,
          secret: otherSecret,
          principal: 'other-agent',
          operationId: 'connections.read',
          operationInput: { connectionId },
        }),
        invokeRawAsAgent({
          daemon,
          secret: otherSecret,
          principal: 'other-agent',
          operationId: 'connections.list',
          operationInput: {},
        }),
      ]);
      const otherRequest = await invokeAsAgent({
        daemon,
        secret: otherSecret,
        principal: 'other-agent',
        operationId: 'connections.enrollment-request.read',
        operationInput: { requestId: evidence.requestId },
      });
      const otherRecovery = await recoverAsAgent({
        daemon,
        secret: otherSecret,
        principal: 'other-agent',
        operationId: 'connections.enrollment-request.create',
        idempotencyKey: evidence.createIdentity.idempotencyKey,
      });
      const otherBalances = await invokeRawAsAgent({
        daemon,
        secret: otherSecret,
        principal: 'other-agent',
        operationId: 'books.balances.list',
        operationInput: {},
      });
      const shownBalances = await finishWithShownBalances(fixture);
      const outputs = outputsOf(daemon, 'lost responses');

      expect(oversizedKeyName).toMatchObject({
        kind: 'invocation-rejected',
        code: 'INPUT_INVALID',
      });
      expect(oversizedPrivateKey).toMatchObject({
        kind: 'invocation-rejected',
        code: 'INPUT_INVALID',
      });
      expect(conflictingReplay).toEqual({ kind: 'rejected', reason: 'idempotency_conflict' });
      const humanMetadata = {
        accountBinding: {
          providerAccountRef: faultPortfolioUuid,
          accountKind: 'DEFAULT',
          booksAccountId: `coinbase:fixture:${faultPortfolioUuid}`,
        },
        settlementAsset: 'USD',
        permissions: { canView: true, canTrade: true, canTransfer: false },
      };
      expect(humanRead).toMatchObject({
        kind: 'visible',
        view: 'human',
        connection: humanMetadata,
      });
      expect(humanList).toMatchObject({
        kind: 'listed',
        view: 'human',
        items: [humanMetadata],
        nextCursor: null,
      });
      const agentConnection = {
        connectionId,
        connectorId: 'coinbase-advanced-trade',
        connectorRevision: 1,
        rail: 'verification_fixture',
        state: 'active',
        blockedReason: null,
        providerAccountRef: faultPortfolioUuid,
        accountId: `coinbase:fixture:${faultPortfolioUuid}`,
        accountKind: 'DEFAULT',
        settlementAsset: 'USD',
        canTrade: true,
        version: recordOf(humanRead.connection)?.version,
      };
      expect(agentRead).toStrictEqual({
        kind: 'visible',
        view: 'agent',
        connection: agentConnection,
      });
      expect(agentList).toStrictEqual({
        kind: 'listed',
        view: 'agent',
        items: [agentConnection],
        nextCursor: null,
      });
      for (const result of otherConnectionReads) {
        expect(result).toMatchObject({ kind: 'invocation-rejected', code: 'MISSING_SCOPE' });
      }
      for (const result of [agentBalances, otherBalances]) {
        expect(result).toEqual({ kind: 'operation-unavailable' });
      }
      expect(otherRequest).toEqual({ kind: 'unknown' });
      expect(otherRecovery).toEqual({ kind: 'record-unknown' });
      expect(shownAmountsOf(shownBalances)).not.toEqual([]);
      expect(
        missingFrom(outputs, [
          readinessLogMessage,
          evidence.requestId,
          textField(recordOf(evidence.fulfillReplay.record), 'recordId'),
          faultPortfolioUuid,
          ...shownAmountsOf(shownBalances),
        ]),
      ).toEqual([]);
      expect(disclosuresIn(outputs, { fixture, extraKeys: [] })).toEqual([]);
    },
    testTimeoutMilliseconds,
  );
});
