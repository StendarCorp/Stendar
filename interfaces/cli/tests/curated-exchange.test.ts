import { Writable } from 'node:stream';
import { actionProposeContract } from '@stendar/control/actions/operations';
import { Command } from 'commander';
import { describe, expect, it, vi } from 'vitest';
import {
  executeCuratedCommand,
  registerCuratedCommands,
  type CuratedConnection,
  type CuratedRuntime,
} from '../src/integration/curated.js';
import { exchangePlanContract } from '@stendar/feature-exchange/assembly';
import { registerExchangeCommands } from '../src/integration/curated-exchange.js';
import { failureEnvelope } from './failure-envelope.js';
import {
  failingAt,
  lostAction,
  outcomeUnknownAt,
  outcomeUnknownCases,
  timedOutAnswer,
  told,
} from './outcome-unknown.js';
import { withoutReplies } from './runtime-refusals.js';
import { unusedClient } from './checked-client.js';

const capture = () => {
  let value = '';
  return {
    stream: new Writable({
      write(chunk, _encoding, done) {
        value += String(chunk);
        done();
      },
    }),
    value: () => value,
  };
};

const connection = (invoke: CuratedConnection['invoke']): CuratedConnection => ({
  client: unusedClient,
  capabilities: async () => ({ kind: 'capabilities' }),
  invoke,
  beginFreshChallenge: async () => {
    throw new Error('exchange commands never use the fresh challenge path');
  },
  decisionSignature: () => {
    throw new Error('exchange commands never sign a decision');
  },
  lastRequestId: () => undefined,
  reply: withoutReplies,
  sessionProof: () => {
    throw new Error('exchange commands never prove the session');
  },
  session: {
    humanId: 'human-1',
    sessionId: 'session-1',
    runtimeInstanceId: 'runtime-1',
  },
});

const run = async (argv: readonly string[], client: CuratedConnection) => {
  const stdout = capture();
  const stderr = capture();
  const value: CuratedRuntime = {
    stdout: stdout.stream,
    stderr: stderr.stream,
    connect: () => client,
    writeDescriptor: () => undefined,
  };
  const program = new Command();
  program.exitOverride();
  const outcome: { exitCode?: number; secretFd?: number | undefined } = {};
  registerExchangeCommands(program, (command, prepare) => {
    command.action(async (...args: unknown[]) => {
      const prepared = prepare(...args);
      outcome.secretFd = prepared.secretFd;
      outcome.exitCode = await executeCuratedCommand(prepared.command, value);
    });
  });
  await program.parseAsync([...argv], { from: 'user' });
  return { stdout: stdout.value(), stderr: stderr.value(), ...outcome };
};

interface InvokeCall {
  readonly operationId: string;
  readonly input: unknown;
  readonly identity: unknown;
}

const world = (respond: (operationId: string, input: unknown) => unknown) => {
  const calls: InvokeCall[] = [];
  const invoke = vi.fn(async (operationId: string, input?: unknown, identity?: unknown) => {
    calls.push({ operationId, input, identity });
    return respond(operationId, input);
  });
  return { calls, client: connection(invoke) };
};

const parseWithoutConnecting = async (argv: readonly string[]) => {
  const connected = vi.fn();
  const output = capture();
  const errors = capture();
  let exitCode = 0;
  const program = new Command();
  program.exitOverride();
  registerCuratedCommands(program, {
    stdin: process.stdin,
    stdout: output.stream,
    stderr: errors.stream,
    env: {},
    platform: 'linux',
    stdinIsTTY: false,
    readFileDescriptor: () => Buffer.alloc(0),
    setExitCode: (code) => {
      exitCode = code;
    },
    exitCode: () => exitCode,
    sessionKey: {
      publicKey: new Uint8Array(32),
      sign: () => new Uint8Array(64),
      privateMaterialCleared: () => false,
    },
    ceremony: async () => {
      connected();
      throw new Error('must not connect');
    },
  });
  await program.parseAsync([...argv], { from: 'user' });
  return { exitCode, stdout: output.value(), stderr: errors.value(), connected };
};

const bindingId = `con_${'b'.repeat(32)}`;
const planId = `pln_${'1'.repeat(32)}`;
const planDigest = 'd'.repeat(64);
const actionId = `act_${'a'.repeat(32)}`;

const marketBuy = [
  'exchange',
  'plan',
  '--binding',
  bindingId,
  '--account',
  'coinbase:portfolio-1',
  '--side',
  'buy',
  '--base',
  'BTC',
  '--quote',
  'USD',
  '--order-type',
  'market',
  '--worst-price',
  '101',
  '--time-in-force',
  'immediate_or_cancel',
];

const readiness = [
  { control: { kind: 'requested_execution_posture' }, result: 'pass' },
  {
    control: { kind: 'capability_control', bindingId, field: 'liveExecutionEnabled' },
    result: 'pass',
  },
  {
    control: { kind: 'capability_control', bindingId, field: 'limits.perOrderNotional' },
    result: 'fail',
  },
  { control: { kind: 'provider_permission', permission: 'can_trade' }, result: 'pass' },
  { control: { kind: 'standing_authorization' }, result: 'informative' },
  { control: { kind: 'default_decision' }, result: 'informative' },
];

const preview = (overrides: Readonly<Record<string, unknown>> = {}) => ({
  revision: 'exchange-preview.v2',
  instrumentId: 'BTC-USD',
  side: 'buy',
  quantity: '0.99',
  orderType: 'market',
  priceBound: '101',
  priceBoundSetBy: 'caller',
  priceBoundQuote: null,
  priceBoundMargin: null,
  estimatedPrice: '100.5',
  feeBound: '0.59994',
  worstCaseNotional: '100.58994',
  completion: { kind: 'minimum', minimumQuantity: '0.01' },
  validUntil: '2026-11-15T06:00:00.000Z',
  executionPosture: 'live_rail',
  bindingId,
  quoteObservedAt: '2026-11-15T05:55:00.000Z',
  feeAsset: 'USDC',
  feeRate: '0.006',
  readiness: readiness.slice(0, 4),
  warnings: [{ code: 'stablecoin_parity_assumed', turnOffCommand: 'stendar valuation parity off' }],
  providerEstimates: {
    source: 'provider_preview',
    estimatedAveragePrice: '100.4',
    estimatedFee: '0.59',
  },
  display: { requestedQuoteNotional: '100' },
  ...overrides,
});

const planned = (overrides: Readonly<Record<string, unknown>> = {}) => ({
  kind: 'planned',
  planId,
  planDigest,
  preview: preview(overrides),
  validUntil: '2026-11-15T06:00:00.000Z',
  policyExpectation: {
    revision: 1,
    decision: 'approval_required',
    ruleName: null,
    control: 'default_decision',
  },
  readiness,
});

const plannedLines = [
  `Plan: ${planId}`,
  `Digest: ${planDigest}`,
  'Quantity: 0.99',
  'Price bound: 101',
  'Fee asset: USDC',
  'Fee rate: 0.006',
  'Fee bound: 0.59994',
  'Worst-case notional: 100.58994',
  'Valid until: 2026-11-15T06:00:00.000Z',
  'Posture: live_rail',
  'Readiness:',
  '  pass requested_execution_posture',
  `  pass capability_control ${bindingId} liveExecutionEnabled`,
  `  fail capability_control ${bindingId} limits.perOrderNotional`,
  '  pass provider_permission can_trade',
  '  informative standing_authorization',
  '  informative default_decision',
];

const parityLine =
  'USDC is valued at one US dollar for this plan. Turn this off with: stendar valuation parity off';

const declaredOutcomes = (contract: {
  readonly resultOutcomes:
    | { readonly kind: 'by-result-kind'; readonly outcomes: Readonly<Record<string, string>> }
    | { readonly kind: string };
}): Readonly<Record<string, string>> =>
  contract.resultOutcomes.kind === 'by-result-kind' && 'outcomes' in contract.resultOutcomes
    ? contract.resultOutcomes.outcomes
    : {};

describe('stendar exchange plan', () => {
  it('rejects a plan without --posture with exit 2 before connecting', async () => {
    const result = await parseWithoutConnecting([...marketBuy, '--quantity', '0.5']);

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject(
      failureEnvelope({ kind: 'command-failed', code: 'REJECTED' }),
    );
    expect(result.stderr).toBe(
      '--posture is required: live_rail, paper_mode, or verification_fixture.\n',
    );
    expect(result.connected).not.toHaveBeenCalled();
  });

  it('sends --quote-notional as quoteNotional with no quantity and exactly the flags given', async () => {
    const exchange = world(() => planned());

    const result = await run(
      [...marketBuy, '--quote-notional', '100', '--posture', 'live_rail', '--secret-fd', '7'],
      exchange.client,
    );

    expect(result.exitCode).toBe(0);
    expect(result.secretFd).toBe(7);
    expect(exchange.calls).toEqual([
      {
        operationId: 'exchange.plan',
        input: {
          bindingId,
          accountId: 'coinbase:portfolio-1',
          side: 'buy',
          baseAsset: 'BTC',
          quoteAsset: 'USD',
          quoteNotional: '100',
          orderType: 'market',
          worstPrice: '101',
          timeInForce: 'immediate_or_cancel',
          executionPosture: 'live_rail',
        },
        identity: undefined,
      },
    ]);
  });

  it('sends a market plan without --worst-price with no worstPrice, so Stendar sets it from the live price', async () => {
    const exchange = world(() => planned());

    const result = await run(
      [
        ...marketBuy.filter((entry) => entry !== '--worst-price' && entry !== '101'),
        '--quantity',
        '1',
        '--posture',
        'live_rail',
      ],
      exchange.client,
    );

    expect(result.exitCode).toBe(0);
    expect(exchange.calls[0]?.input).toEqual({
      bindingId,
      accountId: 'coinbase:portfolio-1',
      side: 'buy',
      baseAsset: 'BTC',
      quoteAsset: 'USD',
      quantity: '1',
      orderType: 'market',
      timeInForce: 'immediate_or_cancel',
      executionPosture: 'live_rail',
    });
  });

  it('sends a limit plan with --quantity, --limit-price, and --validity as quantity, limitPrice, and validityMilliseconds', async () => {
    const exchange = world(() => planned());

    await run(
      [
        'exchange',
        'plan',
        '--binding',
        bindingId,
        '--account',
        'coinbase:portfolio-1',
        '--side',
        'sell',
        '--base',
        'ETH',
        '--quote',
        'USDC',
        '--quantity',
        '2.5',
        '--order-type',
        'limit',
        '--limit-price',
        '3000',
        '--time-in-force',
        'good_til_cancelled',
        '--posture',
        'verification_fixture',
        '--validity',
        '15m',
      ],
      exchange.client,
    );

    expect(exchange.calls).toEqual([
      {
        operationId: 'exchange.plan',
        input: {
          bindingId,
          accountId: 'coinbase:portfolio-1',
          side: 'sell',
          baseAsset: 'ETH',
          quoteAsset: 'USDC',
          quantity: '2.5',
          orderType: 'limit',
          limitPrice: '3000',
          timeInForce: 'good_til_cancelled',
          executionPosture: 'verification_fixture',
          validityMilliseconds: 900_000,
        },
        identity: undefined,
      },
    ]);
  });

  it('sends a limit plan with --quote-notional as quoteNotional and limitPrice with no quantity', async () => {
    const exchange = world(() => planned());

    const result = await run(
      [...limitBuy, '--quote-notional', '250', '--posture', 'paper_mode'],
      exchange.client,
    );

    expect(result.exitCode).toBe(0);
    expect(exchange.calls).toEqual([
      {
        operationId: 'exchange.plan',
        input: {
          bindingId,
          accountId: 'coinbase:portfolio-1',
          side: 'buy',
          baseAsset: 'BTC',
          quoteAsset: 'USD',
          quoteNotional: '250',
          orderType: 'limit',
          limitPrice: '101',
          timeInForce: 'immediate_or_cancel',
          executionPosture: 'paper_mode',
        },
        identity: undefined,
      },
    ]);
  });

  it.each([
    [
      'both sizings',
      [...marketBuy, '--quantity', '1', '--quote-notional', '100', '--posture', 'live_rail'],
      'Choose exactly one of --quantity or --quote-notional.',
    ],
    [
      'no sizing',
      [...marketBuy, '--posture', 'live_rail'],
      'Choose exactly one of --quantity or --quote-notional.',
    ],
    [
      'a posture the CLI does not offer',
      [...marketBuy, '--quantity', '1', '--posture', 'local_simulation'],
      '--posture is required: live_rail, paper_mode, or verification_fixture.',
    ],
    [
      'a market order with --limit-price',
      [...marketBuy, '--quantity', '1', '--limit-price', '99', '--posture', 'live_rail'],
      'A market order takes no --limit-price. Give --worst-price, or leave it out and Stendar sets it from the live price.',
    ],
    [
      'a limit order without --limit-price',
      [
        ...marketBuy.map((entry) => (entry === 'market' ? 'limit' : entry)),
        '--quantity',
        '1',
        '--posture',
        'live_rail',
      ],
      'A limit order takes --limit-price and no --worst-price.',
    ],
    [
      'an unknown order type',
      [
        ...marketBuy.map((entry) => (entry === 'market' ? 'stop' : entry)),
        '--quantity',
        '1',
        '--posture',
        'live_rail',
      ],
      '--order-type must be market or limit.',
    ],
    [
      'an unknown side',
      [
        ...marketBuy.map((entry) => (entry === 'buy' ? 'short' : entry)),
        '--quantity',
        '1',
        '--posture',
        'live_rail',
      ],
      '--side must be buy or sell.',
    ],
    [
      'an unknown time in force',
      [
        ...marketBuy.map((entry) => (entry === 'immediate_or_cancel' ? 'fill_or_kill' : entry)),
        '--quantity',
        '1',
        '--posture',
        'live_rail',
      ],
      '--time-in-force must be good_til_cancelled or immediate_or_cancel.',
    ],
    [
      'no binding',
      [
        ...marketBuy.slice(0, 2),
        ...marketBuy.slice(4),
        '--quantity',
        '1',
        '--posture',
        'live_rail',
      ],
      '--binding, --account, --side, --base, --quote, --order-type, and --time-in-force are required.',
    ],
    [
      'a validity that is not a duration',
      [...marketBuy, '--quantity', '1', '--posture', 'live_rail', '--validity', '90s'],
      '--validity must be a duration such as 15m, 2h, or 1d.',
    ],
  ])('rejects %s with exit 2 before connecting', async (_case, argv, message) => {
    const result = await parseWithoutConnecting(argv);

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject(
      failureEnvelope({ kind: 'command-failed', code: 'REJECTED' }),
    );
    expect(result.stderr).toBe(`${message}\n`);
    expect(result.connected).not.toHaveBeenCalled();
  });

  it('prints the planned result as JSON, then the preview, every readiness line, the parity warning, and the provider preview last, and exits 0', async () => {
    const result = await run(
      [...marketBuy, '--quote-notional', '100', '--posture', 'live_rail'],
      world(() => planned()).client,
    );

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(planned());
    expect(result.stderr).toBe(
      [
        ...plannedLines,
        parityLine,
        'Provider preview: estimated average price 100.4',
        'Provider preview: estimated fee 0.59',
        '',
      ].join('\n'),
    );
  });

  it('follows the price bound with the quote and margin Stendar set the worst price from when the plan gave no worst price', async () => {
    const result = await run(
      [...marketBuy, '--quote-notional', '100', '--posture', 'live_rail'],
      world(() =>
        planned({
          priceBound: '101.5',
          priceBoundSetBy: 'stendar',
          priceBoundQuote: '100.5',
          priceBoundMargin: '0.01',
        }),
      ).client,
    );

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain(
      'Price bound: 101.5\nWorst price set by: Stendar, from the ask of 100.5 USD plus a 1% margin\nFee asset: USDC\n',
    );
  });

  it('prints no parity warning and no provider preview when the plan carries neither', async () => {
    const result = await run(
      [...marketBuy, '--quote-notional', '100', '--posture', 'live_rail'],
      world(() => planned({ warnings: [], providerEstimates: null, feeRate: null })).client,
    );

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe(
      [
        ...plannedLines.map((line) => (line === 'Fee rate: 0.006' ? 'Fee rate: none' : line)),
        '',
      ].join('\n'),
    );
  });

  it('prints only the provider estimates the provider returned', async () => {
    const result = await run(
      [...marketBuy, '--quote-notional', '100', '--posture', 'live_rail'],
      world(() =>
        planned({
          warnings: [],
          providerEstimates: {
            source: 'provider_preview',
            estimatedAveragePrice: null,
            estimatedFee: '0.59',
          },
        }),
      ).client,
    );

    expect(result.stderr).toBe(
      [...plannedLines, 'Provider preview: estimated fee 0.59', ''].join('\n'),
    );
  });

  it('prints a PAPER_UNAVAILABLE blocker code and message with no readiness section when readiness is empty, and exits 2', async () => {
    const blocked = {
      kind: 'blocked',
      blocker: {
        code: 'PAPER_UNAVAILABLE',
        message: 'this binding has no paper rail',
      },
      readiness: [],
    };

    const result = await run(
      [...marketBuy, '--quantity', '1', '--posture', 'paper_mode'],
      world(() => blocked).client,
    );

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(blocked));
    expect(result.stderr).toBe('Blocked: PAPER_UNAVAILABLE: this binding has no paper rail\n');
  });

  it('prints a blocker control reference and the readiness section when the blocked result carries them', async () => {
    const blocked = {
      kind: 'blocked',
      blocker: {
        code: 'VALUATION_UNAVAILABLE',
        message: 'no valuation basis for USDC',
        control: { kind: 'valuation_rule', asset: 'USDC' },
      },
      readiness: [
        { control: { kind: 'requested_execution_posture' }, result: 'pass' },
        {
          control: { kind: 'capability_control', bindingId, field: 'weakRecovery' },
          result: 'fail',
        },
      ],
    };

    const result = await run(
      [...marketBuy, '--quantity', '1', '--posture', 'live_rail'],
      world(() => blocked).client,
    );

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toBe(
      [
        'Blocked: VALUATION_UNAVAILABLE: no valuation basis for USDC',
        'Control: valuation_rule USDC',
        'Readiness:',
        '  pass requested_execution_posture',
        `  fail capability_control ${bindingId} weakRecovery`,
        '',
      ].join('\n'),
    );
  });

  it('exits 0 or 2 for each plan kind as exchange.plan declares it', async () => {
    const answers: Readonly<Record<string, unknown>> = {
      planned: planned(),
      blocked: {
        kind: 'blocked',
        blocker: { code: 'PAPER_UNAVAILABLE', message: 'this binding has no paper rail' },
        readiness: [],
      },
      clock_uncertain: {
        kind: 'clock_uncertain',
        clock: { state: 'stabilizing', retryAfterMilliseconds: 5000 },
      },
    };
    const outcomes = declaredOutcomes(exchangePlanContract);
    expect(Object.keys(outcomes).toSorted()).toEqual(Object.keys(answers).toSorted());
    for (const [kind, outcome] of Object.entries(outcomes)) {
      const result = await run(
        [...marketBuy, '--quantity', '1', '--posture', 'live_rail'],
        world(() => answers[kind]).client,
      );
      expect({ kind, exitCode: result.exitCode }).toEqual({
        kind,
        exitCode: outcome === 'succeeded' ? 0 : 2,
      });
    }
  });

  it('prints a clock-uncertain result and exits 2 without presenting a plan', async () => {
    const uncertain = {
      kind: 'clock_uncertain',
      clock: { state: 'stabilizing', retryAfterMilliseconds: 5000 },
    };

    const result = await run(
      [...marketBuy, '--quantity', '1', '--posture', 'live_rail'],
      world(() => uncertain).client,
    );

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(uncertain));
    expect(result.stderr).toBe('');
  });

  it.each([
    ['a planned result without a preview', { ...planned(), preview: undefined }],
    [
      'a readiness entry with an unknown result',
      { ...planned(), readiness: [{ control: { kind: 'policy_rule' }, result: 'maybe' }] },
    ],
    [
      'a readiness entry with an unknown control',
      { ...planned(), readiness: [{ control: { kind: 'oracle' }, result: 'pass' }] },
    ],
    ['a blocked result without a code', { kind: 'blocked', blocker: { message: 'blocked' } }],
    ['a result carrying a secret-named field', { ...planned(), apiSecret: 'x' }],
    [
      'a parity warning naming another turn-off command',
      planned({
        warnings: [{ code: 'stablecoin_parity_assumed', turnOffCommand: 'stendar valuation off' }],
      }),
    ],
    ['a preview of another revision', planned({ revision: 'exchange-preview.v1' })],
    [
      'a preview saying Stendar set the worst price without its quote and margin',
      planned({ priceBoundSetBy: 'stendar' }),
    ],
    [
      'a preview saying the caller set the worst price with a quote and margin',
      planned({ priceBoundQuote: '100.5', priceBoundMargin: '0.01' }),
    ],
  ])('reports %s as a malformed response with exit 3', async (_case, response) => {
    const result = await run(
      [...marketBuy, '--quantity', '1', '--posture', 'live_rail'],
      world(() => response).client,
    );

    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({ kind: 'command-failed', code: 'MALFORMED_RESPONSE' }),
    );
    expect(result.stderr).toBe('malformed runtime response\n');
  });
});

const replaced = (argv: readonly string[], flag: string, value: string): string[] => {
  const index = argv.indexOf(flag);
  return [...argv.slice(0, index + 1), value, ...argv.slice(index + 2)];
};

const limitBuy = replaced(marketBuy, '--order-type', 'limit').map((entry) =>
  entry === '--worst-price' ? '--limit-price' : entry,
);

const traceCorrelation = {
  revision: 'trace-correlation.v1',
  kind: 'trace-correlation',
  traceId: 'trace-1',
  requestId: 'request-1',
};

const disclosureFailure = {
  revision: 'disclosure-failure.v1',
  kind: 'disclosure-failure',
  code: 'DISCLOSURE_FAILED',
  diagnosticReference: 'diagnostic-1',
  trace: traceCorrelation,
};

const inputInvalidAt = (path: string, message: string) => ({
  revision: 'invocation-rejected.v1',
  kind: 'invocation-rejected',
  code: 'INPUT_INVALID',
  retryable: false,
  fieldIssues: [
    {
      revision: 'field-issue.v1',
      kind: 'field-issue',
      path: [path],
      code: 'INPUT_INVALID',
      message,
    },
  ],
  nextActions: [],
  trace: traceCorrelation,
});

const inputInvalid = {
  revision: 'invocation-rejected.v1',
  kind: 'invocation-rejected',
  code: 'INPUT_INVALID',
  retryable: false,
  fieldIssues: [
    {
      revision: 'field-issue.v1',
      kind: 'field-issue',
      path: ['accountId'],
      code: 'INPUT_INVALID',
      message: 'account is not known',
    },
  ],
  nextActions: [],
  trace: traceCorrelation,
};

describe('stendar exchange plan input checked against the plan contract', () => {
  it.each([
    ['quantity 0', [...marketBuy, '--quantity', '0'], '--quantity'],
    ['quantity -1', [...marketBuy, '--quantity', '-1'], '--quantity'],
    ['quantity banana', [...marketBuy, '--quantity', 'banana'], '--quantity'],
    ['quote-notional 0', [...marketBuy, '--quote-notional', '0'], '--quote-notional'],
    ['quote-notional banana', [...marketBuy, '--quote-notional', 'banana'], '--quote-notional'],
    [
      'worst-price 0',
      [...replaced(marketBuy, '--worst-price', '0'), '--quantity', '1'],
      '--worst-price',
    ],
    [
      'worst-price -1',
      [...replaced(marketBuy, '--worst-price', '-1'), '--quantity', '1'],
      '--worst-price',
    ],
    [
      'worst-price banana',
      [...replaced(marketBuy, '--worst-price', 'banana'), '--quantity', '1'],
      '--worst-price',
    ],
    [
      'limit-price 0',
      [...replaced(limitBuy, '--limit-price', '0'), '--quantity', '1'],
      '--limit-price',
    ],
    [
      'limit-price -1',
      [...replaced(limitBuy, '--limit-price', '-1'), '--quantity', '1'],
      '--limit-price',
    ],
    [
      'limit-price banana',
      [...replaced(limitBuy, '--limit-price', 'banana'), '--quantity', '1'],
      '--limit-price',
    ],
    [
      'a lowercase base asset',
      [...replaced(marketBuy, '--base', 'btc'), '--quantity', '1'],
      '--base',
    ],
  ])('refuses %s before connecting and names the flag', async (_case, argv, flag) => {
    const hint =
      flag === '--base' ? '' : ' Sizes and prices must be positive decimals such as 0.5.';
    const result = await parseWithoutConnecting([...argv, '--posture', 'verification_fixture']);

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject(
      failureEnvelope({ kind: 'command-failed', code: 'REJECTED' }),
    );
    expect(result.stderr).toBe(`Check ${flag}: not valid for an exchange plan.${hint}\n`);
    expect(result.connected).not.toHaveBeenCalled();
  });

  it('accepts a positive limit plan, so the check refuses only invalid values', async () => {
    const exchange = world(() => planned());

    const result = await run(
      [...limitBuy, '--quantity', '0.5', '--posture', 'verification_fixture'],
      exchange.client,
    );

    expect(exchange.calls).toHaveLength(1);
    expect(exchange.calls[0]?.input).toMatchObject({
      orderType: 'limit',
      limitPrice: '101',
      quantity: '0.5',
    });
    expect(result.exitCode).toBe(0);
  });
});

describe('stendar exchange plan runtime refusals', () => {
  it('echoes a daemon input rejection with its code and field issues and exits 2, not as a malformed response', async () => {
    const result = await run(
      [...marketBuy, '--quantity', '1', '--posture', 'live_rail'],
      world(() => inputInvalid).client,
    );

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(inputInvalid));
    expect(result.stderr).toBe('Rejected INPUT_INVALID.\n  accountId: account is not known\n');
  });

  it('echoes an unavailable exchange.plan operation and exits 2', async () => {
    const unavailable = { kind: 'operation-unavailable', operationId: 'exchange.plan' };

    const result = await run(
      [...marketBuy, '--quantity', '1', '--posture', 'live_rail'],
      world(() => unavailable).client,
    );

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(unavailable));
  });

  it('echoes a disclosure failure with the diagnostics command and exits 2', async () => {
    const result = await run(
      [...marketBuy, '--quantity', '1', '--posture', 'live_rail'],
      world(() => disclosureFailure).client,
    );

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(disclosureFailure));
    expect(result.stderr).toBe('Disclosure failed. Run: stendar diagnostics show diagnostic-1\n');
  });

  it.each([
    [
      'an unavailable result carrying a secret-named field',
      { kind: 'operation-unavailable', operationId: 'exchange.plan', apiSecret: 'x' },
    ],
    [
      'an unavailable result for another operation',
      { kind: 'operation-unavailable', operationId: 'action.propose' },
    ],
    [
      'a rejection that breaks the envelope',
      { kind: 'invocation-rejected', code: 'INPUT_INVALID' },
    ],
  ])('reports %s as a malformed response with exit 3', async (_case, response) => {
    const result = await run(
      [...marketBuy, '--quantity', '1', '--posture', 'live_rail'],
      world(() => response).client,
    );

    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({ kind: 'command-failed', code: 'MALFORMED_RESPONSE' }),
    );
  });
});

describe('stendar exchange propose', () => {
  const proposedAction = {
    id: actionId,
    version: 1,
    planId,
    planDigest,
    state: 'awaiting_approval',
    terminalCause: null,
    pendingReason: null,
    coverage: { kind: 'human_approval', standingAuthorizationId: null },
    approvalValidity: { kind: 'none' },
    financialResult: null,
    objectiveMet: null,
    blocker: null,
    attempts: [],
  };
  const accepted = {
    kind: 'accepted',
    record: {
      revision: 'durable-record-reference.v1',
      kind: 'durable-record-reference',
      recordType: 'action',
      recordId: actionId,
    },
    version: { revision: 'record-version.v1', kind: 'record-version', value: 1 },
    action: proposedAction,
    replayed: false,
  };

  const otherPlanId = `pln_${'2'.repeat(32)}`;
  const otherPlanDigest = 'e'.repeat(64);

  const daemonWithOneActionPerPlan = (options: {
    readonly loseFirstReply: false | 'socket' | 'answer';
  }) => {
    const actionsByPlan = new Map<string, string>();
    let replies = 0;
    const exchange = world((_operationId, input) => {
      const body = actionProposeContract.input.parse(input);
      const existing = actionsByPlan.get(body.planId);
      const id = existing ?? `act_${actionsByPlan.size.toString(16).padStart(32, '0')}`;
      actionsByPlan.set(body.planId, id);
      replies += 1;
      if (options.loseFirstReply === 'socket' && replies === 1) {
        throw new Error('socket closed before the reply arrived');
      }
      if (options.loseFirstReply === 'answer' && replies === 1) {
        throw outcomeUnknownAt(timedOutAnswer, 'action.propose', body, true);
      }
      return {
        ...accepted,
        record: { ...accepted.record, recordId: id },
        action: { ...proposedAction, id, planId: body.planId, planDigest: body.planDigest },
        replayed: existing !== undefined,
      };
    });
    return { ...exchange, actionsByPlan };
  };

  it('sends the plan ID and digest under a fresh idempotency key and caller request ID on every run, so a rerun after an upgrade never reuses a key the daemon recorded under an older contract', async () => {
    const exchange = world(() => accepted);

    const first = await run(
      ['exchange', 'propose', planId, '--digest', planDigest, '--secret-fd', '5'],
      exchange.client,
    );
    await run(['exchange', 'propose', planId, '--digest', planDigest], exchange.client);

    expect(first.exitCode).toBe(0);
    expect(first.secretFd).toBe(5);
    expect(exchange.calls).toHaveLength(2);
    const identities = exchange.calls.map((call) => {
      expect(call.operationId).toBe('action.propose');
      const identity = call.identity as { idempotencyKey: string; callerRequestId: string };
      expect(identity.callerRequestId).toMatch(/^cli-[0-9a-f]{32}$/u);
      expect(call.input).toEqual({ ...identity, planId, planDigest });
      expect(actionProposeContract.input.safeParse(call.input).success).toBe(true);
      return identity;
    });
    expect(identities[0]?.idempotencyKey).toMatch(/^exchange-propose-[0-9a-f]{32}$/u);
    expect(identities[0]?.idempotencyKey).not.toBe(identities[1]?.idempotencyKey);
    expect(identities[0]?.callerRequestId).not.toBe(identities[1]?.callerRequestId);
  });

  it('returns the first action as replayed when the human reruns propose after a lost reply', async () => {
    const daemon = daemonWithOneActionPerPlan({ loseFirstReply: 'socket' });

    const lost = await run(['exchange', 'propose', planId, '--digest', planDigest], daemon.client);
    const rerun = await run(['exchange', 'propose', planId, '--digest', planDigest], daemon.client);

    expect(lost.exitCode).toBe(3);
    expect(daemon.actionsByPlan.size).toBe(1);
    const firstAction = [...daemon.actionsByPlan.values()][0];
    expect(rerun.exitCode).toBe(0);
    expect(JSON.parse(rerun.stdout)).toMatchObject({
      kind: 'accepted',
      action: { id: firstAction },
      replayed: true,
    });
    expect(rerun.stderr).toBe(`Action ${String(firstAction)}: awaiting_approval\n`);
  });

  it('warns after a lost proposal only against a new plan for the same trade, because proposing the same plan again returns the one action the lost proposal made', async () => {
    const daemon = daemonWithOneActionPerPlan({ loseFirstReply: 'answer' });

    const lost = await run(['exchange', 'propose', planId, '--digest', planDigest], daemon.client);
    const rerun = await run(['exchange', 'propose', planId, '--digest', planDigest], daemon.client);

    expect(lost.exitCode).toBe(6);
    expect(lost.stderr).toContain(
      'Do not store a new plan for the same trade while this proposal may still complete: proposing that plan would be a second order.',
    );
    expect(lost.stderr).not.toMatch(/propose the plan again|second proposal/u);
    const firstAction = [...daemon.actionsByPlan.values()][0];
    expect(daemon.actionsByPlan.size).toBe(1);
    expect(JSON.parse(rerun.stdout)).toMatchObject({ action: { id: firstAction }, replayed: true });
  });

  it('proposes a new action for a new plan', async () => {
    const daemon = daemonWithOneActionPerPlan({ loseFirstReply: false });

    const first = await run(['exchange', 'propose', planId, '--digest', planDigest], daemon.client);
    const second = await run(
      ['exchange', 'propose', otherPlanId, '--digest', otherPlanDigest],
      daemon.client,
    );

    expect(daemon.actionsByPlan.size).toBe(2);
    const firstOutput = JSON.parse(first.stdout) as { action: { id: string }; replayed: boolean };
    const secondOutput = JSON.parse(second.stdout) as { action: { id: string }; replayed: boolean };
    expect(secondOutput.action.id).not.toBe(firstOutput.action.id);
    expect([firstOutput.replayed, secondOutput.replayed]).toEqual([false, false]);
  });

  it('sends --explanation as the explanation', async () => {
    const exchange = world(() => accepted);

    await run(
      ['exchange', 'propose', planId, '--digest', planDigest, '--explanation', 'rebalance'],
      exchange.client,
    );

    expect(exchange.calls[0]?.input).toMatchObject({
      planId,
      planDigest,
      explanation: 'rebalance',
    });
  });

  it('prints the accepted result as JSON and the action with its state, and exits 0', async () => {
    const result = await run(
      ['exchange', 'propose', planId, '--digest', planDigest],
      world(() => accepted).client,
    );

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(accepted);
    expect(result.stderr).toBe(`Action ${actionId}: awaiting_approval\n`);
  });

  it('exits 0 or 2 for each proposal kind as action.propose declares it', async () => {
    const answers: Readonly<Record<string, unknown>> = {
      accepted,
      rejected: { kind: 'rejected', reason: 'plan-expired' },
    };
    const outcomes = declaredOutcomes(actionProposeContract);
    expect(Object.keys(outcomes).toSorted()).toEqual(Object.keys(answers).toSorted());
    for (const [kind, outcome] of Object.entries(outcomes)) {
      const result = await run(
        ['exchange', 'propose', planId, '--digest', planDigest],
        world(() => answers[kind]).client,
      );
      expect({ kind, exitCode: result.exitCode }).toEqual({
        kind,
        exitCode: outcome === 'succeeded' ? 0 : 2,
      });
    }
  });

  it('prints a rejected proposal and exits 2', async () => {
    const rejected = { kind: 'rejected', reason: 'plan-expired' };

    const result = await run(
      ['exchange', 'propose', planId, '--digest', planDigest],
      world(() => rejected).client,
    );

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(rejected));
    expect(result.stderr).toBe('');
  });

  it.each([
    ['an accepted result without an action state', { ...accepted, action: { id: actionId } }],
    [
      'an accepted result with an action state the contract does not know',
      { ...accepted, action: { ...proposedAction, state: 'not-a-real-state' } },
    ],
    ['an empty object', {}],
    ['a kind the contract does not know', { kind: 'not-a-proposal-result' }],
    ['a rejection with a reason the contract does not know', { kind: 'rejected', reason: 'nope' }],
    [
      'an accepted result whose blocker details carry a secret-named field',
      {
        ...accepted,
        action: {
          ...proposedAction,
          blocker: { code: 'HELD', message: 'held', details: { apiSecret: 'x' } },
        },
      },
    ],
  ])('reports %s as a malformed response with exit 3', async (_case, response) => {
    const result = await run(
      ['exchange', 'propose', planId, '--digest', planDigest],
      world(() => response).client,
    );

    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({ kind: 'command-failed', code: 'MALFORMED_RESPONSE' }),
    );
    expect(result.stderr).toBe('malformed runtime response\n');
  });

  it('echoes a daemon input rejection of the proposal with its code and field issues and exits 2', async () => {
    const rejection = inputInvalidAt('planDigest', 'digest does not match the plan');

    const result = await run(
      ['exchange', 'propose', planId, '--digest', planDigest],
      world(() => rejection).client,
    );

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(rejection));
    expect(result.stderr).toBe(
      'Rejected INPUT_INVALID.\n  planDigest: digest does not match the plan\n',
    );
  });

  it.each([
    [
      'an unavailable action.propose operation',
      { kind: 'operation-unavailable', operationId: 'action.propose' },
    ],
    [
      'a clock-uncertain rejection',
      {
        kind: 'rejected',
        reason: 'clock-uncertain',
        clock: { state: 'stabilizing', retryAfterMilliseconds: 1000 },
      },
    ],
    ['a disclosure failure', disclosureFailure],
  ])('echoes %s for the proposal and exits 2', async (_case, response) => {
    const result = await run(
      ['exchange', 'propose', planId, '--digest', planDigest],
      world(() => response).client,
    );

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(response));
  });

  it('reports an unavailable result for another operation as a malformed proposal response with exit 3', async () => {
    const result = await run(
      ['exchange', 'propose', planId, '--digest', planDigest],
      world(() => ({ kind: 'operation-unavailable', operationId: 'exchange.plan' })).client,
    );

    expect(result.exitCode).toBe(3);
  });

  it('rejects propose with an empty plan ID with exit 2 before connecting', async () => {
    const result = await parseWithoutConnecting([
      'exchange',
      'propose',
      '',
      '--digest',
      planDigest,
    ]);

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toBe('A plan ID is required.\n');
    expect(result.connected).not.toHaveBeenCalled();
  });

  const planNotValid =
    'not valid for an exchange proposal. Use the plan ID and digest that stendar exchange plan printed.';

  it.each([
    [
      'a plan ID that is not a plan identity',
      [`${planId},`, '--digest', planDigest],
      `Check the plan ID: ${planNotValid}`,
    ],
    [
      'a plan ID with a space',
      ['pln_ 1', '--digest', planDigest],
      `Check the plan ID: ${planNotValid}`,
    ],
    [
      'a digest that is not 64 lowercase hex',
      [planId, '--digest', 'D'.repeat(64)],
      `Check --digest: ${planNotValid}`,
    ],
    [
      'an over-long explanation',
      [planId, '--digest', planDigest, '--explanation', 'x'.repeat(2001)],
      'Check --explanation: not valid for an exchange proposal.',
    ],
  ])('rejects propose with %s with exit 2 before connecting', async (_case, args, message) => {
    const result = await parseWithoutConnecting(['exchange', 'propose', ...args]);

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toBe(`${message}\n`);
    expect(result.connected).not.toHaveBeenCalled();
  });

  it('rejects propose without --digest with exit 2 before connecting', async () => {
    const result = await parseWithoutConnecting(['exchange', 'propose', planId]);

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toBe('--digest is required.\n');
    expect(result.connected).not.toHaveBeenCalled();
  });
});

const stateChangingExchangeCommands = [
  {
    command: 'exchange plan',
    argv: [...marketBuy, '--quote-notional', '100', '--posture', 'live_rail'],
    write: 'exchange.plan',
    next: told(
      'The daemon may have stored a plan. A stored plan stays inert and moves no money, and no command lists stored plans. Running stendar exchange plan again stores another plan, so propose only a plan ID and digest that a command printed, with: stendar exchange propose <plan-id> --digest <plan-digest>.',
    ),
    answers: {},
  },
  {
    command: 'exchange propose',
    argv: ['exchange', 'propose', planId, '--digest', planDigest],
    write: 'action.propose',
    next: lostAction,
    answers: {},
  },
];

outcomeUnknownCases(
  stateChangingExchangeCommands,
  async (row, failWrite) => {
    const daemon = failingAt(row.write, row.answers, failWrite);
    const result = await run(row.argv, connection(daemon.invoke));
    return { ...result, writeKeys: daemon.writeKeys };
  },
  { through: 'the-older-calls', firstRow: 'one-test-like-the-rest' },
);
