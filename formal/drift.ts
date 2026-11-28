#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const MODELS = [
  {
    model: 'formal/MoneyActions.tla',
    paths: [
      'control/src/actions/assembly.ts',
      'control/src/actions/index.ts',
      'control/src/actions/submission-proofs.ts',
      'control/src/authority/reservations/assembly.ts',
      'control/src/coordination/action-worker.ts',
      'control/src/coordination/cancellation.ts',
      'control/src/coordination/commitment.ts',
      'control/src/coordination/emergency-stop.ts',
      'control/src/coordination/execution-start.ts',
      'control/src/coordination/expiry.ts',
      'control/src/coordination/financial-support.ts',
      'control/src/coordination/outcome-recording.ts',
      'control/src/coordination/paired-phone-decision.ts',
      'control/src/coordination/proposal-acceptance.ts',
      'control/src/coordination/proposal-decision.ts',
      'control/src/coordination/reconciliation.ts',
      'control/src/coordination/restart-classification.ts',
      'features/exchange/src/execution-port.ts',
    ],
    configurations: [
      'coinbase',
      'conclusive',
      'limits',
      'mixed-routes',
      'one-plan',
      'phone-no-passkey',
      'repro-allowance-count',
      'repro-early-close',
      'repro-phone-approval',
      'repro-plan-twice',
      'repro-weak-close',
    ],
  },
  {
    model: 'formal/Pairing.tla',
    paths: [
      'apps/local-runtime/src/composition/relay-links.ts',
      'apps/phone-page/src/pairing.ts',
      'harness/paired-phone-protocol/src/messages.ts',
      'harness/relay-channel/src/cpace.ts',
      'harness/relay-channel/src/pairing-code-proof.ts',
    ],
    configurations: [
      'pairing',
      'repro-pairing-phone-count',
      'repro-pairing-relay',
      'repro-pairing-tag-code-only',
      'repro-pairing-tag-role',
    ],
  },
] as const;

export const MODELLED_PATHS: readonly string[] = MODELS.flatMap((entry) => entry.paths);

export const MODEL_PATHS: readonly string[] = MODELS.map((entry) => entry.model);

const TRAILER = /^Model-Unchanged:\s*\S/mu;

const git = (args: readonly string[]): string => execFileSync('git', args, { encoding: 'utf8' });

export const driftProblem = ({
  changedPaths,
  commitMessages,
}: {
  readonly changedPaths: readonly string[];
  readonly commitMessages: readonly string[];
}): string | null => {
  if (commitMessages.some((message) => TRAILER.test(message))) return null;
  const stale = MODELS.flatMap(({ model, paths }) => {
    const modelled = changedPaths.filter((path) =>
      paths.some((modelledPath) => modelledPath === path),
    );
    return modelled.length === 0 || changedPaths.includes(model) ? [] : [{ model, modelled }];
  });
  if (stale.length === 0) return null;
  return [
    ...stale.flatMap(({ model, modelled }) => [
      `This change touches modelled code but not ${model}:`,
      ...modelled.map((path) => `  ${path}`),
    ]),
    `Update the model in the same change, or add a "Model-Unchanged: <reason>"`,
    `trailer to a commit when the model still describes the code.`,
  ].join('\n');
};

const main = () => {
  const [base, head] = process.argv.slice(2);
  if (base === undefined || head === undefined) {
    throw new Error('usage: node formal/drift.ts <base> <head>');
  }
  const missing = [...MODELLED_PATHS, ...MODEL_PATHS].filter((path) => !existsSync(path));
  if (missing.length > 0) {
    console.error(`formal/drift.ts names files that no longer exist: ${missing.join(', ')}`);
    process.exitCode = 1;
    return;
  }
  const changedPaths = git(['diff', '--name-only', `${base}...${head}`])
    .split('\n')
    .filter((path) => path.length > 0);
  const commitMessages = git(['log', '--format=%B%x00', `${base}..${head}`])
    .split('\0')
    .map((message) => message.trim())
    .filter((message) => message.length > 0);
  const problem = driftProblem({ changedPaths, commitMessages });
  if (problem !== null) {
    console.error(problem);
    process.exitCode = 1;
    return;
  }
  console.log('model drift check passed');
};

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
