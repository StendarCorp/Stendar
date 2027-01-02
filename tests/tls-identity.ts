import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface TlsIdentity {
  readonly cert: string;
  readonly key: string;
}

export const tlsIdentity = (subjectAltName: string): TlsIdentity => {
  const directory = mkdtempSync(join(tmpdir(), 'tls-identity-'));
  const certificate = join(directory, 'server.crt');
  const key = join(directory, 'server.key');
  try {
    execFileSync(
      'openssl',
      [
        ...['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'],
        ...['-days', '2', '-subj', '/CN=test server'],
        ...['-addext', `subjectAltName=${subjectAltName}`, '-keyout', key, '-out', certificate],
      ],
      { stdio: 'ignore' },
    );
    return { cert: readFileSync(certificate, 'utf8'), key: readFileSync(key, 'utf8') };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};
