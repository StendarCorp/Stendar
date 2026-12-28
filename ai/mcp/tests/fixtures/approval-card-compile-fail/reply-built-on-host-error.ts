import type { StendarReply } from '../../../src/approval-card-page/rulings.js';

export const replyBuiltOnHostError: StendarReply = {
  tool: 'stendar_approval_card_answer',
  outcome: 'succeeded',
  card: { kind: 'not_decided', reason: 'not_sent' },
  next: { command: 'stendar proposals decide act_1' },
};
