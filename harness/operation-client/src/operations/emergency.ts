import { emergencyScopeKey, type EmergencyScope } from '@stendar/control/authority/emergency';
import {
  emergencyGrantRevokeContract,
  emergencyListContract,
  emergencyResumeContract,
  emergencySelfStopDisableContract,
  emergencySelfStopEnableContract,
  emergencyStopContract,
  keysItsScope,
} from '@stendar/control/authority/financial-operations';
import { clientOperation } from '../operation.js';

const aboutScope = {
  asked: {
    scope: (scope: EmergencyScope, { scopeKey }: { readonly scopeKey: string }) =>
      scopeKey === emergencyScopeKey(scope),
  },
  itself: 'states-no-fact-twice',
} as const;

interface SelfStopAnswer {
  readonly setting: {
    readonly principalKind: string;
    readonly principalId: string;
    readonly enabled: boolean;
  };
}

const aboutPrincipal = {
  asked: {
    principalKind: (principalKind: string, { setting }: SelfStopAnswer) =>
      setting.principalKind === principalKind,
    principalId: (principalId: string, { setting }: SelfStopAnswer) =>
      setting.principalId === principalId,
    expectedVersion: 'guards-the-change',
  },
  itself: 'states-no-fact-twice',
} as const;

const selfStopAnswers = (enabled: boolean) =>
  ({
    set: {
      ...aboutPrincipal,
      itself: ({ setting }: SelfStopAnswer) => setting.enabled === enabled,
    },
    version_conflict: aboutPrincipal,
    unknown: 'names-no-subject',
  }) as const;

export const emergencyOperations = {
  stop: clientOperation(
    emergencyStopContract,
    {
      stopped: aboutScope,
      needs_new_stop: aboutScope,
      nothing_recorded: aboutScope,
      forbidden: 'names-no-subject',
      unknown: 'names-no-subject',
      rejected: 'names-no-subject',
    },
    { alwaysSent: true },
  ),
  resume: clientOperation(emergencyResumeContract, {
    resumed: aboutScope,
    not_stopped: 'names-no-subject',
    forbidden: 'names-no-subject',
    unknown: 'names-no-subject',
    rejected: 'names-no-subject',
  }),
  list: clientOperation(emergencyListContract, {
    emergency: { asked: {}, itself: ({ restrictions }) => restrictions.every(keysItsScope) },
  }),
  enableSelfStop: clientOperation(emergencySelfStopEnableContract, selfStopAnswers(true)),
  disableSelfStop: clientOperation(emergencySelfStopDisableContract, selfStopAnswers(false)),
  revokeGrant: clientOperation(emergencyGrantRevokeContract, {
    revoked: {
      asked: {
        holderHumanId: 'not-repeated',
        capability: 'not-repeated',
        scope: 'not-repeated',
      },
      itself: 'states-no-fact-twice',
    },
    none_active: 'names-no-subject',
  }),
} as const;
