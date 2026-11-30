import { describe, expect, it } from 'vitest';
import {
  ISSUANCE_SECRET_SINGLE_REVEAL_PROFILE,
  secretMaterialPaths,
} from '@stendar/control/contracts';
import { newAgentRemoteToken } from '@stendar/control/lifecycle';

const groupedRecoveryCode = '0123-4567-89AB-CDEF-GHJK';
const credentialId = `ncr_${'a'.repeat(32)}`;
const issuanceSecret = `stendar_credential_${credentialId}_${'A'.repeat(43)}`;

describe('secret material paths', () => {
  it('reports the literal path of every flagged string in nested objects and arrays', () => {
    expect(
      secretMaterialPaths({
        name: 'MarketDataSyncAgent2',
        nested: { list: ['ordinary', groupedRecoveryCode], count: 3 },
        note: 'ordinary text',
      }),
    ).toEqual([['name'], ['nested', 'list', 1]]);
  });

  it('reports a remote agent token in plain text, after a percent escape and after an escaped line break', () => {
    const token = newAgentRemoteToken();
    expect(
      secretMaterialPaths({ plain: token, query: `?q=%3D${token}`, escaped: `a\\n${token}` }),
    ).toEqual([['plain'], ['query'], ['escaped']]);
  });

  it('reports no path for a value without secret-shaped text', () => {
    expect(secretMaterialPaths({ name: 'Agent', scopes: ['books.read'] })).toEqual([]);
  });

  it('reports a passphrase-material object at its own path without listing its contents', () => {
    expect(
      secretMaterialPaths({
        outer: { kind: 'passphrase-material', value: 'stendar_agent_abcdefgh' },
      }),
    ).toEqual([['outer']]);
  });

  it('permits recovery codes in a replacement record but reports credential text in its codes and recovery codes in its other fields', () => {
    expect(
      secretMaterialPaths({
        kind: 'recovery-codes-replaced',
        codes: [groupedRecoveryCode, 'ABCDEFGHJKMNPQRSTVWX', 'stendar_agent_abcdefgh'],
        note: groupedRecoveryCode,
      }),
    ).toEqual([['codes', 2], ['note']]);
  });

  it('reports a Telegram bot token of a 5 to 16 digit bot ID and 30 or more token characters wherever it sits in text', () => {
    const shortest = `${'1'.repeat(5)}:${'u'.repeat(30)}`;
    const longest = `${'9'.repeat(16)}:AAE_${'u'.repeat(31)}-x`;
    expect(
      secretMaterialPaths({
        alone: shortest,
        leading: `${longest} is the bot`,
        trailing: `bot=${shortest}`,
        nested: ['ordinary', `(${longest})`],
        url: `https://api.telegram.org/bot${longest}/getMe`,
      }),
    ).toEqual([['alone'], ['leading'], ['trailing'], ['nested', 1], ['url']]);
  });

  it('reports no Telegram bot token for a bot ID under 5 or over 16 digits, a token part under 30 characters, or a clock time', () => {
    expect(
      secretMaterialPaths({
        shortId: `${'1'.repeat(4)}:${'u'.repeat(35)}`,
        longId: `${'1'.repeat(17)}:${'u'.repeat(35)}`,
        shortToken: `${'1'.repeat(10)}:${'u'.repeat(29)}`,
        clock: 'runs at 12:30 every day',
      }),
    ).toEqual([]);
  });

  it.each(['stendar_agent_', '12345:'])(
    'reports %j followed by 8 MiB of token characters without throwing',
    (lead) => {
      expect(secretMaterialPaths({ output: `${lead}${'a'.repeat(8 * 1024 * 1024)}` })).toEqual([
        ['output'],
      ]);
    },
  );

  it('skips the permitted issuance secret only under the single-reveal disclosure profile', () => {
    const revealed = { kind: 'revealed', credentialId, secret: issuanceSecret };
    expect(secretMaterialPaths(revealed, ISSUANCE_SECRET_SINGLE_REVEAL_PROFILE)).toEqual([]);
    expect(secretMaterialPaths(revealed)).toEqual([['secret']]);
  });
});
