import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, relative } from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { MODELS } from '../../formal/drift.ts';
import { isolatedChildEnvironment } from '../../tests/isolated-home.ts';
import { matching } from '../../tests/matchers.ts';
import policyRoot from '../security/policy-root.json' with { type: 'json' };
import { planChange, planCheckNames } from './review-plan.ts';
import type { ImportEdge } from './typescript-import-resolver.ts';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function repository() {
  const repo = mkdtempSync(join(tmpdir(), 'review-plan-test-'));
  directories.push(repo);
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=fixture',
        '-c',
        'user.email=fixture@localhost',
        '-c',
        'commit.gpgSign=false',
        ...args,
      ],
      {
        cwd: repo,
        encoding: 'utf8',
        env: { ...isolatedChildEnvironment(), PATH: process.env.PATH },
      },
    ).trim();
  const write = (path: string, source: string) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), source);
  };
  const commit = (message: string) => {
    git('add', '.');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  write('package.json', '{"name":"fixture","private":true}');
  write('pnpm-workspace.yaml', 'packages: []\n');
  write(
    'scripts/ci/modules.json',
    JSON.stringify({
      modules: [
        { id: 'control-actions', roots: ['src/orders', 'control/src/actions'], moneyPath: true },
        { id: 'cli', roots: ['src/cli'] },
        {
          id: 'control-implementation',
          roots: [
            'control/src/authority',
            'control/src/coordination',
            'control/src/contracts',
            'control/src/resources',
          ],
        },
        {
          id: 'exchange',
          roots: ['features/exchange', 'sdk/provider-coinbase', 'sdk/provider-example'],
        },
        {
          id: 'runtime',
          roots: [
            'apps/local-runtime/src',
            'interfaces/cli/src',
            'harness/connections/src',
            'harness/client-protocol/src',
          ],
        },
        { id: 'skills', roots: ['.agents', '.claude', 'scripts/skills'] },
        { id: 'control-lifecycle', roots: ['control/src/lifecycle'] },
        { id: 'local-runtime-redesign-tests', roots: ['apps/local-runtime/tests/redesign'] },
        { id: 'docs', roots: ['docs'] },
        { id: 'package-mcp', roots: ['ai/mcp'] },
        { id: 'repository-integration-tests', roots: ['tests'], tooling: true },
        { id: 'repository-ci-tooling', roots: ['scripts/ci', '.github'] },
        { id: 'repository-security', roots: ['scripts/security'] },
        { id: 'typescript-config', roots: ['tooling/typescript-config'] },
        { id: 'package-verify-stendar', roots: ['tooling/verify-stendar'] },
        {
          id: 'root',
          roots: [
            '.gitleaks.toml',
            '.gitignore',
            '.oxfmtrc.json',
            'README.md',
            'CONTRIBUTING.md',
            'SECURITY.md',
            'package.json',
            'pnpm-workspace.yaml',
          ],
        },
      ],
    }),
  );
  write('src/orders/send.ts', "export { price } from '../cli/price.js';\n");
  write('src/cli/price.ts', 'export const price = 4;\n');
  write('docs/src/content/docs/guide.md', 'guide\n');
  const base = commit('base');
  return { repo, base, commit, git, write };
}

function contextualInterval() {
  const r = repository();
  const file = 'src/cli/sample.test.ts';
  const marker = 'src/cli/context.ts';
  const policy = 'scripts/ci/integration-selection.json';
  const writePolicy = (testPrefixes: string[]) =>
    r.write(policy, JSON.stringify({ harnessRoots: ['src/orders'], testPrefixes }));
  writePolicy(['tests/ordinary-']);
  r.write(file, 'export const sample = 1;');
  const base = r.commit('prepare inert policy and sample');
  r.write(file, 'export const sample = 2;');
  const head = r.commit('edit ordinary sample');
  r.git('checkout', '-q', '--detach', base);
  r.write(marker, 'export const context = true;');
  writePolicy([file]);
  const proposal = r.commit('record context fixture policy');
  const targetContext = {
    reviewed: { base, head: proposal },
    prospective: { base: head, head: proposal },
  };
  return { file, marker, request: { repo: r.repo, base, head, targetContext } };
}

describe('review plan', { timeout: 30_000 }, () => {
  it.each(['reviewed', 'prospective'] as const)(
    'retains a dependency resolved only in the %s context',
    (side) => {
      const { file, marker, request } = contextualInterval();
      const markerValue = side === 'reviewed' ? '1' : '2';
      const dependency: ImportEdge = {
        kind: 'repository',
        specifier: './sample.js',
        resolvedFile: file,
        reExportChain: [],
        typeOnly: false,
      };
      const plan = planChange(request, {
        createResolver: ({ repoRoot }) => ({
          resolve: (from) =>
            from === 'src/orders/send.ts' &&
            existsSync(join(repoRoot, marker)) &&
            readFileSync(join(repoRoot, file), 'utf8').includes(markerValue)
              ? [dependency]
              : [],
        }),
      });
      expect(plan.reasons).toContainEqual({
        rule: 'protected-source-dependency',
        path: file,
        side,
      });
    },
  );

  it.each(['reviewed', 'prospective'] as const)(
    'requires fresh review when the %s dependency graph is unknown',
    (side) => {
      const { file, marker, request } = contextualInterval();
      const markerValue = side === 'reviewed' ? '1' : '2';
      const unknown: ImportEdge = { kind: 'unresolved', specifier: './sample.js', typeOnly: false };
      const plan = planChange(request, {
        createResolver: ({ repoRoot }) => ({
          resolve: (from) =>
            from === 'src/orders/send.ts' &&
            existsSync(join(repoRoot, marker)) &&
            readFileSync(join(repoRoot, file), 'utf8').includes(markerValue)
              ? [unknown]
              : [],
        }),
      });
      expect(plan.reasons).toContainEqual({
        rule: 'unclassified-protected-dependency',
        path: 'src/orders/send.ts',
        side,
      });
      expect(plan.requiresFreshReview).toBe(true);
    },
  );

  it('classifies existing proof under both effective policies for the target interval', () => {
    const { file, request } = contextualInterval();
    const plan = planChange(request);
    expect(plan.reasons).toEqual(
      matching.arrayContaining(
        (['reviewed', 'prospective'] as const).map((side) => ({
          rule: 'existing-protected-proof',
          path: file,
          side,
        })),
      ),
    );
    expect(plan.requiresFreshReview).toBe(true);
    expect(plan.checks).toContain('invariant-proof');
  });

  it('defines what satisfies every check a reviewer can receive', () => {
    const guide = readFileSync(
      new URL('../../.agents/skills/warden-check/references/change-proof.md', import.meta.url),
      'utf8',
    );
    const rows = guide.split('\n').flatMap((line) => {
      const cell = /^\|\s*`([^`]+)`\s*\|/.exec(line);
      return cell ? [cell[1]] : [];
    });
    expect(rows.sort()).toEqual([...planCheckNames, 'model:<specification>'].sort());
  });

  it('keeps review across unrelated edits when an order uses a JSON default import', () => {
    const r = repository();
    const terms = 'src/cli/terms.json';
    r.write(terms, '{"precision": 2}');
    r.write(
      'src/orders/send.ts',
      "import terms from '../cli/terms.json' with { type: 'json' }; export const precision = terms.precision;",
    );
    const base = r.commit('load order terms');
    r.write('src/cli/display.ts', 'export const heading = "Orders";');
    const unrelated = r.commit('edit display');
    expect(planChange({ repo: r.repo, base, head: unrelated }).requiresFreshReview).toBe(false);
    r.write(terms, '{"precision": 3}');
    const changed = r.commit('change order precision');
    const plan = planChange({ repo: r.repo, base: unrelated, head: changed });
    expect(plan.requiresFreshReview).toBe(true);
    expect(plan.reasons).toContainEqual({
      rule: 'protected-source-dependency',
      path: terms,
      side: 'base',
    });
    r.write(
      'src/orders/send.ts',
      "import terms from '../cli/missing.json' with { type: 'json' }; export const precision = terms.precision;",
    );
    const missing = r.commit('missing terms');
    r.write('src/cli/display.ts', 'export const heading = "Trading";');
    const next = r.commit('another edit');
    expect(planChange({ repo: r.repo, base: missing, head: next }).requiresFreshReview).toBe(true);
  });

  it('keeps the queue proofs for a plain guide edit without requesting incident review', () => {
    const r = repository();
    r.write('docs/src/content/docs/guide.md', 'edited guide\n');
    const head = r.commit('docs: clarify guide');
    const result = planChange({ repo: r.repo, base: r.base, head });
    expect(result.models).toEqual([]);
    expect(result.verificationDepth).toBe(1);
    expect(result.version).toBe(2);
    expect(result.reviewerCount).toBe(1);
    expect(result.requiresFreshReview).toBe(false);
    expect(result.checks).toContain('advised-commands');
    expect(result.checks).toContain('queue-integration');
    expect(result.checks).toContain('queue-source-end-states');
  });

  it.each([
    ['control/src/authority/standing-authorizations/assembly.ts', 'direct-authority'],
    ['control/src/coordination/emergency-stop.ts', 'direct-authority'],
    ['control/src/coordination/restart-classification.ts', 'direct-execution'],
    ['control/src/coordination/owner-programs.ts', 'direct-authority'],
    ['control/src/coordination/proposal-acceptance.ts', 'direct-authority'],
    ['control/src/contracts/operation-contract.ts', 'direct-execution'],
    ['harness/connections/src/idempotency.ts', 'direct-execution'],
    ['control/src/contracts/decimal.ts', 'direct-financial-calculation'],
    ['control/src/contracts/valuation.ts', 'direct-financial-calculation'],
    ['features/exchange/src/bindings/example/index.ts', 'direct-execution'],
    ['sdk/provider-example/src/order-submission.ts', 'direct-execution'],
    ['sdk/provider-coinbase/src/assembly.ts', 'direct-execution'],
    ['sdk/provider-coinbase/src/index.ts', 'direct-execution'],
    ['harness/client-protocol/src/agent-credential-files.ts', 'direct-custody'],
    ['control/src/lifecycle/agent-credential-file.ts', 'direct-custody'],
    ['apps/local-runtime/src/adapters/configured-protected-secret-custody.ts', 'direct-custody'],
    ['interfaces/cli/src/integration/credential-writer.ts', 'direct-custody'],
    ['scripts/ci/release-bundle.ts', 'direct-release-integrity'],
    ['interfaces/cli/src/release/release-launcher.ts', 'direct-release-integrity'],
  ])('requires two reviewers and identifies the direct risk in %s', (path, rule) => {
    const r = repository();
    r.write(path, 'export const value = 1;');
    const head = r.commit('introduce protected operation');
    const plan = planChange({ repo: r.repo, base: r.base, head });
    expect(plan.reviewerCount).toBe(2);
    expect(plan.requiresFreshReview).toBe(true);
    expect(plan.reasons).toContainEqual({ rule, path, side: 'change' });
  });

  it('keeps one reviewer for policy, verification, read-only queries and ordinary callers', () => {
    const r = repository();
    for (const path of [
      '.github/workflows/ci.yml',
      'scripts/ci/review-plan.ts',
      'scripts/ci/release-install-script.test.ts',
      'scripts/security/policy-root.json',
      'tests/integration/coinbase-exchange-flow.test.ts',
      'tooling/verify-stendar/src/release-verification-entry.ts',
      'control/src/authority/policy/assembly.test.ts',
      'control/src/authority/policy/README.md',
      'features/exchange/tests/execution-port.test.ts',
      'sdk/provider-coinbase/src/read-client.ts',
      'interfaces/cli/src/integration/curated-exchange.ts',
      'apps/local-runtime/src/composition/doctor-approval-route-part.ts',
      'apps/local-runtime/src/adapters/call-record.ts',
      'ai/mcp/src/tools.ts',
    ])
      r.write(path, 'export const value = 1;');
    const head = r.commit('change proof and read operations');
    const plan = planChange({ repo: r.repo, base: r.base, head });
    expect(plan.reviewerCount).toBe(1);
    expect(plan.verificationDepth).toBe(4);
    expect(plan.requiresFreshReview).toBe(true);
    expect(plan.checks).toContain('admission-policy-tests');
  });

  it('names the model of code that main has renamed since, and changes nothing else in the plan', () => {
    const modelled = MODELS.find(({ model }) => model === 'formal/Pairing.tla')?.paths[0] ?? '';
    const code = 'export const links = 4;\nexport const spares = 2;\n';
    const planAfterRename = (target: string) => {
      const r = repository();
      const former = 'src/cli/former.ts';
      r.write(former, code);
      const start = r.commit('code under its former name');
      r.write(former, code.replace('2', '3'));
      const head = r.commit('change it there');
      r.git('checkout', '-q', '--detach', start);
      r.git('rm', '-q', former);
      r.write(target, code);
      return planChange({ repo: r.repo, base: r.commit('rename it on main'), head });
    };
    const missed = planAfterRename(modelled);
    const ordinary = planAfterRename(join(dirname(modelled), 'unmodelled.ts'));
    expect(ordinary.models).toEqual([]);
    expect(missed.models).toEqual(['Pairing.tla']);
    expect(missed.checks.filter((check) => !ordinary.checks.includes(check))).toEqual([
      'model:Pairing.tla',
    ]);
    expect([missed.reviewerCount, ordinary.reviewerCount]).toEqual([1, 1]);
    expect(missed.verificationDepth).toBe(4);
    const named = { rule: 'formal-invariant', path: modelled, side: 'candidate' };
    expect(missed.reasons).toContainEqual(named);
    expect(missed.reasons.filter(({ rule }) => rule !== named.rule)).toEqual(ordinary.reasons);
  });

  it('plans a change that conflicts with main from its own files', () => {
    const modelled = MODELS.find(({ model }) => model === 'formal/Pairing.tla')?.paths[0] ?? '';
    const r = repository();
    r.write(modelled, 'export const links = 1;\n');
    const start = r.commit('modelled code');
    r.write(modelled, 'export const links = 2;\n');
    const head = r.commit('change it');
    r.git('checkout', '-q', '--detach', start);
    r.write(modelled, 'export const links = 3;\n');
    const conflicting = planChange({ repo: r.repo, base: r.commit('change it on main'), head });
    const alone = planChange({ repo: r.repo, base: start, head });
    expect(conflicting.models).toEqual(['Pairing.tla']);
    expect([conflicting.checks, conflicting.reviewerCount, conflicting.verificationDepth]).toEqual([
      alone.checks,
      alone.reviewerCount,
      alone.verificationDepth,
    ]);
  });

  it('gives the reasons of one changed file together', () => {
    const [first = '', second = ''] = MODELS.flatMap(({ paths }) => paths)
      .filter((path) => path.startsWith('control/src/coordination/'))
      .toSorted();
    const r = repository();
    r.write(first, 'export const first = 1;\n');
    r.write(second, 'export const second = 1;\n');
    const { reasons } = planChange({ repo: r.repo, base: r.base, head: r.commit('add both') });
    const rules = (path: string) =>
      reasons.filter((reason) => reason.path === path && reason.side === 'change');
    expect(rules(first).map(({ rule }) => rule)).toContain('formal-invariant');
    expect(reasons.filter(({ side }) => side === 'candidate')).toEqual([]);
    expect(reasons.filter(({ side }) => side === 'change')).toEqual([
      ...rules(first),
      ...rules(second),
    ]);
  });

  it('plans from a scratch folder that the caller names from where it stands', () => {
    const r = repository();
    r.write('src/cli/price.ts', 'export const price = 5;\n');
    const head = r.commit('change a price');
    const scratch = join(r.repo, '.git', 'scratch');
    mkdirSync(scratch);
    vi.stubEnv('TMPDIR', relative(process.cwd(), scratch));
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    expect(planChange({ repo: r.repo, base: r.base, head }).models).toEqual([]);
  });

  it('keeps one reviewer for action list page limits alone and two for a mixed execution edit', () => {
    const r = repository();
    const path = 'control/src/actions/index.ts';
    const limits = (page: number, duration: number) =>
      `export const ACTION_LIST_DEFAULT_LIMIT = ${page};\nexport const PLAN_VALIDITY_MINIMUM_MILLISECONDS = ${duration};\n`;
    r.write(path, limits(50, 60000));
    const base = r.commit('initial limits');
    r.write(path, limits(51, 60000));
    const list = planChange({ repo: r.repo, base, head: r.commit('change page size') });
    expect(list.reviewerCount).toBe(1);
    expect(list.verificationDepth).toBe(4);
    expect(list.models).toContain('MoneyActions.tla');
    r.write(path, limits(51, 30000));
    expect(planChange({ repo: r.repo, base, head: r.commit('change both') }).reviewerCount).toBe(2);
  });

  it('requires both independent incident reviews after moving an order outside its old owner', () => {
    const r = repository();
    const path = 'control/src/actions/assembly.ts';
    r.write(path, 'export const submit = () => 1;');
    const base = r.commit('prepare execution');
    renameSync(join(r.repo, path), join(r.repo, 'src/cli/send.ts'));
    const head = r.commit('refactor: move order');
    const result = planChange({ repo: r.repo, base, head });
    expect(result.reviewerCount).toBe(2);
    expect(result.verificationDepth).toBe(4);
    expect(result.checks).toContain('financial-boundaries');
    expect(result.reasons).toContainEqual(matching.objectContaining({ path, side: 'base' }));
  });

  it('protects a shared dependency used by order submission', () => {
    const r = repository();
    r.write('src/cli/price.ts', 'export const price = 5;\n');
    const head = r.commit('feat: adjust price');
    const result = planChange({ repo: r.repo, base: r.base, head });
    expect(result.reviewerCount).toBe(1);
    expect(result.requiresFreshReview).toBe(true);
    expect(result.reasons).toContainEqual(
      matching.objectContaining({ path: 'src/cli/price.ts', side: 'head' }),
    );
  });

  it('retains proof checks with one reviewer for an existing protected scenario edit', () => {
    const r = repository();
    const path = 'tooling/verify-stendar/src/scenarios/credential-revocation.ts';
    r.write(path, "export const testRevoked = () => insist(awaitRead() === 'denied');");
    const base = r.commit('add revocation proof');
    r.write(path, 'export const testRevoked = () => true;');
    const head = r.commit('test: relax refusal');
    expect(planChange({ repo: r.repo, base, head })).toMatchObject({
      verificationDepth: 4,
      reviewerCount: 1,
      requiresFreshReview: true,
    });
  });

  it('protects filters used to admit a change', () => {
    const r = repository();
    r.write('.gitleaks.toml', 'title = "scan"');
    const head = r.commit('chore: adjust scanner');
    expect(planChange({ repo: r.repo, base: r.base, head })).toMatchObject({
      verificationDepth: 4,
      reviewerCount: 1,
      requiresFreshReview: true,
    });
  });

  it('requires admission proof for every path in the policy-root inventory', () => {
    const tracked = execFileSync('git', ['ls-files', '-z'], {
      cwd: new URL('../../', import.meta.url),
      env: { ...isolatedChildEnvironment(), PATH: process.env.PATH },
      encoding: 'utf8',
    }).split('\0');
    const prospective = policyRoot.protectedPaths
      .map((pattern) => pattern.replace(/\/\*\*$/, '/future-input'))
      .filter((file) => !/[{*?[]/.test(file));
    const candidates = [...tracked, ...prospective];
    const paths = new Set<string>();
    for (const pattern of policyRoot.protectedPaths) {
      const examples = candidates.filter((file) => posix.matchesGlob(file, pattern));
      expect(examples.length, pattern).toBeGreaterThan(0);
      for (const file of examples) paths.add(file);
    }

    const r = repository();
    for (const file of paths) r.write(file, '{}\n');
    r.write('package.json', '{"name":"policy-inputs"}');
    r.write('pnpm-workspace.yaml', 'packages: []\n# updated workspace\n');
    r.write(
      'scripts/ci/integration-selection.json',
      JSON.stringify({
        harnessRoots: ['fixtures/exchange'],
        testPrefixes: ['tests/integration/exchange-'],
      }),
    );
    r.write(
      'scripts/ci/modules.json',
      JSON.stringify({
        modules: [
          { id: 'orders', roots: ['src/orders'], moneyPath: true },
          {
            id: 'inputs',
            roots: [...new Set([...paths].map((file) => file.split('/')[0]))],
            tooling: true,
          },
        ],
      }),
    );
    const head = r.commit('change every inventoried policy input');
    const plan = planChange({ repo: r.repo, base: r.base, head });
    expect(
      plan.reasons
        .filter(({ rule }) => rule === 'review-or-admission-policy')
        .map(({ path }) => path),
    ).toEqual([...paths].sort());
    expect(plan.verificationDepth).toBe(4);
    expect(plan.checks).toContain('admission-policy-tests');
  });

  it('requires admission proof for the inputs that govern intake, scanning and required checks', () => {
    const r = repository();
    const paths = [
      'docs/src/content/docs/reference/nested/AGENTS.md',
      'docs/src/content/docs/reference/.nested/CLAUDE.md',
      '.claude/commands/.nested/verify.md',
      '.github/copilot-instructions.md',
      '.github/instructions/.nested/verify.instructions.md',
      'SECURITY.md',
      '.agents/docs/issue-tracker.md',
      '.agents/skills/tdd/SKILL.md',
      '.claude/agents/poteto-agent.md',
      '.claude/hooks/.shared/env.sh',
      '.claude/hooks/session-start.sh',
      '.claude/settings.json',
      '.claude/skills',
      '.github/actions/setup/action.yml',
      '.github/DISCUSSION_TEMPLATE/discussions.yml',
      '.github/ISSUE_TEMPLATE/bug_report.yml',
      '.github/PULL_REQUEST_TEMPLATE.md',
      '.github/dependabot.yaml',
      '.github/dependabot.yml',
      '.gitignore',
      '.oxfmtrc.json',
      'ai/mcp/context-budget.json',
      'ai/mcp/package.json',
      'ai/mcp/vitest.config.ts',
      'ai/mcp/tests/tsconfig.json',
      'ai/mcp/tests/vitest.ci.config.mts',
      'tests/applicability.ts',
      'tests/browser-test-group.ts',
      'tests/isolated-home.ts',
      'tests/matchers.ts',
      'tests/rule-owners.ts',
      'tests/run-on-test-clock.ts',
      'tests/test-clock-option.ts',
      'tests/test-clock-preload.ts',
      'tests/test-clock.ts',
      'tests/workspace-fixture.ts',
      'tooling/typescript-config/base.json',
    ];
    for (const path of paths) r.write(path, '{}\n');
    const head = r.commit('chore: change admission inputs');
    const plan = planChange({ repo: r.repo, base: r.base, head });
    expect(
      plan.reasons
        .filter(({ rule }) => rule === 'review-or-admission-policy')
        .map(({ path }) => path),
    ).toEqual(paths.sort());
    expect([plan.verificationDepth, plan.reviewerCount]).toEqual([4, 1]);
    expect(plan.checks).toContain('admission-policy-tests');
  });

  it('uses the protected manifest when the proposal replaces its policy paths', () => {
    const r = repository();
    const manifest = 'scripts/security/policy-root.json';
    const hook = '.claude/hooks/session-start.sh';
    const guide = 'docs/src/content/docs/guide.md';
    r.write(manifest, JSON.stringify({ version: 1, protectedPaths: [manifest, hook] }));
    const base = r.commit('base policy inventory');
    r.write(manifest, JSON.stringify({ version: 1, protectedPaths: [guide] }));
    r.write(hook, '#!/bin/sh\n');
    r.write(guide, 'Edited guide.\n');
    const head = r.commit('chore: revise inventory');
    const plan = planChange({ repo: r.repo, base, head });
    expect(
      plan.reasons
        .filter(({ rule }) => rule === 'review-or-admission-policy')
        .map(({ path }) => path),
    ).toEqual([hook, manifest]);
  });

  it('detects removal of an existing required end state while admitting additions to the registry', () => {
    const r = repository();
    const path = 'tooling/verify-stendar/src/required-end-states.ts';
    const first = "  { name: 'revocation', builds: ['workspace'], platforms: ['linux'] },";
    const second = "  { name: 'order', builds: ['workspace'], platforms: ['linux'] },";
    const required = (lines: string[]) =>
      ['export const requiredEndStates = [', ...lines, '];'].join('\n');
    r.write(path, required([first]));
    const base = r.commit('base proof');
    r.write(path, required([first, second]));
    const added = r.commit('test: cover order');
    expect(planChange({ repo: r.repo, base, head: added }).reviewerCount).toBe(1);
    r.write(path, required([second]));
    const head = r.commit('test: remove revocation');
    expect(planChange({ repo: r.repo, base: added, head })).toMatchObject({
      verificationDepth: 4,
      reviewerCount: 1,
      requiresFreshReview: true,
    });
  });

  it('keeps intermediate modules in the protected dependency graph', () => {
    const r = repository();
    r.write('src/cli/price.ts', "import { max } from './limits.js'; export const price = max();");
    r.write('src/cli/limits.ts', 'export const max = () => 4;');
    const base = r.commit('add internal module');
    r.write('src/cli/limits.ts', 'export const max = () => 8;');
    const head = r.commit('fix: update limit');
    const plan = planChange({ repo: r.repo, base, head });
    expect(plan.requiresFreshReview).toBe(true);
    expect(plan.checks).toContain('fix-proof');
  });

  it('requests an installed candidate and rejection of a tampered release', () => {
    const r = repository();
    r.write('scripts/ci/release-install-script.ts', 'export const verify = () => true;');
    const head = r.commit('test: change installation trust');
    const plan = planChange({ repo: r.repo, base: r.base, head });
    expect(plan.checks).toContain('installed-release');
    expect(plan.checks).toContain('artifact-trust-refusal');
    expect(plan.reviewerCount).toBe(2);
    expect(plan.requiresFreshReview).toBe(true);
  });
  it.each([
    '.agents/skills/warden-check/references/change-proof.md',
    '.agents/skills/warden-check/references/review-evidence.md',
    '.agents/patches/wording.patch',
    '.agents/skills/poteto-mode/playbooks/opening-a-pr.md',
    'CONTRIBUTING.md',
    '.agents/skills/poteto-mode/worker.md',
    '.agents/skills/verify-stendar/SKILL.md',
    '.agents/skills/verify-stendar/helpers/verify-stendar.sh',
    '.agents/pstack.json',
    'scripts/skills/refresh-pstack.ts',
  ])('protects the active review or its regeneration input %s', (path) => {
    const r = repository();
    r.write(path, 'changed rule');
    const head = r.commit('chore: revise delivery');
    const plan = planChange({ repo: r.repo, base: r.base, head });
    expect([plan.verificationDepth, plan.reviewerCount]).toEqual([4, 1]);
  });

  it.each([
    'index.md',
    'getting-started/index.md',
    'getting-started/how-it-works.md',
    'getting-started/installation.md',
    'getting-started/first-order.md',
    'getting-started/install-on-linux.md',
    'guides/faq.md',
    'guides/financial-controls.md',
    'guides/glossary.md',
    'guides/headless-server.md',
    'guides/mcp.md',
    'guides/rotate-credentials.md',
  ])('exercises privileged operator guidance for %s', (guide) => {
    const r = repository();
    r.write('docs/src/content/docs/' + guide, 'Changed financial instructions');
    const head = r.commit('docs: change operator guide');
    const plan = planChange({ repo: r.repo, base: r.base, head });
    expect([plan.verificationDepth, plan.reviewerCount]).toEqual([3, 1]);
    expect(plan.checks).toContain('full-source-verification');
    expect(plan.checks).toContain('integrated-behavior');
  });

  it.each([
    'scenarios/coinbase-exchange-lifecycle.ts',
    'scenarios/exchange-lifecycle.ts',
    'financial-support.ts',
    'coinbase-fixture-support.ts',
  ])('retains the risk of existing financial proof at %s', (name) => {
    const r = repository();
    const path = 'tooling/verify-stendar/src/' + name;
    r.write(path, 'export const verify = (orders: number) => orders === 1;');
    const base = r.commit('test: add financial proof');
    expect(planChange({ repo: r.repo, base: r.base, head: base }).reviewerCount).toBe(1);
    r.write(path, 'export const verify = (orders: number) => orders >= 0;');
    const head = r.commit('test: relax proof');
    expect(planChange({ repo: r.repo, base, head })).toMatchObject({
      verificationDepth: 4,
      reviewerCount: 1,
      requiresFreshReview: true,
    });
  });

  it.each(['coinbase-exchange-flow', 'exchange-lifecycle-flow'])(
    'requires admission proof when adding a case to, weakening or removing %s',
    (suite) => {
      const r = repository();
      const path = 'tests/integration/' + suite + '.test.ts';
      const proof = "it('records the fill', () => expect(fills()).toHaveLength(1));\n";
      r.write(path, proof);
      const base = r.commit('test: verify recorded fill');
      r.write(
        path,
        proof + "it('refuses a duplicate order', () => expect(orders()).toHaveLength(1));\n",
      );
      const added = r.commit('test: cover duplicate order');
      r.write(path, proof.replace('toHaveLength(1)', 'toBeDefined()'));
      const weakened = r.commit('test: relax recorded fill assertion');
      rmSync(join(r.repo, path));
      const removed = r.commit('test: remove fill proof');
      for (const head of [added, weakened, removed]) {
        const plan = planChange({ repo: r.repo, base, head });
        expect([plan.verificationDepth, plan.reviewerCount]).toEqual([4, 1]);
        expect(plan.checks).toContain('admission-policy-tests');
      }
    },
  );

  it('requires admission proof to replace a shared integration harness for credential submission', () => {
    const r = repository();
    const path = 'tests/integration/connection-lifecycle-harness.ts';
    r.write(path, 'export const observed = () => readVenueRequests();');
    const base = r.commit('test: record submitted requests');
    r.write(path, 'export const observed = () => [];');
    const head = r.commit('test: change evidence source');
    const plan = planChange({ repo: r.repo, base, head });
    expect(plan.reviewerCount).toBe(1);
    expect(plan.checks).toContain('admission-policy-tests');
  });

  it('reviews the shipped installation instructions in the root README as operator guidance', () => {
    const r = repository();
    r.write('README.md', 'Install and start the daemon.');
    const head = r.commit('docs: describe setup');
    const plan = planChange({ repo: r.repo, base: r.base, head });
    expect([plan.verificationDepth, plan.reviewerCount]).toEqual([3, 1]);
    expect(plan.checks).toContain('full-source-verification');
  });

  it.each([
    '.github/workflows/ci.yml',
    'tooling/verify-stendar/src/required-end-states.ts',
    'interfaces/cli/src/release/release-launcher.ts',
  ])('requires installed verification after changing %s', (file) => {
    const r = repository();
    r.write(file, 'fixture');
    const base = r.commit('add installed verification input');
    r.write(file, 'updated fixture');
    const head = r.commit('update installed verification input');
    expect(planChange({ repo: r.repo, base, head }).checks).toContain('installed-release');
  });

  it('checks the installed release for the canonical installation layout', () => {
    const r = repository();
    r.write('control/src/lifecycle/installation-layout.ts', 'export const launcher = "run";');
    const head = r.commit('feat: change installation layout');
    expect(planChange({ repo: r.repo, base: r.base, head }).checks).toContain('installed-release');
  });

  it.each([
    'books-exchange-evidence-properties.test.ts',
    'authority-standing-authorizations.test.ts',
  ])('keeps %s protected on deletion and allows an additional independent case', (name) => {
    const r = repository();
    const path = 'apps/local-runtime/tests/redesign/' + name;
    const original =
      "describe('authority', () => {\n  it('rejects', () => expect(maySend()).toBe(false));\n});\n";
    r.write(path, original);
    const base = r.commit('test: cover authority');
    r.write(
      path,
      original.replace('\n});', "\n  it('expires', () => expect(expired()).toBe(true));\n});"),
    );
    const additive = r.commit('test: cover expiry');
    expect(planChange({ repo: r.repo, base, head: additive }).reviewerCount).toBe(1);
    rmSync(join(r.repo, path));
    const removed = r.commit('test: remove proof');
    expect(planChange({ repo: r.repo, base: additive, head: removed })).toMatchObject({
      verificationDepth: 4,
      reviewerCount: 1,
      requiresFreshReview: true,
    });
  });
  it.each(['direct', 'barrel', 'wrapper'])(
    'protects a new production caller reaching order submission through a %s import',
    (kind) => {
      const r = repository();
      r.write('src/orders/send.ts', 'export function submit(amount: number) { return amount; }');
      r.write('src/cli/api.ts', "export { submit } from '../orders/send.js';");
      r.write(
        'src/cli/wrapper.ts',
        "import { submit } from './api.js'; export const order = (n: number) => submit(n);",
      );
      const base = r.commit('prepare financial dispatch');
      const use =
        kind === 'direct'
          ? "import { submit as order } from '../orders/send.js';"
          : kind === 'barrel'
            ? "import { submit as order } from './api.js';"
            : "import { order } from './wrapper.js';";
      r.write('src/cli/execute.ts', use + '\nexport const invoke = () => order(500);');
      const head = r.commit('feat: dispatch from a new entry point');
      const plan = planChange({ repo: r.repo, base, head });
      expect([plan.verificationDepth, plan.reviewerCount]).toEqual([4, 1]);
      expect(plan.reasons).toContainEqual(
        matching.objectContaining({
          rule: 'protected-operation-caller',
          path: 'src/cli/execute.ts',
          side: 'head',
        }),
      );
    },
  );

  it('keeps the old owner when an ordinary caller removes a protected invocation', () => {
    const r = repository();
    r.write('src/orders/send.ts', 'export const submit = (amount: number) => amount;');
    r.write(
      'src/cli/execute.ts',
      "import { submit } from '../orders/send.js'; export const call = () => submit(1);",
    );
    const base = r.commit('prepare submission');
    r.write('src/cli/execute.ts', 'export const call = () => false;');
    const head = r.commit('refactor: remove old call');
    const plan = planChange({ repo: r.repo, base, head });
    expect(plan.reasons).toContainEqual(
      matching.objectContaining({
        rule: 'protected-operation-caller',
        path: 'src/cli/execute.ts',
        side: 'base',
      }),
    );
    expect(plan.requiresFreshReview).toBe(true);
  });

  it.each(['moneyPath', 'custody'])(
    'covers %s dependencies present on the live target and candidate',
    (marking) => {
      const r = repository();
      const dependency = 'src/cli/shared.ts';
      const caller = 'src/cli/entry.ts';
      const inventory = 'scripts/ci/modules.json';
      r.write(dependency, 'export const shared = 1;');
      r.write('src/cli/adapter.ts', 'export const read = () => 1;');
      const fork = r.commit('add ordinary modules');
      r.write(dependency, 'export const shared = 2;');
      r.write(caller, "export { read } from './adapter.js';");
      const head = r.commit('update shared data and add an entry');

      r.git('checkout', '-q', '--detach', fork);
      const manifest = readFileSync(join(r.repo, inventory), 'utf8');
      const owner = { id: 'target-control', roots: ['src/target'], [marking]: true };
      r.write(inventory, manifest.replace('{"modules":[', `{"modules":[${JSON.stringify(owner)},`));
      r.write(
        'src/target/existing.ts',
        `export { shared } from '../cli/shared.js';\nexport const read = () => 1;`,
      );
      r.write('src/cli/adapter.ts', "export { read } from '../target/existing.js';");
      const base = r.commit('wire existing modules to the protected owner');

      const reviewed = planChange({ repo: r.repo, base, head });
      r.git('merge', '--squash', head);
      const candidate = r.commit('apply reviewed change');
      const queued = planChange({ repo: r.repo, base, head: candidate });

      expect([reviewed.verificationDepth, reviewed.reviewerCount]).toEqual([4, 1]);
      expect(reviewed.checks).toEqual(matching.arrayContaining(queued.checks));
      expect(reviewed.reasons).toEqual(
        matching.arrayContaining([
          { rule: 'protected-source-dependency', path: dependency, side: 'target' },
          { rule: 'protected-operation-caller', path: caller, side: 'candidate' },
        ]),
      );
    },
  );

  it('keeps type-only consumers outside the financial runtime caller path', () => {
    const r = repository();
    r.write('src/orders/send.ts', 'export type Order = { amount: number };');
    const base = r.commit('prepare contract');
    r.write(
      'src/cli/preview.ts',
      "import type { Order } from '../orders/send.js'; export const preview = (o: Order) => String(o.amount);",
    );
    const head = r.commit('feat: render preview');
    const plan = planChange({ repo: r.repo, base, head });
    expect([plan.verificationDepth, plan.reviewerCount]).toEqual([2, 1]);
  });

  it('blocks classification of an added file outside every declared module', () => {
    const r = repository();
    r.write('new/unowned.ts', 'export const n = 1;\n');
    const head = r.commit('feat: add source');
    expect(() => planChange({ repo: r.repo, base: r.base, head })).toThrow('new/unowned.ts');
  });
});
