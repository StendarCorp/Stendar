import type { ActionRow } from '../actions/assembly.js';
import type { StoredPlan } from '../actions/index.js';
import {
  readCapabilityControls,
  type CapabilityControlsPersistenceAccess,
} from '../authority/capability-controls/assembly.js';
import {
  CAPABILITY_CONTROL_FIELDS,
  capabilityControlReference,
  evaluateCapabilityControls,
  type CapabilityControlField,
  type CapabilityControlReference,
  type CapabilityControlsDocument,
  type LiveControlFacts,
  type LiveControlFactsReader,
} from '../authority/capability-controls/index.js';
import {
  capabilityControlCapacityRef,
  type ReservationRequest,
} from '../authority/reservations/index.js';
import {
  valuationBasisOnContext,
  type ValuationSettingsPersistenceAccess,
} from '../authority/valuation-settings/assembly.js';
import type { EffectFacts, ValuationBasis, ValuationRuleReference } from '../contracts/index.js';
import type { TransactionContext } from '../resources/index.js';

export type LiveControlReference = CapabilityControlReference | ValuationRuleReference;

const basisStillReturned = (current: ValuationBasis | null, planned: ValuationBasis): boolean => {
  if (current === null) return false;
  switch (planned.kind) {
    case 'control_currency':
      return current.kind === 'control_currency';
    case 'stablecoin_parity':
      return (
        current.kind === 'stablecoin_parity' &&
        current.asset === planned.asset &&
        current.connectorId === planned.connectorId &&
        current.rate === planned.rate
      );
    default: {
      const unreachable: never = planned;
      throw new TypeError(`unknown valuation basis ${String(unreachable)}`);
    }
  }
};

export const liveControlFailure = (
  context: TransactionContext,
  input: {
    readonly access: CapabilityControlsPersistenceAccess & ValuationSettingsPersistenceAccess;
    readonly workspaceId: string;
    readonly facts: LiveControlFacts;
  },
): {
  readonly control: LiveControlReference;
  readonly controls: ReadonlyArray<LiveControlReference>;
} | null => {
  const { access, facts } = input;
  if (facts.bindingWorkspaceId !== input.workspaceId) {
    const [first, ...rest] = CAPABILITY_CONTROL_FIELDS;
    const control = capabilityControlReference(facts.bindingId, first);
    const others = rest.map((field) => capabilityControlReference(facts.bindingId, field));
    return { control, controls: [control, ...others] };
  }
  const read = readCapabilityControls(context, {
    access,
    bindingIds: [facts.bindingId],
    workspaceId: facts.bindingWorkspaceId,
  })[0];
  if (read?.kind !== 'controls') {
    throw new TypeError(`binding ${facts.bindingId} carries no capability controls`);
  }
  const controls: LiveControlReference[] = evaluateCapabilityControls({
    document: read.document,
    orderType: facts.orderType,
    instrumentId: facts.instrumentId,
    worstCaseNotional: facts.worstCaseNotional,
    requiredRecoveryStrength: facts.requiredRecoveryStrength,
  }).map((field) => capabilityControlReference(facts.bindingId, field));
  for (const [asset, planned] of [
    [facts.quoteAsset, facts.valuation.quote],
    [facts.feeAsset, facts.valuation.fee],
  ] as const) {
    const current = valuationBasisOnContext(context, {
      access,
      asset,
      connectorId: facts.connectorId,
    });
    const named = controls.some(
      (control) => control.kind === 'valuation_rule' && control.asset === asset,
    );
    if (!named && !basisStillReturned(current, planned)) {
      controls.push({ kind: 'valuation_rule', asset });
    }
  }
  const [control] = controls;
  return control === undefined ? null : { control, controls };
};

export type ActionBlocker = NonNullable<ActionRow['blocker']>;

type RollingLimitField = Extract<CapabilityControlField, `limits.rolling${string}`>;

export interface CapabilityControlRequest {
  readonly bindingId: string;
  readonly field: RollingLimitField;
  readonly request: ReservationRequest;
}

export type LiveControlCheck =
  | { readonly kind: 'passed'; readonly requests: readonly CapabilityControlRequest[] }
  | { readonly kind: 'blocked'; readonly blocker: ActionBlocker };

export const blockerReference = (reference: LiveControlReference): Record<string, string> =>
  reference.kind === 'capability_control'
    ? { kind: reference.kind, bindingId: reference.bindingId, field: reference.field }
    : { kind: reference.kind, asset: reference.asset };

export const withdrawnBlocker = (
  control: LiveControlReference,
  controls: readonly LiveControlReference[],
): ActionBlocker => {
  const details = {
    control: blockerReference(control),
    controls: controls.map(blockerReference),
  };
  return control.kind === 'capability_control'
    ? {
        code: 'CAPABILITY_CONTROL_WITHDRAWN',
        message: `${control.field} no longer permits this order`,
        details,
      }
    : {
        code: 'VALUATION_WITHDRAWN',
        message: `the valuation rule for ${control.asset} is no longer enabled`,
        details,
      };
};

export const exhaustedLimitBlocker = ({
  bindingId,
  field,
}: CapabilityControlRequest): ActionBlocker => {
  const control = blockerReference(capabilityControlReference(bindingId, field));
  return {
    code: 'CAPABILITY_CONTROL_WITHDRAWN',
    message: `${field} has no room for this order`,
    details: { control, controls: [control] },
  };
};

const capabilityControlRequests = (
  document: CapabilityControlsDocument,
  facts: EffectFacts,
): CapabilityControlRequest[] => {
  const { rollingNotional, rollingOrderCount } = document.limits;
  const requests: CapabilityControlRequest[] = [];
  if (rollingNotional.kind === 'value') {
    requests.push({
      bindingId: facts.bindingId,
      field: 'limits.rollingNotional',
      request: {
        capacity: {
          kind: 'capability_control',
          ref: capabilityControlCapacityRef(facts.bindingId, 'rollingNotional'),
        },
        notional: facts.worstCaseNotional,
        count: 1,
        notionalLimit: {
          limit: rollingNotional.notional,
          windowMilliseconds: rollingNotional.windowMilliseconds,
        },
      },
    });
  }
  if (rollingOrderCount.kind === 'value') {
    requests.push({
      bindingId: facts.bindingId,
      field: 'limits.rollingOrderCount',
      request: {
        capacity: {
          kind: 'capability_control',
          ref: capabilityControlCapacityRef(facts.bindingId, 'rollingOrderCount'),
        },
        notional: facts.worstCaseNotional,
        count: 1,
        countLimit: {
          limit: rollingOrderCount.count,
          windowMilliseconds: rollingOrderCount.windowMilliseconds,
        },
      },
    });
  }
  return requests;
};

export const connectionLimits = (
  context: TransactionContext,
  {
    access,
    plan,
  }: { readonly access: CapabilityControlsPersistenceAccess; readonly plan: StoredPlan },
): readonly CapabilityControlRequest[] =>
  readCapabilityControls(context, {
    access,
    bindingIds: [plan.effectFacts.bindingId],
    workspaceId: plan.workspaceId,
  }).flatMap((read) =>
    read.kind === 'controls' ? capabilityControlRequests(read.document, plan.effectFacts) : [],
  );

const withoutLiveControls = { kind: 'passed', requests: [] } as const satisfies LiveControlCheck;

export const checkLiveControls = (
  context: TransactionContext,
  input: {
    readonly access: CapabilityControlsPersistenceAccess & ValuationSettingsPersistenceAccess;
    readonly liveControls: { readonly factsFor: LiveControlFactsReader } | undefined;
    readonly plan: StoredPlan;
  },
): LiveControlCheck => {
  const { access, plan } = input;
  const facts = input.liveControls?.factsFor(plan) ?? null;
  if (facts === null) return withoutLiveControls;
  if (
    facts.bindingId !== plan.effectFacts.bindingId ||
    facts.worstCaseNotional !== plan.effectFacts.worstCaseNotional
  ) {
    throw new TypeError('live-control facts must carry the binding and worst case of the plan');
  }
  const failure = liveControlFailure(context, { access, workspaceId: plan.workspaceId, facts });
  if (failure !== null) {
    return { kind: 'blocked', blocker: withdrawnBlocker(failure.control, failure.controls) };
  }
  return { kind: 'passed', requests: connectionLimits(context, { access, plan }) };
};
