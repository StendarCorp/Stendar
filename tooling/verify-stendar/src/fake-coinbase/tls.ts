import { execFile } from 'node:child_process';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const opensslCommand = 'openssl';

const validityDays = '2';
const curveOption = 'ec_paramgen_curve:prime256v1';

export interface FakeCoinbaseTls {
  readonly caCertificatePath: string;
  readonly certificatePath: string;
  readonly privateKeyPath: string;
}

export const mintFakeCoinbaseTls = async (input: {
  readonly directory: string;
  readonly hosts: readonly [string, ...string[]];
  readonly signal?: AbortSignal;
}): Promise<FakeCoinbaseTls> => {
  const openssl = (args: readonly string[]) => {
    input.signal?.throwIfAborted();
    return new Promise<void>((resolve, reject) => {
      execFile(opensslCommand, args, { signal: input.signal }, (cause) => {
        if (cause === null) resolve();
        else reject(cause);
      });
    });
  };
  const inDirectory = (name: string): string => join(input.directory, name);
  const extensionsPath = inDirectory('server.ext');
  const caCertificatePath = inDirectory('ca.crt');
  const caKeyPath = inDirectory('ca.key');
  const certificatePath = inDirectory('server.crt');
  const privateKeyPath = inDirectory('server.key');
  const requestPath = inDirectory('server.csr');
  writeFileSync(
    extensionsPath,
    `subjectAltName=${input.hosts.map((host) => `DNS:${host}`).join(',')}\n`,
    { mode: 0o600 },
  );
  await openssl([
    'req',
    '-x509',
    '-newkey',
    'ec',
    '-pkeyopt',
    curveOption,
    '-noenc',
    '-days',
    validityDays,
    '-subj',
    '/CN=verify-stendar fake Coinbase issuer',
    '-addext',
    'basicConstraints=critical,CA:TRUE',
    '-keyout',
    caKeyPath,
    '-out',
    caCertificatePath,
  ]);
  await openssl([
    'req',
    '-newkey',
    'ec',
    '-pkeyopt',
    curveOption,
    '-noenc',
    '-subj',
    `/CN=${input.hosts[0]}`,
    '-keyout',
    privateKeyPath,
    '-out',
    requestPath,
  ]);
  await openssl([
    'x509',
    '-req',
    '-in',
    requestPath,
    '-CA',
    caCertificatePath,
    '-CAkey',
    caKeyPath,
    '-days',
    validityDays,
    '-set_serial',
    '1',
    '-extfile',
    extensionsPath,
    '-out',
    certificatePath,
  ]);
  chmodSync(caKeyPath, 0o600);
  chmodSync(privateKeyPath, 0o600);
  return { caCertificatePath, certificatePath, privateKeyPath };
};
