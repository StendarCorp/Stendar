import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

type Checksums = { readonly [platform: string]: string };

type GitleaksManifest = {
  readonly version: string;
  readonly checksums: Checksums;
  readonly programs: Checksums;
};

const isChecksums = (value: unknown): value is Checksums =>
  typeof value === 'object' &&
  value !== null &&
  Object.values(value).every((checksum) => typeof checksum === 'string');

const isGitleaksManifest = (value: unknown): value is GitleaksManifest =>
  typeof value === 'object' &&
  value !== null &&
  'version' in value &&
  typeof value.version === 'string' &&
  'checksums' in value &&
  isChecksums(value.checksums) &&
  'programs' in value &&
  isChecksums(value.programs);

const parsedManifest: unknown = JSON.parse(
  readFileSync(new URL('./gitleaks-artifacts.json', import.meta.url), 'utf8'),
);
if (!isGitleaksManifest(parsedManifest)) {
  throw new Error(
    'scripts/security/gitleaks-artifacts.json must hold a version string and two objects of SHA-256 strings: checksums for the release archives and programs for the gitleaks program in each',
  );
}
const manifest: GitleaksManifest = parsedManifest;

const pinnedChecksum = (checksums: Checksums, platform: string): string => {
  const sha256 = checksums[platform];
  if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new Error(
      `scripts/security/gitleaks-artifacts.json has no artifact for ${platform}. In a reviewed change, add the 64-character SHA-256 from the gitleaks release checksums for that platform, and the SHA-256 of the program in that archive, or run on a listed platform; do not skip the secret scan.`,
    );
  }
  return sha256;
};

function gitleaksArtifact(platform: string): {
  readonly archive: string;
  readonly sha256: string;
  readonly url: string;
  readonly programSha256: string;
} {
  const extension = platform.startsWith('windows_') ? 'zip' : 'tar.gz';
  const archive = `gitleaks_${manifest.version}_${platform}.${extension}`;
  return {
    archive,
    sha256: pinnedChecksum(manifest.checksums, platform),
    url: `https://github.com/gitleaks/gitleaks/releases/download/v${manifest.version}/${archive}`,
    programSha256: pinnedChecksum(manifest.programs, platform),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [platform] = process.argv.slice(2);
  if (platform === '--version') {
    console.log(manifest.version);
  } else {
    const { archive, sha256, url, programSha256 } = gitleaksArtifact(String(platform));
    console.log([archive, sha256, url, programSha256].join('\n'));
  }
}
