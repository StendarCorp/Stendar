import { scenarioNamePattern, type RunVerifierInput } from './types.js';

export type CliArguments =
  | {
      readonly kind: 'run';
      readonly scenarioNames: RunVerifierInput['scenarioNames'];
      readonly gate: boolean;
    }
  | { readonly kind: 'performance' }
  | { readonly kind: 'usage-error' };

export interface DiagnosticOutput {
  write(text: string): unknown;
}

export function parseCliArguments(
  argumentList: readonly string[],
  stderr: DiagnosticOutput,
): CliArguments {
  if (argumentList.includes('--performance')) {
    if (argumentList.length === 1) return { kind: 'performance' };
    stderr.write('--performance takes no other argument\n');
    return { kind: 'usage-error' };
  }
  const names: string[] = [];
  let gate = false;

  for (let index = 0; index < argumentList.length; index += 1) {
    const argument = argumentList[index];
    if (argument === '--gate') {
      gate = true;
      continue;
    }
    if (argument === '--scenario') {
      const name = argumentList[index + 1];
      if (name === undefined || !scenarioNamePattern.test(name)) {
        stderr.write('scenario name must match [a-z0-9-]{1,64}\n');
        return { kind: 'usage-error' };
      }
      names.push(name);
      index += 1;
      continue;
    }
    stderr.write('unknown argument\n');
    return { kind: 'usage-error' };
  }

  if (gate && names.length > 0) {
    stderr.write('--gate dropped: gate mode is off because --scenario is set\n');
  }
  return { kind: 'run', scenarioNames: names.length > 0 ? names : undefined, gate };
}
