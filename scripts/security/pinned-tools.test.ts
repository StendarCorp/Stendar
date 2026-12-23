import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type GitleaksRelease, gitleaksCheckout } from '../../tests/gitleaks-fixture.ts';

const readyTools = 'node scripts/security/pinned-tools.ts';

const toolsCheckout = async ({
  sha256,
  ...release
}: GitleaksRelease & { readonly sha256?: string } = {}) => {
  const checkout = await gitleaksCheckout(release);
  const { archive } = checkout.release;
  const pin = {
    version: 'fixture',
    url: 'https://github.com/tla2tools.jar',
    sha256: sha256 ?? createHash('sha256').update(archive).digest('hex'),
  };
  mkdirSync(join(checkout.repository, 'formal'));
  writeFileSync(
    join(checkout.repository, 'formal/check.ts'),
    `export const TLA2TOOLS = ${JSON.stringify(pin)};\n`,
  );
  return {
    ...checkout,
    archive,
    modelChecker: join(checkout.repository, '.git/tools/tla2tools/fixture/tla2tools.jar'),
  };
};

describe('the pinned tools that tests use', () => {
  it('are saved once and then used without another request', async () => {
    const checkout = await toolsCheckout();

    const first = await checkout.bash(readyTools);
    const second = await checkout.bash(readyTools);

    expect([first.status, second.status], first.stderr + second.stderr).toEqual([0, 0]);
    expect(checkout.release.requests()).toBe(2);
    expect(readFileSync(checkout.modelChecker)).toEqual(checkout.archive);
    expect(checkout.installed()).toHaveLength(2);
  });

  it('replaces a saved model checker that is not the pinned one', async () => {
    const checkout = await toolsCheckout();
    mkdirSync(dirname(checkout.modelChecker), { recursive: true });
    writeFileSync(checkout.modelChecker, 'altered');

    const result = await checkout.bash(readyTools);

    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(checkout.modelChecker)).toEqual(checkout.archive);
  });

  it.each([
    ['', 1],
    [' --before-tests', 0],
  ])(
    'never saves a model checker with another digest and still readies the other tool (pinned-tools.ts%s)',
    async (option, status) => {
      const checkout = await toolsCheckout({ sha256: '0'.repeat(64) });

      const result = await checkout.bash(readyTools + option);

      expect(result.status).toBe(status);
      expect(result.stderr).toContain(
        'tla2tools is not ready, so every test that uses it fails: https://github.com/tla2tools.jar does not match its pinned SHA-256',
      );
      expect(checkout.installed().map((file) => file.split('/').at(-1))).toEqual(['gitleaks']);
    },
  );

  it('never saves a half-received model checker, also while another run readies it', async () => {
    const half = Promise.withResolvers<ServerResponse>();
    const checkout = await toolsCheckout({
      answer: (response, request, release) => {
        if (request !== 2) {
          response.end(release);
          return;
        }
        response.writeHead(200, { 'content-length': release.length });
        response.write(release.subarray(0, release.length / 2), () => half.resolve(response));
      },
    });

    const interrupted = checkout.bash(readyTools);
    const response = await half.promise;
    expect(existsSync(checkout.modelChecker)).toBe(false);
    const other = await checkout.bash(readyTools);
    expect(other.status, other.stderr).toBe(0);
    expect(readFileSync(checkout.modelChecker)).toEqual(checkout.archive);
    response.destroy();

    expect((await interrupted).status).toBe(0);
    expect(checkout.installed()).toHaveLength(2);
    expect(readFileSync(checkout.modelChecker)).toEqual(checkout.archive);
  });
});
