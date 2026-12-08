import type { Command } from 'commander';
import { Effect } from 'effect';
import {
  changeState,
  containsSecretField,
  createAndAcceptControlChange,
  type CuratedBinder,
  type CuratedConnection,
  type CuratedPresentation,
  type CuratedRuntime,
  descriptor,
  durableIdentity,
  integer,
  malformed,
  output,
  record,
  reportControlChangeAcceptance,
  resultExitCode,
  secretFd,
  simple,
  succeededOrReported,
  text,
} from './curated-support.js';
import {
  EMERGENCY_GRANT_REVOKE_OPERATION,
  EMERGENCY_LIST_OPERATION,
  EMERGENCY_SELF_STOP_DISABLE_OPERATION,
  EMERGENCY_SELF_STOP_ENABLE_OPERATION,
} from '@stendar/control/authority';

type SelfStopPrincipalKind = 'agent' | 'automation';

interface SelfPrincipal {
  readonly principalKind: SelfStopPrincipalKind;
  readonly principalId: string;
}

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

const emergencySuccessKinds: ReadonlySet<string> = new Set([
  'emergency',
  'stopped',
  'resumed',
  'revoked',
  'set',
]);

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

const report = (runtime: CuratedRuntime, value: unknown, principal?: SelfPrincipal): number => {
  const result = record(value);
  if (result === undefined || containsSecretField(value)) return malformed(runtime);
  output(runtime, value);
  if (principal !== undefined && result.kind === 'unknown') {
    runtime.stderr.write(
      `Unknown ${principal.principalKind} ${principal.principalId}: the runtime has no identity record for it.\n`,
    );
  }
  return resultExitCode(value, emergencySuccessKinds);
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
  runtime: CuratedRuntime,
  connection: CuratedConnection,
  change: 'stop' | 'resume',
  scope: EmergencyScope,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const identity = durableIdentity(`emergency-${change}`);
    const result = yield* changeState(
      connection,
      succeededOrReported,
      `authority.emergency.${change}`,
      { ...identity, scope },
      identity,
    );
    return report(runtime, result, scope.kind === 'self' ? scope : undefined);
  });

const configureSelfStop = (
  command: Extract<EmergencyCommand, { readonly kind: 'emergency-self-stop' }>,
  runtime: CuratedRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const { principalKind, principalId, enabled } = command;
    const configure = (expectedVersion: number) =>
      changeState(
        connection,
        succeededOrReported,
        enabled ? EMERGENCY_SELF_STOP_ENABLE_OPERATION : EMERGENCY_SELF_STOP_DISABLE_OPERATION,
        { principalKind, principalId, expectedVersion },
      );
    const first = yield* configure(command.expectedVersion ?? 0);
    const conflict = record(first);
    if (command.expectedVersion !== undefined || conflict?.kind !== 'version_conflict') {
      return report(runtime, first, command);
    }
    const currentVersion = integer(record(conflict.setting)?.version);
    if (currentVersion === undefined) return malformed(runtime);
    return report(runtime, yield* configure(currentVersion), command);
  });

export const runEmergencyCommand = (
  command: EmergencyCommand,
  runtime: CuratedRuntime & CuratedPresentation,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> => {
  switch (command.kind) {
    case 'emergency-list':
      return simple(runtime, connection, EMERGENCY_LIST_OPERATION, {}, emergencySuccessKinds);
    case 'emergency-stop':
      return durableScopeChange(runtime, connection, 'stop', command.scope);
    case 'emergency-resume':
      return durableScopeChange(runtime, connection, 'resume', command.scope);
    case 'emergency-authority':
      return grantAuthority(command, runtime, connection);
    case 'emergency-revoke-authority':
      return simple(
        runtime,
        connection,
        EMERGENCY_GRANT_REVOKE_OPERATION,
        {
          capability: command.capability,
          scope: command.scope,
          ...(command.holderHumanId === undefined ? {} : { holderHumanId: command.holderHumanId }),
        },
        emergencySuccessKinds,
      );
    case 'emergency-self-stop':
      return configureSelfStop(command, runtime, connection);
  }
};
