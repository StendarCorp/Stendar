import { canonicalJsonSha256 } from '@stendar/control/contracts';
import { mintedFields } from './operation.js';
import type { Exchange } from './settle.js';

interface AskedChange {
  readonly operationId: string;
  readonly input: unknown;
  readonly chosenKey: string | undefined;
}

const varyingFields: ReadonlySet<string> = new Set([
  ...mintedFields,
  'challengeId',
  'challenge',
  'signature',
]);

export const changeKey = ({ operationId, input, chosenKey }: AskedChange): string =>
  canonicalJsonSha256({
    operationId,
    subject:
      typeof input === 'object' && input !== null && !Array.isArray(input)
        ? Object.fromEntries(Object.entries(input).filter(([name]) => !varyingFields.has(name)))
        : input,
    chosenKey,
  });

const provenUnchanged: ReadonlySet<string> = new Set([
  'denied',
  'not-sent',
  'refused',
  'rejected',
  'unavailable',
]);

export const createSentChanges = () => {
  const exchanges = new Map<string, Promise<Exchange>>();
  return {
    once: async <Result extends { readonly kind: string }>(
      key: string,
      exchange: () => Promise<Exchange>,
      settle: (exchange: Exchange) => Result,
    ): Promise<Result> => {
      const pending = exchanges.get(key) ?? exchange();
      exchanges.set(key, pending);
      const result = settle(await pending);
      if (provenUnchanged.has(result.kind) && exchanges.get(key) === pending) {
        exchanges.delete(key);
      }
      return result;
    },
  };
};
