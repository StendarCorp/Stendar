import { readFileSync } from 'node:fs';

export type CorepackArtifact = {
  readonly version: string;
  readonly integrity: string;
};

export type NodeArtifactManifest = {
  readonly version: string;
  readonly corepack: CorepackArtifact;
  readonly checksums: { readonly [platform: string]: string };
};

export type NodeArtifact = {
  readonly version: string;
  readonly archive: string;
  readonly root: string;
  readonly sha256: string;
  readonly url: string;
};

const isCorepackArtifact = (value: unknown): value is CorepackArtifact =>
  typeof value === 'object' &&
  value !== null &&
  'version' in value &&
  typeof value.version === 'string' &&
  /^[0-9]+\.[0-9]+\.[0-9]+$/.test(value.version) &&
  'integrity' in value &&
  typeof value.integrity === 'string' &&
  /^sha512-[A-Za-z0-9+/]{86}==$/.test(value.integrity);

const isNodeArtifactManifest = (value: unknown): value is NodeArtifactManifest =>
  typeof value === 'object' &&
  value !== null &&
  'version' in value &&
  typeof value.version === 'string' &&
  'corepack' in value &&
  isCorepackArtifact(value.corepack) &&
  'checksums' in value &&
  typeof value.checksums === 'object' &&
  value.checksums !== null &&
  Object.values(value.checksums).every((checksum) => typeof checksum === 'string');

const committedManifest = (): NodeArtifactManifest => {
  const manifest: unknown = JSON.parse(
    readFileSync(new URL('./node-artifacts.json', import.meta.url), 'utf8'),
  );
  if (!isNodeArtifactManifest(manifest)) {
    throw new Error(
      'scripts/security/node-artifacts.json must hold a version string, a corepack object with an exact version and its npm sha512 integrity, and a checksums object of SHA-256 strings',
    );
  }
  return manifest;
};
const committedNvmrc = () => readFileSync(new URL('../../.nvmrc', import.meta.url), 'utf8');
const archivePlatforms: { readonly [platform: string]: string } = { linux_x64: 'linux-x64' };

export function nodeArtifact(
  platform: string,
  {
    manifest = committedManifest(),
    nvmrc = committedNvmrc(),
  }: { readonly manifest?: NodeArtifactManifest; readonly nvmrc?: string } = {},
): NodeArtifact {
  const pinned = nvmrc.trim();
  if (pinned !== manifest.version) {
    throw new Error(
      `.nvmrc pins Node ${pinned} but scripts/security/node-artifacts.json names ${manifest.version}; update both together`,
    );
  }
  const sha256 = Object.hasOwn(manifest.checksums, platform)
    ? manifest.checksums[platform]
    : undefined;
  const archivePlatform = Object.hasOwn(archivePlatforms, platform)
    ? archivePlatforms[platform]
    : undefined;
  if (archivePlatform === undefined || sha256 === undefined || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new Error(
      `scripts/security/node-artifacts.json has no Node artifact for ${platform}. Add the platform and its SHA-256 from the Node.js SHASUMS256.txt in a reviewed change, or build on a listed platform.`,
    );
  }
  const root = `node-v${manifest.version}-${archivePlatform}`;
  const archive = `${root}.tar.xz`;
  return {
    version: manifest.version,
    archive,
    root,
    sha256,
    url: `https://nodejs.org/dist/v${manifest.version}/${archive}`,
  };
}

export const corepackArtifact = (
  manifest: NodeArtifactManifest = committedManifest(),
): CorepackArtifact => manifest.corepack;
