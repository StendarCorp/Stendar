import { Effect } from 'effect';
import type {
  DoctorCauseRow,
  DoctorPartObservation,
  DoctorPartSource,
  DoctorStep,
} from '@stendar/control/doctor';
import { readTrustedTime } from '@stendar/control/lifecycle';
import type { VerifiedPrincipalContext } from '@stendar/control/contracts/domain-envelopes';
import type { TrustedClockResource } from '@stendar/control/resources';
import {
  CONNECTIONS_READ_SCOPE,
  type ConnectionReads,
  type EnrollmentRequests,
} from '@stendar/connections/assembly';
import type { CurrentConnection, ObservationStatus } from '@stendar/connections';

const transferOverrideCause = 'key_connected_with_transfer_override';

const connectionRow = (
  cause: string,
  needsAction: boolean,
  step: DoctorCauseRow['step'],
): DoctorCauseRow => ({
  partKind: 'connection',
  cause,
  needsAction,
  step,
  agent: { kind: 'scope', scope: CONNECTIONS_READ_SCOPE },
});

const stepNeedingLogin = (text: string): DoctorCauseRow['step'] => ({
  text,
  secret: true,
  reverses: false,
});

const refreshStep = (lead: string): DoctorCauseRow['step'] => ({
  text: `${lead}\`stendar connections refresh <connection ID>\`, then run \`stendar doctor\` again.`,
  secret: true,
  reverses: false,
  placeholders: { '<connection ID>': 'subjectId' },
});

const reconnectStep: DoctorCauseRow['step'] = {
  text: 'Run `stendar connections disconnect <connection ID>`, then `stendar connections add coinbase` with a new key.',
  secret: true,
  reverses: false,
  placeholders: { '<connection ID>': 'subjectId' },
};

const replaceTransferKeyText =
  'create a key with only view and trade permission, on a dedicated portfolio. Then run `stendar connections disconnect <connection ID>` and `stendar connections add coinbase` with the new key.';

const replaceTransferKeyStep = (lead: string): DoctorCauseRow['step'] => ({
  text: `${lead}${replaceTransferKeyText}`,
  secret: true,
  reverses: false,
  placeholders: { '<connection ID>': 'subjectId' },
});

const keyPermissionCauses = {
  withoutTransfer: 'key_without_transfer',
  withTransfer: 'key_with_transfer',
  transferUnreported: 'key_transfer_unreported',
} as const;

const keyPermissionsRow = (cause: string, step: DoctorCauseRow['step']): DoctorCauseRow => ({
  partKind: 'key_permissions',
  cause,
  needsAction: false,
  step,
  agent: { kind: 'none' },
});

const rows = [
  connectionRow('connection_healthy', false, null),
  connectionRow('connection_unobserved', false, refreshStep('Run ')),
  connectionRow(
    'provider_unreachable',
    true,
    refreshStep("Check this machine's network, then run "),
  ),
  connectionRow('snapshot_too_large', true, {
    text: 'Send this report to support.',
    secret: false,
    reverses: false,
  }),
  connectionRow('observation_clock_uncertain', false, {
    text: 'The clock part gives the step.',
    secret: false,
    reverses: false,
  }),
  connectionRow('credential_rejected', true, reconnectStep),
  connectionRow('account_binding_mismatch', true, reconnectStep),
  connectionRow(
    'provider_permission_missing',
    false,
    stepNeedingLogin(
      'Create a key with trade permission, then disconnect and run `stendar connections add coinbase` with it.',
    ),
  ),
  {
    partKind: 'transfer_override',
    cause: transferOverrideCause,
    needsAction: false,
    step: replaceTransferKeyStep('Replace the key: '),
    agent: { kind: 'none' },
  } satisfies DoctorCauseRow,
  keyPermissionsRow(keyPermissionCauses.withoutTransfer, null),
  keyPermissionsRow(keyPermissionCauses.withTransfer, replaceTransferKeyStep('Replace the key: ')),
  keyPermissionsRow(
    keyPermissionCauses.transferUnreported,
    replaceTransferKeyStep("Check the key's permissions at the venue. If it can transfer, "),
  ),
  {
    partKind: 'pending_requests',
    cause: 'connection_requests_waiting',
    needsAction: false,
    step: { text: 'Run `stendar connections requests`.', secret: false, reverses: false },
    agent: { kind: 'none' },
  } satisfies DoctorCauseRow,
];

const connectionsListStep: DoctorStep = {
  text: 'Run `stendar connections list` to see every connection.',
  secret: false,
  reverses: false,
};

const notShown = {
  connection: connectionsListStep,
  key_permissions: connectionsListStep,
  transfer_override: connectionsListStep,
  pending_requests: { text: 'Run `stendar connections requests`.', secret: false, reverses: false },
} as const satisfies DoctorPartSource['notShown'];

const waitingRequestsOf = async (
  input: { readonly countWaitingConnectionRequests: EnrollmentRequests['countWaiting'] },
  principal: VerifiedPrincipalContext,
): Promise<readonly DoctorPartObservation[]> => {
  if (principal.kind !== 'human-session') return [];
  const count = await Effect.runPromise(
    input.countWaitingConnectionRequests({ workspaceId: principal.workspaceId }),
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
  readonly clock: TrustedClockResource;
  readonly readCurrentConnections: ConnectionReads['listCurrent'];
  readonly countWaitingConnectionRequests: EnrollmentRequests['countWaiting'];
}): DoctorPartSource => ({
  rows,
  notShown,
  read: async (principal) => {
    const connections = await Effect.runPromise(
      input.readCurrentConnections({ workspaceId: principal.workspaceId }),
    );
    const time = await Effect.runPromise(readTrustedTime(input.clock));
    const nowMilliseconds =
      time.uncertainty === null ? time.checkpoint.wallClockMilliseconds : null;
    return [
      ...connections.map((connection) => observationOf(connection, nowMilliseconds)),
      ...keyPermissionsOf(connections, principal),
      ...transferOverridesOf(connections, principal),
      ...(await waitingRequestsOf(input, principal)),
    ];
  },
});
