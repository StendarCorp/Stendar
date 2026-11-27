import { afterEach, describe, expect, it } from 'vitest';
import {
  cleanupCompositionHarness,
  recordOf,
  textField,
  type CompositionLayout,
  type InProcessDaemon,
} from './composition-harness.js';
import {
  actionRow,
  brokerageOrders,
  buyInput,
  connectionWorkspace,
  enrollFixtureConnection,
  fixtureHost,
  humanInvoke,
  otherPortfolioUuid,
  plan,
  portfolioUuid,
  propose,
  seedPermittingControls,
  sellInput,
  startFixture,
  tickerPath,
  brokerage,
  waitFor,
  withDatabase,
} from './coinbase-exchange-fixture.js';
import { approveProposal, type Human } from './exchange-lifecycle-flow.js';
import { matching } from '../../../../tests/matchers.js';

afterEach(() => cleanupCompositionHarness());

const unenrolledBindingId = `con_${'b'.repeat(32)}`;
const bindingUnknown = {
  code: 'EXECUTION_BINDING_UNKNOWN',
  message:
    'no execution binding with this ID is available; connect Coinbase with stendar connections add coinbase',
};

const enrollObservedFixtureConnection = async (daemon: InProcessDaemon, human: Human) => {
  const connectionId = await enrollFixtureConnection(daemon, human);
  await waitFor(async () => {
    const result = await humanInvoke(
      daemon,
      human,
      'connections.read',
      { connectionId },
      'immediate',
    );
    return recordOf(recordOf(result.connection)?.observation)?.health === 'healthy';
  }, 'the fixture connection was never observed');
  return connectionId;
};

const copyConnection = (
  layout: CompositionLayout,
  input: {
    readonly from: string;
    readonly connectionId: string;
    readonly rail: 'live_rail' | 'verification_fixture';
    readonly workspaceId: string | null;
    readonly providerAccountRef: string;
  },
) =>
  withDatabase(layout, (database) => {
    const columns = database
      .prepare("SELECT name FROM pragma_table_info('stendar_connections_records')")
      .all()
      .map((row) => textField(recordOf(row), 'name'));
    const segment = input.rail === 'live_rail' ? 'live' : 'fixture';
    const replaced: Readonly<Record<string, string>> = {
      connection_id: input.connectionId,
      rail: input.rail,
      provider_account_ref: input.providerAccountRef,
      books_account_id: `coinbase:${segment}:${input.providerAccountRef}`,
      ...(input.workspaceId === null ? {} : { workspace_id: input.workspaceId }),
    };
    const selected = columns.map((column) => (column in replaced ? '?' : column));
    const parameters = columns.flatMap((column) => {
      const value = replaced[column];
      return value === undefined ? [] : [value];
    });
    database
      .prepare(
        `INSERT INTO stendar_connections_records (${columns.join(', ')}) SELECT ${selected.join(', ')} FROM stendar_connections_records WHERE connection_id = ?`,
      )
      .run(...parameters, input.from);
  });

describe('Coinbase connection bindings in the production composition', () => {
  it('reports exchange-execution active and blocks a plan on a binding ID no connection holds with EXECUTION_BINDING_UNKNOWN naming stendar connections add coinbase, sending no provider request', async () => {
    const { transport, daemon, human, secret } = await startFixture();

    const status = await humanInvoke(daemon, human, 'lifecycle.status', {}, 'immediate');
    expect(status.families).toEqual(
      matching.arrayContaining([
        { family: 'exchange-execution', status: 'active', restoringUnit: null },
      ]),
    );
    expect(await plan(daemon, secret, sellInput(unenrolledBindingId))).toEqual({
      kind: 'blocked',
      blocker: bindingUnknown,
    });
    expect(transport.requests).toEqual([]);
  }, 180_000);

  it('resolves a connection enrolled after startup on the next plan without a restart, and with default capability controls blocks its sell at WEAK_RECOVERY_NOT_ACCEPTED without sending an order', async () => {
    const { transport, daemon, human, secret } = await startFixture();
    const connectionId = await enrollFixtureConnection(daemon, human);

    const planned = await plan(daemon, secret, sellInput(connectionId));

    expect(planned).toMatchObject({
      kind: 'blocked',
      blocker: {
        code: 'WEAK_RECOVERY_NOT_ACCEPTED',
        control: { kind: 'capability_control', bindingId: connectionId, field: 'weakRecovery' },
      },
    });
    expect(transport.requests.filter((request) => request.method === 'POST')).toEqual([]);
  }, 180_000);

  it('reads the venue bid for a connection sell from the fixture market-data host with no authorization while signing the account context reads', async () => {
    const { transport, daemon, human, secret } = await startFixture();
    const connectionId = await enrollFixtureConnection(daemon, human);

    await plan(daemon, secret, sellInput(connectionId));

    const tickers = transport.requests.filter((request) => request.path === tickerPath);
    expect(tickers).toHaveLength(1);
    expect(tickers[0]?.destination).toMatchObject({
      rail: 'verification_fixture',
      host: fixtureHost,
    });
    expect(tickers[0]?.headers.authorization).toBeUndefined();
    const context = transport.requests.filter((request) =>
      [`${brokerage}/transaction_summary`, `${brokerage}/products/BTC-USD`].includes(request.path),
    );
    expect(context.map((request) => request.path).sort()).toEqual([
      `${brokerage}/products/BTC-USD`,
      `${brokerage}/transaction_summary`,
    ]);
    for (const request of context) {
      expect(request.headers.authorization?.startsWith('Bearer ')).toBe(true);
    }
  }, 180_000);

  it('resolves a blocked connection to no binding for planning and leaves its approved action BINDING_UNAVAILABLE at execution start with no order sent to the venue', async () => {
    const { layout, transport, daemon, human, secret } = await startFixture();
    const connectionId = await enrollFixtureConnection(daemon, human);
    seedPermittingControls(layout, connectionId, connectionWorkspace(layout, connectionId));
    const planned = await plan(daemon, secret, buyInput(connectionId));
    expect(planned?.kind).toBe('planned');
    const actionId = await propose(daemon, secret, planned ?? {});

    transport.rejectCredential();
    await humanInvoke(daemon, human, 'connections.observe', { connectionId }, 'durable');
    await waitFor(async () => {
      const read = await humanInvoke(
        daemon,
        human,
        'connections.read',
        { connectionId },
        'immediate',
      );
      return recordOf(read.connection)?.state === 'blocked';
    }, 'the connection was never blocked');

    expect(await plan(daemon, secret, buyInput(connectionId))).toEqual({
      kind: 'blocked',
      blocker: bindingUnknown,
    });
    await approveProposal(daemon, human, actionId);
    await waitFor(
      () => actionRow(layout, actionId).blocker !== null,
      'execution start never recorded a blocker',
    );
    expect(actionRow(layout, actionId).blocker).toMatchObject({
      code: 'BINDING_UNAVAILABLE',
      details: { bindingId: connectionId },
    });
    expect(brokerageOrders(transport)).toEqual([]);
  }, 180_000);

  it('resolves no binding for a live_rail connection in a verification lineage and sends it no provider request', async () => {
    const { layout, transport, daemon, human, secret } = await startFixture();
    const connectionId = await enrollObservedFixtureConnection(daemon, human);
    const liveCopy = `con_${'c'.repeat(32)}`;
    copyConnection(layout, {
      from: connectionId,
      connectionId: liveCopy,
      rail: 'live_rail',
      workspaceId: null,
      providerAccountRef: portfolioUuid,
    });
    const sent = transport.requests.length;

    expect(await plan(daemon, secret, sellInput(liveCopy))).toEqual({
      kind: 'blocked',
      blocker: bindingUnknown,
    });
    expect(transport.requests.length).toBe(sent);
  }, 180_000);

  it('resolves no binding for a connection that another workspace owns, with the same blocker as a connection that does not exist, and sends it no provider request', async () => {
    const { layout, transport, daemon, human, secret } = await startFixture();
    const connectionId = await enrollObservedFixtureConnection(daemon, human);
    const foreignCopy = `con_${'d'.repeat(32)}`;
    copyConnection(layout, {
      from: connectionId,
      connectionId: foreignCopy,
      rail: 'verification_fixture',
      workspaceId: 'other-workspace',
      providerAccountRef: otherPortfolioUuid,
    });
    const sent = transport.requests.length;

    expect(
      await plan(daemon, secret, {
        ...sellInput(foreignCopy),
        accountId: `coinbase:fixture:${otherPortfolioUuid}`,
      }),
    ).toEqual({ kind: 'blocked', blocker: bindingUnknown });
    expect(transport.requests.length).toBe(sent);
  }, 180_000);
});
