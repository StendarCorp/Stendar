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

function failureCause(error: unknown) {
  const code = fieldOf(error, 'code');
  if (code === 'ENOENT') return 'gh is not on PATH';
  if (code === 'ETIMEDOUT') return `gh did not finish within ${githubReadTimeoutMs / 1000} seconds`;
  const output = String(fieldOf(error, 'stderr'));
  const status = /\(HTTP (\d{3})\)/.exec(output)?.[1];
  if (status === '401')
    return 'GitHub rejected the credentials (HTTP 401). Check GH_TOKEN and HTTPS_PROXY';
  if (status === '403')
    return 'GitHub or the network proxy refused this account or session (HTTP 403)';
  if (status) return `GitHub answered (HTTP ${status})`;
  const host = /\b(?:Get|Post) "https:\/\/([A-Za-z0-9.-]+)/.exec(output)?.[1];
  if (host)
    return `gh could not connect to ${host}. Check that the network settings of this session allow it`;
  return 'gh gave no HTTP status or host';
}

export class GitHubFailure extends Error {
  readonly stderr: string;
  readonly status: number | undefined;
  constructor(method: string, path: string, error: unknown) {
    const cause = failureCause(error);
    super(`${method} ${path} failed. ${cause}`);
    this.stderr = cause;
    const status = /\(HTTP (\d{3})\)/.exec(cause)?.[1];
    this.status = status === undefined ? undefined : Number(status);
  }
}

export function github(method: 'GET' | 'POST', path: string, body?: unknown): Buffer {
  const input = body === undefined ? [] : ['--input', '-'];
  try {
    return execFileSync('gh', ['api', '--method', method, path, ...input], {
      ...limits,
      ...(body === undefined ? {} : { input: JSON.stringify(body) }),
      env: {
        PATH: process.env.PATH,
        GH_TOKEN: process.env.GH_TOKEN,
        HTTPS_PROXY: process.env.HTTPS_PROXY,
      },
    });
  } catch (error) {
    throw new GitHubFailure(method, path, error);
  }
}

export function githubJson(path: string): unknown {
  return JSON.parse(github('GET', path).toString('utf8'));
}

export const githubPages = (path: string) => (page: number) =>
  githubJson(page === 1 ? path : `${path}&page=${page}`);

export function readArtifact(repo: string, runId: number, name: string, filename: string): Buffer {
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
  const archive = github('GET', `${actions}/artifacts/${id}/zip`);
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
    return execFileSync('unzip', ['-p', path], options);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
