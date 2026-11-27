import { Effect } from 'effect';
import type { AuditPersistence } from '@stendar/control/audit';
import { listOpenActionsForBinding } from '@stendar/control/actions/assembly';
import {
  narrowCapabilityControls,
  readCapabilityControls,
} from '@stendar/control/authority/capability-controls/assembly';
import { makeConnectionObservationPublication } from '@stendar/control/coordination/connection-observation';
import type { LineagePosture } from '@stendar/control/lifecycle';
import {
  ProviderTransportNotSent,
  providerRequestHost,
  type ProductDatabaseResource,
  type ProtectedSecretHandleCustody,
  type ProviderHttpTransport,
  type TrustedClockResource,
} from '@stendar/control/resources';
import { COINBASE_CONNECTOR_ID } from '@stendar/provider-coinbase';
import type { FinancialCoordinationDependencies } from '@stendar/control/coordination/financial-support';
import { makeSingleOwnerWrite } from '@stendar/control/coordination/owner-programs';
import { humanId } from '@stendar/control/identity';
import type {
  CONNECTION_RAILS,
  ConnectionEnrollmentVerifier,
  ConnectionObservationReader,
} from '@stendar/connections';
import {
  makeConnectionReads,
  makeDisconnection,
  makeEnrollmentClaims,
  makeEnrollmentRequests,
  makeConnectionsFiber,
  makeFulfillment,
  makeObservationRuns,
  makeSecretEffects,
  type ConnectionsPersistenceAccess,
  type DisconnectionObligations,
} from '@stendar/connections/assembly';
import {
  BUILT_IN_CONNECTOR_DEFINITIONS,
  connectionLineageRails,
  connectionsAuditAppend,
  connectionsTrustedTime,
} from './assembly.js';

const railNotAllowedTransport: ProviderHttpTransport = {
  send: (request) =>
    Effect.fail(
      new ProviderTransportNotSent({
        reason: 'rail_not_allowed',
        host: providerRequestHost(request.destination),
      }),
    ),
};

export const connectionTransportFor = (input: {
  readonly networkTransport: ProviderHttpTransport;
  readonly verificationTransports: ReadonlyMap<string, ProviderHttpTransport>;
}): ((rail: (typeof CONNECTION_RAILS)[number]) => ProviderHttpTransport) => {
  const verificationTransport =
    input.verificationTransports.get(COINBASE_CONNECTOR_ID) ?? railNotAllowedTransport;
  return (rail) => {
    switch (rail) {
      case 'live_rail':
        return input.networkTransport;
      case 'verification_fixture':
        return verificationTransport;
    }
  };
};

export const makeDisconnectionObligations = (
  input: FinancialCoordinationDependencies,
): DisconnectionObligations => {
  const { access } = input;
  const runSingleOwnerWrite = makeSingleOwnerWrite(input);
  return {
    listOpenActions: (context, bindingId) =>
      listOpenActionsForBinding(context, { access, bindingId }),
    disableControls: ({ bindingId, workspaceId, humanId: actor }) =>
      runSingleOwnerWrite({
        requireTrustedTime: false,
        write: (context, support) => {
          const [current] = readCapabilityControls(context, {
            access,
            bindingIds: [bindingId],
            workspaceId,
          });
          if (current?.kind !== 'controls') {
            throw new TypeError('disconnection narrows only connection bindings');
          }
          const { document, version } = current;
          if (!document.liveExecutionEnabled && !document.allowLiveTrading) return;
          narrowCapabilityControls(context, {
            access,
            bindingId,
            workspaceId,
            document: { ...document, liveExecutionEnabled: false, allowLiveTrading: false },
            expectedVersion: version,
            humanId: humanId(actor),
            recordedAt: support.recordedAt,
            appendAudit: support.appendAudit,
          });
        },
      }),
  };
};

export const makeConnectionLifecyclePrograms = (input: {
  readonly resource: ProductDatabaseResource;
  readonly access: ConnectionsPersistenceAccess &
    Parameters<typeof connectionsTrustedTime>[0]['access'] &
    Parameters<typeof makeConnectionObservationPublication>[0]['access'];
  readonly clock: TrustedClockResource;
  readonly auditPersistence: AuditPersistence;
  readonly custody: ProtectedSecretHandleCustody;
  readonly admissionEpoch: number;
  readonly lineagePosture: LineagePosture;
  readonly verifiers: ReadonlyArray<ConnectionEnrollmentVerifier>;
  readonly readers: ReadonlyArray<ConnectionObservationReader>;
  readonly obligations: DisconnectionObligations;
}) => {
  const { resource, access, clock, custody, admissionEpoch } = input;
  const ports = {
    resource,
    access,
    trustedTime: connectionsTrustedTime({ clock, access }),
    appendAudit: connectionsAuditAppend(input.auditPersistence),
  };
  const lineageRails = connectionLineageRails(input.lineagePosture);
  const connectorDefinitions = BUILT_IN_CONNECTOR_DEFINITIONS;
  const secretEffects = makeSecretEffects({ ...ports, custody });
  const requests = makeEnrollmentRequests({
    ...ports,
    lineageRails,
    definitions: connectorDefinitions,
  });
  const claims = makeEnrollmentClaims({ ...ports, admissionEpoch });
  const runs = makeObservationRuns({
    ...ports,
    custody,
    readers: input.readers,
    publish: makeConnectionObservationPublication({ resource, access, clock }),
  });
  return {
    secretEffects,
    requests,
    claims,
    fulfillment: makeFulfillment({
      ...ports,
      admissionEpoch,
      lineageRails,
      definitions: connectorDefinitions,
      custody,
      secretEffects,
      verifiers: input.verifiers,
    }),
    reads: makeConnectionReads({ resource, access }),
    runs,
    disconnection: makeDisconnection({
      ...ports,
      secretEffects,
      obligations: input.obligations,
    }),
    fiber: makeConnectionsFiber({
      resource,
      access,
      trustedTime: ports.trustedTime,
      runs,
      requests,
      claims,
      secretEffects,
    }),
  };
};

export type ConnectionLifecyclePrograms = ReturnType<typeof makeConnectionLifecyclePrograms>;
