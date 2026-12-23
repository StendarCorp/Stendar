import { inspect } from 'node:util';

import { describe, expect, expectTypeOf, it } from 'vitest';

import { SECRET_REDACTION_MARKER, Secret, SecretWiped } from '../src/resources/index.js';

const passphrase = 'correct horse battery staple';

describe('secret holder', () => {
  it('is not a string to the compiler', () => {
    expectTypeOf<Secret>().not.toExtend<string>();
    expectTypeOf<Secret>().not.toExtend<Uint8Array>();
    expectTypeOf<(text: string) => void>().parameter(0).not.toEqualTypeOf<Secret>();
  });

  it('prints the redaction marker when logged, serialized, inspected or concatenated', () => {
    const secret = Secret.fromText(passphrase);
    const printed = [
      String(secret),
      [secret].join(''),
      `x${String(secret)}`,
      JSON.stringify({ secret }),
      inspect(secret),
      inspect({ nested: { secret } }, { depth: 5 }),
    ];
    for (const text of printed) {
      expect(text).toContain(SECRET_REDACTION_MARKER);
      expect(text).not.toContain(passphrase);
    }
    expect(Object.keys(secret)).toEqual(['kind']);
  });

  it('reveals the text to a callback and keeps holding it until wiped', () => {
    const secret = Secret.fromText(passphrase);
    expect(secret.reveal((text) => text.length)).toBe(passphrase.length);
    expect(secret.reveal((text) => text)).toBe(passphrase);
  });

  it('hands revealBytes a copy and wipes the copy when the callback returns', () => {
    const secret = Secret.fromText(passphrase);
    let seen: Uint8Array | undefined;
    secret.revealBytes((bytes) => {
      seen = bytes;
      expect(Buffer.from(bytes).toString('utf8')).toBe(passphrase);
    });
    expect(seen?.every((byte) => byte === 0)).toBe(true);
    expect(secret.reveal((text) => text)).toBe(passphrase);
  });

  it('lends revealBytes a copy of an adopted buffer that outlives a wipe until its promise settles', async () => {
    const secret = Secret.adopt(Buffer.from(passphrase, 'utf8'));
    const gate = Promise.withResolvers<void>();
    let lent: Uint8Array = new Uint8Array();
    const revealed = secret.revealBytes(async (bytes) => {
      lent = bytes;
      await gate.promise;
      return Buffer.from(bytes).toString('utf8');
    });

    secret.wipe();
    gate.resolve();

    await expect(revealed).resolves.toBe(passphrase);
    expect(lent).toEqual(new Uint8Array(passphrase.length));
  });

  it('still holds an adopted buffer after revealBytes wiped what it lent', () => {
    const secret = Secret.adopt(Buffer.from(passphrase, 'utf8'));

    secret.revealBytes(() => undefined);

    expect(secret.reveal((text) => text)).toBe(passphrase);
  });

  it('wipes the adopted bytes and refuses to reveal afterwards', () => {
    const owned = Buffer.from(passphrase, 'utf8');
    const secret = Secret.adopt(owned);
    secret.wipe();
    expect(owned.every((byte) => byte === 0)).toBe(true);
    expect(secret.wiped).toBe(true);
    expect(() => secret.reveal((text) => text)).toThrow(SecretWiped);
    expect(() => secret.revealBytes((bytes) => bytes)).toThrow(SecretWiped);
    secret.wipe();
  });

  it('compares two secrets by content', () => {
    expect(Secret.fromText(passphrase).equals(Secret.fromText(passphrase))).toBe(true);
    expect(Secret.fromText(passphrase).equals(Secret.fromText(`${passphrase}!`))).toBe(false);
    expect(Secret.fromText('abc').equals(Secret.fromText('abd'))).toBe(false);
    expect(Secret.fromText('').equals(Secret.fromText(''))).toBe(true);
  });
});
