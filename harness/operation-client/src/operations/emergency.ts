import { emergencyScopeKey, type EmergencyScope } from '@stendar/control/authority/emergency';
import {
  emergencyGrantRevokeContract,
  emergencyListContract,
  emergencyResumeContract,
  emergencySelfStopDisableContract,
  emergencySelfStopEnableContract,
  emergencyStopContract,
} from '@stendar/control/authority/financial-operations';
import { clientOperation } from '../operation.js';

interface AskedPrincipal {
  readonly principalKind: string;
  readonly principalId: string;
}

interface AskedScope {
  readonly scope: EmergencyScope;
}

const aboutScope = ({ scope }: AskedScope, { scopeKey }: { readonly scopeKey: string }) =>
  scopeKey === emergencyScopeKey(scope);

const aboutPrincipal = (asked: AskedPrincipal, { setting }: { readonly setting: AskedPrincipal }) =>
  setting.principalKind === asked.principalKind && setting.principalId === asked.principalId;

interface Setting extends AskedPrincipal {
  readonly enabled: boolean;
}

const selfStopAnswers = (enabled: boolean) =>
  ({
    set: (asked: AskedPrincipal, output: { readonly setting: Setting }) =>
      aboutPrincipal(asked, output) && output.setting.enabled === enabled,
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
  list: clientOperation(emergencyListContract, { emergency: 'asks-about-no-subject' }),
  enableSelfStop: clientOperation(emergencySelfStopEnableContract, selfStopAnswers(true)),
  disableSelfStop: clientOperation(emergencySelfStopDisableContract, selfStopAnswers(false)),
  revokeGrant: clientOperation(emergencyGrantRevokeContract, {
    revoked: 'names-no-subject',
    none_active: 'names-no-subject',
  }),
} as const;
