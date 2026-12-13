import path from 'node:path';
import {
  packagedText,
  programFilesRoot,
  programLayout,
  releaseAdditionalPermissionFile,
  releaseLicenseFile,
  type ProgramLayout,
  type ShippedFiles,
} from '@stendar/control/resources/packaged';

export type ReleaseStamp =
  | { readonly kind: 'release'; readonly version: string; readonly commit: string }
  | { readonly kind: 'development' };

const releaseVersionPattern = /^0\.1\.0-beta\.([1-9][0-9]{0,8})$/u;
const commitPattern = /^[0-9a-f]{40}$/u;

export const releaseBetaNumber = (version: string): number | undefined => {
  const match = releaseVersionPattern.exec(version);
  return match?.[1] === undefined ? undefined : Number(match[1]);
};

const malformedStamp = (cause?: unknown): Error =>
  new Error(
    'the release stamp this program carries must hold a 0.1.0-beta.<n> version and a full commit SHA',
    { cause },
  );

const parsedJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw malformedStamp(cause);
  }
};

export const releaseStampOf = (text: string | undefined): ReleaseStamp => {
  if (text === undefined) return { kind: 'development' };
  const stamp = parsedJson(text);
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
    throw malformedStamp();
  }
  return { kind: 'release', version, commit };
};

export const readReleaseStamp = (): ReleaseStamp => releaseStampOf(packagedText('release-stamp'));

export type ExpectedPhonePage =
  | { readonly kind: 'expected'; readonly sha256: string }
  | { readonly kind: 'none' };

const phonePageLine = /^([0-9a-f]{64})\n$/u;

export const expectedPhonePageOf = (text: string | undefined): ExpectedPhonePage => {
  if (text === undefined) return { kind: 'none' };
  const sha256 = phonePageLine.exec(text)?.[1];
  if (sha256 === undefined) {
    throw new Error(
      'the phone page SHA-256 this program carries must hold one lowercase SHA-256 and a newline',
    );
  }
  return { kind: 'expected', sha256 };
};

export const readExpectedPhonePage = (): ExpectedPhonePage =>
  expectedPhonePageOf(packagedText('phone-page-digest'));

const phonePageLines = (phonePage: ExpectedPhonePage): readonly string[] =>
  phonePage.kind === 'expected' ? [`Phone page SHA-256: ${phonePage.sha256}`] : [];

export const releaseVersionLine = (stamp: ReleaseStamp): string =>
  stamp.kind === 'release'
    ? `${stamp.version} (commit ${stamp.commit})`
    : '0.0.0 (development build, no release stamp)';

const sourceCodeLine = (stamp: ReleaseStamp, root: string | undefined): string => {
  if (stamp.kind === 'release') {
    return `Source code: https://github.com/StendarCorp/Stendar/tree/${stamp.commit}`;
  }
  return root === undefined
    ? 'Source code: https://github.com/StendarCorp/Stendar'
    : `Source code: the checkout at ${root}.`;
};

const licenseFileLines = (root: string | undefined): readonly string[] =>
  root === undefined
    ? []
    : [
        `License: ${path.join(root, releaseLicenseFile)}`,
        `Additional permission: ${path.join(root, releaseAdditionalPermissionFile)}`,
      ];

const legalNoticeLines = (stamp: ReleaseStamp, root: string | undefined): readonly string[] => [
  'Copyright 2026 Stendar Corp. and contributors.',
  'Licensed under the GNU Affero General Public License, version 3 only, with an additional permission under its section 7.',
  ...licenseFileLines(root),
  'Stendar comes with no warranty, to the extent permitted by law. See sections 15 and 16 of the License.',
  sourceCodeLine(stamp, root),
];

export const releaseVersionText = (
  stamp: ReleaseStamp,
  phonePage: ExpectedPhonePage,
  root: string | undefined,
): string =>
  [releaseVersionLine(stamp), ...phonePageLines(phonePage), ...legalNoticeLines(stamp, root)].join(
    '\n',
  );

export interface ReleaseSource {
  readonly layout: ProgramLayout;
  readonly stamp: ReleaseStamp;
}

export const runningReleaseSource = (): ReleaseSource => ({
  layout: programLayout,
  stamp: readReleaseStamp(),
});

export type UnpackedRelease =
  | {
      readonly kind: 'release';
      readonly root: string;
      readonly version: string;
      readonly beta: number;
    }
  | { readonly kind: 'not-a-release'; readonly detail: string };

export const unpackedRelease = (source: ReleaseSource): UnpackedRelease => {
  if (source.stamp.kind !== 'release') {
    return {
      kind: 'not-a-release',
      detail: 'this program carries no release stamp, so it is a development build',
    };
  }
  const { version } = source.stamp;
  const beta = releaseBetaNumber(version);
  if (beta === undefined)
    return { kind: 'not-a-release', detail: `${version} is no release version` };
  if (source.layout.kind !== 'release') {
    return {
      kind: 'not-a-release',
      detail: `${source.layout.root} is a source checkout, not the bin directory of an unpacked release`,
    };
  }
  const files: ShippedFiles = source.layout.shipped;
  return files.kind === 'release' ? { kind: 'release', root: files.root, version, beta } : files;
};

export const legalFilesRoot = (source: ReleaseSource): string | undefined => {
  if (source.stamp.kind !== 'release') return programFilesRoot(source.layout);
  const files = unpackedRelease(source);
  return files.kind === 'release' ? files.root : undefined;
};
