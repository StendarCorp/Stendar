import type { TestProject } from 'vitest/node';
import { cachedJar } from '../formal/check.ts';
import { installPinnedGitleaks } from '../scripts/security/pinned-gitleaks.ts';
import { withOutsideNetwork } from './closed-network.ts';
import type { PinnedTool } from './pinned-tool.ts';

const readied = async (tool: string, ready: Promise<string>): Promise<PinnedTool> => {
  try {
    return { path: await ready };
  } catch (cause) {
    const failure = `${tool} could not be made ready before the tests: ${cause instanceof Error ? cause.message.trim() : String(cause)}`;
    process.stderr.write(`${failure}\n`);
    return { failure };
  }
};

export default async function setup(project: Pick<TestProject, 'provide'>): Promise<void> {
  const [gitleaks, tla2tools] = await Promise.all([
    readied('gitleaks', installPinnedGitleaks({ env: withOutsideNetwork(process.env) })),
    readied('tla2tools', cachedJar()),
  ]);
  project.provide('pinnedTools', { gitleaks, tla2tools });
}
