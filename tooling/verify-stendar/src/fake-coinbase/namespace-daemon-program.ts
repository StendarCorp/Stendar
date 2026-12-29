import { spawn, spawnSync } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { closeSync, openSync, readFileSync, writeSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import type { StdioOptions } from 'node:child_process';

import { replaceStateFileSync } from '@stendar/control/resources/state-file';

import {
  clockDisagreement,
  NamespaceDaemonPlanSchema,
  readConfigurationFile,
} from './configuration.js';
import { openEvidenceLog } from '../evidence-file.js';
import { dropPrivileges } from './privilege.js';
import { namespaceFailure, namespacePidRecord, namespacePidReceipt } from './namespace-daemon.js';

const systemHostsPath = '/etc/hosts';

function refuse(failure: { status: number; detail: string }, detail = failure.detail): never {
  process.stderr.write(`${detail}\n`);
  process.exit(failure.status);
}

const [planPath] = process.argv.slice(2);
if (planPath === undefined) {
  refuse(namespaceFailure.usage);
}

const plan = readConfigurationFile({
  schema: NamespaceDaemonPlanSchema,
  text: readFileSync(planPath, 'utf8'),
  path: planPath,
});

const disagreement = clockDisagreement({ plannedAt: plan.plannedAt, now: Date.now() });
if (disagreement !== undefined) {
  refuse(namespaceFailure.clock, `the namespace daemon launcher will not start: ${disagreement}`);
}

const mounted = spawnSync('mount', ['--bind', plan.hostsFile, systemHostsPath], {
  stdio: 'ignore',
});
if (mounted.status !== 0) refuse(namespaceFailure.mount);

dropPrivileges({ uid: plan.uid, gid: plan.gid });

for (const host of plan.loopbackHosts) {
  const resolved = await lookup(host).catch(() => undefined);
  if (resolved?.address !== plan.loopbackAddress) {
    refuse(namespaceFailure.resolution);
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
const log = (path: string) => {
  try {
    return openEvidenceLog(path, () => {
      process.exitCode = namespaceFailure.logClose.status;
    });
  } catch {
    return refuse(namespaceFailure.log);
  }
};
using stdout = log(plan.stdoutLog);
using stderr = log(plan.stderrLog);
const descriptors: StdioOptions = ['ignore', stdout.fd, stderr.fd];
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
  refuse(namespaceFailure.launch);
}
const published = replaceStateFileSync({
  path: plan.pidFile,
  contents: namespacePidRecord(child.pid),
  mode: 0o600,
});
if (published.kind !== 'replaced') {
  const receipt = namespacePidReceipt(child.pid);
  let written: number;
  try {
    written = writeSync(1, receipt);
  } catch {
    written = 0;
  }
  const failure = namespaceFailure.pid;
  refuse(
    failure,
    written === receipt.length ? failure.detail : failure.detail + ' without a complete receipt',
  );
}
admission?.destroy();
closeSync(unlock);
