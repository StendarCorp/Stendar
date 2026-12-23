import { readFileSync } from 'node:fs';

type GitleaksManifest = {
  readonly version: string;
  readonly checksums: { readonly [platform: string]: string };
};

const isGitleaksManifest = (value: unknown): value is GitleaksManifest =>
  typeof value === 'object' &&
  value !== null &&
  'version' in value &&
  typeof value.version === 'string' &&
  'checksums' in value &&
  typeof value.checksums === 'object' &&
  value.checksums !== null &&
  Object.values(value.checksums).every((checksum) => typeof checksum === 'string');

const parsedManifest: unknown = JSON.parse(
  readFileSync(new URL('./gitleaks-artifacts.json', import.meta.url), 'utf8'),
);
if (!isGitleaksManifest(parsedManifest)) {
  throw new Error(
    'scripts/security/gitleaks-artifacts.json must hold a version string and a checksums object of SHA-256 strings',
  );
}
const manifest: GitleaksManifest = parsedManifest;

function gitleaksArtifact(platform: string): { readonly archive: string; readonly sha256: string } {
  const sha256 = manifest.checksums[platform];
  if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new Error(
      `scripts/security/gitleaks-artifacts.json has no artifact for ${platform}. Add the 64-character SHA-256 from the gitleaks release checksums for that platform in a reviewed change, or run on a listed platform; do not skip the secret scan.`,
    );
  }
  const extension = platform.startsWith('windows_') ? 'zip' : 'tar.gz';
  return { archive: `gitleaks_${manifest.version}_${platform}.${extension}`, sha256 };
}

const platform = process.argv[2];
if (platform === '--version') {
  console.log(manifest.version);
} else {
  const { archive, sha256 } = gitleaksArtifact(String(platform));
  console.log(`${archive}\n${sha256}`);
}
