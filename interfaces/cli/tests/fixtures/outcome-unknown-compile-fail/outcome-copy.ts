import type { InvocationOutcomeUnknown } from '../../../src/integration/outcome-unknown.js';

type PublicShape = {
  readonly [Key in keyof InvocationOutcomeUnknown]: InvocationOutcomeUnknown[Key];
};

declare const copied: PublicShape;

export const passedAsLost: InvocationOutcomeUnknown = copied;
