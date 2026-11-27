import { Effect } from 'effect';
import type {
  EffectExecutionPort,
  ExecutionPortBlocker,
  ExecutionPortCatalog,
  ExecutionPortResolution,
  ExecutionPortStage,
  StoredPlan,
} from '@stendar/control/actions';
import { EXCHANGE_EFFECT_TYPE, type ExchangeExecutionBinding } from '@stendar/feature-exchange';
import { exchangeExecutionPort } from '@stendar/feature-exchange/assembly';

type ConnectionRail = 'live_rail' | 'verification_fixture';

export interface ResolvableConnection {
  readonly connectionId: string;
  readonly connectorId: string;
  readonly connectorRevision: number;
  readonly rail: ConnectionRail;
  readonly state: 'active' | 'blocked' | 'disconnected';
  readonly version: number;
  readonly workspaceId: string;
}

interface ResolvedBinding {
  readonly binding: ExchangeExecutionBinding;
  readonly port: EffectExecutionPort;
}

type ConnectionEntry =
  | { readonly state: 'active'; readonly version: number; readonly resolved: ResolvedBinding }
  | {
      readonly state: Exclude<ResolvableConnection['state'], 'active'> | 'mismatched' | 'unbuilt';
      readonly version: number;
    };

const unavailable = (blocker: ExecutionPortBlocker): ExecutionPortResolution => ({
  kind: 'unavailable',
  blocker,
});

const resolvedBinding = (binding: ExchangeExecutionBinding): ResolvedBinding => ({
  binding,
  port: exchangeExecutionPort(binding),
});

const builtBinding = (
  connection: ResolvableConnection,
  bindingFor: (connection: ResolvableConnection) => ExchangeExecutionBinding,
): ExchangeExecutionBinding | null => {
  try {
    return bindingFor(connection);
  } catch {
    return null;
  }
};

const entryForActiveConnection = (
  connection: ResolvableConnection,
  bindingFor: (connection: ResolvableConnection) => ExchangeExecutionBinding,
): ConnectionEntry => {
  const binding = builtBinding(connection, bindingFor);
  if (binding === null) return { state: 'unbuilt', version: connection.version };
  return binding.bindingId === connection.connectionId &&
    binding.executionPosture === connection.rail
    ? { state: 'active', version: connection.version, resolved: resolvedBinding(binding) }
    : { state: 'mismatched', version: connection.version };
};

const connectionResolution = (
  entry: ConnectionEntry,
  plan: StoredPlan,
  stage: ExecutionPortStage,
): ExecutionPortResolution => {
  switch (entry.state) {
    case 'active':
      return stage === 'after_attempt' &&
        entry.resolved.binding.revision !== plan.effectFacts.bindingRevision
        ? unavailable('CONNECTOR_REVISION_UNAVAILABLE')
        : { kind: 'port', port: entry.resolved.port };
    case 'blocked':
    case 'mismatched':
    case 'unbuilt':
      return unavailable('BINDING_UNAVAILABLE');
    case 'disconnected':
      return unavailable(
        stage === 'after_attempt' ? 'BINDING_DISCONNECTED' : 'BINDING_UNAVAILABLE',
      );
    default: {
      const unexpected: never = entry;
      throw new TypeError(`unexpected connection entry ${JSON.stringify(unexpected)}`);
    }
  }
};

export const makeExecutionPortCatalog = (input: {
  readonly staticBindings: ReadonlyMap<string, ExchangeExecutionBinding>;
  readonly lineageRails: ReadonlyArray<ConnectionRail>;
  readonly listConnections: () => Effect.Effect<ReadonlyArray<ResolvableConnection>>;
  readonly bindingFor: (connection: ResolvableConnection) => ExchangeExecutionBinding;
}): ExecutionPortCatalog & {
  readonly exchangeBinding: (bindingId: string) => ExchangeExecutionBinding | null;
} => {
  const staticBindings = new Map(
    [...input.staticBindings].map(([bindingId, binding]) => [bindingId, resolvedBinding(binding)]),
  );
  let connections: ReadonlyMap<string, ConnectionEntry> = new Map();
  const nextEntry = (connection: ResolvableConnection): ConnectionEntry => {
    const current = connections.get(connection.connectionId);
    if (
      current !== undefined &&
      current.state !== 'unbuilt' &&
      current.version === connection.version
    ) {
      return current;
    }
    const { state, version } = connection;
    return state === 'active'
      ? entryForActiveConnection(connection, input.bindingFor)
      : { state, version };
  };
  return {
    refresh: () =>
      Effect.map(input.listConnections(), (listed) => {
        const next = new Map<string, ConnectionEntry>();
        for (const connection of listed) {
          if (!input.lineageRails.includes(connection.rail)) continue;
          next.set(connection.connectionId, nextEntry(connection));
        }
        connections = next;
      }),
    portFor: (plan, stage) => {
      const { bindingId } = plan.effectFacts;
      if (plan.effectType !== EXCHANGE_EFFECT_TYPE) {
        throw new TypeError(
          `no execution port serves effect type ${plan.effectType} on binding ${bindingId}`,
        );
      }
      const fixed = staticBindings.get(bindingId);
      if (fixed !== undefined) return { kind: 'port', port: fixed.port };
      const entry = connections.get(bindingId);
      return entry === undefined
        ? unavailable('BINDING_UNAVAILABLE')
        : connectionResolution(entry, plan, stage);
    },
    exchangeBinding: (bindingId) => {
      const fixed = staticBindings.get(bindingId);
      if (fixed !== undefined) return fixed.binding;
      const entry = connections.get(bindingId);
      return entry?.state === 'active' ? entry.resolved.binding : null;
    },
  };
};
