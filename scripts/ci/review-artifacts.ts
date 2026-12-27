import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { UnavailableEvidence } from './review-run.ts';
import { fieldOf } from './unknown-fields.ts';

export const githubReadTimeoutMs = 30_000;

const limits = {
  maxBuffer: 16 * 1024 * 1024,
  timeout: githubReadTimeoutMs,
  killSignal: 'SIGKILL',
  stdio: 'pipe',
} as const;

function github(path: string): Buffer {
  return execFileSync('gh', ['api', '--method', 'GET', path], {
    ...limits,
    env: { PATH: process.env.PATH, GH_TOKEN: process.env.GH_TOKEN },
  });
}

export function githubJson(path: string): unknown {
  return JSON.parse(github(path).toString('utf8'));
}

export const githubPages = (path: string) => (page: number) =>
  githubJson(page === 1 ? path : `${path}&page=${page}`);

export function readArtifact(repo: string, runId: number, name: string, filename: string): Buffer {
  return verifiedArtifact(repo, runId, name, filename).contents;
}

export function verifiedArtifact(repo: string, runId: number, name: string, filename: string) {
  const actions = `repos/${repo}/actions`;
  const listing = githubJson(`${actions}/runs/${runId}/artifacts?name=${encodeURIComponent(name)}`);
  const artifacts = fieldOf(listing, 'artifacts');
  if (fieldOf(listing, 'total_count') !== 1 || !Array.isArray(artifacts) || artifacts.length !== 1)
    throw new UnavailableEvidence(`Expected one ${name} artifact for run ${runId}`);
  const artifact: unknown = artifacts[0];
  const id = fieldOf(artifact, 'id');
  if (
    typeof id !== 'number' ||
    !Number.isSafeInteger(id) ||
    id < 1 ||
    fieldOf(artifact, 'name') !== name ||
    fieldOf(artifact, 'expired') !== false ||
    fieldOf(fieldOf(artifact, 'workflow_run'), 'id') !== runId
  )
    throw new UnavailableEvidence(`Invalid or expired ${name} artifact for run ${runId}`);
  const archive = github(`${actions}/artifacts/${id}/zip`);
  const digest = createHash('sha256').update(archive).digest('hex');
  if (fieldOf(artifact, 'digest') !== `sha256:${digest}`)
    throw new UnavailableEvidence(`Digest mismatch for ${name} artifact ${id}`);
  const directory = mkdtempSync(join(tmpdir(), 'review-artifact-'));
  try {
    const path = join(directory, 'artifact.zip');
    writeFileSync(path, archive);
    const options = { ...limits, env: { PATH: process.env.PATH } };
    if (!execFileSync('unzip', ['-Z1', path], options).equals(Buffer.from(`${filename}\n`)))
      throw new UnavailableEvidence(`Expected only ${filename} in artifact ${id}`);
    const contents = execFileSync('unzip', ['-p', path], options);
    return { id, digest, contents };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
