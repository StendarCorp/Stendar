#!/usr/bin/env node
import { addAbortListener } from 'node:events';
import { closeSync, existsSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { endAtOnce, runUntilTermination } from '@stendar/control/resources/termination';
import {
  ProviderTransportNotSent,
  providerRequestHost,
  type ProviderHttpTransport,
} from '@stendar/control/resources';
import { Data, Effect, Scope, SynchronizedRef } from 'effect';
import {
  productionDaemonProgram,
  resolveDaemonLayout,
  type ExecutionBindingAssembly,
  type ProductionDaemonInput,
} from 'local-runtime/composition';
import { openVerificationVenue } from './binding.js';
import {
  COINBASE_FIXTURE_CONFIGURATION_VARIABLE,
  CoinbaseFixtureConfigurationSchema,
  openCoinbaseFixture,
  type CoinbaseFixture,
  type CoinbaseFixtureConfiguration,
} from './coinbase/index.js';
import {
  VenueConfigurationInvalid,
  VerificationVenueConfigurationSchema,
  verificationVenueConfigurationDigest,
  type VenueConfigurationInvalidReason,
  type VerificationVenueConfiguration,
} from './configuration.js';
import {
  TELEGRAM_FIXTURE_CONFIGURATION_VARIABLE,
  TelegramFixtureConfigurationSchema,
  openTelegramFixture,
  type TelegramFixtureConfiguration,
} from './telegram/index.js';

type CompositionSnapshotEntry = NonNullable<
  ProductionDaemonInput['additionalSnapshotEntries']
>[number];
type MessagingTransportAssembly = NonNullable<ProductionDaemonInput['messagingTransport']>;

const configurationVariable = 'STENDAR_VERIFICATION_VENUE_CONFIG';
const maximumConfigurationBytes = 65_536;
const coinbaseConnectorId = 'coinbase-advanced-trade';

export const venueEntry: CompositionSnapshotEntry = {
  namespace: 'binding.verification-venue',
  ownerModuleId: 'package-verification-venue',
  sourcePath: 'tooling/verification-venue/src/binding.ts',
  targetInterface: 'tooling/verification-venue/src/index.ts',
  handler: { kind: 'module', repositoryPath: 'tooling/verification-venue/src/binding.ts' },
  registeredByModuleId: 'package-verification-venue',
  capturedModuleIds: ['package-verification-venue'],
};

export const verificationVenueAssembly = (
  configuration: VerificationVenueConfiguration,
): ExecutionBindingAssembly => ({
  effectType: 'exchange',
  bindingId: configuration.bindingId,
  executionPosture: 'verification_fixture',
  configurationDigest: verificationVenueConfigurationDigest(configuration),
  acquire: ({ stateDirectory }) =>
    Effect.map(
      openVerificationVenue({ stateDirectory, configuration, clock: () => new Date() }),
      ({ binding, close }) => ({ binding, close: () => Effect.orDie(close()) }),
    ),
});

export class TelegramConfigurationInvalid extends Data.TaggedError('TelegramConfigurationInvalid')<{
  readonly reason: VenueConfigurationInvalidReason;
}> {}

export const telegramFixtureTransport = (
  configuration: TelegramFixtureConfiguration,
): MessagingTransportAssembly => ({
  acquire: ({ stateDirectory, bearerReader }) =>
    Effect.map(
      Effect.acquireRelease(
        openTelegramFixture({
          stateDirectory,
          configuration,
          clock: () => new Date(),
          bearerReader,
        }),
        (fixture) => fixture.close(),
      ),
      (fixture) => fixture.transport,
    ),
});

class CoinbaseConfigurationInvalid extends Data.TaggedError('CoinbaseConfigurationInvalid')<{
  readonly reason: VenueConfigurationInvalidReason;
}> {}

export const coinbaseFixtureStateDirectory = (input: {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
}): string | undefined => {
  const layout = resolveDaemonLayout(input);
  return layout.kind === 'located' ? layout.stateDirectory : undefined;
};

const coinbaseVerificationTransports = (input: {
  readonly configuration: CoinbaseFixtureConfiguration;
  readonly env: NodeJS.ProcessEnv;
}) =>
  Effect.gen(function* () {
    const stateDirectory = coinbaseFixtureStateDirectory({
      platform: process.platform,
      env: input.env,
    });
    if (stateDirectory === undefined) return new Map<string, ProviderHttpTransport>();
    const fixtureScope = yield* Effect.acquireRelease(Scope.make(), (scope, exit) =>
      Scope.close(scope, exit),
    );
    const openFixture = Effect.acquireRelease(
      openCoinbaseFixture({
        stateDirectory,
        configuration: input.configuration,
        clock: () => new Date(),
      }),
      (opened) => opened.close(),
    ).pipe(Scope.provide(fixtureScope));
    const opened = yield* SynchronizedRef.make<CoinbaseFixture | undefined>(undefined);
    const openedFixture = SynchronizedRef.modifyEffect(opened, (current) =>
      current === undefined
        ? Effect.map(openFixture, (fixture) => [fixture, fixture] as const)
        : Effect.succeed([current, current] as const),
    );
    const transport: ProviderHttpTransport = {
      send: (request) =>
        openedFixture.pipe(
          Effect.mapError(
            () =>
              new ProviderTransportNotSent({
                reason: 'connect',
                host: providerRequestHost(request.destination),
              }),
          ),
          Effect.flatMap((fixture) => fixture.transport.send(request)),
        ),
    };
    return new Map([[coinbaseConnectorId, transport]]);
  });

const configurationInvalid = (reason: VenueConfigurationInvalidReason) =>
  new VenueConfigurationInvalid({ reason, issues: [] });

const readBoundedText = (filePath: string): string => {
  const descriptor = openSync(filePath, 'r');
  try {
    const buffer = Buffer.alloc(maximumConfigurationBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(descriptor, buffer, length, buffer.length - length, null);
      if (read === 0) break;
      length += read;
    }
    if (length > maximumConfigurationBytes) {
      throw new RangeError('venue configuration exceeds its size bound');
    }
    return buffer.toString('utf8', 0, length);
  } finally {
    closeSync(descriptor);
  }
};

const readJsonConfiguration = <E>(
  configurationPath: string,
  invalid: (reason: Exclude<VenueConfigurationInvalidReason, 'schema'>) => E,
): Effect.Effect<unknown, E> =>
  Effect.gen(function* () {
    if (!isAbsolute(configurationPath)) return yield* Effect.fail(invalid('missing'));
    const content = yield* Effect.try({
      try: () => readBoundedText(configurationPath),
      catch: () => invalid('unreadable'),
    });
    return yield* Effect.try({
      try: (): unknown => JSON.parse(content),
      catch: () => invalid('malformed'),
    });
  });

const loadConfiguration = (
  env: NodeJS.ProcessEnv,
): Effect.Effect<VerificationVenueConfiguration, VenueConfigurationInvalid> =>
  Effect.gen(function* () {
    const parsed = yield* readJsonConfiguration(
      env[configurationVariable] ?? '',
      configurationInvalid,
    );
    const configuration = VerificationVenueConfigurationSchema.safeParse(parsed);
    if (!configuration.success) {
      return yield* Effect.fail(
        new VenueConfigurationInvalid({ reason: 'schema', issues: configuration.error.issues }),
      );
    }
    return configuration.data;
  });

interface FixtureConfigurationSchema<A> {
  readonly safeParse: (
    value: unknown,
  ) => { readonly success: true; readonly data: A } | { readonly success: false };
}

const loadFixtureConfiguration = <A, E>(input: {
  readonly configurationPath: string | undefined;
  readonly schema: FixtureConfigurationSchema<A>;
  readonly invalid: (reason: VenueConfigurationInvalidReason) => E;
}): Effect.Effect<A | null, E> =>
  Effect.gen(function* () {
    if (input.configurationPath === undefined) return null;
    const parsed = yield* readJsonConfiguration(input.configurationPath, input.invalid);
    const configuration = input.schema.safeParse(parsed);
    if (!configuration.success) return yield* Effect.fail(input.invalid('schema'));
    return configuration.data;
  });

const failureText = (cause: unknown): string => {
  if (typeof cause !== 'object' || cause === null) return 'DaemonStartupFailed';
  const tag =
    '_tag' in cause && typeof cause._tag === 'string' ? cause._tag : 'DaemonStartupFailed';
  const namespace =
    'namespace' in cause && typeof cause.namespace === 'string' ? cause.namespace : undefined;
  const entry = 'entry' in cause && typeof cause.entry === 'string' ? cause.entry : undefined;
  const reason = 'reason' in cause && typeof cause.reason === 'string' ? cause.reason : undefined;
  const detail = namespace ?? entry ?? reason;
  return detail === undefined ? tag : `${tag} ${detail}`;
};

type VerificationDaemonPorts = Pick<
  ProductionDaemonInput,
  'protectedSecretCustody' | 'enrollmentAdmission' | 'logger'
>;

const verificationDaemon = (input: { readonly env: NodeJS.ProcessEnv } & VerificationDaemonPorts) =>
  Effect.gen(function* () {
    const { env, ...ports } = input;
    const configuration = yield* loadConfiguration(env);
    const telegram = yield* loadFixtureConfiguration({
      configurationPath: env[TELEGRAM_FIXTURE_CONFIGURATION_VARIABLE],
      schema: TelegramFixtureConfigurationSchema,
      invalid: (reason) => new TelegramConfigurationInvalid({ reason }),
    });
    const coinbase = yield* loadFixtureConfiguration({
      configurationPath: env[COINBASE_FIXTURE_CONFIGURATION_VARIABLE],
      schema: CoinbaseFixtureConfigurationSchema,
      invalid: (reason) => new CoinbaseConfigurationInvalid({ reason }),
    });
    const verificationTransports =
      coinbase === null
        ? null
        : yield* coinbaseVerificationTransports({ configuration: coinbase, env });
    return yield* productionDaemonProgram({
      env,
      ...ports,
      lineagePosture: 'verification_fixture',
      executionBindings: [verificationVenueAssembly(configuration)],
      additionalSnapshotEntries: [venueEntry],
      ...(telegram === null ? {} : { messagingTransport: telegramFixtureTransport(telegram) }),
      ...(verificationTransports === null ? {} : { verificationTransports }),
    });
  });

export const runVerificationEntry = async (
  input: {
    readonly env?: NodeJS.ProcessEnv;
    readonly signal?: AbortSignal;
  } & VerificationDaemonPorts = {},
): Promise<number> => {
  const { env, signal: requestedSignal, ...ports } = input;
  const signal = requestedSignal ?? new AbortController().signal;
  const waitForSignal = Effect.callback<void>((resume) => {
    if (signal.aborted) {
      resume(Effect.void);
      return;
    }
    const stopping = addAbortListener(signal, () => resume(Effect.void));
    return Effect.sync(() => stopping[Symbol.dispose]());
  });
  try {
    await Effect.runPromise(
      Effect.scoped(
        verificationDaemon({ env: env ?? process.env, ...ports }).pipe(
          Effect.raceFirst(waitForSignal),
        ),
      ),
    );
    return 0;
  } catch (cause) {
    process.stderr.write(`${failureText(cause)}\n`);
    return 1;
  }
};

const isDirectVerificationEntry = (invokedPath: string | undefined): boolean => {
  if (typeof invokedPath !== 'string' || invokedPath.length === 0) return false;
  const invoked = resolve(invokedPath);
  const modulePath = fileURLToPath(import.meta.url);
  return (
    existsSync(invoked) &&
    existsSync(modulePath) &&
    realpathSync(invoked) === realpathSync(modulePath)
  );
};

if (isDirectVerificationEntry(process.argv[1])) {
  await runUntilTermination((signal) => runVerificationEntry({ signal }), {
    end: endAtOnce,
  });
}
