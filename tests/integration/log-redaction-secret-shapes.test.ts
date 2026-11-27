import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CREDENTIAL_SECRET_PREFIX } from '@stendar/control/contracts';
import { newAgentRemoteToken } from '@stendar/control/lifecycle';
import { logRedactor } from '@stendar/core/logger';

const telegramBotToken = `123456789:AA${randomBytes(25).toString('base64url')}`;
const stendarSecrets = [
  {
    name: 'an agent credential secret',
    value: `${CREDENTIAL_SECRET_PREFIX}ncr_${randomBytes(16).toString('hex')}_${randomBytes(32).toString('base64url')}`,
  },
  { name: 'a remote agent token', value: newAgentRemoteToken() },
  { name: 'a grouped recovery code', value: 'ABCD-EFGH-JKMN-PQRS-TVWX' },
  {
    name: 'a Telegram bot token',
    value: telegramBotToken,
  },
  {
    name: 'a Coinbase EC private key',
    value: String(
      generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({
        format: 'pem',
        type: 'sec1',
      }),
    ),
  },
];

describe('the shared log redactor', () => {
  it.each(stendarSecrets)('removes $name from free log text', ({ value }) => {
    const redacted = logRedactor().text(`request failed near ${value} for venue coinbase`);

    const secretLines = value
      .split('\n')
      .filter((line) => line.length > 20 && !line.startsWith('-----'));
    expect(secretLines.filter((line) => redacted.includes(line))).toEqual([]);
    expect(redacted).toContain('for venue coinbase');
  });

  it('removes a Telegram bot token from its Bot API URL', () => {
    const redacted = logRedactor().text(
      `fetch failed for https://api.telegram.org/bot${telegramBotToken}/getUpdates`,
    );

    expect(redacted).not.toContain(telegramBotToken.slice(10));
  });
});
