import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  coinbaseConnectorId,
  enrollCliHuman,
  freshDurableIdentity,
  fulfillWithCli,
  generateCoinbaseKey,
  invokeAsHuman,
  waitForTrustedTime,
  type FixtureDaemon,
} from './connection-lifecycle-harness.ts';
import {
  baseVenueConfiguration,
  recordOf,
  removeTemporaryLayouts,
  startProductionDaemon,
  temporaryLayout,
  textField,
  type RunningDaemon,
} from './exchange-lifecycle-harness.ts';
import { requireLane } from '../applicability.ts';

const testTimeoutMilliseconds = 240_000;
const daemonStopWaitMilliseconds = 10_000;
const daemons: RunningDaemon[] = [];

afterEach(() => {
  for (const { child } of daemons.splice(0)) child.kill('SIGKILL');
  removeTemporaryLayouts();
});

const silentNameServer = (directory: string) => {
  const source = path.join(directory, 'silent-name-server.c');
  const library = path.join(directory, 'silent-name-server.so');
  const asked = path.join(directory, 'names-asked');
  const answer = path.join(directory, 'name-server-answer');
  writeFileSync(
    source,
    `
      #include <fcntl.h>
      #include <netdb.h>
      #include <stdio.h>
      #include <unistd.h>

      static void note(const char *line) {
        FILE *asked = fopen(${JSON.stringify(asked)}, "a");
        if (asked == NULL) _exit(70);
        fprintf(asked, "%s\\n", line);
        fclose(asked);
      }

      __attribute__((constructor)) static void loaded(void) { note("loaded"); }

      int getaddrinfo(const char *name, const char *service, const struct addrinfo *hints,
                      struct addrinfo **found) {
        note(name == NULL ? "" : name);
        close(open(${JSON.stringify(answer)}, O_RDONLY));
        return EAI_AGAIN;
      }
    `,
  );
  execFileSync(process.env.CC ?? 'cc', ['-shared', '-fPIC', '-o', library, source]);
  execFileSync('mkfifo', [answer]);
  return {
    library,
    asked: () => (existsSync(asked) ? readFileSync(asked, 'utf8').trim().split('\n') : []),
  };
};

it(
  'a stopped daemon ends in time with the status of an ordinary stop',
  async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform === 'linux',
      reason: 'the test loads a library into the daemon with the Linux dynamic linker',
    });
    const layout = temporaryLayout();
    const names = silentNameServer(layout.root);
    const running = await startProductionDaemon({
      layout,
      extraEnv: { LD_PRELOAD: names.library },
    });
    daemons.push(running);
    expect(names.asked()).toContain('loaded');
    const daemon: FixtureDaemon = {
      ...running,
      venueConfiguration: baseVenueConfiguration(),
      entry: 'built',
      responses: [],
      readyAtMilliseconds: Date.now(),
    };
    const human = await enrollCliHuman(daemon);
    await waitForTrustedTime(daemon, human);
    const created = await invokeAsHuman({
      daemon,
      human,
      operationId: 'connections.enrollment-request.create',
      operationInput: {
        kind: 'new_connection',
        connectorId: coinbaseConnectorId,
        rail: 'live_rail',
      },
      durable: freshDurableIdentity('create'),
    });
    const cutOff = fulfillWithCli({
      daemon,
      requestId: textField(recordOf(created.record), 'recordId'),
      key: generateCoinbaseKey(),
    });
    await expect.poll(names.asked, { timeout: 60_000 }).toContain('api.coinbase.com');

    daemon.child.kill('SIGTERM');
    await expect.poll(() => daemon.child.exitCode, { timeout: daemonStopWaitMilliseconds }).toBe(0);
    await cutOff;
  },
  testTimeoutMilliseconds,
);
