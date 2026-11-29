import { Buffer } from 'node:buffer';
import { createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { encryptWebPush } from '../../src/adapters/web-push.js';

const subscriber = () => {
  const keys = createECDH('prime256v1');
  keys.generateKeys();
  const authentication = randomBytes(16);
  return {
    keys,
    subscription: {
      p256dh: keys.getPublicKey().toString('base64url'),
      auth: authentication.toString('base64url'),
    },
    authentication,
  };
};

const sealedBody = (input: Parameters<typeof encryptWebPush>[0]) => {
  const sealed = encryptWebPush(input);
  if (sealed.kind !== 'sealed') throw new Error(`expected a sealed push, got ${sealed.kind}`);
  return Buffer.from(sealed.body);
};

const header = (body: Buffer) => {
  const keyIdLength = body.readUInt8(20);
  return {
    salt: body.subarray(0, 16),
    recordSize: body.readUInt32BE(16),
    senderPublicKey: body.subarray(21, 21 + keyIdLength),
    ciphertext: body.subarray(21 + keyIdLength),
  };
};

const openAsSubscriber = (receiver: ReturnType<typeof subscriber>, body: Buffer) => {
  const { salt, senderPublicKey, ciphertext } = header(body);
  const keyInfo = Buffer.concat([
    Buffer.from('WebPush: info\0', 'ascii'),
    receiver.keys.getPublicKey(),
    senderPublicKey,
  ]);
  const inputKeying = Buffer.from(
    hkdfSync(
      'sha256',
      receiver.keys.computeSecret(senderPublicKey),
      receiver.authentication,
      keyInfo,
      32,
    ),
  );
  const contentKey = Buffer.from(
    hkdfSync(
      'sha256',
      inputKeying,
      salt,
      Buffer.from('Content-Encoding: aes128gcm\0', 'ascii'),
      16,
    ),
  );
  const nonce = Buffer.from(
    hkdfSync('sha256', inputKeying, salt, Buffer.from('Content-Encoding: nonce\0', 'ascii'), 12),
  );
  const decipher = createDecipheriv('aes-128-gcm', contentKey, nonce);
  decipher.setAuthTag(ciphertext.subarray(-16));
  return Buffer.concat([decipher.update(ciphertext.subarray(0, -16)), decipher.final()]);
};

describe('web push message encryption', () => {
  it('seals a message that the subscriber opens with its key and authentication secret as an RFC 8291 single record', () => {
    const receiver = subscriber();
    const body = sealedBody({
      subscription: receiver.subscription,
      plaintext: Buffer.from('A proposal is waiting', 'utf8'),
    });

    expect({
      recordSize: header(body).recordSize,
      senderKeyPrefix:
        header(body).senderPublicKey.length === 65 && header(body).senderPublicKey[0],
      opened: openAsSubscriber(receiver, body).toString('utf8'),
    }).toEqual({ recordSize: 4096, senderKeyPrefix: 4, opened: 'A proposal is waiting\u0002' });
  });

  it('uses a new salt and a new sender key for every push to the same subscription', () => {
    const receiver = subscriber();
    const [first, second] = [1, 2].map(() =>
      header(sealedBody({ subscription: receiver.subscription, plaintext: Buffer.from('x') })),
    );

    expect({
      sameSalt: first?.salt.equals(second?.salt ?? Buffer.alloc(0)),
      sameSender: first?.senderPublicKey.equals(second?.senderPublicKey ?? Buffer.alloc(0)),
    }).toEqual({ sameSalt: false, sameSender: false });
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
