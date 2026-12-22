import {
  readAgentCardApprovals,
  readApprovalSettings,
  readCardApprovalCap,
  resolveApprovalValidity,
  type ApprovalSettingsPersistenceAccess,
} from '../authority/approval-settings/assembly.js';
import {
  lowerCardApprovalCap,
  type ApprovalValidity,
  type CardApprovalCap,
} from '../authority/approval-settings/index.js';
import {
  readSelfStopSetting,
  type EmergencyPersistenceAccess,
} from '../authority/emergency/assembly.js';
import { compareDecimal } from '../contracts/decimal.js';
import type { NonHumanCredentialPrincipalContext } from '../contracts/domain-envelopes.js';
import type { TransactionContext } from '../resources/index.js';

type CardApprovalsHeld =
  | { readonly kind: 'off' }
  | { readonly kind: 'on'; readonly cap: CardApprovalCap; readonly endsAt: string | null };

export interface CallerAuthority {
  readonly cardApprovals: CardApprovalsHeld;
  readonly approvalValidity: ReadonlyMap<string, ApprovalValidity>;
  readonly selfStopEnabled: boolean;
}

const fallbackEffectType = 'any_other_effect_type';
const effectTypePrefix = 'effect_type:';

const cardApprovalsHeld = (
  context: TransactionContext,
  access: ApprovalSettingsPersistenceAccess,
  credentialId: string,
): CardApprovalsHeld => {
  const { approvals } = readAgentCardApprovals(context, { access, credentialId });
  if (approvals.kind === 'off') return { kind: 'off' };
  return {
    kind: 'on',
    cap: lowerCardApprovalCap({
      shared: readCardApprovalCap(context, { access }),
      agent: approvals.cap,
    }),
    endsAt: approvals.endsAt,
  };
};

const approvalValidityByEffectType = (
  context: TransactionContext,
  access: ApprovalSettingsPersistenceAccess,
  effectTypes: ReadonlySet<string>,
): ReadonlyMap<string, ApprovalValidity> =>
  new Map(
    [...effectTypes, fallbackEffectType].map((effectType) => [
      effectType,
      resolveApprovalValidity(context, { access, effectType, override: null }).validity,
    ]),
  );

const settledEffectTypes = (
  context: TransactionContext,
  access: ApprovalSettingsPersistenceAccess,
): ReadonlySet<string> =>
  new Set(
    readApprovalSettings(context, { access })
      .map((setting) => setting.settingKey)
      .filter((key) => key.startsWith(effectTypePrefix))
      .map((key) => key.slice(effectTypePrefix.length)),
  );

export const readCallerAuthority = (
  context: TransactionContext,
  input: {
    readonly access: ApprovalSettingsPersistenceAccess & EmergencyPersistenceAccess;
    readonly caller: NonHumanCredentialPrincipalContext;
    readonly effectTypes?: ReadonlySet<string>;
  },
): CallerAuthority => {
  const effectTypes = new Set([
    ...(input.effectTypes ?? []),
    ...settledEffectTypes(context, input.access),
  ]);
  return {
    cardApprovals: cardApprovalsHeld(context, input.access, input.caller.credentialId),
    approvalValidity: approvalValidityByEffectType(context, input.access, effectTypes),
    selfStopEnabled: readSelfStopSetting(context, {
      access: input.access,
      principalKind: input.caller.principalKind,
      principalId: input.caller.principalId,
    }).enabled,
  };
};

const capRaised = (before: CardApprovalCap, after: CardApprovalCap): boolean => {
  if (before.kind === 'unbounded') return false;
  if (after.kind === 'unbounded') return true;
  return compareDecimal(after.amount, before.amount) > 0;
};

const endRaised = (before: string | null, after: string | null): boolean => {
  if (before === null) return false;
  if (after === null) return true;
  return Date.parse(after) > Date.parse(before);
};

const cardApprovalsRaised = (before: CardApprovalsHeld, after: CardApprovalsHeld): boolean => {
  if (after.kind === 'off') return false;
  if (before.kind === 'off') return true;
  return capRaised(before.cap, after.cap) || endRaised(before.endsAt, after.endsAt);
};

const validityRaised = (before: ApprovalValidity, after: ApprovalValidity): boolean => {
  if (before.kind === 'no_expiry') return false;
  if (after.kind === 'no_expiry') return true;
  return after.milliseconds > before.milliseconds;
};

export const callerAuthorityRaised = (before: CallerAuthority, after: CallerAuthority): boolean =>
  cardApprovalsRaised(before.cardApprovals, after.cardApprovals) ||
  (!before.selfStopEnabled && after.selfStopEnabled) ||
  [...after.approvalValidity].some(([effectType, validity]) => {
    const earlier =
      before.approvalValidity.get(effectType) ?? before.approvalValidity.get(fallbackEffectType);
    return earlier !== undefined && validityRaised(earlier, validity);
  });

export const effectTypesOf = (authority: CallerAuthority): ReadonlySet<string> =>
  new Set([...authority.approvalValidity.keys()].filter((key) => key !== fallbackEffectType));
