import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type ReleaseStamp =
  | { readonly kind: 'release'; readonly version: string; readonly commit: string }
  | { readonly kind: 'development' };

const releaseVersionPattern = /^0\.1\.0-beta\.([1-9][0-9]{0,8})$/u;
const commitPattern = /^[0-9a-f]{40}$/u;

export const releaseBetaNumber = (version: string): number | undefined => {
  const match = releaseVersionPattern.exec(version);
  return match?.[1] === undefined ? undefined : Number(match[1]);
};

const stampText = (file: URL): string | undefined => {
  try {
    return readFileSync(file, 'utf8');
  } catch (cause) {
    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return undefined;
    throw cause;
  }
};

const malformedStamp = (file: URL, cause?: unknown): Error =>
  new Error(
    `${fileURLToPath(file)}: the release stamp must hold a 0.1.0-beta.<n> version and a full commit SHA`,
    { cause },
  );

const parsedJson = (file: URL, text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw malformedStamp(file, cause);
  }
};

export const readReleaseStamp = (packageRoot: URL): ReleaseStamp => {
  const file = new URL('release.json', packageRoot);
  const text = stampText(file);
  if (text === undefined) return { kind: 'development' };
  const stamp = parsedJson(file, text);
  const version: unknown =
    typeof stamp === 'object' && stamp !== null ? Reflect.get(stamp, 'version') : undefined;
  const commit: unknown =
    typeof stamp === 'object' && stamp !== null ? Reflect.get(stamp, 'commit') : undefined;
  if (
    typeof version !== 'string' ||
    typeof commit !== 'string' ||
    releaseBetaNumber(version) === undefined ||
    !commitPattern.test(commit)
  ) {
    throw malformedStamp(file);
  }
  return { kind: 'release', version, commit };
};

export type ExpectedPhonePage =
  | { readonly kind: 'expected'; readonly sha256: string }
  | { readonly kind: 'none' };

const phonePageLine = /^([0-9a-f]{64})\n$/u;

export const readExpectedPhonePage = (packageRoot: URL): ExpectedPhonePage => {
  const file = new URL('phone-page.sha256', packageRoot);
  const text = stampText(file);
  if (text === undefined) return { kind: 'none' };
  const sha256 = phonePageLine.exec(text)?.[1];
  if (sha256 === undefined) {
    throw new Error(
      `${fileURLToPath(file)}: the phone page SHA-256 file must hold one lowercase SHA-256 and a newline`,
    );
  }
  return { kind: 'expected', sha256 };
};

const phonePageLines = (phonePage: ExpectedPhonePage): readonly string[] =>
  phonePage.kind === 'expected' ? [`Phone page SHA-256: ${phonePage.sha256}`] : [];

export const releaseVersionLine = (stamp: ReleaseStamp): string =>
  stamp.kind === 'release'
    ? `${stamp.version} (commit ${stamp.commit})`
    : '0.0.0 (development build, no release stamp)';

const legalNoticeLines = (stamp: ReleaseStamp, root: string): readonly string[] => [
  'Copyright 2026 Stendar Corp. and contributors.',
  'Licensed under the GNU Affero General Public License, version 3 only, with an additional permission under its section 7.',
  `License: ${path.join(root, 'LICENSE')}`,
  `Additional permission: ${path.join(root, 'LICENSE-ADDITIONAL-PERMISSION')}`,
  'Stendar comes with no warranty, to the extent permitted by law. See sections 15 and 16 of the License.',
  stamp.kind === 'release'
    ? `Source code: https://github.com/StendarCorp/Stendar/tree/${stamp.commit}`
    : `Source code: the checkout at ${root}.`,
];

export const releaseVersionText = (
  stamp: ReleaseStamp,
  phonePage: ExpectedPhonePage,
  root: string,
): string =>
  [releaseVersionLine(stamp), ...phonePageLines(phonePage), ...legalNoticeLines(stamp, root)].join(
    '\n',
  );

export interface ReleaseSource {
  readonly root: string;
  readonly stamp: ReleaseStamp;
}
