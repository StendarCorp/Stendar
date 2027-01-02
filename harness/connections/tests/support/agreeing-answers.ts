import type { InvocationDispatchResult } from '@stendar/control/contracts/domain-envelopes';
import { recordsOneRequest, statesOneExpiry } from '@stendar/connections/assembly';
import { expect } from 'vitest';

interface Agreement {
  agrees(output: unknown): boolean;
}

type StatedRequest = Parameters<typeof statesOneExpiry>[0];

const aboutRequest = ({ request }: { readonly request: StatedRequest }): boolean =>
  statesOneExpiry(request);

const agreements: Readonly<Record<string, Agreement['agrees']>> = {
  'connections.enrollment-request.create accepted': recordsOneRequest,
  'connections.enrollment-request.withdraw accepted': recordsOneRequest,
  'connections.enrollment-request.decline accepted': aboutRequest,
  'connections.enrollment-request.read visible': aboutRequest,
  'connections.enrollment-request.list listed': ({
    items,
  }: {
    readonly items: readonly StatedRequest[];
  }) => items.every(statesOneExpiry),
};

export const agreeing = (
  operationId: string,
  result: InvocationDispatchResult,
): InvocationDispatchResult => {
  if (result.kind !== 'normalized-result') return result;
  const answer = `${operationId} ${String((result.output as { readonly kind?: unknown }).kind)}`;
  const agrees = agreements[answer];
  if (agrees !== undefined) {
    expect(agrees(result.output), `${answer} agrees with itself`).toBe(true);
  }
  return result;
};
