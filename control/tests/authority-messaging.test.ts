import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { describeScopedOperation, listScopedOperations } from '@stendar/control/contracts/assembly';
import {
  MESSAGING_CHANNEL_CANCEL_OPERATION,
  MESSAGING_CHANNEL_CONFIRM_OPERATION,
  MESSAGING_CHANNEL_CONNECT_OPERATION,
  MESSAGING_CHANNEL_CREDENTIAL_REPLACE_OPERATION,
  MESSAGING_CHANNEL_DISCONNECT_OPERATION,
  MESSAGING_CHANNELS_READ_OPERATION,
  MESSAGING_DECISION_SETTINGS_CHANGE_OPERATION,
  MESSAGING_READ_SCOPE,
  MESSAGING_DECISION_SETTINGS_REDUCE_OPERATION,
  messagingWeaknessStatementRevision,
  MessagingChannelIdSchema,
  MessagingDecisionSettingsSchema,
  messagingDecisionOffer,
  messagingDecisionSettingsMaterial,
  messagingDecisionSettingsIsReduction,
  messagingOfferOutcomes,
  messagingReferenceHash,
  messagingStartCodeHash,
  messagingWeaknessStatement,
  mintMessagingDecisionReference,
  MESSAGING_START_CODE_MINT_ATTEMPTS,
  mintMessagingStartCode,
  type MessagingDecisionSettings,
  type MessagingDecisionSettingsOperation,
} from '@stendar/control/authority/messaging';
import { DecimalSchema } from '@stendar/control/contracts';
import { humanId } from '@stendar/control/identity';
import { makeMessagingOperationComposition } from '@stendar/control/authority/messaging/operations';
import {
  NonHumanCredentialPrincipalContextSchema,
  OperationIdSchema,
  VerifiedPrincipalContextSchema,
} from '@stendar/control/contracts/domain-envelopes';

const humanPrincipal = VerifiedPrincipalContextSchema.parse({
  kind: 'human-session',
  humanId: 'human_01',
  authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
  runtimeInstanceId: 'runtime_01',
  sessionId: 'session_01',
  authenticatedAt: '2026-10-25T00:00:00.000Z',
  authorityEpoch: 1,
  workspaceId: 'workspace_01',
  scopes: [],
});

const agentPrincipal = NonHumanCredentialPrincipalContextSchema.parse({
  kind: 'non-human-credential',
  principalId: 'agent_01',
  principalKind: 'agent',
  credentialId: 'credential_01',
  expiresAt: '2026-10-26T00:00:00.000Z',
  revocationVersion: 1,
  workspaceId: 'workspace_01',
  scopes: ['messaging:manage', 'messaging:read', 'audit:read'],
});

const messagingOperationIds: readonly string[] = [
  MESSAGING_CHANNEL_CONNECT_OPERATION,
  MESSAGING_CHANNEL_CONFIRM_OPERATION,
  MESSAGING_CHANNEL_CANCEL_OPERATION,
  MESSAGING_CHANNEL_CREDENTIAL_REPLACE_OPERATION,
  MESSAGING_CHANNEL_DISCONNECT_OPERATION,
  MESSAGING_CHANNELS_READ_OPERATION,
  MESSAGING_DECISION_SETTINGS_CHANGE_OPERATION,
  MESSAGING_DECISION_SETTINGS_REDUCE_OPERATION,
];

const unusedProgram = () => Effect.die(new Error('the program is not reached by discovery'));

const unusedReaders = {
  decidingHumanOf: () => Promise.reject(new Error('no deciding human is read by discovery')),
};

const composition = (
  read: Parameters<typeof makeMessagingOperationComposition>[0]['read'] = unusedProgram,
  readers: Parameters<typeof makeMessagingOperationComposition>[1] = unusedReaders,
) =>
  makeMessagingOperationComposition(
    {
      connect: unusedProgram,
      confirm: unusedProgram,
      cancel: unusedProgram,
      replaceCredential: unusedProgram,
      disconnect: unusedProgram,
      read,
      observeChannelVersion: unusedProgram,
      changeDecisionSettings: unusedProgram,
    },
    readers,
  );

const zeroBytes = (size: number) => new Uint8Array(size);

const scriptedBytes = (sequence: readonly string[]) => {
  const remaining = [...sequence];
  return (size: number) => {
    const next = remaining.shift();
    if (next === undefined) throw new Error('the scripted random source is exhausted');
    const bytes = Buffer.from(next, 'hex');
    if (bytes.byteLength !== size) throw new Error(`expected a request for ${bytes.byteLength}`);
    return new Uint8Array(bytes);
  };
};

describe('messaging start codes', () => {
  it('mints 128 random bits as 22 base64url characters and keeps the SHA-256 of the code as its stored hash', () => {
    expect(Effect.runSync(mintMessagingStartCode(zeroBytes))).toEqual({
      code: 'AAAAAAAAAAAAAAAAAAAAAA',
      codeHash: '8a5bdb4cc15164126c6ef2668de9dd240d299ce6397a42c95a9411b93d080ed8',
    });
    expect(messagingStartCodeHash('ABCDEFGHJKMNPQRSTVWX-A')).toBe(
      '4cc3a7e0baefe135e677b1dc30c56ef52b73635ed263cb61d64d03dffbe765c3',
    );
  });

  const secretLookingCode = 'ABCDEFGHJKMNPQRSTVWX-A';
  const secretLookingDraw = Buffer.from(secretLookingCode, 'base64url').toString('hex');

  it('draws fresh bits instead of returning a code that the operation output scan would refuse as secret material', () => {
    expect(
      Effect.runSync(mintMessagingStartCode(scriptedBytes([secretLookingDraw, '0'.repeat(32)])))
        .code,
    ).toBe('AAAAAAAAAAAAAAAAAAAAAA');
  });

  it('stops after eight draws that all look like secret material, with a typed failure instead of drawing forever', () => {
    let draws = 0;
    const secretLooking = (size: number): Uint8Array => {
      draws += 1;
      return Uint8Array.from(Buffer.from(secretLookingDraw, 'hex').subarray(0, size));
    };

    expect(Effect.runSync(Effect.flip(mintMessagingStartCode(secretLooking)))).toMatchObject({
      _tag: 'MessagingStartCodeExhausted',
      attempts: MESSAGING_START_CODE_MINT_ATTEMPTS,
    });
    expect(draws).toBe(MESSAGING_START_CODE_MINT_ATTEMPTS);
  });
});

describe('messaging operation visibility', () => {
  it('shows the eight messaging operations to the enrolled human and only the channels read to an agent principal', () => {
    const { registry } = composition();
    const humanIds = listScopedOperations(registry, humanPrincipal, []).map(
      (operation) => operation.operationId,
    );
    const agentIds = listScopedOperations(registry, agentPrincipal, []).map(
      (operation) => operation.operationId,
    );
    expect([...humanIds].sort()).toEqual([...messagingOperationIds].sort());
    expect(agentIds).toEqual([MESSAGING_CHANNELS_READ_OPERATION]);
    for (const operationId of messagingOperationIds) {
      if (operationId === MESSAGING_CHANNELS_READ_OPERATION) continue;
      expect(
        describeScopedOperation(registry, OperationIdSchema.parse(operationId), agentPrincipal, []),
      ).toBeUndefined();
      expect(registry.resolve(OperationIdSchema.parse(operationId))?.contract.access).toMatchObject(
        { audience: 'human', principalClass: 'human-session' },
      );
    }
  });

  it('lets an agent read channels only with the messaging:read scope, and as a read that changes nothing', () => {
    const contract = composition().registry.resolve(
      OperationIdSchema.parse(MESSAGING_CHANNELS_READ_OPERATION),
    )?.contract;
    expect(contract?.access.requiredScopes).toEqual([MESSAGING_READ_SCOPE]);
    expect(contract?.stateEffect).toEqual({ kind: 'read' });
    expect(contract?.authorityEffect).toEqual({ kind: 'neither' });
  });

  it("reads the channels of the human who decided an agent's credential when that agent asks", async () => {
    const readFor: string[] = [];
    const { registry } = composition(
      ({ humanId }) =>
        Effect.sync(() => {
          readFor.push(humanId);
          return [];
        }),
      {
        decidingHumanOf: (principal) =>
          Promise.resolve(
            principal.principalId === agentPrincipal.principalId
              ? humanId('human_deciding')
              : humanId('human_other'),
          ),
      },
    );
    const definition = registry.resolve(OperationIdSchema.parse(MESSAGING_CHANNELS_READ_OPERATION));
    expect(await definition?.handler({}, agentPrincipal)).toEqual({
      kind: 'channels',
      channels: [],
    });
    expect(await definition?.handler({}, humanPrincipal)).toEqual({
      kind: 'channels',
      channels: [],
    });
    expect(readFor).toEqual(['human_deciding', 'human_01']);
  });

  it.each([MESSAGING_CHANNEL_CONNECT_OPERATION, MESSAGING_CHANNEL_CREDENTIAL_REPLACE_OPERATION])(
    'marks the bot token as a write-only secret input of %s',
    (operationId) => {
      const published = composition().registry.describe(OperationIdSchema.parse(operationId));
      expect(published?.inputJsonSchema).toMatchObject({
        properties: { botToken: { type: 'string', writeOnly: true } },
      });
    },
  );
});

describe('messaging credential replace input', () => {
  const replaceInput = composition().registry.resolve(
    OperationIdSchema.parse(MESSAGING_CHANNEL_CREDENTIAL_REPLACE_OPERATION),
  )?.contract.input;
  const channelId = `mch_${'c'.repeat(32)}`;
  const botToken = 'bot token placeholder';

  it('accepts a replace that carries a replace request ID of mrq_ and 32 lowercase hex digits', () => {
    expect(
      replaceInput?.safeParse({ channelId, botToken, replaceRequestId: `mrq_${'0a'.repeat(16)}` })
        .success,
    ).toBe(true);
  });

  it.each([
    ['no replace request ID', {}],
    ['a null replace request ID', { replaceRequestId: null }],
    ['another prefix', { replaceRequestId: `req_${'a'.repeat(32)}` }],
    ['uppercase hex digits', { replaceRequestId: `mrq_${'A'.repeat(32)}` }],
    ['31 hex digits', { replaceRequestId: `mrq_${'a'.repeat(31)}` }],
    ['a trailing newline', { replaceRequestId: `mrq_${'a'.repeat(32)}\n` }],
  ])('refuses a replace with %s', (_case, replaceRequestId) => {
    expect(replaceInput?.safeParse({ channelId, botToken, ...replaceRequestId }).success).toBe(
      false,
    );
  });
});

const notify: MessagingDecisionSettings = { kind: 'notify' };
const reject: MessagingDecisionSettings = { kind: 'reject' };
const approveUpTo = (
  cap: string,
): Extract<MessagingDecisionSettings, { readonly kind: 'approve_and_reject' }> => ({
  kind: 'approve_and_reject',
  cap: { kind: 'bounded', amount: DecimalSchema.parse(cap) },
});
const approveWithoutLimit: MessagingDecisionSettings = {
  kind: 'approve_and_reject',
  cap: { kind: 'unbounded' },
};

describe('messaging decision settings', () => {
  it.each([
    ['notify', { kind: 'notify' }, true],
    ['reject', { kind: 'reject' }, true],
    [
      'approve and reject under a cap of 1000',
      { kind: 'approve_and_reject', cap: { kind: 'bounded', amount: '1000' } },
      true,
    ],
    [
      'a fractional cap',
      { kind: 'approve_and_reject', cap: { kind: 'bounded', amount: '0.01' } },
      true,
    ],
    [
      'approve and reject with no per-action limit',
      { kind: 'approve_and_reject', cap: { kind: 'unbounded' } },
      true,
    ],
    ['approve and reject without a cap', { kind: 'approve_and_reject' }, false],
    ['a bare amount as the cap', { kind: 'approve_and_reject', cap: '1000' }, false],
    [
      'a bounded cap without an amount',
      { kind: 'approve_and_reject', cap: { kind: 'bounded' } },
      false,
    ],
    [
      'an unbounded cap with an amount',
      { kind: 'approve_and_reject', cap: { kind: 'unbounded', amount: '1000' } },
      false,
    ],
    ['a zero cap', { kind: 'approve_and_reject', cap: { kind: 'bounded', amount: '0' } }, false],
    [
      'a negative cap',
      { kind: 'approve_and_reject', cap: { kind: 'bounded', amount: '-5' } },
      false,
    ],
    [
      'a cap with a trailing zero',
      { kind: 'approve_and_reject', cap: { kind: 'bounded', amount: '10.50' } },
      false,
    ],
    [
      'a cap given as a number',
      { kind: 'approve_and_reject', cap: { kind: 'bounded', amount: 1000 } },
      false,
    ],
    ['notify with a cap', { kind: 'notify', cap: { kind: 'bounded', amount: '1000' } }, false],
    ['reject with a cap', { kind: 'reject', cap: { kind: 'unbounded' } }, false],
    ['an unknown mode', { kind: 'approve' }, false],
  ])('parses %s as decision settings: %s', (_label, settings, valid) => {
    expect(MessagingDecisionSettingsSchema.safeParse(settings).success).toBe(valid);
  });

  it.each([
    ['notify to notify', notify, notify, true],
    ['reject to notify', reject, notify, true],
    ['approve and reject to reject', approveUpTo('1000'), reject, true],
    ['approve and reject to notify', approveUpTo('1000'), notify, true],
    ['a lower cap', approveUpTo('1000'), approveUpTo('999.99'), true],
    ['the same cap', approveUpTo('1000'), approveUpTo('1000'), true],
    ['notify to reject', notify, reject, false],
    ['reject to approve and reject', reject, approveUpTo('1'), false],
    ['notify to approve and reject', notify, approveUpTo('1'), false],
    ['a higher cap', approveUpTo('1000'), approveUpTo('1000.01'), false],
    ['no limit to a cap', approveWithoutLimit, approveUpTo('1000'), true],
    ['no limit to no limit', approveWithoutLimit, approveWithoutLimit, true],
    ['no limit to reject', approveWithoutLimit, reject, true],
    ['a cap to no limit', approveUpTo('1000'), approveWithoutLimit, false],
    ['reject to no limit', reject, approveWithoutLimit, false],
  ])(
    'treats %s as a reduction only when the new settings allow nothing the current ones do not',
    (_label, current, next, reduces) => {
      expect(messagingDecisionSettingsIsReduction({ current, next })).toBe(reduces);
    },
  );

  it.each([
    ['notify', notify, '10', true, { kind: 'none' }],
    ['reject', reject, '10', true, { kind: 'reject', approve: 'not_offered' }],
    ['a plan under the cap', approveUpTo('1000'), '999.99', true, { kind: 'approve_and_reject' }],
    ['a plan equal to the cap', approveUpTo('1000'), '1000', true, { kind: 'approve_and_reject' }],
    [
      'a plan above the cap',
      approveUpTo('1000'),
      '1000.000000000000000001',
      true,
      { kind: 'reject', approve: 'above_cap' },
    ],
    [
      'any plan under no per-action limit',
      approveWithoutLimit,
      '1000000000000',
      true,
      { kind: 'approve_and_reject' },
    ],
    [
      'a plan under no per-action limit whose notice cannot show every terms line',
      approveWithoutLimit,
      '10',
      false,
      { kind: 'reject', approve: 'not_offered' },
    ],
    [
      'a plan under the cap whose notice cannot show every terms line',
      approveUpTo('1000'),
      '10',
      false,
      { kind: 'reject', approve: 'not_offered' },
    ],
  ])(
    'offers for %s the outcomes the mode and an inclusive cap allow',
    (_label, settings, notional, showsEveryTermsLine, offer) => {
      expect(
        messagingDecisionOffer({
          settings,
          worstCaseNotional: DecimalSchema.parse(notional),
          showsEveryTermsLine,
        }),
      ).toEqual(offer);
    },
  );

  it('lists the outcomes each offer carries, Approve only with Reject', () => {
    expect(messagingOfferOutcomes({ kind: 'none' })).toEqual([]);
    expect(messagingOfferOutcomes({ kind: 'reject', approve: 'above_cap' })).toEqual(['reject']);
    expect(messagingOfferOutcomes({ kind: 'approve_and_reject' })).toEqual(['approve', 'reject']);
  });
});

const statementBody =
  'Telegram decisions are weaker than the CLI. A tap proves only that someone with access to your Telegram account tapped. Telegram can read these messages. Anyone who holds your bot token can read them, block them, send messages as your bot, and may be able to change what a sent message says. If Telegram is signed in on the computer where Stendar runs, an AI agent on that computer can tap Approve for you, so Telegram adds no protection.';

const phoneStatementBody =
  'Phone decisions are weaker than the CLI. You decide in a browser on the phone, on a page the relay host serves. The relay forwards only encrypted frames and cannot read them, but a relay host that serves a hostile page can read what Stendar sends the phone and show you terms that are not the ones Stendar sent. An approval needs a signature from the one passkey this phone registered, and the page says a person unlocked it. Stendar cannot check that claim, and it cannot tell a passkey the phone holds from one a page made up: the first passkey to register is the one it trusts, so a relay host that serves a hostile page can register its own and approve up to the cap with nobody there. Register the passkey yourself as soon as you pair, and check when it was registered with stendar relay devices list. A rejection and a stop need no passkey, so anyone holding the unlocked phone, and a hostile page, can reject a proposal or stop everything.';

describe('messaging weakness statement', () => {
  it('is revision 2 for Telegram and states the cap in USD worst-case notional per action when approvals are on', () => {
    expect(messagingWeaknessStatementRevision('telegram')).toBe(2);
    expect(messagingWeaknessStatement({ kind: 'telegram', settings: approveUpTo('1000') })).toBe(
      `${statementBody} Approvals from Telegram are limited to 1000 USD worst-case notional per action.`,
    );
  });

  it('states that approvals have no per-action limit when the cap is unbounded', () => {
    expect(messagingWeaknessStatement({ kind: 'telegram', settings: approveWithoutLimit })).toBe(
      `${statementBody} Approvals from Telegram have no per-action limit.`,
    );
  });

  it('leaves out the cap sentence for mode reject under the same revision', () => {
    expect(messagingWeaknessStatement({ kind: 'telegram', settings: { kind: 'reject' } })).toBe(
      statementBody,
    );
  });

  it('says what a paired phone is instead, under its own revision', () => {
    expect(messagingWeaknessStatementRevision('paired-phone')).toBe(1);
    expect(
      messagingWeaknessStatement({ kind: 'paired-phone', settings: approveUpTo('1000') }),
    ).toBe(
      `${phoneStatementBody} Approvals from this phone are limited to 1000 USD worst-case notional per action.`,
    );
    expect(messagingWeaknessStatement({ kind: 'paired-phone', settings: { kind: 'reject' } })).toBe(
      phoneStatementBody,
    );
    expect(
      messagingWeaknessStatement({ kind: 'paired-phone', settings: approveWithoutLimit }),
    ).toBe(`${phoneStatementBody} Approvals from this phone have no per-action limit.`);
  });
});

const channelId = MessagingChannelIdSchema.parse(`mch_${'1'.repeat(32)}`);

describe('messaging decision settings challenge material', () => {
  it('binds the channel version, the weakness revision, and the SHA-256 of the canonical operation, channel, and settings in eight words', () => {
    const digest = '2735ce0a070bacf04027a7be7c17ce1997dd52102d95c65c57800cdca9da3b26';
    const words = Object.fromEntries(
      Array.from({ length: 8 }, (_, index) => [
        `digest${String(index)}`,
        Number.parseInt(digest.slice(index * 8, index * 8 + 8), 16),
      ]),
    );
    expect(
      messagingDecisionSettingsMaterial({
        operation: MESSAGING_DECISION_SETTINGS_CHANGE_OPERATION,
        channelId,
        channelVersion: 3,
        settings: approveUpTo('1000'),
        weaknessRevision: 2,
      }),
    ).toEqual({ channelVersion: 3, weaknessRevision: 2, ...words });
  });

  it('differs between the change and reduce operations and between two caps', () => {
    const material = (operation: MessagingDecisionSettingsOperation, cap: string) =>
      messagingDecisionSettingsMaterial({
        operation,
        channelId,
        channelVersion: 3,
        settings: approveUpTo(cap),
        weaknessRevision: 2,
      });
    const change = material(MESSAGING_DECISION_SETTINGS_CHANGE_OPERATION, '1000');
    expect(material(MESSAGING_DECISION_SETTINGS_REDUCE_OPERATION, '1000')).not.toEqual(change);
    expect(material(MESSAGING_DECISION_SETTINGS_CHANGE_OPERATION, '1000.5')).not.toEqual(change);
    expect(
      messagingDecisionSettingsMaterial({
        operation: MESSAGING_DECISION_SETTINGS_CHANGE_OPERATION,
        channelId,
        channelVersion: 3,
        settings: approveWithoutLimit,
        weaknessRevision: 2,
      }),
    ).not.toEqual(change);
  });
});

describe('messaging decision references', () => {
  it('mints 128 random bits as 22 base64url characters and keeps the SHA-256 of the reference as its stored hash', () => {
    const minted = mintMessagingDecisionReference((size) =>
      Uint8Array.from({ length: size }, (_, index) => index),
    );
    expect(minted).toEqual({
      reference: 'AAECAwQFBgcICQoLDA0ODw',
      referenceHash: messagingReferenceHash('AAECAwQFBgcICQoLDA0ODw'),
    });
    expect(messagingReferenceHash('AAAAAAAAAAAAAAAAAAAAAA')).toBe(
      '8a5bdb4cc15164126c6ef2668de9dd240d299ce6397a42c95a9411b93d080ed8',
    );
  });
});
