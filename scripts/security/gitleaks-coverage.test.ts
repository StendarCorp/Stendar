import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import {
  findCoverageProblems,
  findLockfileFindings,
  findPictureFindings,
  findSecretProblems,
  scanTrackedFiles,
  unreadPictures,
} from './check-gitleaks-coverage.ts';
import { resolveGitleaksBinary } from './pinned-gitleaks.ts';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CHECKER = fileURLToPath(new URL('./check-gitleaks-coverage.ts', import.meta.url));
const CONFIG = join(REPO_ROOT, '.gitleaks.toml');
const secret = ['ghp', 'R8kz2Qw7Lm4Np9Xv3Tb6Hy1Jc5Fd0Gs8Ae2U'].join('_');
const allowMarker = ['gitleaks', 'allow'].join(':');
const lockfileContents = Buffer.from(`lockfileVersion: '9.0'\n\ntoken: ${secret} ${allowMarker}\n`);
const lockfileSecret =
  'pnpm-lock.yaml line 3 holds a github-pat finding, which the default gitleaks allowlist hides. Remove the secret from the lockfile';
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngChunk(type: string, data: Buffer = Buffer.alloc(0)): Buffer {
  const typeAndData = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(typeAndData));
  return Buffer.concat([length, typeAndData, checksum]);
}

const png = (...middle: readonly Buffer[]): Buffer =>
  Buffer.concat([
    pngSignature,
    pngChunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0])),
    ...middle,
    pngChunk('IDAT', Buffer.from([0x78, 0x9c, 0x63, 0, 0, 0, 0, 1])),
    pngChunk('IEND'),
  ]);

const unreadPng = (bytes: Buffer): string[] =>
  findCoverageProblems({
    unread: ['.github/logo.png'],
    files: ['.github/logo.png'],
    read: () => bytes,
  });

const secretAtLineOne = (file: string): string =>
  `${file} line 1 holds a github-pat finding. Remove the secret, or list a synthetic test value as a scanner fixture in scripts/security/secret-path-policy.json`;

function withGitleaksThatLoses<T>(
  { file, scans }: { readonly file: string; readonly scans: 'first' | 'every' },
  run: (gitleaks: string) => T,
): T {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-gitleaks-loses-'));
  try {
    const gitleaks = join(directory, 'gitleaks');
    const lose =
      scans === 'first'
        ? `if [ ! -e '${directory}/lost' ]; then : > '${directory}/lost'; rm -f "$2/${file}"; fi`
        : `rm -f "$2/${file}"`;
    writeFileSync(gitleaks, `#!/bin/sh\n${lose}\nexec '${resolveGitleaksBinary()}' "$@"\n`, {
      mode: 0o700,
    });
    return run(gitleaks);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const scanLostFile = (scans: 'first' | 'every') =>
  withGitleaksThatLoses({ file: 'control/src/lost.ts', scans }, (gitleaks) =>
    scanTrackedFiles({
      gitleaks,
      config: CONFIG,
      read: (file: string) =>
        Buffer.from(
          file === 'control/src/lost.ts'
            ? `export const token = '${secret}';\n`
            : 'export const x = 1;\n',
        ),
      files: ['control/src/index.ts', 'control/src/lost.ts'],
    }),
  );

const lockfileProblems = (gitleaks: string): string[] =>
  findLockfileFindings({ gitleaks, config: CONFIG, contents: lockfileContents });

describe('gitleaks coverage of tracked files', () => {
  it('finds the files that the default gitleaks allowlist skips by name', () => {
    expect(
      scanTrackedFiles({
        gitleaks: resolveGitleaksBinary(),
        config: CONFIG,
        read: (file: string) =>
          file === 'tools/probe.bin'
            ? Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0])
            : Buffer.from('export const x = 1;\n'),
        files: [
          'control/src/index.ts',
          'tools/probe.bin',
          'docs/icon.svg',
          'nested/node_modules/x.ts',
          'notgitleaks.toml.ts',
          '.gitleaks.toml',
          'pnpm-lock.yaml',
        ],
      }).unread,
    ).toEqual([
      'tools/probe.bin',
      'docs/icon.svg',
      'nested/node_modules/x.ts',
      'notgitleaks.toml.ts',
      '.gitleaks.toml',
      'pnpm-lock.yaml',
    ]);
  });

  it('reports a secret in a tracked file by its path and line, and not the planted token', () => {
    const scan = scanTrackedFiles({
      gitleaks: resolveGitleaksBinary(),
      config: CONFIG,
      read: () => Buffer.from(`export const token = '${secret}';\n`),
      files: ['control/src/index.ts'],
    });
    expect(scan.unread).toEqual([]);
    expect(findSecretProblems(scan.findings)).toEqual([secretAtLineOne('control/src/index.ts')]);
  });

  it('scans again a file that one gitleaks scan left out, and reports the secret the next scan finds', () => {
    const scan = scanLostFile('first');
    expect(scan.unread).toEqual([]);
    expect(findSecretProblems(scan.findings)).toEqual([secretAtLineOne('control/src/lost.ts')]);
  });

  it('reports a file that gitleaks left out of both scans as not read', () => {
    expect(scanLostFile('every').unread).toEqual(['control/src/lost.ts']);
  });

  it('allows only its config and the lockfile to go unscanned, and only while gitleaks skips them', () => {
    const files = ['a.ts', 'docs/icon.svg', '.gitleaks.toml', 'pnpm-lock.yaml'];
    const read = (): Buffer => Buffer.from('<svg></svg>');
    expect(
      findCoverageProblems({ unread: ['.gitleaks.toml', 'pnpm-lock.yaml'], files, read }),
    ).toEqual([]);
    expect(
      findCoverageProblems({ unread: ['docs/icon.svg', '.gitleaks.toml'], files, read }),
    ).toEqual([
      "gitleaks read docs/icon.svg in neither of two scans. If gitleaks' default allowlist skips its name, rename or remove the file, or commit an image as a PNG that holds only picture chunks. Otherwise check that the file is readable and that the open-file limit is not exhausted",
      'gitleaks now scans pnpm-lock.yaml. Remove it from skippedByGitleaks in scripts/security/check-gitleaks-coverage.ts',
    ]);
  });

  it('accepts an unscanned PNG that holds only picture chunks with valid checksums', () => {
    expect(
      unreadPng(png(pngChunk('PLTE', Buffer.from([0, 0, 0])), pngChunk('tRNS', Buffer.from([0])))),
    ).toEqual([]);
  });

  it('reports an unscanned PNG with chunks that can hold text, and names each chunk type once', () => {
    expect(
      unreadPng(
        png(
          pngChunk('tEXt', Buffer.from('Comment\0hello')),
          pngChunk('caBX', Buffer.from('jumb')),
          pngChunk('tEXt', Buffer.from('Author\0me')),
        ),
      ),
    ).toEqual([
      '.github/logo.png is a PNG that gitleaks does not read, and its tEXt and caBX chunks can hold text that no scan sees. Keep only its IHDR, PLTE, tRNS, IDAT and IEND chunks, for example by exporting the image again without metadata',
    ]);
  });

  const withLastByteFlipped = (bytes: Buffer): Buffer => {
    const copy = Buffer.from(bytes);
    copy[copy.length - 1] = copy.at(-1) === 0 ? 1 : 0;
    return copy;
  };
  const header = png().subarray(0, pngSignature.length + 25);
  const declaredTooLong = Buffer.from(header);
  declaredTooLong.writeUInt32BE(1000, pngSignature.length);

  it.each([
    ['bytes after its end chunk', Buffer.concat([png(), Buffer.from('token')])],
    ['a broken checksum', withLastByteFlipped(png())],
    ['a chunk type that is not four letters', png(pngChunk('a\nb\u001b', Buffer.from('x')))],
    [
      'a first chunk other than IHDR',
      Buffer.concat([pngSignature, pngChunk('IDAT', Buffer.from([1])), pngChunk('IEND')]),
    ],
    ['a chunk length past the end of the file', declaredTooLong],
    ['no end chunk', header],
    [
      'data in its end chunk',
      Buffer.concat([png().subarray(0, -12), pngChunk('IEND', Buffer.from('token'))]),
    ],
    [
      'a header chunk longer than 13 bytes',
      Buffer.concat([
        pngSignature,
        pngChunk('IHDR', Buffer.alloc(20)),
        pngChunk('IDAT', Buffer.from([1])),
        pngChunk('IEND'),
      ]),
    ],
    ['a second header chunk', png(pngChunk('IHDR', Buffer.alloc(13)))],
  ])(
    'reports an unscanned PNG with %s as malformed, because bytes there hide from every scan',
    (_, bytes) => {
      expect(unreadPng(bytes)).toEqual([
        '.github/logo.png starts like a PNG that gitleaks does not read, but its chunks do not form a plain PNG with one 13-byte IHDR first, four-letter types, valid checksums and an empty IEND at the end, so bytes in it can hide from every scan. Export the image again as a plain PNG',
      ]);
    },
  );

  const scanPicture = (contents: Buffer): string[] =>
    findPictureFindings({
      gitleaks: resolveGitleaksBinary(),
      config: CONFIG,
      file: '.github/logo.png',
      contents,
    });

  it('reports a secret written as raw bytes in an accepted PNG', () => {
    expect(scanPicture(png(pngChunk('PLTE', Buffer.from(`\n${secret}\n`))))).toEqual([
      '.github/logo.png holds a github-pat finding in its raw bytes, which gitleaks skips by its name. Remove the secret from the image',
    ]);
  });

  it('passes an accepted PNG whose raw bytes hold no secret', () => {
    expect(scanPicture(png())).toEqual([]);
  });

  it('sends only picture-only PNGs to the raw byte scan', () => {
    const contents = new Map([
      ['plain.png', png()],
      ['tagged.png', png(pngChunk('tEXt', Buffer.from('a\0b')))],
      ['broken.png', Buffer.concat([png(), Buffer.from('x')])],
      ['icon.svg', Buffer.from('<svg></svg>')],
    ]);
    expect(
      unreadPictures([...contents.keys()], (file) => contents.get(file) ?? Buffer.alloc(0)),
    ).toEqual(['plain.png']);
  });

  it('reports a secret in the lockfile that the default allowlist would hide', () => {
    expect(lockfileProblems(resolveGitleaksBinary())).toEqual([lockfileSecret]);
  });

  it('reports a lockfile secret when one gitleaks scan left the lockfile out but the next scan reads it', () => {
    expect(
      withGitleaksThatLoses({ file: 'scanned.txt', scans: 'first' }, lockfileProblems),
    ).toEqual([lockfileSecret]);
  });

  it('fails instead of passing when gitleaks never reads the lockfile', () => {
    expect(() =>
      withGitleaksThatLoses({ file: 'scanned.txt', scans: 'every' }, lockfileProblems),
    ).toThrow('gitleaks did not read the lockfile in two scans');
  });

  it('fails the working-tree scan and names the file and line of a tracked secret', () => {
    const repository = mkdtempSync(join(tmpdir(), 'stendar-gitleaks-tracked-secret-'));
    try {
      copyFileSync(CONFIG, join(repository, '.gitleaks.toml'));
      writeFileSync(join(repository, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
      mkdirSync(join(repository, 'control'));
      writeFileSync(join(repository, 'control/index.ts'), `export const token = '${secret}';\n`);
      for (const command of [
        ['init', '-q'],
        ['add', '.'],
      ]) {
        const git = spawnSync('git', command, { cwd: repository, encoding: 'utf8' });
        expect(git.status, git.stderr).toBe(0);
      }
      const result = spawnSync(process.execPath, [CHECKER, resolveGitleaksBinary()], {
        cwd: repository,
        encoding: 'utf8',
      });
      expect({ status: result.status, stderr: result.stderr }).toEqual({
        status: 1,
        stderr: `${secretAtLineOne('control/index.ts')}.\n`,
      });
    } finally {
      rmSync(repository, { recursive: true, force: true });
    }
  });

  it('passes on the committed tree', () => {
    const result = spawnSync(process.execPath, [CHECKER, resolveGitleaksBinary()], {
      cwd: join(REPO_ROOT, 'sdk'),
      encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(0);
  });
});
