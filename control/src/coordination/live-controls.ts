import {
  readCapabilityControls,
  type CapabilityControlsPersistenceAccess,
} from '../authority/capability-controls/assembly.js';
import {
  CAPABILITY_CONTROL_FIELDS,
  capabilityControlReference,
  evaluateCapabilityControls,
  type CapabilityControlReference,
  type LiveControlFacts,
} from '../authority/capability-controls/index.js';
import {
  valuationBasisOnContext,
  type ValuationSettingsPersistenceAccess,
} from '../authority/valuation-settings/assembly.js';
import type { ValuationBasis, ValuationRuleReference } from '../contracts/index.js';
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
