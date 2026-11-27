import { z } from 'zod';
import type { VerificationVenueConfiguration, VerificationVenueFault } from './configuration.js';
import type { VenueTransaction } from './store.js';

type FaultPoint = VerificationVenueFault['point'];

export type FaultPointKind = FaultPoint['kind'];
export type FaultPointOf<Kind extends FaultPointKind> = Extract<
  FaultPoint,
  { readonly kind: Kind }
>;
export type FaultUseLimit = number | 'always';

export interface SelectedFault<Kind extends FaultPointKind> {
  readonly index: number;
  readonly point: FaultPointOf<Kind>;
}

export interface FaultTarget {
  readonly instrumentId: string;
  readonly submissionOrdinal: number;
}

const faultUsesRow = z.object({ uses: z.number().int().positive() }).strict();

const triggerMatches = (
  trigger: VerificationVenueFault['trigger'],
  { instrumentId, submissionOrdinal }: FaultTarget,
): boolean => {
  switch (trigger.kind) {
    case 'instrument':
      return trigger.instrumentId === instrumentId;
    case 'submission_ordinal':
      return trigger.ordinal === submissionOrdinal;
    default: {
      const unexpected: never = trigger;
      return unexpected;
    }
  }
};

const hasPointKind = <Kind extends FaultPointKind>(
  point: FaultPoint,
  kind: Kind,
): point is FaultPointOf<Kind> => point.kind === kind;

export const faultsFor = <Kind extends FaultPointKind>({
  configuration,
  instrumentId,
  submissionOrdinal,
  point,
}: FaultTarget & {
  readonly configuration: VerificationVenueConfiguration;
  readonly point: Kind;
}): readonly SelectedFault<Kind>[] =>
  configuration.faults.flatMap((fault, index) =>
    hasPointKind(fault.point, point) &&
    triggerMatches(fault.trigger, { instrumentId, submissionOrdinal })
      ? [{ index, point: fault.point }]
      : [],
  );

export const claimFaultUse = (
  transaction: VenueTransaction,
  { faultIndex, limit }: { readonly faultIndex: number; readonly limit: FaultUseLimit },
): boolean => {
  const [row] = transaction.queryRows('SELECT uses FROM venue_fault_uses WHERE fault_index = ?', [
    faultIndex,
  ]);
  const uses = row === undefined ? 0 : faultUsesRow.parse(row).uses;
  if (limit !== 'always' && uses >= limit) return false;
  transaction.execute(
    `INSERT INTO venue_fault_uses (fault_index, uses) VALUES (?, 1)
      ON CONFLICT (fault_index) DO UPDATE SET uses = uses + 1`,
    [faultIndex],
  );
  return true;
};

export const claimFirstFault = <Kind extends FaultPointKind>(
  transaction: VenueTransaction,
  candidates: readonly SelectedFault<Kind>[],
  limitOf: (point: FaultPointOf<Kind>) => FaultUseLimit = () => 'always',
): FaultPointOf<Kind> | null =>
  candidates.find(({ index, point }) =>
    claimFaultUse(transaction, { faultIndex: index, limit: limitOf(point) }),
  )?.point ?? null;
