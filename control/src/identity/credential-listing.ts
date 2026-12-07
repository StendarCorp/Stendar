import { z } from 'zod';
import { CREDENTIAL_ID_PATTERN } from '../contracts/index.js';
import { OsAccountSchema } from './os-account.js';

export const CREDENTIAL_LIST_MAXIMUM_CREDENTIAL_IDS = 64;

export const ListedCredentialsOnlySchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('credential-ids'),
      credentialIds: z
        .array(z.string().regex(CREDENTIAL_ID_PATTERN))
        .min(1)
        .max(CREDENTIAL_LIST_MAXIMUM_CREDENTIAL_IDS),
    })
    .strict(),
  z
    .object({
      kind: z.literal('agent-name'),
      displayName: z.string().min(1).max(256),
      osAccount: OsAccountSchema.nullable(),
    })
    .strict(),
]);

export const ListCredentialsInputSchema = z
  .object({ only: ListedCredentialsOnlySchema.optional() })
  .strict();

export type ListedCredentialsOnly = z.infer<typeof ListedCredentialsOnlySchema>;
export type ListCredentialsInput = z.infer<typeof ListCredentialsInputSchema>;
