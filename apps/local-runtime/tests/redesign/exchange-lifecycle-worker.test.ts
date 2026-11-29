import Database from 'better-sqlite3';
import path from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  ActionScopedAccess,
  ExecutionUncertain,
  LookupResult,
  ProviderEvidence,
} from '@stendar/control/actions';
import { ObservationBatchSchema, type ObservationBatch } from '@stendar/control/books';
import { ACTION_WORKER_IDLE_POLL_MILLISECONDS } from '@stendar/control/coordination/action-worker';
import { RECONCILIATION_INTERVAL_MILLISECONDS } from '@stendar/control/coordination/reconciliation';
import { TRUSTED_TIME_STABILITY_WINDOW_MILLISECONDS } from '@stendar/control/lifecycle';
import { ExchangeQuoteSchema, exchangeEvidence } from '@stendar/feature-exchange';
import { PRODUCTION_SHUTDOWN_BOUND_MS } from '../../src/composition/daemon.js';
import type { ExchangeLifecycleInput } from '../../src/exchange-lifecycle/assembly.js';
import { testExecutionBinding } from './exchange-lifecycle-binding.js';
import {
  M3_AGENT_SCOPES,
  approveProposal,
  issueAgent,
  planAndPropose,
  venueBindingId,
} from './exchange-lifecycle-flow.js';
import {
  authenticateHuman,
  cleanupCompositionHarness,
  invokeOperation,
  invokeSecret,
  recordOf,
  startInProcessDaemon,
  temporaryLayout,
  type CompositionLayout,
  type DaemonEndpoints,
} from './composition-harness.js';

afterEach(() => cleanupCompositionHarness());

const posture = 'verification_fixture';

type Entry =
  | { readonly kind: 'call'; readonly method: string; readonly subject: string | null }
  | { readonly kind: 'log'; readonly message: string; readonly line: string };

type Submission = Effect.Effect<readonly ProviderEvidence[], ExecutionUncertain>;

interface VenueScript {
  readonly observe?: () => Effect.Effect<ObservationBatch | null>;
  readonly submit?: (access: ActionScopedAccess, record: (method: string) => void) => Submission;
  readonly lookup?: (correlationId: string) => LookupResult;
}

const venueProvenance = () => ({
  bindingId: venueBindingId,
  sourceSequence: 1,
  observedAt: new Date(Date.now() - 30_000).toISOString(),
});

const venueBatch = (): ObservationBatch =>
  ObservationBatchSchema.parse({
    accounts: [
      { accountId: 'venue-account-1', executionPosture: posture, provenance: venueProvenance() },
    ],
    instruments: [],
    cash: [
      {
        accountId: 'venue-account-1',
        asset: 'USD',
        amount: '1000',
        executionPosture: posture,
        provenance: venueProvenance(),
      },
    ],
    holdings: [],
  });

const evidenceItem = <Kind extends Parameters<typeof exchangeEvidence>[0]['kind']>(
  kind: Kind,
  sourceSequence: number,
  payload: Parameters<typeof exchangeEvidence<Kind>>[0]['payload'],
) =>
  exchangeEvidence({
    kind,
    payload,
    sourceSequence,
    observedAt: new Date().toISOString(),
    executionPosture: posture,
  });

const fullFill = (actionId: string): readonly ProviderEvidence[] => [
  evidenceItem('submission_accepted', 1, {
    orderRef: `order-${actionId}`,
    correlationId: actionId,
  }),
  evidenceItem('fill', 2, {
    orderRef: `order-${actionId}`,
    fillRef: `order-${actionId}-f1`,
    quantity: '10',
    price: '1.03',
    fee: '0.01',
    feeAsset: 'USD',
  }),
  evidenceItem('order_status', 3, {
    orderRef: `order-${actionId}`,
    status: 'filled',
    filledQuantity: '10',
    remainingQuantity: '0',
  }),
];

const workingOrder = (actionId: string): readonly ProviderEvidence[] => [
  evidenceItem('submission_accepted', 1, {
    orderRef: `order-${actionId}`,
    correlationId: actionId,
  }),
  evidenceItem('order_status', 2, {
    orderRef: `order-${actionId}`,
    status: 'working',
    filledQuantity: '0',
    remainingQuantity: '10',
  }),
];

const recordingVenue = (entries: Entry[], script: VenueScript = {}): ExchangeLifecycleInput => {
  const record = (method: string, subject: string | null = null) => {
    entries.push({ kind: 'call', method, subject });
  };
  return {
    lineagePosture: posture,
    executionBindings: [
      {
        effectType: 'exchange',
        bindingId: venueBindingId,
        executionPosture: posture,
        configurationDigest: null,
        acquire: () =>
          Effect.succeed({
            binding: {
              ...testExecutionBinding({ bindingId: venueBindingId, executionPosture: posture }),
              quote: (_access, request) =>
                Effect.sync(() => {
                  record('quote');
                  return {
                    kind: 'quote' as const,
                    quote: ExchangeQuoteSchema.parse({
                      instrumentId: request.instrumentId,
                      bid: '1.01',
                      ask: '1.03',
                      observedAt: new Date().toISOString(),
                      sourceSequence: 7,
                    }),
                  };
                }),
              observe: () =>
                Effect.suspend(() => {
                  record('observe');
                  return script.observe?.() ?? Effect.succeed(venueBatch());
                }),
              submit: (access) =>
                Effect.suspend(() => {
                  record('submit', access.actionId);
                  return (
                    script.submit?.(access, (method) => {
                      record(method, access.actionId);
                    }) ?? Effect.succeed(fullFill(access.actionId))
                  );
                }),
              lookup: (_access, correlationId) =>
                Effect.sync((): LookupResult => {
                  record('lookup', correlationId);
                  return script.lookup?.(correlationId) ?? { kind: 'unavailable' };
                }),
              cancel: (access) =>
                Effect.sync(() => {
                  record('cancel', access.actionId);
                  return [];
                }),
            },
            close: () =>
              Effect.sync(() => {
                record('close');
              }),
          }),
      },
    ],
  };
};

const logMessage = (line: string): string => {
  const message = recordOf(JSON.parse(line))?.msg;
  return typeof message === 'string' ? message : line;
};

const startVenueDaemon = (layout: CompositionLayout, entries: Entry[], script?: VenueScript) =>
  startInProcessDaemon({
    layout,
    ...recordingVenue(entries, script),
    onLog: (line) => {
      entries.push({ kind: 'log', message: logMessage(line), line });
    },
  });

const readRows = (layout: CompositionLayout, sql: string): readonly unknown[] => {
  const database = new Database(path.join(layout.stateDirectory, 'product.sqlite'), {
    readonly: true,
    fileMustExist: true,
  });
  try {
    return database.prepare(sql).all();
  } finally {
    database.close();
  }
};

const writeProductDatabase = (layout: CompositionLayout, sql: string) => {
  const database = new Database(path.join(layout.stateDirectory, 'product.sqlite'), {
    fileMustExist: true,
  });
  try {
    database.exec(sql);
  } finally {
    database.close();
  }
};

const injectStorageFault = (layout: CompositionLayout, table: string, statement: string) => {
  writeProductDatabase(
    layout,
    `CREATE TRIGGER injected_storage_fault BEFORE ${statement} ON ${table} BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
  );
};

const indexOfCall = (entries: readonly Entry[], method: string) =>
  entries.findIndex((entry) => entry.kind === 'call' && entry.method === method);

const isLogStartingWith =
  (prefix: string) =>
  (entry: Entry): entry is Extract<Entry, { readonly kind: 'log' }> =>
    entry.kind === 'log' && entry.message.startsWith(prefix);

const logLinesOf = (entries: readonly Entry[], prefix: string): readonly unknown[] =>
  entries.filter(isLogStartingWith(prefix)).map((entry): unknown => JSON.parse(entry.line));

const logLinesContaining = (entries: readonly Entry[], text: string): readonly string[] =>
  entries.flatMap((entry) =>
    entry.kind === 'log' && entry.line.includes(text) ? [entry.line] : [],
  );

const indexOfLog = (entries: readonly Entry[], prefix: string) =>
  entries.findIndex(isLogStartingWith(prefix));

const callsOf = (entries: readonly Entry[], method: string) =>
  entries.filter((entry) => entry.kind === 'call' && entry.method === method);

const eventually = async (condition: () => boolean, timeoutMs: number): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => {
      setTimeout(resolve, 25);
    });
  }
  return true;
};

const actionState = (layout: CompositionLayout, actionId: string): unknown =>
  recordOf(
    readRows(layout, `SELECT state FROM stendar_actions_records WHERE id = '${actionId}'`)[0],
  )?.state;

const restartClassifiedAudits = (layout: CompositionLayout) =>
  readRows(
    layout,
    "SELECT event_type FROM stendar_audit_records WHERE event_type = 'action.restart.classified'",
  );

const timedStop = async (daemon: { readonly stop: () => Promise<void> }) => {
  const started = performance.now();
  await daemon.stop();
  return performance.now() - started;
};

const neverCompletes: VenueScript = {
  submit: (_access, record) =>
    Effect.never.pipe(
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          record('submit-interrupted');
        }),
      ),
    ),
};

const approvedAction = async (daemon: DaemonEndpoints, label: string) => {
  const human = await authenticateHuman(daemon, 'global');
  const agent = await issueAgent(daemon, human, `agent-${label}`, M3_AGENT_SCOPES);
  const proposal = await planAndPropose(daemon, agent.credentialSecret, label);
  return { human, agent, proposal };
};

const startedPrefix = 'exchange lifecycle started ';

const startedLines = (entries: readonly Entry[]) =>
  entries.flatMap((entry) =>
    entry.kind === 'log' && entry.message.startsWith(startedPrefix)
      ? [recordOf(JSON.parse(entry.message.slice(startedPrefix.length)))]
      : [],
  );

const startedLine = (entries: readonly Entry[]) => {
  const [line, ...others] = startedLines(entries);
  if (line === undefined || others.length > 0) {
    throw new Error('expected exactly one exchange lifecycle started line');
  }
  return line;
};

describe('exchange lifecycle startup', () => {
  it('observes each binding before admission and books hold its observed account and cash', async () => {
    const entries: Entry[] = [];
    const layout = temporaryLayout();
    await startVenueDaemon(layout, entries);

    const observed = indexOfCall(entries, 'observe');
    expect(observed).toBeGreaterThanOrEqual(0);
    expect(observed).toBeLessThan(indexOfLog(entries, 'runtime ready'));
    expect(
      readRows(layout, 'SELECT account_id, provenance_binding_id FROM stendar_books_accounts'),
    ).toStrictEqual([{ account_id: 'venue-account-1', provenance_binding_id: venueBindingId }]);
    expect(
      readRows(layout, 'SELECT account_id, asset, amount FROM stendar_books_cash_observations'),
    ).toStrictEqual([{ account_id: 'venue-account-1', asset: 'USD', amount: '1000' }]);
  }, 120_000);

  it('reaches runtime ready when a binding observation is unavailable and reports it as unavailable', async () => {
    const entries: Entry[] = [];
    await startVenueDaemon(temporaryLayout(), entries, { observe: () => Effect.succeed(null) });

    expect(indexOfCall(entries, 'observe')).toBeLessThan(indexOfLog(entries, 'runtime ready'));
    expect(startedLine(entries)?.observations).toStrictEqual([
      { bindingId: venueBindingId, kind: 'unavailable' },
    ]);
  }, 120_000);

  it('submits an action approved by the human once through the binding within ten idle polls and records the outcome its evidence implies', async () => {
    const entries: Entry[] = [];
    const layout = temporaryLayout();
    const daemon = await startVenueDaemon(layout, entries);
    const { human, proposal } = await approvedAction(daemon, 'executes');
    await approveProposal(daemon, human, proposal.actionId);

    expect(
      await eventually(
        () => callsOf(entries, 'submit').length > 0,
        10 * ACTION_WORKER_IDLE_POLL_MILLISECONDS,
      ),
    ).toBe(true);
    expect(
      await eventually(() => actionState(layout, proposal.actionId) === 'succeeded', 10_000),
    ).toBe(true);
    expect(callsOf(entries, 'submit')).toStrictEqual([
      { kind: 'call', method: 'submit', subject: proposal.actionId },
    ]);
  }, 120_000);

  it('leaves an interrupted submission executing at shutdown and reconciles it read-only on the next start without a second submit', async () => {
    const entries: Entry[] = [];
    const layout = temporaryLayout();
    const daemon = await startVenueDaemon(layout, entries, neverCompletes);
    const { human, proposal } = await approvedAction(daemon, 'interrupted');
    await approveProposal(daemon, human, proposal.actionId);
    expect(await eventually(() => callsOf(entries, 'submit').length > 0, 10_000)).toBe(true);

    expect(await timedStop(daemon)).toBeLessThan(PRODUCTION_SHUTDOWN_BOUND_MS);
    expect(actionState(layout, proposal.actionId)).toBe('executing');

    await startVenueDaemon(layout, entries, neverCompletes);
    expect(await eventually(() => callsOf(entries, 'lookup').length > 0, 10_000)).toBe(true);
    expect(actionState(layout, proposal.actionId)).toBe('reconciliation_required');
    expect(restartClassifiedAudits(layout)).toHaveLength(1);
    expect(callsOf(entries, 'lookup')[0]).toStrictEqual({
      kind: 'call',
      method: 'lookup',
      subject: proposal.actionId,
    });
    expect(callsOf(entries, 'submit')).toHaveLength(1);
    expect(startedLines(entries)).toHaveLength(2);
    expect(startedLines(entries)[1]).toMatchObject({
      classification: { reconciliationRequired: 1, restartHold: false },
      observations: [{ bindingId: venueBindingId, kind: 'published' }],
      ownedFibers: ['action-worker', 'reconciliation-loop'],
    });
  }, 120_000);

  it('keeps a scheduled action created before the restart scheduled under the restart hold while reconciliation still looks up the reconciling action', async () => {
    const entries: Entry[] = [];
    const layout = temporaryLayout();
    const daemon = await startVenueDaemon(layout, entries, neverCompletes);
    const { human, agent, proposal: reconciling } = await approvedAction(daemon, 'reconciling');
    await approveProposal(daemon, human, reconciling.actionId);
    expect(await eventually(() => callsOf(entries, 'submit').length > 0, 10_000)).toBe(true);
    const held = await planAndPropose(daemon, agent.credentialSecret, 'held');
    await approveProposal(daemon, human, held.actionId);
    expect(actionState(layout, held.actionId)).toBe('scheduled');
    await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'action.restart-hold.set',
      { expectedVersion: 0 },
      'set-restart-hold',
    );
    await daemon.stop();

    const restarted = Date.now();
    await startVenueDaemon(layout, entries, neverCompletes);
    expect(await eventually(() => callsOf(entries, 'lookup').length > 0, 10_000)).toBe(true);
    const trustedAndPolled =
      restarted +
      TRUSTED_TIME_STABILITY_WINDOW_MILLISECONDS +
      10 * ACTION_WORKER_IDLE_POLL_MILLISECONDS;
    await new Promise((resolve) => {
      setTimeout(resolve, trustedAndPolled - Date.now());
    });
    expect(actionState(layout, held.actionId)).toBe('scheduled');
    expect(callsOf(entries, 'lookup')[0]).toMatchObject({ subject: reconciling.actionId });
    expect(callsOf(entries, 'submit')).toStrictEqual([
      { kind: 'call', method: 'submit', subject: reconciling.actionId },
    ]);
  }, 180_000);

  it('never looks up an action while its submit is in flight even though reconciliation runs every second', async () => {
    const entries: Entry[] = [];
    const layout = temporaryLayout();
    const daemon = await startVenueDaemon(layout, entries, {
      submit: (access, record) =>
        Effect.sleep(3_000).pipe(
          Effect.andThen(
            Effect.sync(() => {
              record('submit-returned');
              return fullFill(access.actionId);
            }),
          ),
        ),
    });
    const { human, proposal } = await approvedAction(daemon, 'slow-submit');
    await approveProposal(daemon, human, proposal.actionId);
    expect(
      await eventually(() => actionState(layout, proposal.actionId) === 'succeeded', 20_000),
    ).toBe(true);

    const submitted = indexOfCall(entries, 'submit');
    const returned = indexOfCall(entries, 'submit-returned');
    expect(submitted).toBeGreaterThanOrEqual(0);
    expect(returned).toBeGreaterThan(submitted);
    expect(
      entries
        .slice(submitted, returned)
        .filter((entry) => entry.kind === 'call' && entry.method === 'lookup'),
    ).toStrictEqual([]);
  }, 120_000);

  it('interrupts and joins the worker and reconciliation loop before closing the binding so close is the last entry and nothing follows it', async () => {
    const entries: Entry[] = [];
    const daemon = await startVenueDaemon(temporaryLayout(), entries, neverCompletes);
    const { human, proposal } = await approvedAction(daemon, 'shutdown');
    await approveProposal(daemon, human, proposal.actionId);
    expect(await eventually(() => callsOf(entries, 'submit').length > 0, 10_000)).toBe(true);

    await daemon.stop();
    const afterStop = entries.length;
    await new Promise((resolve) => {
      setTimeout(resolve, 2 * RECONCILIATION_INTERVAL_MILLISECONDS);
    });

    expect(entries.slice(-2)).toStrictEqual([
      { kind: 'call', method: 'submit-interrupted', subject: proposal.actionId },
      { kind: 'call', method: 'close', subject: null },
    ]);
    expect(entries).toHaveLength(afterStop);
  }, 120_000);

  it('fails startup before any listener opens and writes no books rows when startup observation hits a storage fault', async () => {
    const entries: Entry[] = [];
    const layout = temporaryLayout();
    const first = await startVenueDaemon(layout, entries, { observe: () => Effect.succeed(null) });
    await first.stop();
    injectStorageFault(layout, 'stendar_books_accounts', 'INSERT');
    entries.length = 0;

    await expect(startVenueDaemon(layout, entries)).rejects.toThrow('daemon ended before ready');

    expect(indexOfCall(entries, 'observe')).toBeGreaterThanOrEqual(0);
    expect(indexOfLog(entries, 'runtime ready')).toBe(-1);
    expect(readRows(layout, 'SELECT account_id FROM stendar_books_accounts')).toStrictEqual([]);
    expect(
      readRows(layout, 'SELECT account_id FROM stendar_books_cash_observations'),
    ).toStrictEqual([]);
  }, 120_000);

  it('fails startup before observation and before any listener opens and leaves the action executing when restart classification hits a storage fault', async () => {
    const entries: Entry[] = [];
    const layout = temporaryLayout();
    const daemon = await startVenueDaemon(layout, entries, neverCompletes);
    const { human, proposal } = await approvedAction(daemon, 'classification-fault');
    await approveProposal(daemon, human, proposal.actionId);
    expect(await eventually(() => callsOf(entries, 'submit').length > 0, 10_000)).toBe(true);
    await daemon.stop();
    injectStorageFault(layout, 'stendar_actions_records', 'UPDATE');
    entries.length = 0;

    await expect(startVenueDaemon(layout, entries, neverCompletes)).rejects.toThrow(
      'daemon ended before ready',
    );

    expect(callsOf(entries, 'observe')).toStrictEqual([]);
    expect(callsOf(entries, 'lookup')).toStrictEqual([]);
    expect(indexOfLog(entries, 'runtime ready')).toBe(-1);
    expect(actionState(layout, proposal.actionId)).toBe('executing');
    expect(restartClassifiedAudits(layout)).toStrictEqual([]);
  }, 120_000);
});

describe('exchange lifecycle diagnostics through the production logger', () => {
  it('logs a held action with its action ID and error classes only, and keeps it scheduled, when its execution-start claim cannot be written', async () => {
    const entries: Entry[] = [];
    const layout = temporaryLayout();
    const daemon = await startVenueDaemon(layout, entries);
    const { human, proposal } = await approvedAction(daemon, 'held-diagnostic');
    injectStorageFault(layout, 'stendar_actions_claims', 'INSERT');
    await approveProposal(daemon, human, proposal.actionId);

    const held = 'action advance failed; the action stays held';
    expect(await eventually(() => logLinesOf(entries, held).length > 0, 10_000)).toBe(true);

    expect(logLinesOf(entries, held)[0]).toMatchObject({
      level: 'warn',
      context: {
        actionId: proposal.actionId,
        error: 'StorageTransactionError',
        errorCause: 'SqliteError',
      },
    });
    expect(actionState(layout, proposal.actionId)).toBe('scheduled');
    expect(callsOf(entries, 'submit')).toStrictEqual([]);
    expect(logLinesContaining(entries, 'injected storage')).toStrictEqual([]);
  }, 120_000);

  it('logs an unreadable reconciliation target with its action ID and the error class only, and leaves the action unreconciled', async () => {
    const entries: Entry[] = [];
    const layout = temporaryLayout();
    const daemon = await startVenueDaemon(layout, entries, neverCompletes);
    const { human, proposal } = await approvedAction(daemon, 'unreadable-diagnostic');
    await approveProposal(daemon, human, proposal.actionId);
    expect(await eventually(() => callsOf(entries, 'submit').length > 0, 10_000)).toBe(true);
    writeProductDatabase(
      layout,
      `UPDATE stendar_actions_plans SET effect_facts_json = json_set(effect_facts_json, '$.injectedFact', 'injected-stored-value') WHERE id = (SELECT plan_id FROM stendar_actions_records WHERE id = '${proposal.actionId}')`,
    );

    const unreadable = 'reconciliation target unreadable; the action stays unreconciled';
    expect(
      await eventually(
        () => logLinesOf(entries, unreadable).length > 0,
        3 * RECONCILIATION_INTERVAL_MILLISECONDS + 10_000,
      ),
    ).toBe(true);

    expect(logLinesOf(entries, unreadable)[0]).toMatchObject({
      level: 'warn',
      context: { actionId: proposal.actionId, error: 'ActionsStoredFactError' },
    });
    expect(actionState(layout, proposal.actionId)).toBe('executing');
    expect(callsOf(entries, 'lookup')).toStrictEqual([]);
    expect(logLinesContaining(entries, 'injected')).toStrictEqual([]);
  }, 120_000);

  it('logs a held cancellation with its action ID, cancellation request ID and error classes only when the action evidence no longer parses', async () => {
    const entries: Entry[] = [];
    const layout = temporaryLayout();
    const daemon = await startVenueDaemon(layout, entries, {
      submit: (access) => Effect.succeed(workingOrder(access.actionId)),
    });
    const { human, agent, proposal } = await approvedAction(daemon, 'held-cancel-diagnostic');
    await approveProposal(daemon, human, proposal.actionId);
    expect(await eventually(() => callsOf(entries, 'lookup').length > 0, 10_000)).toBe(true);
    writeProductDatabase(
      layout,
      `UPDATE stendar_actions_outcome_evidence SET observed_at = 'not-a-timestamp' WHERE attempt_id IN (SELECT id FROM stendar_actions_attempts WHERE action_id = '${proposal.actionId}')`,
    );
    const cancelKey = 'cancel-held-diagnostic';
    expect(
      await invokeSecret(
        daemon,
        agent.credentialSecret,
        'action.cancel',
        { idempotencyKey: cancelKey, callerRequestId: cancelKey, actionId: proposal.actionId },
        { idempotencyKey: cancelKey, requestId: cancelKey },
      ),
    ).toMatchObject({ output: { kind: 'requested' } });

    const held = 'cancellation attempt failed; later requests in the pass still run';
    expect(await eventually(() => logLinesOf(entries, held).length > 0, 10_000)).toBe(true);

    const [request] = readRows(
      layout,
      `SELECT id FROM stendar_actions_cancellation_requests WHERE action_id = '${proposal.actionId}'`,
    );
    expect(logLinesOf(entries, held)[0]).toMatchObject({
      level: 'warn',
      context: {
        actionId: proposal.actionId,
        cancellationRequestId: recordOf(request)?.id,
        error: 'StorageTransactionError',
        errorCause: 'ActionsStoredFactError',
      },
    });
    expect(logLinesContaining(entries, 'not-a-timestamp')).toStrictEqual([]);
  }, 120_000);

  it('logs a held reconciliation target with its action ID and error classes only, and keeps it executing, when its found outcome cannot be recorded', async () => {
    const entries: Entry[] = [];
    const layout = temporaryLayout();
    let lookupFindsTheFill = false;
    const daemon = await startVenueDaemon(layout, entries, {
      submit: (access) => Effect.succeed(workingOrder(access.actionId)),
      lookup: (correlationId) =>
        lookupFindsTheFill
          ? { kind: 'found', evidence: fullFill(correlationId) }
          : { kind: 'unavailable' },
    });
    const { human, proposal } = await approvedAction(daemon, 'held-target-diagnostic');
    await approveProposal(daemon, human, proposal.actionId);
    expect(await eventually(() => callsOf(entries, 'lookup').length > 0, 10_000)).toBe(true);
    injectStorageFault(layout, 'stendar_actions_outcome_evidence', 'INSERT');
    lookupFindsTheFill = true;

    const held = 'reconciliation target failed; later targets in the pass still run';
    expect(
      await eventually(
        () => logLinesOf(entries, held).length > 0,
        3 * RECONCILIATION_INTERVAL_MILLISECONDS + 10_000,
      ),
    ).toBe(true);

    expect(logLinesOf(entries, held)[0]).toMatchObject({
      level: 'warn',
      context: {
        actionId: proposal.actionId,
        error: 'StorageTransactionError',
        errorCause: 'SqliteError',
      },
    });
    expect(actionState(layout, proposal.actionId)).toBe('executing');
    expect(logLinesContaining(entries, 'injected storage')).toStrictEqual([]);
  }, 120_000);
});
