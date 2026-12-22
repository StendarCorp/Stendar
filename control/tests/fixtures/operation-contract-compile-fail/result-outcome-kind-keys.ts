import { outcomesByKind, type ResultOutcomes } from '@stendar/control/contracts';

type PlanResult =
  | { readonly kind: 'planned'; readonly planId: string }
  | { readonly kind: 'blocked'; readonly code: string };

const missingBlocked = { planned: 'succeeded' } as const;

export const completeRule = outcomesByKind({
  planned: 'succeeded',
  blocked: 'refused',
}) satisfies ResultOutcomes<PlanResult>;

export const missingKindRule = outcomesByKind({
  planned: 'succeeded',
}) satisfies ResultOutcomes<PlanResult>;

export const missingKindThroughVariable = outcomesByKind(
  missingBlocked,
) satisfies ResultOutcomes<PlanResult>;

export const extraKindRule = {
  kind: 'by-result-kind',
  outcomes: { planned: 'succeeded', blocked: 'refused', gone: 'refused' },
} satisfies ResultOutcomes<PlanResult>;
