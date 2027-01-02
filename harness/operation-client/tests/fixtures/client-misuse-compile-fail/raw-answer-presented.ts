import type { Answered } from '../../../src/index.js';
import type { operations } from '../../../src/operations/index.js';

type Revoked = Answered<typeof operations.identity.revokeCredential.contract>;

export const presented = (present: (answer: Revoked) => void, raw: unknown) => {
  present(raw);
};
