import { Buffer } from 'node:buffer';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { Effect } from 'effect';
import { z } from 'zod';
import {
  canonicalJsonSha256,
  canonicalJsonStringify,
  parseJsonAnySpelling,
} from '../contracts/index.js';
import {
  DISPATCHER_INVOCATION_REJECTION_CODES,
  defineOperation,
} from '../contracts/operation-contract.js';
import {
  OperationIdSchema,
  VerifiedPrincipalContextSchema,
  type VerifiedPrincipalContext,
} from '../contracts/domain-envelopes.js';
import {
  BOOKS_LIST_DEFAULT_LIMIT,
  BOOKS_LIST_MAXIMUM_LIMIT,
  BOOKS_READ_SCOPE,
  BooksAcquisitionItemSchema,
  BooksBalanceItemSchema,
  BooksFeeItemSchema,
  BooksFillItemSchema,
  BooksObservationItemSchema,
  BooksOrderItemSchema,
  BooksProvenanceSchema,
  type BooksPagePosition,
  type BooksPageRead,
  type BooksReader,
} from './index.js';
import type { BooksBalanceReader } from './assembly.js';

const cursorCharacters = 1_024;
const cursorWindowMilliseconds = 600_000;
const outputByteBudget = 65_536;
const invocationRejectionCodes = [...DISPATCHER_INVOCATION_REJECTION_CODES];

const pageInput = z
  .object({
    cursor: z.string().min(1).max(cursorCharacters).optional(),
    limit: z.number().int().min(1).max(BOOKS_LIST_MAXIMUM_LIMIT).optional(),
  })
  .strict();

const listedOutput = <Item extends z.ZodType>(item: Item) =>
  z.union([
    z.object({ kind: z.literal('invalid-request') }).strict(),
    z
      .object({
        kind: z.literal('listed'),
        items: z.array(item).max(BOOKS_LIST_MAXIMUM_LIMIT),
        nextCursor: z.string().min(1).max(cursorCharacters).nullable(),
      })
      .strict(),
  ]);

const listContract = <Item extends z.ZodType>(
  operationId: string,
  description: string,
  item: Item,
) => ({
  operationId: OperationIdSchema.parse(operationId),
  owner: 'control.books',
  contractVersion: 1,
  description,
  input: pageInput,
  output: listedOutput(item),
  sharedEnvelopeRevisions: ['operation-reference.v1', 'pagination.v1'],
  compatibility: { kind: 'exact' as const },
  execution: { kind: 'immediate' as const },
  stateEffect: { kind: 'read' as const },
  authorityEffect: { kind: 'neither' as const },
  access: {
    audience: 'any' as const,
    principalClass: 'verified' as const,
    requiredScopes: [BOOKS_READ_SCOPE] as string[],
    presence: 'none' as const,
    disclosureProfile: `${operationId}.scoped`,
    sizeBounds: { inputBytes: 4096, outputBytes: outputByteBudget },
  },
  lifecycle: {
    recovery: { kind: 'not-applicable' as const },
    wait: { kind: 'not-applicable' as const },
    pagination: {
      kind: 'opaque-cursor' as const,
      scopedToPrincipal: true as const,
      expiring: true as const,
    },
    freshness: { kind: 'observed-at' as const, staleAfter: 'not-applicable' as const },
    cancellationRequest: { kind: 'not-applicable' as const },
    stableInvocationRejectionCodes: invocationRejectionCodes,
  },
  capabilityFamily: 'books',
});

export const booksOrdersListContract = listContract(
  'books.orders.list',
  'List books orders visible to the verified principal',
  BooksOrderItemSchema,
);

export const booksFillsListContract = listContract(
  'books.fills.list',
  'List books fills visible to the verified principal',
  BooksFillItemSchema,
);

export const booksAcquisitionsListContract = listContract(
  'books.acquisitions.list',
  'List books acquisitions visible to the verified principal',
  BooksAcquisitionItemSchema,
);

export const booksFeesListContract = listContract(
  'books.fees.list',
  'List books incurred fees visible to the verified principal',
  BooksFeeItemSchema,
);

export const booksObservationsListContract = listContract(
  'books.observations.list',
  'List observed cash and holdings visible to the verified principal',
  BooksObservationItemSchema,
);

export const booksOperationScopeSources = [
  booksOrdersListContract,
  booksFillsListContract,
  booksAcquisitionsListContract,
  booksFeesListContract,
  booksObservationsListContract,
] as const;

const CursorClaimsSchema = z
  .object({
    afterId: z.string().min(1).max(128),
    afterRecordedAt: z.string().min(1).max(128),
    binding: z.string().regex(/^[0-9a-f]{64}$/u),
    expiresAt: z.number().int(),
  })
  .strict();

const principalBinding = (principal: VerifiedPrincipalContext, operationId: string): string =>
  canonicalJsonSha256(
    principal.kind === 'human-session'
      ? {
          operationId,
          principalKind: 'human',
          principalId: principal.humanId,
          workspaceId: principal.workspaceId,
        }
      : {
          operationId,
          principalKind: principal.principalKind,
          principalId: principal.principalId,
          workspaceId: principal.workspaceId,
        },
  );

interface SealedCursorClaims {
  readonly binding: string;
  readonly expiresAt: number;
}

const sealCursor = <Claims extends SealedCursorClaims>(
  key: Buffer,
  schema: z.ZodType<Claims>,
  claims: NoInfer<Claims>,
): string => {
  const payload = Buffer.from(canonicalJsonStringify(schema.parse(claims)), 'utf8').toString('hex');
  const mac = createHmac('sha256', key).update(payload).digest('hex');
  return `${payload}.${mac}`;
};

const openCursor = <Claims extends SealedCursorClaims>(
  key: Buffer,
  schema: z.ZodType<Claims>,
  token: string,
  binding: string,
  now: number,
): Claims | undefined => {
  const separator = token.indexOf('.');
  if (separator <= 0 || separator !== token.lastIndexOf('.')) return undefined;
  const payload = token.slice(0, separator);
  const expected = Buffer.from(createHmac('sha256', key).update(payload).digest('hex'), 'utf8');
  const provided = Buffer.from(token.slice(separator + 1), 'utf8');
  if (provided.byteLength !== expected.byteLength || !timingSafeEqual(provided, expected)) {
    return undefined;
  }
  let decoded: unknown;
  try {
    decoded = parseJsonAnySpelling(Buffer.from(payload, 'hex').toString('utf8'));
  } catch {
    return undefined;
  }
  const claims = schema.safeParse(decoded);
  if (
    !claims.success ||
    claims.data.binding !== binding ||
    claims.data.expiresAt <= now ||
    claims.data.expiresAt > now + cursorWindowMilliseconds
  ) {
    return undefined;
  }
  return claims.data;
};

const fitOutputBudget = <Item, Position>(
  items: readonly Item[],
  nextPosition: Position | null,
  positionOf: (item: Item) => Position,
): { readonly items: Item[]; readonly continuation: Position | null } => {
  const encodedBytes = (count: number, continued: boolean): number =>
    Buffer.byteLength(
      JSON.stringify({
        kind: 'listed',
        items: items.slice(0, count),
        nextCursor: continued ? 'x'.repeat(cursorCharacters) : null,
      }),
    );
  let count = items.length;
  let continuation = nextPosition;
  while (count > 1 && encodedBytes(count, continuation !== null) > outputByteBudget) {
    count -= 1;
    const last = items[count - 1];
    continuation = last === undefined ? null : positionOf(last);
  }
  return { items: items.slice(0, count), continuation };
};

export const createBooksOperations = (dependencies: {
  readonly reads: BooksReader;
  readonly now: () => number;
}) => {
  const cursorKey = randomBytes(32);

  const decodeCursor = (
    token: string,
    binding: string,
    now: number,
  ): BooksPagePosition | undefined => {
    const claims = openCursor(cursorKey, CursorClaimsSchema, token, binding, now);
    return claims === undefined
      ? undefined
      : { recordedAt: claims.afterRecordedAt, id: claims.afterId };
  };

  const listOperation = <Item extends BooksPagePosition>(
    contract: ReturnType<typeof listContract<z.ZodType<Item>>>,
    read: BooksPageRead<Item>,
  ) =>
    defineOperation({
      contract,
      handler: async (input, context) => {
        const invalid = { kind: 'invalid-request' as const };
        const parsedPrincipal = VerifiedPrincipalContextSchema.safeParse(context);
        if (!parsedPrincipal.success) return invalid;
        const principal = parsedPrincipal.data;
        const now = dependencies.now();
        if (!Number.isSafeInteger(now)) return invalid;
        const binding = principalBinding(principal, contract.operationId);
        const cursor = input.cursor === undefined ? null : decodeCursor(input.cursor, binding, now);
        if (cursor === undefined) return invalid;
        const page = await Effect.runPromise(
          read({ principal, cursor, limit: input.limit ?? BOOKS_LIST_DEFAULT_LIMIT }),
        );
        const fitted = fitOutputBudget(page.items, page.nextCursor, (item) => ({
          recordedAt: item.recordedAt,
          id: item.id,
        }));
        return {
          kind: 'listed' as const,
          items: fitted.items,
          nextCursor:
            fitted.continuation === null
              ? null
              : sealCursor(cursorKey, CursorClaimsSchema, {
                  afterId: fitted.continuation.id,
                  afterRecordedAt: fitted.continuation.recordedAt,
                  binding,
                  expiresAt: now + cursorWindowMilliseconds,
                }),
        };
      },
    });

  return [
    listOperation(booksOrdersListContract, dependencies.reads.listOrders),
    listOperation(booksFillsListContract, dependencies.reads.listFills),
    listOperation(booksAcquisitionsListContract, dependencies.reads.listAcquisitions),
    listOperation(booksFeesListContract, dependencies.reads.listFees),
    listOperation(booksObservationsListContract, dependencies.reads.listObservations),
  ];
};

const balancesListBase = listContract(
  'books.balances.list',
  'List the accepted balance per binding, account, and asset for the enrolled human',
  BooksBalanceItemSchema,
);

export const booksBalancesListContract = {
  ...balancesListBase,
  input: z
    .object({ bindingId: BooksProvenanceSchema.shape.bindingId.optional(), ...pageInput.shape })
    .strict(),
  access: {
    ...balancesListBase.access,
    audience: 'human' as const,
    principalClass: 'human-session' as const,
    requiredScopes: [] as string[],
    disclosureProfile: 'books.balances.list.human',
  },
};

export const booksBalanceOperationScopeSources = [booksBalancesListContract] as const;

const balanceCursorBindingId = BooksProvenanceSchema.shape.bindingId;

const balanceCursorFields = {
  afterAccountId: BooksBalanceItemSchema.shape.accountId,
  afterAsset: BooksBalanceItemSchema.shape.asset,
  binding: z.string().regex(/^[0-9a-f]{64}$/u),
  expiresAt: z.number().int(),
};

const BalanceCursorClaimsSchema = z.union([
  z
    .object({
      ...balanceCursorFields,
      afterBindingId: balanceCursorBindingId,
      bindingId: z.null(),
    })
    .strict(),
  z
    .object({
      ...balanceCursorFields,
      afterBindingId: z.null(),
      bindingId: balanceCursorBindingId,
    })
    .strict(),
]);

export const createBooksBalanceOperations = (dependencies: {
  readonly reads: BooksBalanceReader;
  readonly now: () => number;
}) => {
  const cursorKey = randomBytes(32);

  return [
    defineOperation({
      contract: booksBalancesListContract,
      handler: async (input, context) => {
        const invalid = { kind: 'invalid-request' as const };
        const principal = VerifiedPrincipalContextSchema.safeParse(context);
        if (!principal.success || principal.data.kind !== 'human-session') return invalid;
        const now = dependencies.now();
        if (!Number.isSafeInteger(now)) return invalid;
        const binding = principalBinding(principal.data, booksBalancesListContract.operationId);
        const claims =
          input.cursor === undefined
            ? null
            : openCursor(cursorKey, BalanceCursorClaimsSchema, input.cursor, binding, now);
        const filter = input.bindingId ?? null;
        if (claims === undefined || (claims !== null && claims.bindingId !== filter))
          return invalid;
        const page = await Effect.runPromise(
          dependencies.reads.listBalances({
            bindingId: filter,
            cursor:
              claims === null
                ? null
                : {
                    bindingId: claims.bindingId ?? claims.afterBindingId,
                    accountId: claims.afterAccountId,
                    asset: claims.afterAsset,
                  },
            limit: input.limit ?? BOOKS_LIST_DEFAULT_LIMIT,
          }),
        );
        const fitted = fitOutputBudget(page.items, page.nextCursor, (item) => ({
          bindingId: item.provenance.bindingId,
          accountId: item.accountId,
          asset: item.asset,
        }));
        return {
          kind: 'listed' as const,
          items: fitted.items,
          nextCursor:
            fitted.continuation === null
              ? null
              : sealCursor(cursorKey, BalanceCursorClaimsSchema, {
                  afterAccountId: fitted.continuation.accountId,
                  afterAsset: fitted.continuation.asset,
                  binding,
                  expiresAt: now + cursorWindowMilliseconds,
                  ...(filter === null
                    ? { afterBindingId: fitted.continuation.bindingId, bindingId: null }
                    : { afterBindingId: null, bindingId: filter }),
                }),
        };
      },
    }),
  ];
};
