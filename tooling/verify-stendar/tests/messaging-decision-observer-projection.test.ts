import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TelegramFixtureRecord } from '@stendar/verification-venue/telegram';
import { Schema } from 'effect';
import { afterEach, expect, it, vi } from 'vitest';
import { runVerifier } from '../src/runner.js';
import type { ScenarioContext, ScenarioModule } from '../src/types.js';
import {
  createMessagingObserverProjection,
  messageAfter,
  enrolledMessages,
  messagingDecisionScenario,
} from '../src/scenarios/messaging-decision.js';

const observerArtifactSchema = Schema.Struct({
  phase: Schema.Unknown,
  sequence: Schema.Unknown,
  relativeReadInterval: Schema.Unknown,
  deadlineRelation: Schema.Unknown,
  messages: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
  webhookPresent: Schema.Unknown,
  runtimeConflict: Schema.Unknown,
  readError: Schema.Unknown,
  sanitizerFailure: Schema.Unknown,
  truncated: Schema.Unknown,
  clockUncertain: Schema.Unknown,
  inconclusive: Schema.Unknown,
});

const readArtifact = (body: string | undefined): typeof observerArtifactSchema.Type => {
  if (body === undefined) {
    throw new Error('missing observer artifact');
  }
  return Schema.decodeUnknownSync(observerArtifactSchema, { onExcessProperty: 'preserve' })(
    JSON.parse(body),
  );
};

it('projects a complete paused notice to private diagnostic evidence without serializing fixture identity, content, or credentials', () => {
  const writes: string[] = [];
  const observer = createMessagingObserverProjection((_name, body) => {
    writes.push(body);
  });
  const record: TelegramFixtureRecord = {
    requests: [],
    counters: {
      getMe: 0,
      getWebhookInfo: 0,
      getUpdates: 0,
      sendMessage: 0,
      editMessageText: 0,
      answerCallbackQuery: 0,
    },
    faultUses: [],
    callbackQueries: [],
    updates: [],
    conditions: { webhookUrl: 'https://private.invalid/SECRET_WEBHOOK', competingPoller: false },
    messages: [
      {
        chatId: 4_400_001,
        messageId: 918273,
        text: "PRIVATE_CONTENT Telegram decisions are paused because someone else may hold this bot's token. stendar messaging telegram token replace stendar proposals list",
        buttons: [],
        protectContent: true,
        linkPreviewDisabled: true,
        sentAt: 'PRIVATE_TIME',
        editedAt: null,
      },
      {
        chatId: 77,
        messageId: 999999,
        text: 'SECRET_OTHER_CHAT',
        buttons: [['SECRET_CALLBACK']],
        protectContent: false,
        linkPreviewDisabled: null,
        sentAt: 'PRIVATE_TIME',
        editedAt: null,
      },
    ],
  };
  observer.begin(30_000);
  observer.read({ record, previousMessageId: 918272, startedAt: 100, finishedAt: 120 });
  observer.expiry();
  expect(writes).toHaveLength(1);
  const artifact = readArtifact(writes[0]);
  expect(artifact.messages).toEqual([
    {
      ordinal: 1,
      newerThanBaseline: true,
      latest: true,
      buttonCount: 0,
      edited: false,
      pausedWarning: true,
      tokenReplaceCommand: true,
      proposalListCommand: true,
      firstCompleteInterval: { start: 100, end: 120 },
    },
  ]);
  expect(artifact.relativeReadInterval).toEqual({ start: 100, end: 120 });
  expect(artifact.deadlineRelation).toBe('before');
  expect(artifact.webhookPresent).toBe(true);
  expect(artifact.inconclusive).toBe(true);
  expect(Object.keys(artifact).sort()).toEqual([
    'clockUncertain',
    'deadlineRelation',
    'inconclusive',
    'messages',
    'phase',
    'readError',
    'relativeReadInterval',
    'runtimeConflict',
    'sanitizerFailure',
    'sequence',
    'truncated',
    'webhookPresent',
  ]);
  for (const forbidden of [
    'PRIVATE_',
    'SECRET_',
    '918273',
    '918272',
    '4400001',
    '999999',
    'chatId',
    'messageId',
    'text',
    'callbackData',
    'tokenSha256',
  ]) {
    expect(writes[0]).not.toContain(forbidden);
  }
});

afterEach(() => vi.useRealTimers());

const emptyRecord = (): TelegramFixtureRecord => ({
  requests: [],
  counters: {
    getMe: 0,
    getWebhookInfo: 0,
    getUpdates: 0,
    sendMessage: 0,
    editMessageText: 0,
    answerCallbackQuery: 0,
  },
  faultUses: [],
  callbackQueries: [],
  updates: [],
  conditions: { webhookUrl: null, competingPoller: false },
  messages: [],
});

it('observes for thirty seconds every hundred milliseconds, looks once more at the end and records expiry', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const reads: number[] = [];
  const writes: string[] = [];
  const projection = createMessagingObserverProjection((_name, body) => {
    writes.push(body);
  });
  const result = messageAfter(
    { signal: new AbortController().signal },
    {
      readRecord: async () => {
        reads.push(Date.now());
        return emptyRecord();
      },
    },
    1,
    () => false,
    projection,
  );
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await result).toBeNull();
  expect(reads).toHaveLength(301);
  expect(reads.slice(0, 3)).toEqual([0, 100, 200]);
  expect(reads.at(-1)).toBe(30_000);
  expect(writes).toHaveLength(1);
  expect(readArtifact(writes[0])).toMatchObject({
    phase: 'observer_expiry',
    deadlineRelation: 'after',
  });
});

it('preserves a successful late-read return and marks its diagnostic timing inconclusive', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const record = emptyRecord();
  const message = {
    chatId: 4_400_001,
    messageId: 2,
    text: 'synthetic',
    buttons: [],
    protectContent: true,
    linkPreviewDisabled: true,
    sentAt: 'synthetic',
    editedAt: null,
  };
  const writes: string[] = [];
  const projection = createMessagingObserverProjection((_name, body) => {
    writes.push(body);
  });
  let reads = 0;
  const result = await messageAfter(
    { signal: new AbortController().signal },
    {
      readRecord: async () => {
        reads += 1;
        vi.setSystemTime(31_000);
        return { ...record, messages: [message] };
      },
    },
    1,
    () => true,
    projection,
  );
  expect(result).toBe(message);
  expect(reads).toBe(1);
  expect(writes).toEqual([]);
  await enrolledMessages(
    { readRecord: async () => ({ ...record, messages: [message] }) },
    {
      projection,
      previousMessageId: 1,
      phase: 'before_token_replace',
      channel: { conflict: { kind: 'none' } },
    },
  );
  expect(readArtifact(writes[0]).inconclusive).toBe(true);
  expect(readArtifact(writes[0]).runtimeConflict).toEqual({ kind: 'none' });
});

it('preserves fixture read rejection without serializing the error or requesting another read', async () => {
  const failure = new Error('SECRET_ERROR_AND_TOKEN');
  const writes: string[] = [];
  const projection = createMessagingObserverProjection((_name, body) => {
    writes.push(body);
  });
  let reads = 0;
  await expect(
    messageAfter(
      { signal: new AbortController().signal },
      {
        readRecord: async () => {
          reads += 1;
          throw failure;
        },
      },
      1,
      () => false,
      projection,
    ),
  ).rejects.toBe(failure);
  expect(reads).toBe(1);
  expect(writes).toHaveLength(1);
  expect(readArtifact(writes[0]).readError).toBe(true);
  expect(readArtifact(writes[0]).inconclusive).toBe(true);
  expect(writes[0]).not.toContain('SECRET_');
});

it('bounds message overflow to inconclusive evidence without exposing identifiers', () => {
  const writes: string[] = [];
  const projection = createMessagingObserverProjection((_name, body) => {
    writes.push(body);
  });
  const record = emptyRecord();
  projection.begin(30_000);
  projection.read({
    record: {
      ...record,
      messages: Array.from({ length: 65 }, (_, i) => ({
        chatId: 4_400_001,
        messageId: 900000 + i,
        text: 'SECRET_TEXT',
        buttons: [],
        protectContent: true,
        linkPreviewDisabled: true,
        sentAt: 'SECRET_TIMESTAMP',
        editedAt: null,
      })),
    },
    previousMessageId: 0,
    startedAt: 0,
    finishedAt: 1,
  });
  projection.expiry();
  const artifact = readArtifact(writes[0]);
  expect(artifact.truncated).toBe(true);
  expect(artifact.inconclusive).toBe(true);
  expect(artifact.messages.length).toBeLessThanOrEqual(64);
  expect(Buffer.byteLength(writes[0]!, 'utf8')).toBeLessThanOrEqual(16 * 1024);
  expect(writes[0]).not.toContain('SECRET_');
  expect(writes[0]).not.toContain('900000');
});

it('keeps unavailable cached state inconclusive after a later valid conflict observation', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const writes: string[] = [];
  const projection = createMessagingObserverProjection((_name, body) => {
    writes.push(body);
  });
  projection.begin(30_000);
  const complete = {
    chatId: 4_400_001,
    messageId: 912345,
    text: "Telegram decisions are paused because someone else may hold this bot's token. stendar messaging telegram token replace stendar proposals list",
    buttons: [] as string[][],
    protectContent: true,
    linkPreviewDisabled: true,
    sentAt: 'SECRET_TIME',
    editedAt: null as string | null,
  };
  const current = { ...emptyRecord(), messages: [complete] };
  const readRecord = vi.fn(async () => current);
  await enrolledMessages({ readRecord }, { projection, previousMessageId: 1 });
  await enrolledMessages(
    { readRecord },
    { projection, previousMessageId: 1, phase: 'before_token_replace', channel: null },
  );
  expect(readArtifact(writes[0]).inconclusive).toBe(true);
  expect(readArtifact(writes[0]).runtimeConflict).toEqual({ kind: 'unavailable' });
  await enrolledMessages(
    { readRecord },
    {
      projection,
      previousMessageId: 1,
      phase: 'before_token_replace',
      channel: {
        version: 817263,
        secret: 'SECRET_CHANNEL',
        conflict: { kind: 'detected', reason: 'webhook_set', detectedAt: 'SECRET_TIME' },
      },
    },
  );
  const artifact = readArtifact(writes[1]);
  expect(artifact.inconclusive).toBe(true);
  expect(artifact.runtimeConflict).toEqual({ kind: 'detected', reason: 'webhook_set' });
  expect(artifact.messages[0]?.ordinal).toBe(1);
  expect(artifact.messages[0]?.firstCompleteInterval).toEqual({ start: 0, end: 0 });
  expect(readRecord).toHaveBeenCalledTimes(3);
  expect(writes.join('')).not.toContain('SECRET_');
  expect(writes.join('')).not.toContain('817263');
  expect(writes.join('')).not.toContain('912345');
});

it('rejects invalid cached conflict variants without serializing their arbitrary fields', async () => {
  for (const conflict of [
    { kind: 'detected' },
    { kind: 'none', reason: 'webhook_set' },
    { kind: 'detected', reason: 'SECRET_REASON' },
  ]) {
    const writes: string[] = [];
    const projection = createMessagingObserverProjection((_name, body) => {
      writes.push(body);
    });
    projection.begin(Date.now() + 30_000);
    await enrolledMessages(
      { readRecord: async () => emptyRecord() },
      { projection, previousMessageId: 1, phase: 'before_token_replace', channel: { conflict } },
    );
    const artifact = readArtifact(writes[0]);
    expect(artifact.sanitizerFailure).toBe(true);
    expect(artifact.inconclusive).toBe(true);
    expect(artifact.runtimeConflict).toEqual({ kind: 'unavailable' });
    expect(writes[0]).not.toContain('SECRET_');
  }
});

it('propagates the final diagnostic writer failure through the actual pre-replacement read', async () => {
  const failure = new Error('writer unavailable');
  const projection = createMessagingObserverProjection(() => {
    throw failure;
  });
  projection.begin(Date.now() + 30_000);
  const readRecord = vi.fn(async () => emptyRecord());
  await expect(
    enrolledMessages(
      { readRecord },
      {
        projection,
        previousMessageId: 1,
        phase: 'before_token_replace',
        channel: { conflict: { kind: 'none' } },
      },
    ),
  ).rejects.toBe(failure);
  expect(readRecord).toHaveBeenCalledTimes(1);
});

it('does not classify an empty keyboard row as a complete buttonless notice', async () => {
  const writes: string[] = [];
  const projection = createMessagingObserverProjection((_name, body) => {
    writes.push(body);
  });
  projection.begin(Date.now() + 30_000);
  const record = emptyRecord();
  await enrolledMessages(
    {
      readRecord: async () => ({
        ...record,
        messages: [
          {
            chatId: 4_400_001,
            messageId: 2,
            text: "Telegram decisions are paused because someone else may hold this bot's token. stendar messaging telegram token replace stendar proposals list",
            buttons: [[]],
            protectContent: true,
            linkPreviewDisabled: true,
            sentAt: 'synthetic',
            editedAt: null,
          },
        ],
      }),
    },
    {
      projection,
      previousMessageId: 1,
      phase: 'before_token_replace',
      channel: { conflict: { kind: 'none' } },
    },
  );
  expect(readArtifact(writes[0]).messages[0]?.firstCompleteInterval).toBeNull();
});

it('keeps unavailable expiry evidence inconclusive after a later complete cached state', async () => {
  const writes: string[] = [];
  const projection = createMessagingObserverProjection((_name, body) => {
    writes.push(body);
  });
  projection.begin(Date.now() + 30_000);
  projection.expiry();
  await enrolledMessages(
    { readRecord: async () => emptyRecord() },
    {
      projection,
      previousMessageId: 1,
      phase: 'before_token_replace',
      channel: { conflict: { kind: 'none' } },
    },
  );
  expect(writes.map((body) => readArtifact(body).inconclusive)).toEqual([true, true]);
});

it('keeps a first-read rollback at a positive epoch inconclusive at a later valid checkpoint', async () => {
  vi.useFakeTimers();
  const origin = 1_000_000;
  vi.setSystemTime(origin);
  const writes: string[] = [];
  const projection = createMessagingObserverProjection((_name, body) => {
    writes.push(body);
  });
  projection.begin(origin + 30_000);
  const complete = {
    chatId: 4_400_001,
    messageId: 2,
    text: "Telegram decisions are paused because someone else may hold this bot's token. stendar messaging telegram token replace stendar proposals list",
    buttons: [] as string[][],
    protectContent: true,
    linkPreviewDisabled: true,
    sentAt: 'synthetic',
    editedAt: null,
  };
  vi.setSystemTime(origin - 100);
  const readRecord = vi.fn(async () => {
    vi.setSystemTime(origin - 90);
    return { ...emptyRecord(), messages: [complete] };
  });
  await enrolledMessages({ readRecord }, { projection, previousMessageId: 1 });
  expect(writes).toEqual([]);
  vi.setSystemTime(origin + 100);
  await enrolledMessages(
    { readRecord: async () => ({ ...emptyRecord(), messages: [complete] }) },
    {
      projection,
      previousMessageId: 1,
      phase: 'before_token_replace',
      channel: { conflict: { kind: 'none' } },
    },
  );
  const artifact = readArtifact(writes[0]);
  expect(artifact.runtimeConflict).toEqual({ kind: 'none' });
  expect(artifact.readError).toBe(false);
  expect(artifact.sanitizerFailure).toBe(false);
  expect(artifact.truncated).toBe(false);
  expect(artifact.clockUncertain).toBe(true);
  expect(artifact.deadlineRelation).toBe('unknown');
  expect(artifact.inconclusive).toBe(true);
  expect(readRecord).toHaveBeenCalledTimes(1);
});

it('detects overwritten complete content independently of unavailable cached state or edit metadata', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  const writes: string[] = [];
  const projection = createMessagingObserverProjection((_name, body) => {
    writes.push(body);
  });
  projection.begin(Date.now() + 30_000);
  const complete = {
    chatId: 4_400_001,
    messageId: 2,
    text: "Telegram decisions are paused because someone else may hold this bot's token. stendar messaging telegram token replace stendar proposals list",
    buttons: [] as string[][],
    protectContent: true,
    linkPreviewDisabled: true,
    sentAt: 'synthetic',
    editedAt: null,
  };
  let current = { ...emptyRecord(), messages: [complete] };
  const readRecord = vi.fn(async () => current);
  const capture = {
    projection,
    previousMessageId: 1,
    phase: 'before_token_replace' as const,
    channel: { conflict: { kind: 'none' } },
  };
  await enrolledMessages({ readRecord }, capture);
  const clean = readArtifact(writes[0]);
  expect(clean.inconclusive).toBe(false);
  expect(clean.messages[0]?.firstCompleteInterval).toEqual({ start: 0, end: 0 });
  current = { ...current, messages: [{ ...complete, text: 'synthetic replacement content' }] };
  vi.setSystemTime(1_000_100);
  await enrolledMessages({ readRecord }, capture);
  const overwritten = readArtifact(writes[1]);
  expect(overwritten.runtimeConflict).toEqual({ kind: 'none' });
  expect(overwritten.clockUncertain).toBe(false);
  expect(overwritten.readError).toBe(false);
  expect(overwritten.sanitizerFailure).toBe(false);
  expect(overwritten.truncated).toBe(false);
  expect(overwritten.deadlineRelation).toBe('before');
  expect(overwritten.messages[0]?.edited).toBe(false);
  expect(overwritten.messages[0]?.pausedWarning).toBe(false);
  expect(overwritten.messages[0]?.ordinal).toBe(clean.messages[0]?.ordinal);
  expect(overwritten.messages[0]?.firstCompleteInterval).toEqual(
    clean.messages[0]?.firstCompleteInterval,
  );
  expect(overwritten.inconclusive).toBe(true);
  expect(readRecord).toHaveBeenCalledTimes(2);
});

const finalizeMessagingEvidence = async (input: {
  readonly exercise: (context: ScenarioContext) => Promise<void>;
  readonly inspect: (result: Awaited<ReturnType<typeof runVerifier>>) => void;
}): Promise<void> => {
  const directory = mkdtempSync(join(tmpdir(), 'messaging-observer-finalization-'));
  const scenario: ScenarioModule = {
    ...messagingDecisionScenario,
    invariantIds: ['messaging-observer-finalization'],
    daemon: { kind: 'production-entry' },
    phases: {
      mutation: async (context) => {
        for (const name of messagingDecisionScenario.artifacts) {
          if (!name.startsWith('messaging-webhook-')) context.writeEvidence(name, '{}');
        }
        await input.exercise(context);
        return [{ id: 'messaging-observer-finalization', status: 'passed' }];
      },
    },
  };
  try {
    const result = await runVerifier({
      root: join(import.meta.dirname, '..'),
      scenarios: [scenario],
      daemonEntry: join(import.meta.dirname, 'fake-daemon.ts'),
      cliEntry: join(import.meta.dirname, 'fake-cli.ts'),
      evidenceRoot: join(directory, 'evidence'),
      scratchRoot: join(directory, 'scratch'),
      releaseScratch: true,
      suppressMarker: true,
      context: 'local',
      os: 'linux',
    });
    input.inspect(result);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

it('finalizes a successful messaging observation with its required checkpoint and without failure-only diagnostics', async () => {
  await finalizeMessagingEvidence({
    exercise: async (context) => {
      const record: TelegramFixtureRecord = {
        ...emptyRecord(),
        messages: [
          {
            chatId: 4_400_001,
            messageId: 2,
            text: "Telegram decisions are paused because someone else may hold this bot's token. stendar messaging telegram token replace stendar proposals list",
            buttons: [],
            protectContent: true,
            linkPreviewDisabled: true,
            sentAt: 'synthetic',
            editedAt: null,
          },
        ],
      };
      const telegram = { readRecord: async () => record };
      const projection = createMessagingObserverProjection(context.writeEvidence);
      expect(await messageAfter(context, telegram, 1, () => true, projection)).toBe(
        record.messages[0],
      );
      await enrolledMessages(telegram, {
        projection,
        previousMessageId: 1,
        phase: 'before_token_replace',
        channel: { conflict: { kind: 'none' } },
      });
    },
    inspect: (result) => {
      expect(result.summary.scenarios).toEqual([
        {
          name: 'messaging-decision',
          invariants: [{ id: 'messaging-observer-finalization', status: 'passed' }],
        },
      ]);
      expect(result.exitCode).toBe(0);
      expect(existsSync(join(result.evidenceRoot, 'messaging-webhook-observer_expiry.json'))).toBe(
        false,
      );
      expect(
        existsSync(join(result.evidenceRoot, 'messaging-webhook-observer_read_error.json')),
      ).toBe(false);
      const checkpoint: unknown = JSON.parse(
        readFileSync(
          join(result.evidenceRoot, 'messaging-webhook-before_token_replace.json'),
          'utf8',
        ),
      );
      expect(checkpoint).toMatchObject({ phase: 'before_token_replace', inconclusive: false });
    },
  });
});

it('retains produced messaging expiry and read-error diagnostics and redacts leaked secrets during runner finalization', async () => {
  let syntheticSecret = '';
  await finalizeMessagingEvidence({
    exercise: async (context) => {
      syntheticSecret = context.passphrase;
      const projection = createMessagingObserverProjection((name, body) => {
        const diagnostic: unknown = JSON.parse(body);
        context.writeEvidence(name, JSON.stringify({ diagnostic, secret: syntheticSecret }));
      });
      projection.begin(Date.now() + 30_000);
      projection.expiry();
      projection.readFailed();
      await enrolledMessages(
        { readRecord: async () => emptyRecord() },
        {
          projection,
          previousMessageId: 1,
          phase: 'before_token_replace',
          channel: { conflict: { kind: 'none' } },
        },
      );
    },
    inspect: (result) => {
      expect(result.exitCode).toBe(1);
      expect(result.summary.scenarios[0]?.invariants).toEqual([
        {
          id: 'messaging-observer-finalization',
          status: 'failed',
          detail: 'generated secret remained in evidence',
        },
      ]);
      for (const phase of ['observer_expiry', 'observer_read_error']) {
        const text = readFileSync(
          join(result.evidenceRoot, `messaging-webhook-${phase}.json`),
          'utf8',
        );
        const artifact: unknown = JSON.parse(text);
        expect(artifact).toMatchObject({
          diagnostic: { phase, inconclusive: true },
          secret: '[redacted]',
        });
        expect(text).not.toContain(syntheticSecret);
      }
    },
  });
});

it('rejects messaging runner finalization when the required before-token checkpoint is missing', async () => {
  await finalizeMessagingEvidence({
    exercise: async (context) => {
      const projection = createMessagingObserverProjection(context.writeEvidence);
      projection.begin(Date.now() + 30_000);
      projection.expiry();
      projection.readFailed();
    },
    inspect: (result) => {
      expect(result.exitCode).toBe(1);
      expect(result.summary.scenarios[0]?.invariants).toEqual([
        {
          id: 'messaging-observer-finalization',
          status: 'failed',
          detail: 'missing evidence artifact messaging-webhook-before_token_replace.json',
        },
      ]);
      expect(
        existsSync(join(result.evidenceRoot, 'messaging-webhook-before_token_replace.json')),
      ).toBe(false);
    },
  });
});
