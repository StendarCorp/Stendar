import { z } from 'zod';
import { OsAccountUidSchema } from '../contracts/domain-envelopes.js';

export const OS_ACCOUNT_NAME_PATTERN = /^[a-z_][a-z0-9_-]{0,31}$/u;

export const OsAccountSchema = z
  .object({
    uid: OsAccountUidSchema,
    name: z.string().regex(OS_ACCOUNT_NAME_PATTERN),
  })
  .strict();

export type OsAccount = z.infer<typeof OsAccountSchema>;
