import { describe, expect, it } from 'vitest';
import { parseCliArguments } from '../src/cli-arguments.js';

const droppedGateLine = '--gate dropped: gate mode is off because --scenario is set\n';

function parseRecording(argumentList: readonly string[]) {
  const written: string[] = [];
  const parsed = parseCliArguments(argumentList, {
    write: (text: string) => written.push(text),
  });
  return { parsed, written };
}

describe('verify-stendar CLI arguments', () => {
  it.each([
    ['--gate before --scenario', ['--gate', '--scenario', 'alpha'], ['alpha']],
    ['--gate after --scenario', ['--scenario', 'alpha', '--gate'], ['alpha']],
    [
      'both flags repeated',
      ['--gate', '--scenario', 'alpha', '--gate', '--scenario', 'beta'],
      ['alpha', 'beta'],
    ],
  ])(
    'prints one stderr line naming the dropped --gate when --scenario is also set: %s',
    (_case, argumentList, scenarioNames) => {
      expect(parseRecording(argumentList)).toEqual({
        parsed: { kind: 'run', scenarioNames, gate: true },
        written: [droppedGateLine],
      });
    },
  );

  it('prints nothing on stderr when only one of --gate and --scenario is set', () => {
    expect(parseRecording(['--gate'])).toEqual({
      parsed: { kind: 'run', scenarioNames: undefined, gate: true },
      written: [],
    });
    expect(parseRecording(['--scenario', 'alpha'])).toEqual({
      parsed: { kind: 'run', scenarioNames: ['alpha'], gate: false },
      written: [],
    });
  });

  it('writes only the usage error when a run with --gate and --scenario has an invalid argument', () => {
    expect(parseRecording(['--gate', '--scenario', 'alpha', '--unknown'])).toEqual({
      parsed: { kind: 'usage-error' },
      written: ['unknown argument\n'],
    });
    expect(parseRecording(['--gate', '--scenario', 'alpha', '--scenario', 'Bad'])).toEqual({
      parsed: { kind: 'usage-error' },
      written: ['scenario name must match [a-z0-9-]{1,64}\n'],
    });
  });

  it('selects the performance run only when --performance is the sole argument', () => {
    expect(parseRecording(['--performance'])).toEqual({
      parsed: { kind: 'performance' },
      written: [],
    });
    for (const argumentList of [
      ['--performance', '--gate'],
      ['--scenario', 'alpha', '--performance'],
    ]) {
      expect(parseRecording(argumentList)).toEqual({
        parsed: { kind: 'usage-error' },
        written: ['--performance takes no other argument\n'],
      });
    }
  });
});
