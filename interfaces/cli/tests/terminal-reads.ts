import type { TypedAnswer } from './pty-driver.ts';

export const terminalReadPrompt = 'answer: ';
export const drainedMarker = '<<DRAINED>>';

export type ReadEnding =
  | 'settled'
  | 'abandoned'
  | 'cancelled'
  | 'rejected'
  | 'refused'
  | 'answered'
  | 'declined'
  | 'available'
  | 'line'
  | 'secret';

export interface TerminalRead {
  readonly ends: ReadEnding;
  readonly typed: readonly TypedAnswer[];
}

const answerAtPrompt: readonly TypedAnswer[] = [{ after: terminalReadPrompt, type: 'yes\r' }];

export const terminalReads = {
  'raw-terminal-available': { ends: 'available', typed: [] },
  'unread-bytes-discarded': {
    ends: 'cancelled',
    typed: [{ after: terminalReadPrompt, type: 'yes\rleft over\r' }],
  },
  'refusal-after-read': {
    ends: 'refused',
    typed: [{ after: terminalReadPrompt, type: 'yes\rleft over\r' }],
  },
  'controlling-terminal-line-answered': { ends: 'line', typed: answerAtPrompt },
  'protected-prompt-answered': { ends: 'line', typed: answerAtPrompt },
  'command-secret-answered': { ends: 'secret', typed: answerAtPrompt },
  'typed-ahead-drain': { ends: 'settled', typed: [] },
  'owned-chunk-abandoned': { ends: 'abandoned', typed: [] },
  'owned-line-abandoned': { ends: 'cancelled', typed: [] },
  'line-abandoned': { ends: 'rejected', typed: [] },
  'waited-line-timed-out': { ends: 'rejected', typed: [] },
  'line-answered': { ends: 'line', typed: answerAtPrompt },
  'echoed-answer': { ends: 'answered', typed: answerAtPrompt },
  'typed-between-drain-and-prompt': {
    ends: 'declined',
    typed: [
      { after: drainedMarker, type: 'yes\r', immediately: true },
      { after: terminalReadPrompt, type: '\u0003' },
    ],
  },
} satisfies Record<string, TerminalRead>;

export type TerminalReader = keyof typeof terminalReads;

export const isTerminalReader = (name: string): name is TerminalReader =>
  Object.hasOwn(terminalReads, name);
