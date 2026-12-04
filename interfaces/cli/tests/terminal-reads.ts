import type { TypedAnswer } from './pty-driver.ts';

export const terminalReadPrompt = 'answer: ';
export const drainedMarker = '<<DRAINED>>';
export const readEndedMarker = '<<READ-ENDED>>';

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
  readonly leavesNothingForTheShell?: true;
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
    typed: [
      { after: terminalReadPrompt, type: 'yes\r' },
      { after: readEndedMarker, type: 'left over' },
    ],
    leavesNothingForTheShell: true,
  },
  'refusal-cancelled-while-draining': {
    ends: 'cancelled',
    typed: [
      { after: terminalReadPrompt, type: 'yes\r' },
      { after: readEndedMarker, type: '\u0003' },
    ],
    leavesNothingForTheShell: true,
  },
  'refusal-after-any-protected-read': {
    ends: 'refused',
    typed: [
      { after: terminalReadPrompt, type: 'yes\r' },
      { after: readEndedMarker, type: 'left over' },
    ],
    leavesNothingForTheShell: true,
  },
  'controlling-terminal-line-answered': { ends: 'line', typed: answerAtPrompt },
  'protected-prompt-answered': { ends: 'line', typed: answerAtPrompt },
  'command-secret-answered': { ends: 'secret', typed: answerAtPrompt },
  'typed-ahead-drain': { ends: 'settled', typed: [] },
  'owned-chunk-abandoned': { ends: 'abandoned', typed: [] },
  'owned-line-abandoned': { ends: 'cancelled', typed: [] },
  'line-abandoned': { ends: 'cancelled', typed: [] },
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
