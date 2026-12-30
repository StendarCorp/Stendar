import { describe, expect, it } from 'vitest';

import {
  TelegramCallbackQueryIdSchema,
  answerCallbackQueryRequest,
  type TelegramTapAnswer,
} from '../../harness/messaging/src/index.ts';
import { readDocsPage } from './docs-pages.ts';

const answers = {
  approved: true,
  rejected: true,
  already_decided: true,
  reference_retired: true,
  action_stale: true,
  approval_expired: true,
  not_allowed: true,
  emergency_stop: true,
  clock_uncertain: true,
  refused: true,
} as const satisfies Readonly<Record<TelegramTapAnswer, true>>;

const isAnswer = (value: string): value is TelegramTapAnswer => value in answers;

const callbackQueryId = TelegramCallbackQueryIdSchema.parse('4382bfdwdsb323b2d9');

const sentAnswer = (answer: TelegramTapAnswer): unknown => {
  const request = answerCallbackQueryRequest({ callbackQueryId, answer });
  if (request.kind !== 'post_json') throw new Error('expected a request with a body');
  return JSON.parse(request.body);
};

describe('the Telegram guide', () => {
  const codeSpans = [...readDocsPage('guides/telegram-decisions.md').matchAll(/`([^`\n]+)`/gu)];
  const documented = codeSpans.map(([, text]) => ({ callback_query_id: callbackQueryId, text }));

  it.each(Object.keys(answers).filter(isAnswer))('explains the answer to a tap: %s', (answer) => {
    expect(documented).toContainEqual(sentAnswer(answer));
  });
});
