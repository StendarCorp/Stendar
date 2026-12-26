#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readIfPresent } from './files.ts';

const TLA2TOOLS = {
  version: '1.7.4',
  url: 'https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar',
  sha256: '936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88',
};

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

export const cachedJar = async (): Promise<string> => {
  const override = process.env.STENDAR_TLA2TOOLS_JAR;
  const cacheRoot = process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache');
  const path = override ?? join(cacheRoot, 'stendar', `tla2tools-${TLA2TOOLS.version}.jar`);
  const existing = await readIfPresent(path);
  if (existing !== undefined) {
    if (sha256(existing) !== TLA2TOOLS.sha256) {
      throw new Error(`${path} does not match the pinned tla2tools ${TLA2TOOLS.version} digest`);
    }
    return path;
  }
  if (override !== undefined) throw new Error(`STENDAR_TLA2TOOLS_JAR names a missing file`);
  const response = await fetch(TLA2TOOLS.url);
  if (!response.ok) throw new Error(`downloading tla2tools failed with HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (sha256(bytes) !== TLA2TOOLS.sha256) {
    throw new Error(
      `the downloaded tla2tools ${TLA2TOOLS.version} does not match its pinned digest`,
    );
  }
  await mkdir(dirname(path), { recursive: true });
  const partial = `${path}.${randomUUID()}.partial`;
  try {
    await writeFile(partial, bytes);
    await rename(partial, path);
  } finally {
    await rm(partial, { force: true });
  }
  return path;
};

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(await cachedJar());
}
