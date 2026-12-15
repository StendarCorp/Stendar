import { spawn, spawnSync } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { closeSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import type { StdioOptions } from 'node:child_process';

import {
  clockDisagreement,
  NamespaceDaemonPlanSchema,
  readConfigurationFile,
} from './configuration.js';
import { dropPrivileges } from './privilege.js';

const usageExit = 64;
const mountExit = 71;
const resolutionExit = 72;
const launchExit = 73;
const clockExit = 74;
const systemHostsPath = '/etc/hosts';

function refuse(code: number, detail: string): never {
  process.stderr.write(`${detail}\n`);
  process.exit(code);
}

const [planPath] = process.argv.slice(2);
if (planPath === undefined) {
  refuse(usageExit, 'the namespace daemon launcher needs a plan path');
}

const plan = readConfigurationFile({
  schema: NamespaceDaemonPlanSchema,
  text: readFileSync(planPath, 'utf8'),
  path: planPath,
});

const disagreement = clockDisagreement({ plannedAt: plan.plannedAt, now: Date.now() });
if (disagreement !== undefined) {
  refuse(clockExit, `the namespace daemon launcher will not start: ${disagreement}`);
}

const mounted = spawnSync('mount', ['--bind', plan.hostsFile, systemHostsPath], {
  encoding: 'utf8',
});
if (mounted.status !== 0) {
  refuse(
    mountExit,
    `binding ${plan.hostsFile} over ${systemHostsPath} in the mount namespace failed: ${mounted.stderr?.trim() ?? String(mounted.error?.message)}`,
  );
}

dropPrivileges({ uid: plan.uid, gid: plan.gid });

for (const host of plan.loopbackHosts) {
  const resolved = await lookup(host).catch(() => undefined);
  if (resolved?.address !== plan.loopbackAddress) {
    refuse(
      resolutionExit,
      `${host} resolves to ${resolved?.address ?? 'nothing'} inside the mount namespace, expected ${plan.loopbackAddress}`,
    );
  }
}

const connectAdmission = (socketPath: string): Promise<Socket> =>
  new Promise<Socket>((resolve, reject) => {
    const socket = connect(socketPath);
    socket.once('connect', () => resolve(socket));
    socket.once('error', (cause) => reject(cause));
  });

const admission =
  plan.admission === null ? null : await connectAdmission(plan.admission.socketPath);
const unlock = openSync(plan.unlockPassphraseFile, 'r');
const stdoutFd = openSync(plan.stdoutLog, 'a', 0o600);
const stderrFd = openSync(plan.stderrLog, 'a', 0o600);
const descriptors: StdioOptions = ['ignore', stdoutFd, stderrFd];
descriptors[plan.unlockDescriptor] = unlock;
if (plan.admission !== null && admission !== null) {
  descriptors[plan.admission.descriptor] = admission;
}
for (let index = 0; index < descriptors.length; index += 1) {
  descriptors[index] ??= 'ignore';
}

const child = spawn(plan.command, [...plan.args], {
  stdio: descriptors,
  detached: true,
  env: { ...plan.environment },
});
child.unref();
if (child.pid === undefined || child.pid === 0) {
  refuse(launchExit, `${plan.command} did not start inside the mount namespace`);
}
writeFileSync(plan.pidFile, `${child.pid}\n`, { mode: 0o600 });
admission?.destroy();
closeSync(unlock);
closeSync(stdoutFd);
closeSync(stderrFd);
