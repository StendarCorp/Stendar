import type { Command } from 'commander';
import { Effect } from 'effect';
import {
  changeState,
  containsSecretField,
  contractExitCode,
  createAndAcceptControlChange,
  type CuratedBinder,
  type CuratedConnection,
  type CuratedPresentation,
  type CuratedRuntime,
  descriptor,
  documentFromFile,
  integer,
  malformed,
  output,
  record,
  type RecordValue,
  reportControlChangeAcceptance,
  secretFd,
  simple,
  succeededOrReported,
  text,
} from './curated-support.js';
import { policyReadContract } from '@stendar/control/authority/financial-operations';

export type PolicyCommand =
  | { readonly kind: 'policy-show'; readonly revision: number | undefined }
  | {
      readonly kind: 'policy-request';
      readonly document: RecordValue;
      readonly expectedRevision: number | undefined;
    };

const policyCommandKinds: ReadonlySet<string> = new Set<PolicyCommand['kind']>([
  'policy-show',
  'policy-request',
]);

export const isPolicyCommand = (command: { readonly kind: string }): command is PolicyCommand =>
  policyCommandKinds.has(command.kind);

const positiveIntegerOption = (value: unknown, flag: string): number | undefined => {
  if (value === undefined) return undefined;
  const parsed = descriptor(text(value));
  if (parsed === undefined || parsed === 0) throw new Error(`${flag} must be a positive integer.`);
  return parsed;
};

export const registerPolicyCommands = (
  program: Command,
  bind: CuratedBinder<PolicyCommand>,
): void => {
  const policy = program.command('policy').description('Read policy and request policy changes');
  bind(policy.command('show').option('--revision <n>').option('--secret-fd <fd>'), (options) => ({
    command: {
      kind: 'policy-show',
      revision: positiveIntegerOption(record(options)?.revision, '--revision'),
    },
    secretFd: secretFd(options),
  }));
  bind(
    policy
      .command('request')
      .requiredOption('--file <path>')
      .option('--expected-revision <n>')
      .option('--secret-fd <fd>'),
    (options) => {
      const source = record(options) ?? {};
      return {
        command: {
          kind: 'policy-request',
          document: documentFromFile(source.file),
          expectedRevision: positiveIntegerOption(source.expectedRevision, '--expected-revision'),
        },
        secretFd: secretFd(options),
      };
    },
  );
};

const requestPolicyChange = (
  command: Extract<PolicyCommand, { readonly kind: 'policy-request' }>,
  runtime: CuratedRuntime & CuratedPresentation,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    let expectedRevision = command.expectedRevision;
    if (expectedRevision === undefined) {
      const read = yield* changeState(
        connection,
        succeededOrReported,
        policyReadContract.operationId,
        {},
      );
      const current = record(read);
      if (current === undefined || containsSecretField(read)) return malformed(runtime);
      if (current.kind !== 'policy') {
        output(runtime, read);
        return contractExitCode(policyReadContract, read);
      }
      expectedRevision = integer(current.revision);
      if (expectedRevision === undefined) return malformed(runtime);
    }
    const acceptance = yield* createAndAcceptControlChange(connection, {
      proposal: { kind: 'change_policy', expectedRevision, document: command.document },
      keyPrefix: 'policy-change',
    });
    return reportControlChangeAcceptance(runtime, acceptance, {
      subject: 'Policy change',
      pendingKind: 'policy-change-pending',
      decided: (requestId) => ({ kind: 'policy-change-accepted', requestId }),
    });
  });

export const runPolicyCommand = (
  command: PolicyCommand,
  runtime: CuratedRuntime & CuratedPresentation,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> => {
  switch (command.kind) {
    case 'policy-show':
      return simple(
        runtime,
        connection,
        policyReadContract,
        command.revision === undefined ? {} : { revision: command.revision },
      );
    case 'policy-request':
      return requestPolicyChange(command, runtime, connection);
  }
};
