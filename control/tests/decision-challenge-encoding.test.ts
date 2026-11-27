import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  decisionChallengeBytes,
  decisionChallengeFromHex,
  HexDecisionChallengeSchema,
  hexDecisionChallenge,
} from '@stendar/control/authority/decisions';
import { containsSecretMaterial } from '@stendar/control/contracts';

const recoveryCodeShapedChallenge = new Uint8Array(
  Buffer.from('0123456789ABCDEFGHJK-abcdefghijklmnopqrstuA', 'base64url'),
);

describe('hex decision challenge encoding', () => {
  it('discloses a challenge whose base64url form reads as a recovery code without tripping the disclosure scan', () => {
    const encoded = hexDecisionChallenge(recoveryCodeShapedChallenge);

    expect(
      containsSecretMaterial(Buffer.from(recoveryCodeShapedChallenge).toString('base64url')),
    ).toBe(true);
    expect(containsSecretMaterial(encoded)).toBe(false);
    expect(HexDecisionChallengeSchema.safeParse(encoded).success).toBe(true);
    expect(decisionChallengeFromHex(encoded)).toEqual(recoveryCodeShapedChallenge);
  });

  it('never trips the disclosure scan for random thirty-two byte challenges', () => {
    const tripped: string[] = [];
    for (let sample = 0; sample < 20_000; sample += 1) {
      const encoded = hexDecisionChallenge(new Uint8Array(randomBytes(32)));
      if (containsSecretMaterial(encoded)) tripped.push(encoded);
    }
    expect(tripped).toEqual([]);
  });

  it('reads a published challenge back to its bytes from the m3 hex form and the m2 base64url form', () => {
    expect(decisionChallengeBytes(hexDecisionChallenge(recoveryCodeShapedChallenge))).toEqual(
      recoveryCodeShapedChallenge,
    );
    expect(
      decisionChallengeBytes(Buffer.from(recoveryCodeShapedChallenge).toString('base64url')),
    ).toEqual(recoveryCodeShapedChallenge);
  });
});
