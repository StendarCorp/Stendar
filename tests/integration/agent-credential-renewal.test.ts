import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { FORMATTED_CREDENTIAL_SECRET_PATTERN } from '@stendar/control/contracts';
import { agentCredentialFile, parseAgentCredentialName } from '@stendar/control/lifecycle';
import { nodeStateFileSystem } from '@stendar/control/resources/state-file';
import {
  localCredentialStore,
  localRemoteStore,
} from '../../interfaces/cli/src/integration/credential-store.ts';
import type { CuratedConnection } from '../../interfaces/cli/src/integration/curated-support.ts';
import {
  connectCuratedRuntime,
  resolveIntegrationRuntime,
  withProcessSessionKey,
} from '../../interfaces/cli/src/integration/index.ts';
import { markerGate } from '../../interfaces/cli/src/integration/login-passphrase.ts';
import { runMcpRemoteCommand } from '../../interfaces/cli/src/integration/mcp-remote.ts';
import { runMcpSetupCommand } from '../../interfaces/cli/src/integration/mcp-setup.ts';
import { noRemoteServerOptions } from '../../interfaces/cli/src/integration/remote-service.ts';
import { fakeClients } from '../../interfaces/cli/tests/mcp-fake-clients.ts';
import { secretStdin, streams } from '../../interfaces/cli/tests/owned-human-harness.ts';
import {
  authenticateHuman,
  baseVenueConfiguration,
  exchangeAgentScopes,
  humanPassphrase,
  invokeOperation,
  invokeSecret,
  outputOf,
  recordOf,
  removeTemporaryLayouts,
  startVerificationDaemon,
  stopDaemon,
  temporaryLayout,
  type HumanSession,
  type VerificationDaemon,
} from './exchange-lifecycle-harness.ts';

const testTimeoutMilliseconds = 180_000;
const lifetimeMilliseconds = 3_600_000;
const listOperation = 'identity.credentials.list';
const revokeOperation = 'identity.credential.revoke';
const name = parseAgentCredentialName('codex');
if (name === undefined) throw new Error('codex is no agent credential name');

interface HeldCredential {
  readonly credentialId: string;
  readonly secret: string;
}

const heldCredential = ({ layout }: VerificationDaemon): HeldCredential => {
  const { path: file } = agentCredentialFile({ configDirectory: layout.configDirectory, name });
  const secret = readFileSync(file, 'utf8').trim();
  const credentialId = FORMATTED_CREDENTIAL_SECRET_PATTERN.exec(secret)?.[1];
  if (credentialId === undefined) throw new Error('setup wrote no agent credential');
  return { credentialId, secret };
};

const issuingCommands = ['stendar mcp setup', 'stendar mcp remote add'] as const;

type IssuingCommand = (typeof issuingCommands)[number];

const setUpAgent = async (
  daemon: VerificationDaemon,
  human: HumanSession,
  options: {
    readonly command?: IssuingCommand;
    readonly beforeRevocation?: (newest: HeldCredential) => Promise<void>;
  } = {},
) => {
  const { layout } = daemon;
  const { command = 'stendar mcp setup', beforeRevocation } = options;
  const captured = streams();
  const runtime = resolveIntegrationRuntime({
    env: layout.env,
    stdin: secretStdin(`${humanPassphrase}\n`),
    stdinIsTTY: false,
    stdout: captured.stdout,
    stderr: captured.stderr,
    setExitCode: () => undefined,
  });
  const credentialFile = agentCredentialFile({ configDirectory: layout.configDirectory, name });
  const interrupted = (connection: CuratedConnection): CuratedConnection => ({
    ...connection,
    invoke: async (operationId, input, identity) => {
      if (operationId === revokeOperation) await beforeRevocation?.(heldCredential(daemon));
      return connection.invoke(operationId, input, identity);
    },
  });
  const exitCode = await Effect.runPromise(
    withProcessSessionKey((key) =>
      Effect.scoped(
        Effect.gen(function* () {
          const connection = yield* connectCuratedRuntime(
            runtime,
            key,
            undefined,
            true,
            markerGate(),
            human.humanId,
          );
          const issuance = {
            stdout: captured.stdout,
            stderr: captured.stderr,
            connection: interrupted(connection),
            now: Date.now,
          };
          const request = {
            name,
            scopes: exchangeAgentScopes,
            scopesRequested: true,
            lifetimeMilliseconds,
          };
          if (command === 'stendar mcp remote add') {
            return yield* runMcpRemoteCommand(
              {
                kind: 'mcp-remote-add',
                ...request,
                holder: { kind: 'own-account', configDirectory: layout.configDirectory },
                cardApprovals: { kind: 'not-given' },
                onAgentComputer: false,
                launcher: path.join(layout.root, 'stendar-mcp-http'),
                secretOutput: { kind: 'descriptor', fd: 9 },
                server: noRemoteServerOptions,
                service: undefined,
                serviceEnvironment: {},
              },
              {
                ...issuance,
                remoteStore: (remote) =>
                  localRemoteStore(remote.credentialFile, remote.tokenFile, nodeStateFileSystem),
                writeDescriptor: () => undefined,
                writeServiceFile: () => undefined,
              },
              layout.root,
            );
          }
          return yield* runMcpSetupCommand(
            {
              kind: 'mcp-setup',
              ...request,
              client: 'codex',
              attendance: { kind: 'given', attendance: 'unattended' },
              credentialFile,
              launcher: path.join(layout.root, 'stendar-mcp-stdio'),
              host: { kind: 'linux' },
              target: { kind: 'own-account' },
              printOnly: true,
            },
            {
              ...issuance,
              credentialStore: (setup) =>
                localCredentialStore(setup.credentialFile, nodeStateFileSystem),
              clientConfig: fakeClients(layout.root).host,
            },
          );
        }),
      ),
    ),
  );
  const { out, err } = captured.text();
  const result = recordOf(JSON.parse(out));
  return {
    exitCode,
    result,
    stderr: err,
    ...heldCredential(daemon),
  };
};

describe('the credential of an agent that is set up again', () => {
  const startedDaemons: VerificationDaemon[] = [];

  afterEach(async () => {
    await Promise.all(startedDaemons.splice(0).map((daemon) => stopDaemon(daemon)));
    removeTemporaryLayouts();
  }, testTimeoutMilliseconds);

  const startWithAgent = async (command: IssuingCommand = 'stendar mcp setup') => {
    const daemon = await startVerificationDaemon({
      layout: temporaryLayout(),
      venueConfiguration: baseVenueConfiguration(),
    });
    startedDaemons.push(daemon);
    const human = await authenticateHuman(daemon, 'global');
    const agent = await setUpAgent(daemon, human, { command });
    expect(agent.exitCode, agent.stderr).toBe(0);
    return { daemon, human, agent };
  };

  type World = Awaited<ReturnType<typeof startWithAgent>>;

  const asHuman = async ({ daemon, human }: World, operationId: string, input: unknown) =>
    recordOf(
      outputOf(
        await invokeOperation(
          daemon,
          human.privateKey,
          human.session,
          operationId,
          input,
          `human-${randomUUID()}`,
        ),
      ),
    );

  const listedReplacements = async (world: World) => {
    const listed = await asHuman(world, listOperation, {});
    if (!Array.isArray(listed?.credentials)) throw new Error('the daemon listed no credentials');
    return new Map(
      listed.credentials.map((entry: unknown) => {
        const credential = recordOf(entry);
        return [
          credential?.id,
          { revoked: credential?.revoked, replacedBy: credential?.replacedBy },
        ];
      }),
    );
  };

  it.each(issuingCommands)(
    'is listed as replaced by the new one after %s, until it is revoked by hand',
    async (command) => {
      const world = await startWithAgent(command);
      const { daemon, human, agent } = world;

      const renewed = await setUpAgent(daemon, human, { command });

      expect(renewed.exitCode, renewed.stderr).toBe(0);
      expect(renewed.result).toMatchObject({
        previousCredential: {
          kind: 'revoked',
          credentialId: agent.credentialId,
          replacedBy: renewed.credentialId,
        },
      });
      expect(await listedReplacements(world)).toEqual(
        new Map([
          [agent.credentialId, { revoked: true, replacedBy: renewed.credentialId }],
          [renewed.credentialId, { revoked: false, replacedBy: null }],
        ]),
      );

      await asHuman(world, revokeOperation, { credentialId: agent.credentialId });

      expect(await listedReplacements(world)).toEqual(
        new Map([
          [agent.credentialId, { revoked: true, replacedBy: null }],
          [renewed.credentialId, { revoked: false, replacedBy: null }],
        ]),
      );
    },
    testTimeoutMilliseconds,
  );

  it(
    'stops working without a replacement when the new credential is revoked before setup reaches the old one',
    async () => {
      const world = await startWithAgent();
      const { daemon, human, agent } = world;

      const renewed = await setUpAgent(daemon, human, {
        beforeRevocation: async (newest) => {
          expect(
            outputOf(
              await invokeSecret(daemon, newest.secret, revokeOperation, {
                credentialId: newest.credentialId,
              }),
            ),
          ).toMatchObject({ kind: 'revoked' });
        },
      });

      expect(renewed.exitCode).toBe(3);
      expect(renewed.result).toMatchObject({
        previousCredential: {
          kind: 'revoked',
          credentialId: agent.credentialId,
          replacedBy: null,
        },
      });
      expect(renewed.stderr).toContain(`did not record ${renewed.credentialId} as its replacement`);
      await expect(
        invokeSecret(daemon, agent.secret, 'identity.self.read', {}),
      ).rejects.toMatchObject({ code: 'AUTHENTICATION_REJECTED' });
    },
    testTimeoutMilliseconds,
  );
});
