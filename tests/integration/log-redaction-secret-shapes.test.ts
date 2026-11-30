import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CREDENTIAL_SECRET_PREFIX, containsSecretMaterial } from '@stendar/control/contracts';
import { generateRecoveryCodeMaterial } from '@stendar/control/identity/recovery/assembly';
import { newAgentRemoteToken } from '@stendar/control/lifecycle';
import { logRedactor } from '@stendar/core/logger';
import type { SecretFormName } from '@stendar/core/secret-forms';

const [compactRecoveryCode = ''] = generateRecoveryCodeMaterial().codes;
const groupedRecoveryCode = (compactRecoveryCode.match(/.{4}/gu) ?? []).join('-');
const telegramBotToken = `123456789:AA${randomBytes(25).toString('base64url')}`;
const secretsByForm = {
  stendarSecret: [
    {
      name: 'an agent credential secret',
      value: `${CREDENTIAL_SECRET_PREFIX}ncr_${randomBytes(16).toString('hex')}_${randomBytes(32).toString('base64url')}`,
    },
    { name: 'a remote agent token', value: newAgentRemoteToken() },
  ],
  recoveryCode: [{ name: 'a grouped recovery code', value: groupedRecoveryCode }],
  compactRecoveryCode: [{ name: 'a compact recovery code', value: compactRecoveryCode }],
  telegramBotToken: [{ name: 'a Telegram bot token', value: telegramBotToken }],
  privateKey: [
    {
      name: 'a Coinbase EC private key',
      value: String(
        generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({
          format: 'pem',
          type: 'sec1',
        }),
      ),
    },
  ],
} satisfies Record<SecretFormName, readonly { readonly name: string; readonly value: string }[]>;
const stendarSecrets = Object.values(secretsByForm).flat();
const contexts = [
  { context: 'in free text', of: (value: string) => `request failed near ${value} for coinbase` },
  { context: 'in a JSON string', of: (value: string) => JSON.stringify({ note: `near ${value}` }) },
  { context: 'after a percent escape', of: (value: string) => `GET /v1/x?q=%3D${value}&venue=1` },
  { context: 'after an escaped line break', of: (value: string) => JSON.stringify(`a\n${value}`) },
  { context: 'right after a long s', of: (value: string) => `near ſ${value} for coinbase` },
  { context: 'right before a long s', of: (value: string) => `near ${value}ſ for coinbase` },
  { context: 'right after a Kelvin sign', of: (value: string) => `near K${value} for coinbase` },
  {
    context: 'right before a Kelvin sign',
    of: (value: string) => `near ${value}K for coinbase`,
  },
];
const cases = [
  ...stendarSecrets.flatMap((secret) => contexts.map((context) => ({ ...secret, ...context }))),
  {
    name: 'a Telegram bot token',
    value: telegramBotToken,
    context: 'in its Bot API URL',
    of: (value: string) => `fetch failed for https://api.telegram.org/bot${value}/getUpdates`,
  },
];
const secretPieces = (value: string): readonly string[] =>
  value.split('\n').filter((line) => line.length > 16 && !line.startsWith('-----'));

describe('a Stendar secret in text', () => {
  it.each(cases.map((secret) => [`${secret.name} ${secret.context}`, secret] as const))(
    'is removed from the log line and flagged by the disclosure scan for %s',
    (_title, { value, of }) => {
      const text = of(value);
      const redacted = logRedactor().text(text);

      expect({
        logged: secretPieces(value).filter((piece) => redacted.includes(piece)),
        flagged: containsSecretMaterial(text),
      }).toEqual({ logged: [], flagged: true });
    },
  );
});
