import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import path from 'node:path';
import { SYSTEM_INSTALLATION } from '@stendar/control/lifecycle';

export interface SealingHost {
  readonly encryptedCredentialDirectory: string;
  readonly run: (
    command: string,
    args: readonly string[],
    input?: Buffer,
  ) => Promise<{ readonly code: number; readonly stdout: string }>;
}

export type SealedKeyPresence = 'present' | 'absent' | 'unreadable';

const unlockKeyName = `--name=${SYSTEM_INSTALLATION.unlockKeyCredential}`;

const sealedDigest = (sealed: string): Buffer =>
  createHash('sha256').update(readFileSync(sealed)).digest();

export class SealedUnlockKey {
  readonly #path: string;
  readonly #digest: Buffer;

  private constructor(sealedPath: string, digest: Buffer) {
    this.#path = sealedPath;
    this.#digest = digest;
  }

  static publish(staged: string, target: UnlockKeyPath): SealedUnlockKey | 'occupied' {
    try {
      const digest = sealedDigest(staged);
      try {
        linkSync(staged, target.reportedPath);
      } catch (cause) {
        if (cause instanceof Error && 'code' in cause && cause.code === 'EEXIST') {
          return 'occupied';
        }
        throw cause;
      }
      return new SealedUnlockKey(target.reportedPath, digest);
    } finally {
      rmSync(staged, { force: true });
    }
  }

  discard(): void {
    let current: Buffer;
    try {
      current = sealedDigest(this.#path);
    } catch (cause) {
      if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return;
      throw cause;
    }
    if (current.equals(this.#digest)) rmSync(this.#path, { force: true });
  }
}

export class UnlockKeyPath {
  readonly #path: string;

  private constructor(sealedPath: string) {
    this.#path = sealedPath;
  }

  static of(directory: string): UnlockKeyPath {
    const candidate = path.join(directory, SYSTEM_INSTALLATION.unlockKeyCredential);
    if (
      path.dirname(candidate) !== directory ||
      path.basename(candidate) !== SYSTEM_INSTALLATION.unlockKeyCredential
    ) {
      throw new TypeError(
        `the unlock key must be a file named ${SYSTEM_INSTALLATION.unlockKeyCredential} directly in ${directory}`,
      );
    }
    return new UnlockKeyPath(candidate);
  }

  get reportedPath(): string {
    return this.#path;
  }

  presence(): SealedKeyPresence {
    try {
      lstatSync(this.#path);
      return 'present';
    } catch (cause) {
      if (cause instanceof Error && 'code' in cause) {
        if (cause.code === 'ENOENT') return 'absent';
        if (cause.code === 'EACCES') return 'unreadable';
      }
      throw cause;
    }
  }

  async open(host: SealingHost): Promise<Buffer | undefined> {
    const outcome = await host.run('systemd-creds', ['decrypt', unlockKeyName, this.#path, '-']);
    return outcome.code === 0 && outcome.stdout.length > 0
      ? Buffer.from(outcome.stdout, 'utf8')
      : undefined;
  }

  async seal(host: SealingHost, key: Buffer): Promise<SealedUnlockKey | 'occupied' | 'unsealed'> {
    mkdirSync(host.encryptedCredentialDirectory, { recursive: true, mode: 0o700 });
    chmodSync(host.encryptedCredentialDirectory, 0o700);
    const staged = `${this.#path}.staged`;
    rmSync(staged, { force: true });
    const outcome = await host.run(
      'systemd-creds',
      ['encrypt', unlockKeyName, '--with-key=auto', '-', staged],
      key,
    );
    if (outcome.code !== 0 || !existsSync(staged)) {
      rmSync(staged, { force: true });
      return 'unsealed';
    }
    chmodSync(staged, 0o600);
    return SealedUnlockKey.publish(staged, this);
  }
}
