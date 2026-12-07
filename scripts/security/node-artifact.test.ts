import { readFileSync } from 'node:fs';

import { Schema } from 'effect';
import { describe, expect, it } from 'vitest';

import { nodeArtifact } from './node-artifact.ts';

const pinnedNodeVersion = readFileSync(new URL('../../.nvmrc', import.meta.url), 'utf8').trim();
const committedManifest = Schema.decodeUnknownSync(
  Schema.Struct({
    version: Schema.String,
    checksums: Schema.Record(Schema.String, Schema.String),
  }),
)(JSON.parse(readFileSync(new URL('./node-artifacts.json', import.meta.url), 'utf8')));

describe('pinned Node release artifact', () => {
  it('names the committed .nvmrc version in the committed Node manifest', () => {
    expect(committedManifest.version).toBe(pinnedNodeVersion);
    expect(nodeArtifact('linux_x64').version).toBe(pinnedNodeVersion);
  });

  it('resolves the official linux-x64 archive URL and its committed SHA-256 for the pinned version', () => {
    expect(
      nodeArtifact('linux_x64', {
        nvmrc: '22.23.5\n',
        manifest: {
          version: '22.23.5',
          corepack: { version: '0.36.0', integrity: `sha512-${'A'.repeat(86)}==` },
          checksums: { linux_x64: 'a'.repeat(64) },
        },
      }),
    ).toEqual({
      version: '22.23.5',
      archive: 'node-v22.23.5-linux-x64.tar.xz',
      root: 'node-v22.23.5-linux-x64',
      sha256: 'a'.repeat(64),
      url: 'https://nodejs.org/dist/v22.23.5/node-v22.23.5-linux-x64.tar.xz',
    });
  });

  it('fails when .nvmrc and the Node manifest name different versions', () => {
    expect(() =>
      nodeArtifact('linux_x64', {
        nvmrc: '22.23.6\n',
        manifest: {
          version: '22.23.5',
          corepack: { version: '0.36.0', integrity: `sha512-${'A'.repeat(86)}==` },
          checksums: { linux_x64: 'a'.repeat(64) },
        },
      }),
    ).toThrow(
      '.nvmrc pins Node 22.23.6 but scripts/security/node-artifacts.json names 22.23.5; update both together',
    );
  });

  it('fails when the manifest has no well-formed SHA-256 for the requested platform', () => {
    for (const checksums of [{}, { linux_x64: 'A'.repeat(64) }, { linux_x64: 'a'.repeat(63) }]) {
      expect(() =>
        nodeArtifact('linux_x64', {
          nvmrc: '22.23.5',
          manifest: {
            version: '22.23.5',
            corepack: { version: '0.36.0', integrity: `sha512-${'A'.repeat(86)}==` },
            checksums,
          },
        }),
      ).toThrow('scripts/security/node-artifacts.json has no Node artifact for linux_x64');
    }
  });
});
