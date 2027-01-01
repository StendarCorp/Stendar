import { Effect } from 'effect';
import type { DoctorPartObservation, DoctorPartSource } from '@stendar/control/doctor';
import {
  doctorParts,
  keyPermissionCauses,
  transferOverrideCause,
} from '@stendar/control/doctor/parts';
import type { VerifiedPrincipalContext } from '@stendar/control/contracts/domain-envelopes';
import type { ConnectionReads, EnrollmentRequests } from '@stendar/connections/assembly';
import type { CurrentConnection, ObservationStatus } from '@stendar/connections';

const waitingRequestsOf = async (
  input: { readonly countWaitingConnectionRequests: EnrollmentRequests['countWaiting'] },
  principal: VerifiedPrincipalContext,
  nowMilliseconds: number | null,
): Promise<readonly DoctorPartObservation[]> => {
  if (principal.kind !== 'human-session') return [];
  const count = await Effect.runPromise(
    input.countWaitingConnectionRequests({ workspaceId: principal.workspaceId, nowMilliseconds }),
  );
  return count === 0 ? [] : [{ cause: 'connection_requests_waiting', state: 'waiting', count }];
};

const subjectOf = (
  connection: CurrentConnection,
): Pick<DoctorPartObservation, 'subjectId' | 'subjectLabel'> => ({
  subjectId: connection.connectionId,
  subjectLabel: `${connection.connectorId} ${connection.rail}`,
});

const transferOverridesOf = (
  connections: readonly CurrentConnection[],
  principal: VerifiedPrincipalContext,
): readonly DoctorPartObservation[] =>
  principal.kind === 'human-session'
    ? connections
        .filter((connection) => connection.transferOverride)
        .map((connection) => ({
          cause: transferOverrideCause,
          state: connection.state,
          ...subjectOf(connection),
        }))
    : [];

const transferPermissionOf = (
  canTransfer: CurrentConnection['canTransfer'],
): { readonly cause: string; readonly word: string } => {
  if (canTransfer === null) {
    return { cause: keyPermissionCauses.transferUnreported, word: 'transfer_unreported' };
  }
  return canTransfer
    ? { cause: keyPermissionCauses.withTransfer, word: 'transfer' }
    : { cause: keyPermissionCauses.withoutTransfer, word: 'no_transfer' };
};

const keyPermissionsObservation = (connection: CurrentConnection): DoctorPartObservation => {
  const transfer = transferPermissionOf(connection.canTransfer);
  return {
    cause: transfer.cause,
    state: [
      connection.canView ? 'view' : 'no_view',
      connection.canTrade ? 'trade' : 'no_trade',
      transfer.word,
    ].join('-'),
    ...subjectOf(connection),
  };
};

const keyPermissionsOf = (
  connections: readonly CurrentConnection[],
  principal: VerifiedPrincipalContext,
): readonly DoctorPartObservation[] => {
  if (principal.kind !== 'human-session') return [];
  const observations = connections.map(keyPermissionsObservation);
  const withoutTransfer = new Map<string, number>();
  for (const observation of observations) {
    if (observation.cause === keyPermissionCauses.withoutTransfer) {
      withoutTransfer.set(observation.state, (withoutTransfer.get(observation.state) ?? 0) + 1);
    }
  }
  return [
    ...[...withoutTransfer].map(([state, count]) => ({
      cause: keyPermissionCauses.withoutTransfer,
      state,
      count,
    })),
    ...observations.filter(
      (observation) => observation.cause !== keyPermissionCauses.withoutTransfer,
    ),
  ];
};

const latestAttemptFailedOn = (
  observation: ObservationStatus,
  reason: NonNullable<ObservationStatus['lastFailureReason']>,
): boolean =>
  observation.lastAttemptAt !== null &&
  observation.lastFailureAt === observation.lastAttemptAt &&
  observation.lastFailureReason === reason;

const failureCause = (reason: ObservationStatus['lastFailureReason']): string => {
  switch (reason) {
    case 'clock_uncertain':
      return 'observation_clock_uncertain';
    case null:
      return 'connection_unobserved';
    case 'account_binding_mismatch':
    case 'credential_rejected':
    case 'provider_unreachable':
    case 'snapshot_too_large':
    default:
      return reason;
  }
};

const causeOf = (connection: CurrentConnection): string => {
  if (connection.state === 'blocked') return connection.blockedReason ?? 'credential_rejected';
  const { observation } = connection;
  if (observation === null) return 'connection_unobserved';
  if (latestAttemptFailedOn(observation, 'clock_uncertain')) return 'observation_clock_uncertain';
  switch (observation.health) {
    case 'unobserved':
      return 'connection_unobserved';
    case 'failing':
      return failureCause(observation.lastFailureReason);
    case 'healthy':
      return connection.canTrade ? 'connection_healthy' : 'provider_permission_missing';
  }
};

const ageOf = (
  connection: CurrentConnection,
  nowMilliseconds: number | null,
): Pick<DoctorPartObservation, 'ageSeconds'> => {
  const lastSuccessAt = connection.observation?.lastSuccessAt ?? null;
  if (nowMilliseconds === null || lastSuccessAt === null) return {};
  return {
    ageSeconds: Math.max(0, Math.floor((nowMilliseconds - Date.parse(lastSuccessAt)) / 1_000)),
  };
};

const observationOf = (
  connection: CurrentConnection,
  nowMilliseconds: number | null,
): DoctorPartObservation => ({
  cause: causeOf(connection),
  state: connection.state,
  ...subjectOf(connection),
  ...ageOf(connection, nowMilliseconds),
});

export const makeDoctorConnectionParts = (input: {
  readonly readCurrentConnections: ConnectionReads['listCurrent'];
  readonly countWaitingConnectionRequests: EnrollmentRequests['countWaiting'];
}): DoctorPartSource => ({
  ...doctorParts.connections,
  read: async (principal, _time, nowMilliseconds) => {
    const connections = await Effect.runPromise(
      input.readCurrentConnections({ workspaceId: principal.workspaceId }),
    );
    return [
      ...connections.map((connection) => observationOf(connection, nowMilliseconds)),
      ...keyPermissionsOf(connections, principal),
      ...transferOverridesOf(connections, principal),
      ...(await waitingRequestsOf(input, principal, nowMilliseconds)),
    ];
  },
});
