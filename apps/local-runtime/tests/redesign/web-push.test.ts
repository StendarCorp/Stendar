import { Buffer } from 'node:buffer';
import { createECDH, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { encryptWebPush, sealWebPush } from '../../src/adapters/web-push.js';

const rfc8291Example = {
  plaintext: 'When I grow up, I want to be a watermelon',
  senderPrivateKey: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  receiverPublicKey:
    'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  authSecret: 'BTBZMqHH6r4Tts7J_aSIgg',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  body: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
} as const;

const subscription = () => {
  const keys = createECDH('prime256v1');
  keys.generateKeys();
  return {
    p256dh: keys.getPublicKey().toString('base64url'),
    auth: randomBytes(16).toString('base64url'),
  };
};

const saltAndSenderKey = (input: Parameters<typeof encryptWebPush>[0]) => {
  const sealed = encryptWebPush(input);
  if (sealed.kind !== 'sealed') throw new Error(`expected a sealed push, got ${sealed.kind}`);
  const body = Buffer.from(sealed.body);
  return {
    salt: body.subarray(0, 16).toString('base64url'),
    senderPublicKey: body.subarray(21, 21 + body.readUInt8(20)).toString('base64url'),
  };
};

describe('web push message encryption', () => {
  it('produces the aes128gcm message of the RFC 8291 example from its keys, secret and salt', () => {
    const sender = createECDH('prime256v1');
    sender.setPrivateKey(Buffer.from(rfc8291Example.senderPrivateKey, 'base64url'));
    const sealed = sealWebPush({
      subscription: {
        p256dh: rfc8291Example.receiverPublicKey,
        auth: rfc8291Example.authSecret,
      },
      plaintext: Buffer.from(rfc8291Example.plaintext, 'utf8'),
      sender,
      salt: Buffer.from(rfc8291Example.salt, 'base64url'),
    });

    expect(sealed.kind === 'sealed' ? Buffer.from(sealed.body).toString('base64url') : sealed).toBe(
      rfc8291Example.body,
    );
  });

  it('uses a new salt and a new sender key for every push to the same subscription', () => {
    const receiver = subscription();
    const [first, second] = [1, 2].map(() =>
      saltAndSenderKey({ subscription: receiver, plaintext: Buffer.from('x') }),
    );

    expect({
      sameSalt: first?.salt === second?.salt,
      sameSender: first?.senderPublicKey === second?.senderPublicKey,
    }).toEqual({ sameSalt: false, sameSender: false });
  });

  it('refuses to seal a push with a salt that is not 16 bytes', () => {
    const sender = createECDH('prime256v1');
    sender.generateKeys();

    expect(() =>
      sealWebPush({
        subscription: subscription(),
        plaintext: Buffer.from('x'),
        sender,
        salt: randomBytes(15),
      }),
    ).toThrow('a web push salt is 16 bytes, not 15');
  });

  it('encrypts nothing for a subscription key that is not a point on P-256', () => {
    const notAPoint = Buffer.alloc(65, 7);
    notAPoint[0] = 4;

    expect(
      encryptWebPush({
        subscription: {
          p256dh: notAPoint.toString('base64url'),
          auth: randomBytes(16).toString('base64url'),
        },
        plaintext: Buffer.from('x'),
      }),
    ).toEqual({ kind: 'unusable-keys' });
  });
});
