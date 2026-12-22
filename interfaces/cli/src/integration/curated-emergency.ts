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
  type OutcomeContract,
  descriptor,
  durableIdentity,
  integer,
  malformed,
  output,
  record,
  reportControlChangeAcceptance,
  secretFd,
  simple,
  succeededOrReported,
  text,
} from './curated-support.js';
import {
  emergencyGrantRevokeContract,
  emergencyListContract,
  emergencyResumeContract,
  emergencySelfStopDisableContract,
  emergencySelfStopEnableContract,
  emergencyStopContract,
} from '@stendar/control/authority/financial-operations';
import {
  emergencyScopeKey,
  EmergencyGrantRevokeOutputSchema,
  type EmergencyGrantRevokeOutput,
  EmergencyResumeOutputSchema,
  type EmergencyResumeOutput,
  EmergencySelfStopOutputSchema,
  type EmergencySelfStopOutput,
  EmergencyStopOutputSchema,
  type EmergencyStopOutput,
} from '@stendar/control/authority/emergency';
import { posixCommand } from '@stendar/control/contracts/shell-words';

type SelfStopPrincipalKind = 'agent' | 'automation';

type EmergencyScope =
  | { readonly kind: 'global' }
  | { readonly kind: 'workspace'; readonly workspaceId: string }
  | { readonly kind: 'connector'; readonly bindingId: string }
  | {
      readonly kind: 'self';
      readonly principalKind: SelfStopPrincipalKind;
      readonly principalId: string;
    };

type EmergencyCapability = 'stop' | 'resume';

export type EmergencyCommand =
  | { readonly kind: 'emergency-list' }
  | { readonly kind: 'emergency-stop'; readonly scope: EmergencyScope }
  | { readonly kind: 'emergency-resume'; readonly scope: EmergencyScope }
  | {
      readonly kind: 'emergency-authority';
      readonly capability: EmergencyCapability;
      readonly scope: EmergencyScope;
    }
  | {
      readonly kind: 'emergency-revoke-authority';
      readonly capability: EmergencyCapability;
      readonly scope: EmergencyScope;
      readonly holderHumanId: string | undefined;
    }
  | {
      readonly kind: 'emergency-self-stop';
      readonly principalKind: SelfStopPrincipalKind;
      readonly principalId: string;
      readonly enabled: boolean;
      readonly expectedVersion: number | undefined;
    };

const emergencyCommandKinds: ReadonlySet<string> = new Set<EmergencyCommand['kind']>([
  'emergency-list',
  'emergency-stop',
  'emergency-resume',
  'emergency-authority',
  'emergency-revoke-authority',
  'emergency-self-stop',
]);

export const isEmergencyCommand = (command: {
  readonly kind: string;
}): command is EmergencyCommand => emergencyCommandKinds.has(command.kind);

const parsedScope = (value: string): EmergencyScope | undefined => {
  if (value === 'global') return { kind: 'global' };
  const [kind, ...rest] = value.split(':');
  const remainder = rest.join(':');
  if (kind === 'workspace' && remainder.length > 0) {
    return { kind: 'workspace', workspaceId: remainder };
  }
  if (kind === 'connector' && remainder.length > 0) {
    return { kind: 'connector', bindingId: remainder };
  }
  if (kind !== 'self') return undefined;
  const [principalKind, ...principal] = rest;
  const principalId = principal.join(':');
  if ((principalKind !== 'agent' && principalKind !== 'automation') || principalId.length === 0) {
    return undefined;
  }
  return { kind: 'self', principalKind, principalId };
};

const scopeFromText = (value: unknown): EmergencyScope => {
  const scope = typeof value === 'string' ? parsedScope(value) : undefined;
  if (scope !== undefined) return scope;
  throw new Error(
    '--scope must be global, workspace:<id>, connector:<bindingId>, or self:<agent|automation>:<principalId>.',
  );
};

const capabilityFromText = (value: unknown): EmergencyCapability => {
  if (value === 'stop' || value === 'resume') return value;
  throw new Error('--capability must be stop or resume.');
};

const selfStopFromOptions = (
  options: unknown,
): Extract<EmergencyCommand, { readonly kind: 'emergency-self-stop' }> => {
  const source = record(options) ?? {};
  if (source.principalKind !== 'agent' && source.principalKind !== 'automation') {
    throw new Error('--principal-kind must be agent or automation.');
  }
  const enable = source.enable === true;
  if (enable === (source.disable === true)) {
    throw new Error('Choose exactly one of --enable or --disable.');
  }
  const expectedVersion = descriptor(text(source.expectedVersion));
  if (source.expectedVersion !== undefined && expectedVersion === undefined) {
    throw new Error('--expected-version must be a non-negative integer.');
  }
  return {
    kind: 'emergency-self-stop',
    principalKind: source.principalKind,
    principalId: text(source.principalId) ?? '',
    enabled: enable,
    expectedVersion,
  };
};

export const registerEmergencyCommands = (
  program: Command,
  bind: CuratedBinder<EmergencyCommand>,
): void => {
  const emergency = program
    .command('emergency')
    .description('Stop, resume, and obtain emergency authority');
  bind(emergency.command('list').option('--secret-fd <fd>'), (options) => ({
    command: { kind: 'emergency-list' },
    secretFd: secretFd(options),
  }));
  bind(
    emergency.command('stop').requiredOption('--scope <scope>').option('--secret-fd <fd>'),
    (options) => ({
      command: { kind: 'emergency-stop', scope: scopeFromText(record(options)?.scope) },
      secretFd: secretFd(options),
    }),
  );
  bind(
    emergency.command('resume').requiredOption('--scope <scope>').option('--secret-fd <fd>'),
    (options) => ({
      command: { kind: 'emergency-resume', scope: scopeFromText(record(options)?.scope) },
      secretFd: secretFd(options),
    }),
  );
  bind(
    emergency
      .command('authority')
      .requiredOption('--capability <stop|resume>')
      .requiredOption('--scope <scope>')
      .option('--secret-fd <fd>'),
    (options) => {
      const source = record(options) ?? {};
      return {
        command: {
          kind: 'emergency-authority',
          capability: capabilityFromText(source.capability),
          scope: scopeFromText(source.scope),
        },
        secretFd: secretFd(options),
      };
    },
  );
  bind(
    emergency
      .command('revoke-authority')
      .requiredOption('--capability <stop|resume>')
      .requiredOption('--scope <scope>')
      .option('--human <humanId>')
      .option('--secret-fd <fd>'),
    (options) => {
      const source = record(options) ?? {};
      return {
        command: {
          kind: 'emergency-revoke-authority',
          capability: capabilityFromText(source.capability),
          scope: scopeFromText(source.scope),
          holderHumanId: text(source.human),
        },
        secretFd: secretFd(options),
      };
    },
  );
  bind(
    emergency
      .command('self-stop')
      .requiredOption('--principal-kind <agent|automation>')
      .requiredOption('--principal-id <id>')
      .option('--enable')
      .option('--disable')
      .option('--expected-version <n>')
      .option('--secret-fd <fd>'),
    (options) => ({ command: selfStopFromOptions(options), secretFd: secretFd(options) }),
  );
};

interface ResultSchema<Result> {
  readonly safeParse: (
    value: unknown,
  ) => { readonly success: true; readonly data: Result } | { readonly success: false };
}

const unknownIdentity = (principalKind: SelfStopPrincipalKind, principalId: string): string =>
  `Unknown ${principalKind} ${principalId}: the runtime has no identity record for it. Check the ID and run the command again.\n`;

const missingAuthority = (capability: EmergencyCapability, scope: EmergencyScope): string =>
  `You hold no emergency ${capability} authority that covers scope ${emergencyScopeKey(scope)}, so Stendar refused the ${capability}. Nobody holds emergency authority by default, the first human included. Get it, then run the ${capability} again:\n  ${posixCommand(['stendar', 'emergency', 'authority', '--capability', capability, '--scope', emergencyScopeKey(scope)])}\n`;

const unknownScope = (scope: EmergencyScope): string =>
  scope.kind === 'self'
    ? unknownIdentity(scope.principalKind, scope.principalId)
    : `Stendar answered unknown for scope ${emergencyScopeKey(scope)}, so nothing changed. Check the scope and run the command again.\n`;

const listAdvice = (what: string): string =>
  `See the active ${what} with:\n  stendar emergency list\n`;

const reusedKey = (change: EmergencyCapability, scope: EmergencyScope): string =>
  `Stendar refused the ${change} because its request key was already used, so nothing changed. ${listAdvice('stops')}If you still want to ${change} scope ${emergencyScopeKey(scope)} after that, run the ${change} again. Each run sends a new key.\n`;

const emergencyCommand = (...words: readonly string[]): string =>
  posixCommand(['stendar', 'emergency', ...words]);

const uncountedStop = (scope: EmergencyScope): string =>
  `The stop at scope ${emergencyScopeKey(scope)} is in force, and no action it covers can start. How many it cancelled is unknown, so some may still wait. The audit log holds a record of each one it cancelled. To cancel what still waits, run the stop again:\n  ${emergencyCommand('stop', '--scope', emergencyScopeKey(scope))}\n`;

const neededNewStop = (scope: EmergencyScope): string =>
  `The stop that this request recorded at scope ${emergencyScopeKey(scope)} is no longer in force, so nothing changed. ${listAdvice('stops')}To stop the scope, run the stop again. Each run sends a new stop:\n  ${emergencyCommand('stop', '--scope', emergencyScopeKey(scope))}\n`;

type WorkWaiting = Extract<EmergencyResumeOutput, { readonly kind: 'work_waiting' }>;

const waitingWork = (count: number, scopeKey: string): string => {
  const waiting = count === 1 ? '1 action still waits' : `${String(count)} actions still wait`;
  return `${waiting} and could start after a resume. A new stop cancels what it can read:\n  ${emergencyCommand('stop', '--scope', scopeKey)}\nThis cancels one action in waitingActionIds and needs no stop authority:\n  stendar actions cancel <action-id>\n`;
};

const unreadableWork = (count: number): string => {
  const records =
    count === 1 ? 'The record of 1 action' : `The records of ${String(count)} actions`;
  return `${records}, or what it holds, cannot be read. No command cancels an action in unreadableActionIds. It cannot start, and the stop stays in force until the stored record is repaired.\n`;
};

const unplacedWork = (count: number): string => {
  const plans =
    count === 1 ? 'The stored plan of 1 action' : `The stored plans of ${String(count)} actions`;
  return `${plans} cannot be read, so Stendar cannot tell whether this stop covers it. An action in unplacedActionIds cannot start, and Stendar refuses to lift this stop while it waits. Its stored plan needs repair.\n`;
};

const workWaiting = (result: WorkWaiting, scope: EmergencyScope): string => {
  const scopeKey = emergencyScopeKey(scope);
  return [
    `The stop at scope ${scopeKey} is still in force.\n`,
    ...(result.waitingActionCount === 0 ? [] : [waitingWork(result.waitingActionCount, scopeKey)]),
    ...(result.unplacedActionCount === 0 ? [] : [unplacedWork(result.unplacedActionCount)]),
    ...(result.unreadableActionCount === 0 ? [] : [unreadableWork(result.unreadableActionCount)]),
    'Once nothing holds it back, the resume lifts the stop.\n',
  ].join('');
};

const stopRefusal = (result: EmergencyStopOutput, scope: EmergencyScope): string | null => {
  switch (result.kind) {
    case 'stopped':
      return result.cancelledActionIds === null ? uncountedStop(scope) : null;
    case 'needs_new_stop':
      return neededNewStop(scope);
    case 'forbidden':
      return missingAuthority('stop', scope);
    case 'unknown':
      return unknownScope(scope);
    case 'rejected':
      return reusedKey('stop', scope);
  }
};

const resumeRefusal = (result: EmergencyResumeOutput, scope: EmergencyScope): string | null => {
  switch (result.kind) {
    case 'resumed':
      return null;
    case 'work_waiting':
      return workWaiting(result, scope);
    case 'forbidden':
      return missingAuthority('resume', scope);
    case 'not_stopped':
      return `No emergency stop is active at scope ${emergencyScopeKey(scope)}, so there is nothing to resume. ${listAdvice('stops')}`;
    case 'unknown':
      return unknownScope(scope);
    case 'rejected':
      return reusedKey('resume', scope);
  }
};

const revokeRefusal = (
  result: EmergencyGrantRevokeOutput,
  command: Extract<EmergencyCommand, { readonly kind: 'emergency-revoke-authority' }>,
  sessionHumanId: string,
): string | null => {
  switch (result.kind) {
    case 'revoked':
      return null;
    case 'none_active': {
      const scope = emergencyScopeKey(command.scope);
      const own = command.holderHumanId === undefined || command.holderHumanId === sessionHumanId;
      return own
        ? `You hold no active emergency ${command.capability} authority at scope ${scope}, so nothing was revoked. ${listAdvice('grants')}`
        : `Human ${command.holderHumanId} holds no active emergency ${command.capability} authority at scope ${scope}, so nothing was revoked.\n`;
    }
  }
};

const selfStopRefusal = (
  result: EmergencySelfStopOutput,
  command: Extract<EmergencyCommand, { readonly kind: 'emergency-self-stop' }>,
  expectedVersion: number,
): string | null => {
  switch (result.kind) {
    case 'set':
      return null;
    case 'version_conflict': {
      const { principalKind, principalId, enabled, version } = result.setting;
      const state = enabled ? 'enabled' : 'disabled';
      const conflict = `The self-stop setting of ${principalKind} ${principalId} is ${state} at version ${String(version)}, not version ${String(expectedVersion)}, so nothing changed.`;
      if (enabled === command.enabled) {
        return `${conflict} It is already ${state}, so there is nothing to change.\n`;
      }
      const next = posixCommand([
        'stendar',
        'emergency',
        'self-stop',
        '--principal-kind',
        principalKind,
        '--principal-id',
        principalId,
        command.enabled ? '--enable' : '--disable',
        '--expected-version',
        String(version),
      ]);
      return `${conflict} To change it from version ${String(version)}, run:\n  ${next}\n`;
    }
    case 'unknown':
      return unknownIdentity(command.principalKind, command.principalId);
  }
};

const report = <Result>(
  runtime: CuratedRuntime & CuratedPresentation,
  contract: OutcomeContract,
  value: unknown,
  schema: ResultSchema<Result>,
  refusal: (result: Result) => string | null,
): number => {
  if (record(value) === undefined || containsSecretField(value)) return malformed(runtime);
  output(runtime, value);
  const parsed = schema.safeParse(value);
  if (parsed.success) {
    const message = refusal(parsed.data);
    if (message !== null) runtime.afterOutput(message);
  }
  return contractExitCode(contract, value);
};

const grantAuthority = (
  command: Extract<EmergencyCommand, { readonly kind: 'emergency-authority' }>,
  runtime: CuratedRuntime & CuratedPresentation,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const { capability, scope } = command;
    const acceptance = yield* createAndAcceptControlChange(connection, {
      proposal: { kind: 'grant_emergency_authority', capability, scope },
      keyPrefix: 'emergency-authority',
      disclose: runtime.stderr,
    });
    return reportControlChangeAcceptance(runtime, acceptance, {
      subject: 'Emergency authority',
      pendingKind: 'emergency-authority-pending',
      decided: (requestId) => ({
        kind: 'emergency-authority-granted',
        requestId,
        capability,
        scope,
      }),
    });
  });

const durableScopeChange = (
  runtime: CuratedRuntime & CuratedPresentation,
  connection: CuratedConnection,
  change: EmergencyCapability,
  scope: EmergencyScope,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const identity = durableIdentity(`emergency-${change}`);
    const contract = change === 'stop' ? emergencyStopContract : emergencyResumeContract;
    const result = yield* changeState(
      connection,
      succeededOrReported,
      contract.operationId,
      { ...identity, scope },
      identity,
    );
    return change === 'stop'
      ? report(runtime, contract, result, EmergencyStopOutputSchema, (stop) =>
          stopRefusal(stop, scope),
        )
      : report(runtime, contract, result, EmergencyResumeOutputSchema, (resume) =>
          resumeRefusal(resume, scope),
        );
  });

const revokeAuthority = (
  command: Extract<EmergencyCommand, { readonly kind: 'emergency-revoke-authority' }>,
  runtime: CuratedRuntime & CuratedPresentation,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const result = yield* changeState(
      connection,
      succeededOrReported,
      emergencyGrantRevokeContract.operationId,
      {
        capability: command.capability,
        scope: command.scope,
        ...(command.holderHumanId === undefined ? {} : { holderHumanId: command.holderHumanId }),
      },
    );
    return report(
      runtime,
      emergencyGrantRevokeContract,
      result,
      EmergencyGrantRevokeOutputSchema,
      (revoke) => revokeRefusal(revoke, command, connection.session.humanId),
    );
  });

const configureSelfStop = (
  command: Extract<EmergencyCommand, { readonly kind: 'emergency-self-stop' }>,
  runtime: CuratedRuntime & CuratedPresentation,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const { principalKind, principalId, enabled } = command;
    const contract = enabled ? emergencySelfStopEnableContract : emergencySelfStopDisableContract;
    const configure = (expectedVersion: number) =>
      changeState(connection, succeededOrReported, contract.operationId, {
        principalKind,
        principalId,
        expectedVersion,
      });
    const reportAt = (result: unknown, expectedVersion: number) =>
      report(runtime, contract, result, EmergencySelfStopOutputSchema, (selfStop) =>
        selfStopRefusal(selfStop, command, expectedVersion),
      );
    const firstVersion = command.expectedVersion ?? 0;
    const first = yield* configure(firstVersion);
    const conflict = record(first);
    if (command.expectedVersion !== undefined || conflict?.kind !== 'version_conflict') {
      return reportAt(first, firstVersion);
    }
    const currentVersion = integer(record(conflict.setting)?.version);
    if (currentVersion === undefined) return malformed(runtime);
    return reportAt(yield* configure(currentVersion), currentVersion);
  });

export const runEmergencyCommand = (
  command: EmergencyCommand,
  runtime: CuratedRuntime & CuratedPresentation,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> => {
  switch (command.kind) {
    case 'emergency-list':
      return simple(runtime, connection, emergencyListContract, {});
    case 'emergency-stop':
      return durableScopeChange(runtime, connection, 'stop', command.scope);
    case 'emergency-resume':
      return durableScopeChange(runtime, connection, 'resume', command.scope);
    case 'emergency-authority':
      return grantAuthority(command, runtime, connection);
    case 'emergency-revoke-authority':
      return revokeAuthority(command, runtime, connection);
    case 'emergency-self-stop':
      return configureSelfStop(command, runtime, connection);
  }
};
