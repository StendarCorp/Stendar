import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { CommanderError } from 'commander';
import { afterEach, describe, expect, it } from 'vitest';

import { createCli } from '../src/cli.js';
import { readExpectedPhonePage, readReleaseStamp } from '../src/integration/index.js';

const commit = '0123456789abcdef0123456789abcdef01234567';
const phonePageSha256 = createHash('sha256').update('the phone page').digest('hex');
const repositoryRoot = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const packageRoots: string[] = [];

const packageRoot = (stamp?: string, phonePage?: string): URL => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-cli-release-'));
  packageRoots.push(directory);
  if (stamp !== undefined) writeFileSync(join(directory, 'release.json'), stamp);
  if (phonePage !== undefined) writeFileSync(join(directory, 'phone-page.sha256'), phonePage);
  return pathToFileURL(`${directory}/`);
};

afterEach(() => {
  for (const directory of packageRoots.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const printedVersion = async (root: URL): Promise<string> => {
  let printed = '';
  const program = createCli({
    releaseStamp: readReleaseStamp(root),
    expectedPhonePage: readExpectedPhonePage(root),
  });
  program.exitOverride().configureOutput({
    writeOut: (text) => {
      printed += text;
    },
  });
  await expect(program.parseAsync(['--version'], { from: 'user' })).rejects.toBeInstanceOf(
    CommanderError,
  );
  return printed;
};

const lines = (printed: string): string[] => printed.trimEnd().split('\n');

describe('stendar --version', () => {
  it('prints the release version and the source commit from the release stamp beside the CLI package', async () => {
    const root = packageRoot(JSON.stringify({ version: '0.1.0-beta.4', commit }));

    expect(lines(await printedVersion(root))[0]).toBe(`0.1.0-beta.4 (commit ${commit})`);
  });

  it('prints the SHA-256 of the phone page that the release expects a relay to serve, on the line after the version', async () => {
    const root = packageRoot(
      JSON.stringify({ version: '0.1.0-beta.4', commit }),
      `${phonePageSha256}\n`,
    );

    expect(lines(await printedVersion(root)).slice(0, 2)).toEqual([
      `0.1.0-beta.4 (commit ${commit})`,
      `Phone page SHA-256: ${phonePageSha256}`,
    ]);
  });

  it('prints no phone page SHA-256 for a build that holds none', async () => {
    const printed = lines(await printedVersion(packageRoot()));

    expect(printed.filter((line) => line.startsWith('Phone page'))).toEqual([]);
  });

  it('prints a development build when the CLI package has no release stamp', async () => {
    expect(lines(await printedVersion(packageRoot()))[0]).toBe(
      '0.0.0 (development build, no release stamp)',
    );
  });

  describe('legal notices', () => {
    const releaseRoot = (): URL => packageRoot(JSON.stringify({ version: '0.1.0-beta.4', commit }));

    it('prints the copyright line with the legal company name', async () => {
      expect(lines(await printedVersion(releaseRoot()))).toContain(
        'Copyright 2026 Stendar Corp. and contributors.',
      );
    });

    it('names the licence as AGPL version 3 only with the section 7 permission, and where to read both', async () => {
      const printed = lines(await printedVersion(releaseRoot()));

      expect(printed).toContain(
        'Licensed under the GNU Affero General Public License, version 3 only, with an additional permission under its section 7.',
      );
      expect(printed).toContain(`License: ${join(repositoryRoot, 'LICENSE')}`);
      expect(printed).toContain(
        `Additional permission: ${join(repositoryRoot, 'LICENSE-ADDITIONAL-PERMISSION')}`,
      );
    });

    it('states that there is no warranty', async () => {
      expect(lines(await printedVersion(releaseRoot()))).toContain(
        'Stendar comes with no warranty, to the extent permitted by law. See sections 15 and 16 of the License.',
      );
    });

    it("says where a release's source is, and that a development build's source is its checkout", async () => {
      expect(lines(await printedVersion(releaseRoot()))).toContain(
        `Source code: https://github.com/StendarCorp/Stendar/tree/${commit}`,
      );
      expect(lines(await printedVersion(packageRoot()))).toContain(
        `Source code: the checkout at ${repositoryRoot}.`,
      );
    });
  });
});

describe('expected phone page reader', () => {
  it('refuses a phone page SHA-256 file that does not hold one lowercase SHA-256 line, and names the file', () => {
    for (const text of [
      '',
      phonePageSha256,
      `${phonePageSha256.toUpperCase()}\n`,
      `${phonePageSha256.slice(1)}\n`,
      `${phonePageSha256}  ./page.js\n`,
      `${phonePageSha256}\n${phonePageSha256}\n`,
    ]) {
      const root = packageRoot(undefined, text);
      expect(() => readExpectedPhonePage(root), text).toThrow(
        `${new URL('phone-page.sha256', root).pathname}: the phone page SHA-256 file must hold one lowercase SHA-256 and a newline`,
      );
    }
  });
});

describe('release stamp reader', () => {
  it('refuses a malformed release stamp and names the file', () => {
    for (const stamp of [
      'not json',
      '[]',
      JSON.stringify({ version: '0.1.0-beta.4' }),
      JSON.stringify({ version: '0.1.0-beta.04', commit }),
      JSON.stringify({ version: '1.0.0', commit }),
      JSON.stringify({ version: '0.1.0-beta.4', commit: commit.slice(0, 12) }),
      JSON.stringify({ version: '0.1.0-beta.4', commit: commit.toUpperCase() }),
    ]) {
      const root = packageRoot(stamp);
      expect(() => readReleaseStamp(root), stamp).toThrow(
        `${new URL('release.json', root).pathname}: the release stamp must hold a 0.1.0-beta.<n> version and a full commit SHA`,
      );
    }
  });
});
