import { cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  type GitleaksRelease,
  gitleaksCheckout,
  gitleaksInstallStep,
  recordingProgram,
} from '../gitleaks-fixture.ts';

const answerAfter =
  (
    failures: number,
    fail: (response: ServerResponse) => void,
  ): NonNullable<GitleaksRelease['answer']> =>
  (response, request, release) => {
    if (request <= failures) fail(response);
    else response.end(release);
  };

const gatewayTimeout = (response: ServerResponse) => {
  response.writeHead(504).end('Gateway timeout');
};

const step = gitleaksInstallStep();
const hook = 'source .githooks/pre-commit';
const save = `${hook}; save_gitleaks_archive`;
const unpack = `${hook}; unpack_gitleaks "\${RUNNER_TEMP}/gitleaks"`;

const pinnedFile = (
  { release }: Awaited<ReturnType<typeof gitleaksCheckout>>,
  path: string,
  seconds = 180,
) =>
  `bash scripts/security/pinned-file.sh http://${release.address}/ ${release.sha256} '${path}' ${seconds}`;

describe('the pinned gitleaks in CI and in the hook', () => {
  it('is unpacked and published by the workflow step after two HTTP 504 responses', async () => {
    const checkout = await gitleaksCheckout({ answer: answerAfter(2, gatewayTimeout) });

    const result = await checkout.bash(step);

    expect(result.status, result.stderr).toBe(0);
    expect(checkout.release.requests()).toBe(3);
    expect(checkout.invocations()).toBe('version\n');
    expect(checkout.published()).toBe(`${checkout.unpacked}\n`);
    expect(readFileSync(join(checkout.unpacked, 'gitleaks'))).toEqual(recordingProgram);
    expect(checkout.saved()).toEqual([checkout.archive]);
  });

  it.each([
    ['accepts', 0],
    ['refuses', 1],
  ])(
    'scans the staged files after one HTTP 504 response, and the hook %s what the scanner does',
    async (_name, verdict) => {
      const checkout = await gitleaksCheckout({
        program: Buffer.concat([recordingProgram, Buffer.from(`exit ${verdict}\n`)]),
        answer: answerAfter(1, gatewayTimeout),
      });
      const identity = '-c user.name=Stendar -c user.email=stendar@localhost';
      await checkout.bash(`git add . && git ${identity} commit --quiet --message seed`);
      writeFileSync(join(checkout.repository, 'staged.txt'), 'staged');

      const result = await checkout.bash('git add staged.txt; bash .githooks/pre-commit');

      expect(result.status, result.stderr).toBe(verdict);
      expect(checkout.release.requests()).toBe(2);
      expect(checkout.invocations()).toContain('--staged');
      expect(checkout.saved()).toEqual([checkout.archive]);
    },
  );

  it('stops the workflow step after seven attempts when the host never recovers', async () => {
    const checkout = await gitleaksCheckout({
      answer: answerAfter(Number.POSITIVE_INFINITY, gatewayTimeout),
    });

    const result = await checkout.bash(step);

    expect(result.status).toBe(1);
    expect(checkout.release.requests()).toBe(7);
    expect(checkout.release.pauses()).toEqual([0, 1, 2, 4, 8, 16, 32]);
    expect(checkout.published()).toBe('');
    expect(checkout.invocations()).toBe('');
    expect(checkout.saved()).toEqual([]);
  });

  it.each<[string, GitleaksRelease, string]>([
    [
      'the server answers HTTP 404',
      {
        answer: (response) => {
          response.writeHead(404).end();
        },
      },
      'HTTP status 404',
    ],
    [
      'the archive has another digest',
      { archiveSha256: '0'.repeat(64) },
      'does not match its pinned SHA-256',
    ],
  ])('stops the workflow step after one request when %s', async (_name, input, reason) => {
    const checkout = await gitleaksCheckout(input);

    const result = await checkout.bash(step);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(reason);
    expect(result.stderr).toContain('gitleaks fixture-version is not available');
    expect(checkout.release.requests()).toBe(1);
    expect(checkout.published()).toBe('');
    expect(checkout.invocations()).toBe('');
    expect(checkout.saved()).toEqual([]);
  });

  it.each([
    ['cannot be unpacked', { served: Buffer.from('invalid archive') }, ''],
    [
      'is unpacked only halfway',
      {},
      'tar() { printf "#!/bin/sh" > "${RUNNER_TEMP}/gitleaks/gitleaks"; return 1; }\n',
    ],
  ])('never publishes or runs a scanner whose archive %s', async (_name, input, interruption) => {
    const checkout = await gitleaksCheckout(input);

    const result = await checkout.bash(interruption + step);
    const handled = await checkout.bash(
      `${interruption}${unpack} || printf 'refused %s' "\${GITLEAKS_BIN}"`,
    );

    expect(result.status).toBe(1);
    expect(handled.stdout).toBe('refused ');
    expect(checkout.published()).toBe('');
    expect(checkout.invocations()).toBe('');
  });

  it('is unpacked from the same bytes that were checked', async () => {
    const checkout = await gitleaksCheckout({});
    const changedAfterCopying = 'cp() { command cp "$@"; echo changed > "$2"; }\n';

    const result = await checkout.bash(changedAfterCopying + unpack);
    writeFileSync(checkout.archive, 'changed later');

    expect(result.status, result.stderr).toBe(0);
    expect(checkout.release.requests()).toBe(2);
    expect(readFileSync(join(checkout.unpacked, 'gitleaks'))).toEqual(recordingProgram);
  });

  it('is not looked for when its version cannot be read', async () => {
    const checkout = await gitleaksCheckout({});
    writeFileSync(
      join(checkout.repository, 'scripts/security/gitleaks-artifact.ts'),
      `if (process.argv[2] === '--version') throw new Error('unreadable'); console.log('gitleaks.tar.gz\\n${checkout.release.sha256}');`,
    );

    expect((await checkout.bash(`${unpack} || exit 3`)).status).toBe(3);
    expect(checkout.release.requests()).toBe(0);
  });

  it('uses the saved archive again without another request, and replaces a changed one', async () => {
    const checkout = await gitleaksCheckout({});

    expect((await checkout.bash(save)).status).toBe(0);
    expect((await checkout.bash(save)).status).toBe(0);
    expect(checkout.release.requests()).toBe(1);

    writeFileSync(checkout.archive, 'changed');
    expect((await checkout.bash(save)).status).toBe(0);
    expect(readFileSync(checkout.archive)).toEqual(checkout.release.archive);
    expect(checkout.invocations()).toBe('');
  });

  it('is never saved half-received, also while another run saves it', async () => {
    const half = Promise.withResolvers<ServerResponse>();
    const checkout = await gitleaksCheckout({
      answer: (response, request, release) => {
        if (request > 1) {
          response.end(release);
          return;
        }
        response.writeHead(200, { 'content-length': release.length });
        response.write(release.subarray(0, release.length / 2), () => half.resolve(response));
      },
    });

    const interrupted = checkout.bash(save);
    const response = await half.promise;
    expect(checkout.saved()).not.toContain(checkout.archive);
    const other = await checkout.bash(save);
    expect(other.status, other.stderr).toBe(0);
    expect(readFileSync(checkout.archive)).toEqual(checkout.release.archive);
    response.destroy();

    expect((await interrupted).status).toBe(0);
    expect(checkout.saved()).toEqual([checkout.archive]);
    expect(readFileSync(checkout.archive)).toEqual(checkout.release.archive);
  });
});

describe('the tools saved before the tests', () => {
  it('stop the tests with the reason when the model checker is not the pinned one', async () => {
    const checkout = await gitleaksCheckout({});
    for (const file of ['check.ts', 'drift.ts', 'models.json'])
      cpSync(resolve('formal', file), join(checkout.repository, 'formal', file));

    const result = await checkout.bash('node scripts/security/ready-pinned-tools.ts');

    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/tla2tools\.jar does not match its pinned SHA-256\.$/mu);
    expect(checkout.release.requests()).toBe(2);
    expect(checkout.saved()).toEqual([checkout.archive]);
  });
});

describe('a pinned file', () => {
  it.each<[string, (response: ServerResponse) => void]>([
    ['never answers', () => {}],
    [
      'drops the connection',
      (response) => {
        response.destroy();
      },
    ],
  ])('is saved on the second attempt after a server that once %s', async (_name, fail) => {
    const checkout = await gitleaksCheckout({ answer: answerAfter(1, fail) });

    const result = await checkout.bash(pinnedFile(checkout, checkout.archive));

    expect(result.status, result.stderr).toBe(0);
    expect(checkout.release.requests()).toBe(2);
    expect(checkout.saved()).toEqual([checkout.archive]);
  });

  it.each([
    ['announced its size', true, ''],
    ['did not announce its size', false, ''],
    [
      'did not announce its size to a curl that cannot limit it',
      false,
      'curl() { command curl "${@/#--max-filesize/--limit-rate}"; }; export -f curl\n',
    ],
  ])(
    'is refused above the byte limit after one request when the server %s',
    async (_name, announced, curl) => {
      let sent = 0;
      const block = Buffer.alloc(1_048_576);
      const checkout = await gitleaksCheckout({
        answer: (response) => {
          if (announced) response.setHeader('content-length', 1_073_741_824);
          const send = (failure?: Error | null) => {
            if (failure || !response.writable || response.socket?.destroyed !== false) return;
            sent += block.length;
            response.write(block, send);
          };
          send();
        },
      });

      const result = await checkout.bash(curl + pinnedFile(checkout, checkout.archive));

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('is larger than 67108864 bytes');
      expect(checkout.release.requests()).toBe(1);
      expect(sent).toBeLessThan(80_000_000);
      expect(checkout.saved()).toEqual([]);
    },
  );

  it('is given up at its time limit', async () => {
    const checkout = await gitleaksCheckout({ answer: () => {} });

    const result = await checkout.bash(pinnedFile(checkout, checkout.archive, 1));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('curl ended with exit code 28');
    expect(checkout.release.requests()).toBe(1);
  });

  it.each<[string, (path: string, elsewhere: string) => void]>([
    [
      'a directory',
      (path) => {
        mkdirSync(path);
      },
    ],
    [
      'a link to a file',
      (path, elsewhere) => {
        symlinkSync(elsewhere, path);
      },
    ],
    [
      'a link to nothing',
      (path) => {
        symlinkSync('nothing', path);
      },
    ],
  ])('is not saved over %s', async (_name, place) => {
    const checkout = await gitleaksCheckout({});
    const elsewhere = join(checkout.repository, 'elsewhere');
    writeFileSync(elsewhere, checkout.release.archive);
    mkdirSync(dirname(checkout.archive), { recursive: true });
    place(checkout.archive, elsewhere);

    const result = await checkout.bash(pinnedFile(checkout, checkout.archive));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('is not a regular file. Remove it and try again.');
    expect(checkout.release.requests()).toBe(0);
    expect(checkout.saved()).toEqual([]);
    expect(readFileSync(elsewhere)).toEqual(checkout.release.archive);
  });

  it('is fetched through the proxy that the environment names', async () => {
    const checkout = await gitleaksCheckout({});
    const file = 'bash scripts/security/pinned-file.sh http://release.example.test/';

    const result = await checkout.bash(
      `http_proxy=${checkout.release.address} ${file} ${checkout.release.sha256} '${checkout.archive}'`,
    );

    expect(result.status, result.stderr).toBe(0);
    expect(checkout.saved()).toEqual([checkout.archive]);
  });

  it.each([
    ['a proxy that refuses', 'http', (address: string) => `http://user:synthetic@${address}`, 7],
    [
      'a proxy that refuses the tunnel',
      'https',
      (address: string) => `http://user:synthetic@${address}`,
      7,
    ],
    ['a malformed proxy', 'https', () => 'http://user:synthetic@proxy.invalid:port', 0],
    ['an unknown kind of proxy', 'https', () => 'other://user:synthetic@proxy.invalid:9', 0],
  ])(
    'says only its own words after %s, whatever the curl settings of the computer ask for',
    async (_name, protocol, proxy, requests) => {
      const checkout = await gitleaksCheckout({
        answer: answerAfter(Number.POSITIVE_INFINITY, gatewayTimeout),
      });
      writeFileSync(
        join(checkout.repository, '.curlrc'),
        'verbose\nshow-error\nretry = 9\nretry-all-errors\nretry-delay = 1\ntrace-ascii = "-"\n',
      );

      const result = await checkout.bash(
        [
          'export HOME="${PWD}"',
          `export ${protocol}_proxy='${proxy(checkout.release.address)}'`,
          `bash scripts/security/pinned-file.sh ${protocol}://release.example.test/ ${checkout.release.sha256} file`,
        ].join('\n'),
      );

      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toMatch(
        /^https?:\/\/release\.example\.test\/ was not downloaded: curl ended with exit code \d+ and HTTP status \d{3}\. If this computer needs a proxy or its own certificates, set https_proxy or CURL_CA_BUNDLE, because \.curlrc is not read here\.\n$/u,
      );
      expect(checkout.release.requests()).toBe(requests);
    },
  );
});
