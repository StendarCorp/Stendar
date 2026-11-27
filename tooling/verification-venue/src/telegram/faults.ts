import {
  TELEGRAM_FIXTURE_RESPONSE_FAULT_KINDS,
  type TelegramFixtureConfiguration,
  type TelegramFixtureFault,
  type TelegramFixtureMethod,
} from './configuration.js';
import type { TelegramFixtureConditions } from './store.js';

export type TelegramFixtureResponseFault = Extract<
  TelegramFixtureFault,
  { readonly kind: (typeof TELEGRAM_FIXTURE_RESPONSE_FAULT_KINDS)[number] }
>;
export type TelegramFixtureCondition = Exclude<TelegramFixtureFault, TelegramFixtureResponseFault>;

interface SelectedFault<Fault> {
  readonly faultIndex: number;
  readonly fault: Fault;
}

const responseFaultKinds: ReadonlySet<TelegramFixtureFault['kind']> = new Set(
  TELEGRAM_FIXTURE_RESPONSE_FAULT_KINDS,
);

const isResponseFault = (fault: TelegramFixtureFault): fault is TelegramFixtureResponseFault =>
  responseFaultKinds.has(fault.kind);

export const responseFaultAt = ({
  configuration,
  method,
  occurrence,
}: {
  readonly configuration: TelegramFixtureConfiguration;
  readonly method: TelegramFixtureMethod;
  readonly occurrence: number;
}): SelectedFault<TelegramFixtureResponseFault> | null => {
  for (const [faultIndex, fault] of configuration.faults.entries()) {
    if (isResponseFault(fault) && fault.method === method && fault.occurrence === occurrence) {
      return { faultIndex, fault };
    }
  }
  return null;
};

export const conditionsDue = ({
  configuration,
  method,
  occurrence,
  fired,
}: {
  readonly configuration: TelegramFixtureConfiguration;
  readonly method: TelegramFixtureMethod;
  readonly occurrence: number;
  readonly fired: ReadonlySet<number>;
}): ReadonlyArray<SelectedFault<TelegramFixtureCondition>> =>
  [...configuration.faults.entries()].flatMap(([faultIndex, fault]) =>
    !isResponseFault(fault) &&
    fault.method === method &&
    fault.occurrence <= occurrence &&
    !fired.has(faultIndex)
      ? [{ faultIndex, fault }]
      : [],
  );

export const conditionsAfter = (
  conditions: TelegramFixtureConditions,
  condition: TelegramFixtureCondition,
): TelegramFixtureConditions => {
  switch (condition.kind) {
    case 'webhook_set':
      return { ...conditions, webhookUrl: condition.url };
    case 'webhook_delete':
      return { ...conditions, webhookUrl: null };
    case 'competing_poller_start':
      return { ...conditions, competingPoller: true };
    case 'competing_poller_stop':
      return { ...conditions, competingPoller: false };
  }
};
