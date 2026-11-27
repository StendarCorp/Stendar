import { Data, Effect } from 'effect';
import type { AuditPersistence } from '@stendar/control/audit';
import { appendAuditRecord } from '@stendar/control/audit/assembly';
import { BOOKS_BALANCE_PERSISTENCE_DEFINITIONS } from '@stendar/control/books/assembly';
import type { ConnectorDefinition } from '@stendar/control/connectors';
import { CONNECTORS_PERSISTENCE_DEFINITIONS } from '@stendar/control/connectors/assembly';
import {
  financialNow,
  type FinancialCoordinationAccess,
} from '@stendar/control/coordination/financial-support';
import type {
  LifecycleCapabilityActivation,
  LifecycleCapabilityFamily,
  LineagePosture,
} from '@stendar/control/lifecycle';
import type { ProviderHttpTransport, TrustedClockResource } from '@stendar/control/resources';
import type { ConnectionsAuditAppend, ConnectionsTrustedTime } from '@stendar/connections';
import { CONNECTIONS_PERSISTENCE_DEFINITIONS } from '@stendar/connections/assembly';
import { COINBASE_CONNECTOR_DEFINITION } from '@stendar/provider-coinbase';
import type { ProviderHostRule } from '../adapters/provider-http-transport.js';

export const CONNECTION_LIFECYCLE_PERSISTENCE_DEFINITIONS = [
  ...CONNECTORS_PERSISTENCE_DEFINITIONS,
  ...CONNECTIONS_PERSISTENCE_DEFINITIONS,
  ...BOOKS_BALANCE_PERSISTENCE_DEFINITIONS,
];

export const BUILT_IN_CONNECTOR_DEFINITIONS: ReadonlyArray<ConnectorDefinition> = [
  COINBASE_CONNECTOR_DEFINITION,
];

export const CONNECTION_LIFECYCLE_OWNED_FIBERS = ['connections'] as const;

const CONNECTION_LIFECYCLE_RESTORED_FAMILIES: ReadonlySet<LifecycleCapabilityFamily> = new Set([
  'provider-credentials',
  'connector-sync',
]);

export const connectionLifecycleCapabilityActivation = (
  base: readonly LifecycleCapabilityActivation[],
): readonly LifecycleCapabilityActivation[] =>
  base.map(
    (activation): LifecycleCapabilityActivation =>
      CONNECTION_LIFECYCLE_RESTORED_FAMILIES.has(activation.family)
        ? { family: activation.family, status: 'active', restoringUnit: null }
        : activation,
  );

export const connectionLineageRails = (
  posture: LineagePosture,
): ReadonlyArray<'live_rail' | 'verification_fixture'> => {
  switch (posture) {
    case 'ordinary':
      return ['live_rail'];
    case 'verification_fixture':
      return ['verification_fixture'];
    default: {
      const unexpected: never = posture;
      throw new TypeError(`unexpected lineage posture: ${String(unexpected)}`);
    }
  }
};

export const providerHostRules = (
  definitions: ReadonlyArray<ConnectorDefinition>,
): ReadonlyArray<ProviderHostRule> =>
  definitions.flatMap((definition) =>
    definition.rails
      .filter((rail) => rail.rail === 'live_rail')
      .flatMap((rail) => {
        const bearerHeaders = rail.credentialSlots.flatMap((slot) =>
          slot.kind === 'opaque_bearer' ? [{ slot: slot.slot, name: slot.insertion.name }] : [],
        );
        return rail.hosts.map(
          (host): ProviderHostRule => ({
            connectorId: definition.connectorId,
            rail: rail.rail,
            host: host.host,
            pathPrefix: host.pathPrefix,
            role: host.role,
            credentials: host.credentials,
            ...(host.maximumResponseBytes === undefined
              ? {}
              : { maximumResponseBytes: host.maximumResponseBytes }),
            bearerHeaders,
          }),
        );
      }),
  );

export class VerificationTransportNotAllowed extends Data.TaggedError(
  'VerificationTransportNotAllowed',
)<{ readonly lineagePosture: LineagePosture }> {}

export const checkVerificationTransportPosture = (input: {
  readonly verificationTransports: ReadonlyMap<string, ProviderHttpTransport>;
  readonly lineagePosture: LineagePosture;
}): Effect.Effect<void, VerificationTransportNotAllowed> =>
  input.verificationTransports.size > 0 && input.lineagePosture !== 'verification_fixture'
    ? Effect.fail(new VerificationTransportNotAllowed({ lineagePosture: input.lineagePosture }))
    : Effect.void;

export const connectionsTrustedTime =
  (dependencies: {
    readonly clock: TrustedClockResource;
    readonly access: FinancialCoordinationAccess;
  }): ConnectionsTrustedTime =>
  (context) =>
    Effect.map(financialNow(context, dependencies), (now) =>
      now.kind === 'trusted' ? now : { kind: 'clock_uncertain', recordedAt: now.recordedAt },
    );

export const connectionsAuditAppend =
  (auditPersistence: AuditPersistence): ConnectionsAuditAppend =>
  (context, record) => {
    appendAuditRecord(context, { persistence: auditPersistence, record });
  };
