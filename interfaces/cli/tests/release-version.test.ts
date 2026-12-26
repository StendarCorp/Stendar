import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { CommanderError } from 'commander';
import { describe, expect, it } from 'vitest';

import { createCli } from '../src/cli.js';
import {
  expectedPhonePageOf,
  releaseStampOf,
  type ExpectedPhonePage,
  type ReleaseStamp,
} from '../src/integration/index.js';

const commit = '0123456789abcdef0123456789abcdef01234567';
const phonePageSha256 = createHash('sha256').update('the phone page').digest('hex');
const cliPackage = realpathSync(new URL('../../../node_modules/@stendar/cli', import.meta.url));
const repositoryRoot = resolve(cliPackage, '../..');

const releaseStamp = releaseStampOf(JSON.stringify({ version: '0.1.0-beta.4', commit }));
const developmentStamp = releaseStampOf(undefined);

const printedVersion = async (
  stamp: ReleaseStamp,
  phonePage: ExpectedPhonePage = { kind: 'none' },
): Promise<string> => {
  let printed = '';
  const program = createCli({ releaseStamp: stamp, expectedPhonePage: phonePage });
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
  it('prints the release version and the source commit from the release stamp the program carries', async () => {
    expect(lines(await printedVersion(releaseStamp))[0]).toBe(`0.1.0-beta.4 (commit ${commit})`);
  });

  it('prints the SHA-256 of the phone page that the release expects a relay to serve, on the line after the version', async () => {
    const phonePage = expectedPhonePageOf(`${phonePageSha256}\n`);

    expect(lines(await printedVersion(releaseStamp, phonePage)).slice(0, 2)).toEqual([
      `0.1.0-beta.4 (commit ${commit})`,
      `Phone page SHA-256: ${phonePageSha256}`,
    ]);
  });

  it('prints no phone page SHA-256 for a build that holds none', async () => {
    const printed = lines(await printedVersion(developmentStamp));

    expect(printed.filter((line) => line.startsWith('Phone page'))).toEqual([]);
  });

  it('prints a development build when the program carries no release stamp', async () => {
    expect(lines(await printedVersion(developmentStamp))[0]).toBe(
      '0.0.0 (development build, no release stamp)',
    );
  });

  describe('legal notices', () => {
    it('prints the copyright line with the legal company name', async () => {
      expect(lines(await printedVersion(releaseStamp))).toContain(
        'Copyright 2026 Stendar Corp. and contributors.',
      );
    });

    it('names the licence as AGPL version 3 only with the section 7 permission, and where to read both', async () => {
      const printed = lines(await printedVersion(releaseStamp));

      expect(printed).toContain(
        'Licensed under the GNU Affero General Public License, version 3 only, with an additional permission under its section 7.',
      );
      expect(printed).toContain(`License: ${join(repositoryRoot, 'LICENSE')}`);
      expect(printed).toContain(
        `Additional permission: ${join(repositoryRoot, 'LICENSE-ADDITIONAL-PERMISSION')}`,
      );
    });

    it('states that there is no warranty', async () => {
      expect(lines(await printedVersion(releaseStamp))).toContain(
        'Stendar comes with no warranty, to the extent permitted by law. See sections 15 and 16 of the License.',
      );
    });

    it("says where a release's source is, and that a development build's source is its checkout", async () => {
      expect(lines(await printedVersion(releaseStamp))).toContain(
        `Source code: https://github.com/StendarCorp/Stendar/tree/${commit}`,
      );
      expect(lines(await printedVersion(developmentStamp))).toContain(
        `Source code: the checkout at ${repositoryRoot}.`,
      );
    });
  });
});

describe('the phone page SHA-256 a program carries', () => {
  it('refuses text that is not one lowercase SHA-256 line', () => {
    for (const text of [
      '',
      phonePageSha256,
      `${phonePageSha256.toUpperCase()}\n`,
      `${phonePageSha256.slice(1)}\n`,
      `${phonePageSha256}  ./page.js\n`,
      `${phonePageSha256}\n${phonePageSha256}\n`,
    ]) {
      expect(() => expectedPhonePageOf(text), text).toThrow(
        'the phone page SHA-256 this program carries must hold one lowercase SHA-256 and a newline',
      );
    }
  });
});

describe('the release stamp a program carries', () => {
  it('refuses a stamp without a beta version and a full commit SHA', () => {
    for (const stamp of [
      'not json',
      '[]',
      JSON.stringify({ version: '0.1.0-beta.4' }),
      JSON.stringify({ version: '0.1.0-beta.04', commit }),
      JSON.stringify({ version: '1.0.0', commit }),
      JSON.stringify({ version: '0.1.0-beta.4', commit: commit.slice(0, 12) }),
      JSON.stringify({ version: '0.1.0-beta.4', commit: commit.toUpperCase() }),
    ]) {
      expect(() => releaseStampOf(stamp), stamp).toThrow(
        'the release stamp this program carries must hold a 0.1.0-beta.<n> version and a full commit SHA',
      );
    }
  });
});
