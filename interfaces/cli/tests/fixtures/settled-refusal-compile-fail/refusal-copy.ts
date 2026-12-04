import type {
  SettledRefusal,
  SettledSecretRead,
  TerminalLine,
  TypedAheadRuling,
} from '../../../src/integration/secret-input.js';
import type { ConsentAnswer, ConsentRefused } from '../../../src/integration/consent-prompt.js';
import type { KeyRead } from '../../../src/integration/curated-connections.js';

type PublicShape = {
  readonly [Key in keyof SettledRefusal]: SettledRefusal[Key];
};

declare const copied: PublicShape;

export const bareMessage: SettledRefusal = { kind: 'rejected', message: 'refused' };

export const copiedShape: SettledRefusal = copied;

export const afterTheRead: TerminalLine = { kind: 'rejected', message: 'refused' };

export const afterTheSecretRead: SettledSecretRead = { kind: 'rejected', message: 'refused' };

export const consentWithoutTheBrand: ConsentRefused = {
  kind: 'declined',
  refusal: { kind: 'rejected', message: 'refused' },
};

export const stringOutcomeAfterTheRead: ConsentAnswer = 'declined';

export const keyReadAfterTheLines: KeyRead = { kind: 'rejected', message: 'refused' };

export const typedAheadPickedByTheCaller: TypedAheadRuling = 'keep';

export const typedAheadOfTheOldKeyPrompt: TypedAheadRuling = { kind: 'keep' };

export const typedAheadCopiedShape: TypedAheadRuling = { treatment: 'keep' };
