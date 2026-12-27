import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { Schema } from 'effect';
import { load } from 'js-yaml';
import { afterEach, assert, describe, expect, it } from 'vitest';

import { MODELLED_PATHS, MODEL_PATHS } from '../../formal/drift.ts';
import { enumerateWorkspacePackages } from '../../scripts/open-source/check-readiness-classifications.ts';
import { deriveCiWorkflows, deriveWorkspacePackages } from '../../scripts/ci/repository-facts.ts';
import { budgetShare } from '../../scripts/ci/job-time-budget.ts';
import { mutatePattern, mutationSlices, sliceSetting } from '../../scripts/ci/mutation/slices.ts';
import { planWaitMinutes } from '../../scripts/ci/review-policy.ts';
import { createTypeScriptImportResolver } from '../../scripts/ci/typescript-import-resolver.ts';
import {
  passed,
  refused,
  reviewPolicyFixture,
  type Outcome,
} from '../../scripts/ci/review-policy-fixture.ts';
import { matching } from '../matchers.js';
import { isolatedChildEnvironment } from '../isolated-home.js';

const root = process.cwd();
const releaseBuildWorkflow = 'release-build.yml';
const nightlyWorkflow = 'nightly.yml';
const stableWorkflow = 'release.yml';
const mergeQueueWorkflow = 'merge-queue.yml';
const reviewCoverageWorkflow = 'review-coverage.yml';
const reviewHandoffWorkflow = 'review-handoff.yml';
const reviewPolicyWorkflow = 'review-policy.yml';
const emergencyReviewWorkflow = 'emergency-review.yml';
const releaseWorkflows = new Set([releaseBuildWorkflow, nightlyWorkflow, stableWorkflow]);
const workflowDirectory = resolve(root, '.github/workflows');

function workflows(): Map<string, string> {
  return new Map(
    readdirSync(workflowDirectory)
      .filter((file) => /\.ya?ml$/.test(file))
      .map((file) => [file, readFileSync(join(workflowDirectory, file), 'utf8')]),
  );
}

const readJson = <S extends Schema.Top & { readonly DecodingServices: never }>(
  path: string,
  schema: S,
): S['Type'] =>
  Schema.decodeUnknownSync(schema, { onExcessProperty: 'preserve' })(
    JSON.parse(readFileSync(resolve(root, path), 'utf8')),
  );

function workflow(name: string): string {
  return readFileSync(join(workflowDirectory, name), 'utf8');
}

const readYaml = <S extends Schema.Top & { readonly DecodingServices: never }>(
  content: string,
  schema: S,
): S['Type'] => Schema.decodeUnknownSync(schema)(load(content));

function job(content: string, name: string): string {
  const lines = content.split('\n');
  const start = lines.findIndex((line) => line === `  ${name}:`);
  if (start < 0) throw new Error(`.github/workflows must define job ${name}`);
  const remaining = lines.slice(start + 1);
  const end = remaining.findIndex((line) => /^  [\w-]+:/.test(line));
  return remaining.slice(0, end < 0 ? undefined : end).join('\n');
}

const mapping = Schema.Record(Schema.String, Schema.Unknown);
const stringMap = Schema.Record(Schema.String, Schema.String);
const minutes = Schema.Union([Schema.Number, Schema.String]);
const workflowStep = Schema.Struct({
  id: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  if: Schema.optionalKey(Schema.Unknown),
  'continue-on-error': Schema.optionalKey(Schema.Unknown),
  run: Schema.optionalKey(Schema.String),
  shell: Schema.optionalKey(Schema.String),
  uses: Schema.optionalKey(Schema.String),
  env: Schema.optionalKey(mapping),
  with: Schema.optionalKey(mapping),
  'timeout-minutes': Schema.optionalKey(minutes),
});
const optionalWorkflowSteps = Schema.optionalKey(Schema.Array(workflowStep));
const jobMinutes = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 35 }));
const jobsWithOneLimit = new Map<string, Schema.Literal<number> | Schema.Literal<string>>([
  ['integration-test', Schema.Literal(25)],
  ['review-plan', Schema.Literal(45)],
  ['sea-addon-probe', Schema.Literal(45)],
  ['mutation-baseline', Schema.Literal('${{ matrix.job-minutes }}')],
]);
const jobWithSteps = (name: string) =>
  Schema.Struct({
    'timeout-minutes': jobsWithOneLimit.get(name) ?? jobMinutes,
    steps: Schema.Array(workflowStep),
  });
const calledWorkflow = Schema.Struct({
  uses: Schema.String,
  'timeout-minutes': Schema.optionalKey(Schema.Undefined),
  steps: Schema.optionalKey(Schema.Undefined),
});

type WorkflowStep = typeof workflowStep.Type;

const parseWorkflowJobs = (content: string) => {
  const { jobs } = readYaml(
    content,
    Schema.Struct({ jobs: Schema.Record(Schema.String, mapping) }),
  );
  return Schema.decodeUnknownSync(
    Schema.Struct(
      Object.fromEntries(
        Object.entries(jobs).map(([name, job]) => [
          name,
          'uses' in job ? calledWorkflow : jobWithSteps(name),
        ]),
      ),
    ),
  )(jobs);
};

const parseWorkflowTriggers = (content: string) =>
  readYaml(content, Schema.Struct({ on: mapping })).on;

function securitySuiteFiles(): string[] {
  const { scripts } = readJson(
    'package.json',
    Schema.Struct({ scripts: Schema.Record(Schema.String, Schema.String) }),
  );
  const expanded = spawnSync('bash', ['-c', 'eval "set -- $STENDAR_SCRIPT"; printf "%s\\0" "$@"'], {
    cwd: root,
    env: {
      ...isolatedChildEnvironment(),
      PATH: process.env.PATH,
      STENDAR_SCRIPT: scripts['test:security'] ?? '',
    },
    encoding: 'utf8',
  });
  const [runner, mode, flag, config, ...files] = expanded.stdout.split('\0').slice(0, -1);
  if (
    expanded.status !== 0 ||
    [runner, mode, flag, config].join(' ') !==
      'vitest run --config tests/integration/vitest.config.ts' ||
    files.some((file) => file.startsWith('-'))
  ) {
    throw new Error(
      'test:security must stay a vitest run of the integration config and file patterns',
    );
  }
  return files;
}

function workspacePackageImports(entries: readonly string[]): string[] {
  const workspacePackages = new Set(deriveWorkspacePackages(root).map(({ name }) => name));
  const resolver = createTypeScriptImportResolver({ repoRoot: root });
  const found: string[] = [];
  const visited = new Set<string>();
  const pending = [...entries];
  while (pending.length > 0) {
    const file = pending.pop()!;
    if (visited.has(file)) continue;
    visited.add(file);
    for (const edge of resolver.resolve(file)) {
      if (
        edge.kind === 'path-literal' ||
        edge.kind === 'loader-escape' ||
        edge.kind === 'nonliteral-dynamic'
      ) {
        continue;
      }
      if (edge.typeOnly || !edge.specifier) continue;
      pending.push(...(edge.kind === 'unprovable-base' ? [] : (edge.reExportChain ?? [])));
      if (edge.kind === 'external') continue;
      const packageName = edge.specifier
        .split('/')
        .slice(0, edge.specifier.startsWith('@') ? 2 : 1)
        .join('/');
      if (edge.kind === 'unresolved' || workspacePackages.has(packageName)) {
        found.push(`${file} imports ${edge.specifier}`);
      } else if (edge.kind === 'repository' && edge.resolvedFile) {
        pending.push(edge.resolvedFile);
      }
    }
  }
  return found.sort();
}

function jobSteps(name: string): readonly WorkflowStep[] {
  const jobs = parseWorkflowJobs(workflow('ci.yml'));
  const steps = jobs[name]?.steps;
  assert(steps, `ci.yml must define steps for ${name}`);
  return steps;
}

const githubStandardRunners = new Set(['ubuntu-latest', 'ubuntu-slim', 'ubuntu-24.04']);

const portabilityProbeRunners: Readonly<Record<string, ReadonlySet<string>>> = {
  '.github/workflows/nightly.yml sea-addon-probe': new Set(['macos-15', 'windows-2025']),
};

type CiWorkflow = ReturnType<typeof deriveCiWorkflows>[number];

function stringMatching(pattern: RegExp): unknown {
  return matching.stringMatching(pattern);
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null;
}

function runnerLabels({ runsOn, matrix }: CiWorkflow['jobs'][number]): unknown[] {
  const matrixKey =
    typeof runsOn === 'string' ? /^\$\{\{\s*matrix\.([\w-]+)\s*\}\}$/.exec(runsOn)?.[1] : undefined;
  if (matrixKey === undefined || !isRecord(matrix) || 'include' in matrix) return [runsOn];
  const labels = matrix[matrixKey];
  return Array.isArray(labels) ? labels : [runsOn];
}

function jobsOffStandardRunners(workflows: readonly CiWorkflow[]): string[] {
  const checkedWorkflows = new Set(workflows.map(({ path }) => `./${path}`));
  return workflows.flatMap(({ path, jobs }) =>
    jobs.flatMap((job) =>
      (job.uses !== null && checkedWorkflows.has(job.uses) ? [] : runnerLabels(job))
        .filter(
          (label) =>
            typeof label !== 'string' ||
            !(
              githubStandardRunners.has(label) ||
              portabilityProbeRunners[`${path} ${job.id}`]?.has(label) === true
            ),
        )
        .map((label) => `${path} ${job.id}: ${JSON.stringify(label)}`),
    ),
  );
}

const installedRunOrder = (steps: readonly WorkflowStep[]) => ({
  build: steps.findIndex((step) =>
    /\bnode scripts\/ci\/release-tarball\.ts\b/.test(step.run ?? ''),
  ),
  install: steps.findIndex((step) =>
    /^\s*HOME="\$RUNNER_TEMP\/release-installed-home" PATH=\/usr\/bin:\/bin "\$RUNNER_TEMP\/release-unpacked\/stendar-0\.1\.0-beta\.\$\{RELEASE_BETA\}\/bin\/stendar" install$/m.test(
      step.run ?? '',
    ),
  ),
  verify: steps.findIndex(
    (step) =>
      step.run === 'bash .agents/skills/verify-stendar/helpers/verify-stendar.sh --gate' &&
      step.env?.STENDAR_VERIFY_BUILD === 'installed' &&
      step.env.STENDAR_VERIFY_INSTALLED_BIN ===
        '${{ runner.temp }}/release-installed-home/.local/bin',
  ),
});

const securitySuite = securitySuiteFiles();
const securitySuiteWorkspaceImports = workspacePackageImports(securitySuite);

describe('workflow security and required CI contracts', () => {
  it.each([
    {
      shape: 'a CI trigger list with no per-event settings',
      content: 'on: [merge_group]',
      parse: parseWorkflowTriggers,
    },
    {
      shape: 'a scalar in the job definitions',
      content: 'jobs:\n  scan: true',
      parse: parseWorkflowJobs,
    },
    {
      shape: 'a scalar in the job steps',
      content: 'jobs:\n  scan:\n    timeout-minutes: 5\n    steps: [true]',
      parse: parseWorkflowJobs,
    },
  ])('rejects $shape in the workflow contract', ({ content, parse }) => {
    expect(() => parse(content)).toThrow();
  });

  it('reads a job with steps only when its own limit is a whole number of minutes up to 35, and 25 for the integration tests', () => {
    const jobWith =
      (limit: string, name = 'scan') =>
      () =>
        parseWorkflowJobs(`jobs:\n  ${name}:\n    ${limit}\n    steps: [{ run: pnpm test }]`);

    const jobsWithTheirOwnLimit = [...workflows()].flatMap(([file, content]) =>
      Object.keys(parseWorkflowJobs(content))
        .filter((name) => jobsWithOneLimit.has(name))
        .map((name) => `${file} ${name}`),
    );
    expect(jobsWithTheirOwnLimit.toSorted()).toEqual([
      'ci.yml integration-test',
      'ci.yml review-plan',
      'mutation.yml mutation-baseline',
      'nightly.yml sea-addon-probe',
    ]);
    for (const minutes of [1, 35]) {
      expect(jobWith(`timeout-minutes: ${String(minutes)}`)).not.toThrow();
    }
    for (const limit of [
      'runs-on: ubuntu-latest',
      'timeout-minutes:',
      'timeout-minutes: 0',
      'timeout-minutes: 0.5',
      'timeout-minutes: 5.9',
      'timeout-minutes: 36',
      'timeout-minutes: -5',
      'timeout-minutes: .inf',
      'timeout-minutes: .nan',
      "timeout-minutes: '5'",
      'timeout-minutes: ${{ inputs.minutes }}',
    ]) {
      expect(jobWith(limit), limit).toThrow();
    }
    expect(jobWith('timeout-minutes: 25', 'integration-test')).not.toThrow();
    expect(jobWith('timeout-minutes: 40', 'integration-test')).toThrow(
      /Expected 25\s+at \["integration-test"\]\["timeout-minutes"\]/u,
    );
  });

  it('turns OIDC off at the top of every workflow', () => {
    for (const [file, content] of workflows()) {
      expect(content, file).toMatch(/^permissions:\n(?:  [^\n]+\n)*  id-token: none$/m);
    }
  });

  it('runs every workflow job on a standard GitHub-hosted Ubuntu runner, apart from the nightly SQLite probe on macOS and Windows', () => {
    expect(jobsOffStandardRunners(deriveCiWorkflows(root))).toEqual([]);
  });

  it('reports a third-party, self-hosted, runner-group, larger or unresolved matrix runner, a macOS runner outside the nightly SQLite probe, or a workflow called from outside the repository, as off the standard GitHub-hosted runners', () => {
    const job = (
      id: string,
      runsOn: unknown,
      matrix: unknown = null,
      uses: string | null = null,
    ) => ({
      id,
      name: null,
      runsOn,
      uses,
      matrix,
      steps: [],
    });

    expect(
      jobsOffStandardRunners([
        {
          path: 'outside.yml',
          name: null,
          jobs: [
            job('standard', 'ubuntu-latest'),
            job('standard-matrix', '${{ matrix.os }}', { os: ['ubuntu-latest', 'ubuntu-slim'] }),
            job('third-party', 'blacksmith-4vcpu-ubuntu-2404'),
            job('sea-addon-probe', 'macos-15'),
            job('self-hosted', ['self-hosted', 'linux']),
            job('group', { group: 'larger-runners' }),
            job('larger-matrix', '${{ matrix.os }}', { os: ['ubuntu-latest-4-cores'] }),
            job('include', '${{ matrix.os }}', { os: ['ubuntu-latest'], include: [{ os: 'x' }] }),
            job('reusable', null),
            job('local-reusable', null, null, './called.yml'),
            job('outside-reusable', null, null, 'someone/else/.github/workflows/x.yml@main'),
          ],
        },
        { path: 'called.yml', name: null, jobs: [job('called', 'ubuntu-24.04')] },
      ]),
    ).toEqual([
      'outside.yml third-party: "blacksmith-4vcpu-ubuntu-2404"',
      'outside.yml sea-addon-probe: "macos-15"',
      'outside.yml self-hosted: ["self-hosted","linux"]',
      'outside.yml group: {"group":"larger-runners"}',
      'outside.yml larger-matrix: "ubuntu-latest-4-cores"',
      'outside.yml include: "${{ matrix.os }}"',
      'outside.yml reusable: null',
      'outside.yml outside-reusable: null',
    ]);
  });

  it('uses the action manifest as the only editable version and SHA inventory', () => {
    const manifest = readJson(
      'scripts/security/workflow-actions.json',
      Schema.Record(Schema.String, Schema.Struct({ version: Schema.String, sha: Schema.String })),
    );
    const used = new Set<string>();
    for (const [file, content] of workflows()) {
      for (const match of content.matchAll(/^\s*(?:-\s*)?uses:\s*(\S+)(.*)$/gm)) {
        const reference = match[1];
        assert(reference !== undefined);
        if (reference.startsWith('./')) continue;
        const separator = reference.lastIndexOf('@');
        const name = reference.slice(0, separator);
        const sha = reference.slice(separator + 1);
        expect(
          manifest[name],
          `${file}: register ${name} in scripts/security/workflow-actions.json`,
        ).toBeDefined();
        expect(sha, `${file}: use the action manifest SHA`).toMatch(/^[a-f0-9]{40}$/);
        expect(sha, file).toBe(manifest[name]?.sha);
        expect(manifest[name]?.version, name).toMatch(/^v\d/);
        expect(match[2], `${file}: version comments belong in the action manifest`).not.toContain(
          '#',
        );
        used.add(name);
      }
    }
    expect([...used].sort()).toEqual(Object.keys(manifest).sort());
  });

  it('keeps all dependency installation paths locked and security jobs tokenless', () => {
    for (const [file, content] of workflows()) {
      for (const line of content.split('\n')) {
        if (/\bpnpm install\b/.test(line)) expect(line, file).toContain('--frozen-lockfile');
      }
    }
    const ci = workflow('ci.yml');
    expect(job(ci, 'supply-chain-firewall')).toContain('sfw pnpm install --frozen-lockfile');
    const firewallSetup = jobSteps('supply-chain-firewall').filter((step) =>
      step.uses?.startsWith('socketdev/action@'),
    );
    const actionInputs = firewallSetup.map((step) =>
      Object.fromEntries(
        Object.entries(step.with ?? {}).map(([key, value]) => [key, String(value)]),
      ),
    );
    expect(actionInputs).toEqual([
      { mode: 'firewall-free', 'firewall-version': '1.16.1', shims: 'false' },
    ]);
    expect(job(ci, 'dependency-audit')).toContain('corepack pnpm audit --audit-level=high');
    const ioc = workflow('supply-chain-ioc.yml');
    expect(ioc).toContain('corepack pnpm install --frozen-lockfile --ignore-scripts');
    expect(ioc).toContain('corepack pnpm security:ioc');
  });

  it("builds native modules behind Socket Firewall with the job's own Node headers", () => {
    const install = jobSteps('supply-chain-firewall').find((step) => step.run?.includes('sfw '));
    assert(install?.run);
    const scratch = mkdtempSync(join(tmpdir(), 'stendar-firewall-step-'));
    try {
      const node = join(scratch, 'node');
      const firewall = join(scratch, 'firewall');
      mkdirSync(join(node, 'bin'), { recursive: true });
      mkdirSync(firewall);
      writeFileSync(join(node, 'bin/node'), '#!/bin/sh\n', { mode: 0o755 });
      writeFileSync(
        join(firewall, 'sfw'),
        '#!/bin/sh\nprintf "%s\\n" "$npm_config_nodedir" "$*"\nexit 7\n',
        { mode: 0o755 },
      );
      const result = spawnSync('bash', ['-e', '-c', install.run], {
        cwd: scratch,
        env: {
          ...isolatedChildEnvironment(),
          PATH: [join(node, 'bin'), firewall, process.env.PATH].join(':'),
        },
        encoding: 'utf8',
      });
      expect(result.stdout).toBe(`${node}\npnpm install --frozen-lockfile\n`);
      expect(result.status).toBe(7);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('keeps every module the IOC rule tests load free of workspace package imports', () => {
    expect(workflow('supply-chain-ioc.yml')).toMatch(
      /corepack pnpm install --frozen-lockfile --ignore-scripts\n(?:.*\n)*\s+run: corepack pnpm test:security\n/,
    );
    expect(securitySuite).toContain('scripts/security/verification-diagnostics.test.ts');
    expect(securitySuiteWorkspaceImports).toEqual([]);
  });

  const compilerCacheJobs = [
    'pull-request-unit-tests',
    'static-analysis',
    'build-test',
    'verify-stendar',
    'integration-test',
  ];

  it.each(['pull-request-static', ...compilerCacheJobs, 'release-installed'])(
    '%s uses bounded native dependency setup before installing workspace dependencies',
    (name) => {
      const helper = 'scripts/ci/install-verifier-native-dependencies.sh';
      const steps = jobSteps(name);
      const headers = steps.filter(
        (step) => step.name === 'Install Linux native dependency headers',
      );
      expect(headers).toHaveLength(1);
      const cached = compilerCacheJobs.includes(name);
      expect(headers[0]?.run).toBe(
        `bash ${helper} /etc/apt/sources.list.d/ubuntu.sources${cached ? ' --ccache' : ''}`,
      );
      expect(headers[0]?.if).toBe(
        name === 'release-installed' ? undefined : "runner.os == 'Linux'",
      );
      expect(steps.filter((step) => step.run?.includes(helper))).toEqual(headers);
      expect(steps.map((step) => step.run).join('\n')).not.toContain('apt-get');
      expect(steps.findIndex((step) => /\bpnpm install\b/.test(step.run ?? ''))).toBeGreaterThan(
        steps.findIndex((step) => step === headers[0]),
      );
    },
  );

  it.each(compilerCacheJobs)('%s requires a compiler version before cache restore', (name) => {
    const steps = jobSteps(name);
    const producer = steps.find((step) => step.id === 'pnpm-store');
    const restore = steps.find((step) => step.with?.path === '${{ runner.temp }}/ccache');
    const key = restore?.with?.key;
    assert(producer?.run && restore && typeof key === 'string');
    expect(steps.indexOf(producer)).toBeLessThan(steps.indexOf(restore));
    expect(producer.shell).toBe('bash');
    expect(producer.if).toBeUndefined();
    expect(producer['continue-on-error'] ?? false).toBe(false);
    const directory = mkdtempSync(join(tmpdir(), 'compiler-version-'));
    const output = join(directory, 'outputs');
    const run = (version: string, status: number) => {
      writeFileSync(output, '');
      const result = spawnSync(
        'bash',
        [
          '-eo',
          'pipefail',
          '-c',
          [
            'corepack() { echo /store; }',
            'gcc() { test "$*" = -dumpfullversion || return 2; echo "$VERSION"; return "$STATUS"; }',
            producer.run,
          ].join('\n'),
        ],
        {
          cwd: directory,
          env: {
            ...isolatedChildEnvironment(),
            GITHUB_OUTPUT: output,
            VERSION: version,
            STATUS: String(status),
          },
        },
      );
      return { status: result.status, outputs: readFileSync(output, 'utf8').split('\n') };
    };
    try {
      const keys = ['14.2.0', '15.1.0'].map((version) => {
        const result = run(version, 0);
        expect(result.status).toBe(0);
        expect(result.outputs).toContain('path=/store');
        const published = result.outputs.filter((line) => line.startsWith('gcc='));
        expect(published).toEqual([`gcc=${version}`]);
        return key.replace('${{ steps.pnpm-store.outputs.gcc }}', version);
      });
      expect(keys[0]).not.toBe(keys[1]);
      for (const result of [run('', 0), run('', 1), run('14.2.0', 1)]) {
        expect(result.status).toBeGreaterThan(0);
        expect(result.outputs.some((line) => line.startsWith('gcc='))).toBe(false);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('uses the restored native cache only for frozen installs and saves it once on main', () => {
    const cache = {
      path: '${{ runner.temp }}/ccache',
      key: "ccache-${{ runner.os }}-${{ runner.arch }}-${{ steps.pnpm-store.outputs.gcc }}-${{ hashFiles('.nvmrc', 'pnpm-lock.yaml', 'patches/**') }}",
    };
    const writers: string[] = [];
    for (const [name, job] of Object.entries(parsedWorkflow('ci.yml').jobs)) {
      const steps = job.steps ?? [];
      const restores = steps.filter(
        (step) => step.uses?.startsWith('actions/cache/restore@') && step.with?.path === cache.path,
      );
      const installs = steps.filter((step) =>
        ['CC', 'CXX', 'CCACHE_DIR', 'CCACHE_COMPILERCHECK'].some((key) => key in (step.env ?? {})),
      );
      const saves = steps.filter(
        (step) => step.uses?.startsWith('actions/cache/save@') && step.with?.path === cache.path,
      );
      for (const save of saves) {
        expect(save.if).toBe("github.ref == 'refs/heads/main'");
        expect(save.with).toEqual(cache);
        writers.push(name);
      }
      if (!compilerCacheJobs.includes(name)) {
        expect(restores, name).toEqual([]);
        expect(installs, name).toEqual([]);
        continue;
      }
      expect(restores, name).toHaveLength(1);
      expect(installs, name).toHaveLength(1);
      const [restore] = restores;
      const [install] = installs;
      assert(restore && install);
      expect(restore.if).toBeUndefined();
      expect(restore.with).toEqual(cache);
      expect(steps.indexOf(restore)).toBeLessThan(steps.indexOf(install));
      expect(install.run).toBe('corepack pnpm install --frozen-lockfile');
      expect(install.env).toEqual({
        CC: 'ccache gcc',
        CXX: 'ccache g++',
        CCACHE_DIR: cache.path,
        CCACHE_COMPILERCHECK: 'content',
      });
      for (const save of saves) expect(steps.indexOf(save)).toBeGreaterThan(steps.indexOf(install));
    }
    expect(writers).toEqual(['static-analysis']);
  });

  it('runs the secret scan and fast lane on pull requests and merge groups, and the other slow jobs on push to main, nightly, and dispatch', () => {
    for (const [file, content] of workflows()) {
      expect(content, file).not.toContain('CI_PROFILE');
      expect(content, file).not.toContain('pull_request.draft');
      if (file === releaseBuildWorkflow) {
        expect(Object.keys(parseWorkflowTriggers(content))).toEqual(['workflow_call']);
        continue;
      }
      if (file === stableWorkflow) {
        expect(Object.keys(parseWorkflowTriggers(content))).toEqual(['push']);
        continue;
      }
      if (file === reviewCoverageWorkflow) {
        expect(Object.keys(parseWorkflowTriggers(content)).sort()).toEqual([
          'workflow_call',
          'workflow_dispatch',
        ]);
        continue;
      }
      if (
        file === mergeQueueWorkflow ||
        file === reviewHandoffWorkflow ||
        file === emergencyReviewWorkflow
      ) {
        expect(Object.keys(parseWorkflowTriggers(content))).toEqual(['workflow_dispatch']);
        continue;
      }
      if (file === reviewPolicyWorkflow) {
        const triggers = parseWorkflowTriggers(content);
        expect(Object.keys(triggers).sort()).toEqual([
          'merge_group',
          'pull_request',
          'workflow_call',
        ]);
        expect(triggers.merge_group).toEqual({ types: ['checks_requested'], branches: ['main'] });
        expect(triggers.pull_request).toEqual({ branches: ['main'] });
        continue;
      }
      expect(content, file).toMatch(/^  workflow_dispatch:/m);
      expect(content, file).toMatch(/^  schedule:/m);
      if (file !== 'ci.yml') {
        expect(content, file).not.toMatch(/^  (?:pull_request|merge_group|push):/m);
      }
    }
    const ci = workflow('ci.yml');
    const triggers = parseWorkflowTriggers(ci);
    expect(triggers.merge_group).toEqual({ types: ['checks_requested'], branches: ['main'] });
    expect(triggers).not.toHaveProperty('pull_request_target');
    expect(triggers).not.toHaveProperty('workflow_run');
    expect(ci).toMatch(/^  pull_request:/m);
    expect(ci).toMatch(/^  push:\n    branches:\n      - main/m);
    expect(job(ci, 'scope')).toContain(
      "if: github.event_name != 'pull_request' && github.event_name != 'merge_group' && (github.event_name != 'schedule' || github.repository == 'StendarCorp/Stendar')\n",
    );
    const fastLaneEvent =
      "github.event_name == 'pull_request' || github.event_name == 'merge_group'";
    for (const name of ['pull-request-static', 'pull-request-unit-tests', 'review-plan']) {
      expect(job(ci, name), name).toContain(`    if: ${fastLaneEvent}\n`);
      expect(job(ci, name), name).not.toMatch(/^    needs:/m);
    }
    const bootstrap = parsedWorkflow('ci.yml').jobs['pull-request-model'];
    expect(bootstrap?.needs).toBe('review-plan');
    expect(bootstrap?.if).toBe("needs.review-plan.outputs.bootstrap == 'true'");
    expect(job(ci, 'pull-request-checks')).toContain(`    if: always() && (${fastLaneEvent})\n`);
    for (const name of [
      'static-analysis',
      'build-test',
      'supply-chain-firewall',
      'dependency-audit',
    ]) {
      const definition = job(ci, name);
      expect(definition, name).toMatch(/^    needs: scope$/m);
      expect(definition, name).not.toMatch(/^    if:.*\b(?:always|cancelled|failure)\(/m);
    }
    const coverage = job(ci, 'coverage-baseline');
    expect(coverage).toMatch(/^    needs: build-test$/m);
    expect(coverage).toContain(
      "    if: ${{ !cancelled() && needs.build-test.result != 'skipped' && (github.event_name == 'schedule' || inputs.coverage) }}\n",
    );
    const secretScan = job(ci, 'secret-scan');
    expect(secretScan).toContain('name: Secret scan (gitleaks)');
    expect(secretScan).toContain('gitleaks git');
    expect(secretScan).toContain('node scripts/security/check-gitleaks-coverage.ts');
    expect(secretScan).toContain('node scripts/security/check-scanner-fixtures.ts');
    expect(secretScan).not.toMatch(/^    (?:needs|if):/m);
    const scope = parsedWorkflow('ci.yml').jobs.scope;
    expect(scope?.permissions).toEqual({});
    expect(scope?.steps?.some((step) => step.uses || step.run?.includes('install'))).toBe(false);
    expect(scope?.outputs).toEqual({ affected: 'false', packages: '', runtime: 'true' });
    expect(job(ci, 'static-analysis')).toContain(
      'CI_AFFECTED: ${{ needs.scope.outputs.affected }}',
    );
    expect(job(ci, 'static-analysis')).toContain(
      'node scripts/ci/select-scope.ts --turbo typecheck',
    );
    expect(job(ci, 'build-test')).toContain("needs.scope.outputs.affected == 'true'");
    expect(job(ci, 'build-test')).toContain("needs.scope.outputs.runtime == 'true'");
  });

  it('uses the merge group base and head for affected checks and keeps the pull request range otherwise', () => {
    const { env } = readYaml(workflow('ci.yml'), Schema.Struct({ env: stringMap }));

    expect(env.TURBO_SCM_BASE).toBe(
      "${{ github.event_name == 'merge_group' && github.event.merge_group.base_sha || github.event.pull_request.base.sha }}",
    );
    expect(env.TURBO_SCM_HEAD).toBe(
      "${{ github.event_name == 'merge_group' && github.event.merge_group.head_sha || github.event.pull_request.head.sha }}",
    );
  });

  it('runs the open-source readiness check in the PR secret scan within two minutes before anything is installed', () => {
    const steps = jobSteps('secret-scan');
    const readiness = steps.findIndex(
      (step) => step.run === 'node scripts/open-source/check-readiness-classifications.ts',
    );
    const gitleaks = steps.findIndex((step) => step.name === 'Resolve pinned gitleaks');
    const firstInstall = steps.findIndex((step) =>
      /\b(?:install|curl|wget)\b|pnpm\/action-setup/i.test(
        `${step.name ?? ''}\n${step.run ?? ''}\n${step.uses ?? ''}`,
      ),
    );

    expect(readiness, 'secret-scan must run the readiness checker').toBeGreaterThanOrEqual(0);
    expect(steps[readiness]?.['timeout-minutes']).toBe(2);
    expect(gitleaks).toBeGreaterThan(readiness);
    expect(firstInstall).toBeGreaterThan(readiness);
  });

  it('runs the package-free pnpm patch scan in the PR secret scan within two minutes before anything is installed', () => {
    const steps = jobSteps('secret-scan');
    const patchScan = steps.findIndex(
      (step) => step.run === 'node scripts/security/scan-supply-chain-ioc.ts --patches',
    );
    const gitleaks = steps.findIndex((step) => step.name === 'Resolve pinned gitleaks');
    const firstInstall = steps.findIndex((step) =>
      /\b(?:install|curl|wget)\b|pnpm\/action-setup/i.test(
        `${step.name ?? ''}\n${step.run ?? ''}\n${step.uses ?? ''}`,
      ),
    );

    expect(patchScan, 'secret-scan must run the package-free patch scan').toBeGreaterThanOrEqual(0);
    expect(steps[patchScan]?.['timeout-minutes']).toBe(2);
    expect(gitleaks).toBeGreaterThan(patchScan);
    expect(firstInstall).toBeGreaterThan(patchScan);
  });

  it('keeps the PR secret-scan job within fifteen minutes without pnpm setup, dependency install, or cache', () => {
    const secretScan = job(workflow('ci.yml'), 'secret-scan');
    expect(secretScan).toContain('timeout-minutes: 15');
    expect(secretScan).not.toContain('pnpm install');
    expect(secretScan).not.toContain('pnpm/action-setup');
    expect(secretScan).not.toContain('cache:');
  });

  it('installs dependencies once in each fast-lane job, before its own selection', () => {
    for (const name of ['pull-request-static', 'pull-request-unit-tests']) {
      const steps = jobSteps(name);
      const installs = steps.filter((step) => /\bpnpm install\b/.test(step.run ?? ''));
      const install = steps.findIndex((step) => /\bpnpm install\b/.test(step.run ?? ''));
      const select = steps.findIndex((step) => step.run === 'node scripts/ci/select-scope.ts');

      expect(installs, name).toHaveLength(1);
      expect(steps[select]?.id, name).toBe('scope');
      expect(select, name).toBeGreaterThan(install);
    }
  });

  it('lints and formats the whole workspace in the fast lane', () => {
    const steps = jobSteps('pull-request-static');
    const select = steps.findIndex((step) => step.run === 'node scripts/ci/select-scope.ts');
    for (const check of ['lint', 'format']) {
      const index = steps.findIndex(
        (step) => step.run === `node scripts/ci/select-scope.ts --check ${check}`,
      );

      expect(steps[index]?.env?.CI_AFFECTED, check).toBeUndefined();
      expect(index, check).toBeGreaterThan(select);
    }
  });

  it('typechecks the affected packages and the packages that read changed root files, after the selection', () => {
    const steps = jobSteps('pull-request-static');
    const select = steps.findIndex((step) => step.run === 'node scripts/ci/select-scope.ts');
    const typecheck = steps.findIndex(
      (step) => step.run === 'node scripts/ci/select-scope.ts --turbo typecheck',
    );

    expect(steps[typecheck]?.env).toEqual({
      CI_AFFECTED: '${{ steps.scope.outputs.affected }}',
      CI_PACKAGES: '${{ steps.scope.outputs.packages }}',
    });
    expect(typecheck).toBeGreaterThan(select);
  });

  it('runs type-aware lint on the affected packages after their typecheck builds them', () => {
    const steps = jobSteps('pull-request-static');
    const typecheck = steps.findIndex(
      (step) => step.run === 'node scripts/ci/select-scope.ts --turbo typecheck',
    );
    const typeAwareLint = steps.findIndex(
      (step) => step.run === 'node scripts/ci/select-scope.ts --check lint:types',
    );

    expect(steps[typeAwareLint]?.env?.CI_AFFECTED).toBe('${{ steps.scope.outputs.affected }}');
    expect(typeAwareLint).toBeGreaterThan(typecheck);
  });

  it('reads the verifier catalog from the scenario sources in the fast lane, so a scenario the diagnostics step cannot read fails its pull request', () => {
    expect(jobSteps('pull-request-static').map((step) => step.run)).toContain(
      'corepack pnpm exec vitest run --config tests/integration/vitest.config.ts scripts/security/verification-diagnostics.test.ts',
    );
  });

  it('runs the full supply-chain IOC scan and the Oxc configuration tests in the fast lane, so a change the scheduled scan or the slow lane would flag fails its pull request', () => {
    const runs = jobSteps('pull-request-static').map((step) => step.run);

    expect(runs).toContain('corepack pnpm security:ioc');
    expect(runs).toContain(
      'corepack pnpm exec vitest run --config tests/integration/vitest.config.ts tests/integration/oxc-tooling.test.ts',
    );
  });

  it('tests the lockfile in the fast lane, so a dependency change that brings back a remediated release fails its pull request', () => {
    expect(jobSteps('pull-request-static').map((step) => step.run)).toContain(
      'corepack pnpm exec vitest run --config tests/integration/vitest.config.ts tests/integration/pnpm-lockfile-overrides.test.ts',
    );
  });

  it('checks for unused code in the fast lane, so a change that leaves a dead file, export or dependency fails its pull request', () => {
    expect(jobSteps('pull-request-static').map((step) => step.run)).toContain(
      'corepack pnpm check:unused-code',
    );
  });

  it('checks test discovery in the fast lane, so a shard that finds no tests cannot hide a lost test file', () => {
    expect(jobSteps('pull-request-static').map((step) => step.run)).toContain(
      'corepack pnpm check:test-discovery',
    );
  });

  it('runs every root and package shard on separate runners and waits for failures in both suites', () => {
    const unitTests = parsedWorkflow('ci.yml').jobs['pull-request-unit-tests'];
    expect(unitTests?.strategy).toEqual({
      'fail-fast': false,
      matrix: { suite: ['packages', 'root'], shard: ['1/6', '2/6', '3/6', '4/6', '5/6', '6/6'] },
    });
    expect(unitTests?.['continue-on-error'] ?? false).toBe(false);
    const commands = jobSteps('pull-request-unit-tests').filter((step) =>
      step.run?.includes('scripts/ci/select-scope.ts'),
    );
    expect(commands).toHaveLength(3);
    for (const step of commands) expect(step['continue-on-error'] ?? false).toBe(false);
    const [scope, rootTests, tests] = commands;
    expect(scope?.id).toBe('scope');
    expect(scope?.run).toBe('node scripts/ci/select-scope.ts');
    expect(scope?.if).toBe("matrix.suite == 'packages'");
    expect(rootTests?.if).toBe("matrix.suite == 'root'");
    expect(rootTests?.run).toBe('node scripts/ci/select-scope.ts --root-tests ${{ matrix.shard }}');
    expect(tests?.if).toBe("matrix.suite == 'packages'");
    expect(tests?.run).toBe(
      'node scripts/ci/select-scope.ts --turbo test --concurrency=2 -- --shard=${{ matrix.shard }} --passWithNoTests',
    );
    expect(tests?.env).toEqual({
      CI_AFFECTED: '${{ steps.scope.outputs.affected }}',
      CI_PACKAGES: '${{ steps.scope.outputs.packages }}',
    });
  });

  describe('protected change planning', () => {
    const directories: string[] = [];
    afterEach(() => {
      for (const directory of directories.splice(0))
        rmSync(directory, { recursive: true, force: true });
    });

    function fixture() {
      const steps = jobSteps('review-plan');
      const checkout = steps.findIndex((step) => step.uses?.startsWith('actions/checkout@'));
      const useBase = steps[checkout + 1]?.run;
      const plan = steps.find((step) => step.id === 'plan')?.run;
      assert(useBase && plan);
      const executeModels = steps.find(
        (step) => step.name === 'Verify the models in the protected plan',
      )?.run;
      assert(executeModels);

      const dir = mkdtempSync(join(tmpdir(), 'review-plan-ci-'));
      const temp = join(dir, 'temp');
      const repo = join(dir, 'source');
      const path = 'scripts/ci/review-plan.ts';
      const queueChecks = ['queue-integration', 'queue-source-end-states'];
      directories.push(dir);
      mkdirSync(temp);
      mkdirSync(repo);
      const env = {
        ...isolatedChildEnvironment(),
        PATH: process.env.PATH,
        GITHUB_WORKSPACE: repo,
        RUNNER_TEMP: temp,
        GITHUB_ENV: join(temp, 'env'),
        GITHUB_OUTPUT: join(temp, 'outputs'),
        GITHUB_STEP_SUMMARY: join(temp, 'summary'),
      };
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
          { cwd: repo, env, encoding: 'utf8' },
        ).trim();
      const commit = (message: string) => {
        git('add', '.');
        git('commit', '--allow-empty', '-qm', message);
        return git('rev-parse', 'HEAD');
      };
      git('init', '-q');
      writeFileSync(join(repo, '.nvmrc'), process.versions.node);
      mkdirSync(join(repo, 'scripts/ci'), { recursive: true });
      writeFileSync(join(repo, 'scripts/ci/job-time-budget.ts'), '');
      const formal = join(repo, 'formal');
      mkdirSync(join(formal, 'conformance'), { recursive: true });
      const drivers = ['drift.ts', 'check.ts', 'conformance/generate.ts'];
      for (const driver of drivers) {
        writeFileSync(
          join(formal, driver),
          `console.log('protected ' + ${JSON.stringify(driver)});`,
        );
      }
      const example = { model: 'formal/Example.tla', paths: [], configurations: ['original'] };
      writeFileSync(
        join(formal, 'drift.ts'),
        `
        import { pathToFileURL } from 'node:url';
        export const MODELS = ${JSON.stringify([example])};
        if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
          if (process.argv.length !== 4) throw new Error('protected drift requires two refs');
          console.log('protected drift.ts');
        }
      `,
      );
      writeFileSync(
        join(formal, 'check.ts'),
        `
        import { readFileSync } from 'node:fs';
        import { MODELS } from './drift.ts';
        console.log('protected check.ts');
        for (const { configurations } of MODELS) {
          for (const name of configurations) {
            const input = readFileSync(new URL('configs/' + name + '.cfg', import.meta.url), 'utf8');
            if (input === 'reject') throw new Error('rejected configuration ' + name);
            console.log('checked ' + name + ': ' + input);
          }
        }
      `,
      );
      mkdirSync(join(formal, 'configs'));
      writeFileSync(join(formal, 'configs/original.cfg'), 'original data');
      writeFileSync(join(formal, 'Example.tla'), 'base');
      const initial = commit('initial');
      const run = (target: string, head: string, main = target, event = 'pull_request') => {
        git('update-ref', 'refs/remotes/origin/main', main);
        git('checkout', '-q', '--detach', head);
        writeFileSync(env.GITHUB_ENV, '');
        writeFileSync(env.GITHUB_OUTPUT, '');
        const commands = [
          `(\n${useBase}\n)`,
          'set -a',
          'source "$GITHUB_ENV"',
          plan,
          executeModels,
        ];
        return spawnSync('bash', ['-ec', commands.join('\n')], {
          cwd: repo,
          encoding: 'utf8',
          env: { ...env, GITHUB_EVENT_NAME: event, TURBO_SCM_BASE: target, TURBO_SCM_HEAD: head },
        });
      };
      mkdirSync(join(repo, 'scripts/ci'), { recursive: true });
      const writePolicy = (overrides: Readonly<Record<string, unknown>> = {}) => {
        writeFileSync(
          join(repo, path),
          `
          const [base, head] = process.argv.slice(2);
          console.log(JSON.stringify({
            version: 2, base, head, mergeBase: base, verificationDepth: 1,
            checks: ${JSON.stringify(queueChecks)}, models: [], reasons: [], reviewerCount: 1, requiresFreshReview: false,
            ...${JSON.stringify(overrides)},
          }));
        `,
        );
      };
      writePolicy();
      const modelDriver = join(repo, 'scripts/ci/run-planned-models.ts');
      writeFileSync(
        modelDriver,
        "console.log('used protected model driver at ' + process.argv[2]);",
      );
      const base = commit('trusted policy');
      writeFileSync(modelDriver, 'throw new Error("proposed driver executed");');
      writeFileSync(join(repo, path), 'throw new Error("candidate code executed");');
      for (const driver of drivers)
        writeFileSync(join(formal, driver), 'throw new Error("proposed model driver ran");');
      const head = commit('proposed policy');
      writeFileSync(join(formal, 'Example.tla'), 'candidate');
      const newConfig = join(formal, 'configs/added.cfg');
      const registry = join(formal, 'models.json');
      writeFileSync(newConfig, 'new data');
      writeFileSync(
        registry,
        JSON.stringify([{ ...example, configurations: ['original', 'added'] }]),
      );
      const tip = commit('stacked child');
      const legacy = jobSteps('pull-request-model');
      const prepare = legacy.find((step) => step.name === 'Prepare protected model drivers')?.run;
      assert(prepare);
      writeFileSync(env.GITHUB_ENV, '');
      const checks = legacy.filter((step) => step.run?.startsWith('node "${STENDAR_FORMAL_DIR'));
      assert(checks.length === 2);
      const runBootstrap = (revision: string) =>
        spawnSync(
          'bash',
          [
            '-ec',
            [
              prepare,
              'source "$GITHUB_ENV"',
              ...checks.map((step) => step.run),
              'cat "$STENDAR_FORMAL_DIR/Example.tla"',
            ].join('\n'),
          ],
          {
            cwd: repo,
            encoding: 'utf8',
            env: {
              ...env,
              TURBO_SCM_BASE: initial,
              TURBO_SCM_HEAD: revision,
            },
          },
        );
      return {
        base,
        head,
        initial,
        tip,
        queueChecks,
        env,
        temp,
        drivers,
        example,
        registry,
        newConfig,
        git,
        commit,
        writePolicy,
        run,
        runBootstrap,
      };
    }

    it('checks out the proposed head without persisting credentials', () => {
      const checkout = jobSteps('review-plan').find((step) =>
        step.uses?.startsWith('actions/checkout@'),
      );
      expect(checkout?.with).toEqual({
        ref: '${{ env.TURBO_SCM_HEAD }}',
        'fetch-depth': 0,
        'persist-credentials': false,
      });
    });

    it('refuses bootstrap when the proposed head has no planner', () => {
      const { initial, run } = fixture();
      expect(run(initial, initial).status).not.toBe(0);
    });

    it('uses the protected common ancestor for bootstrap of an unlanded stack', () => {
      const { head, tip, initial, env, run } = fixture();
      const result = run(head, tip, initial);
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(env.GITHUB_OUTPUT, 'utf8')).toContain('bootstrap=true\n');
      expect(readFileSync(env.GITHUB_OUTPUT, 'utf8')).toContain('installed_release=true\n');
      expect(readFileSync(env.GITHUB_OUTPUT, 'utf8')).toContain(`policy_base=${initial}\n`);
      const jobs = parsedWorkflow('ci.yml').jobs;
      expect(jobs['review-plan']?.outputs?.policy_base).toBe(
        '${{ steps.plan.outputs.policy_base }}',
      );
      expect(jobs['pull-request-model']?.env?.TURBO_SCM_BASE).toBe(
        '${{ needs.review-plan.outputs.policy_base }}',
      );
    });

    it('runs the protected bootstrap drivers over the proposed model and registered configurations', () => {
      const { tip, drivers, runBootstrap } = fixture();
      const result = runBootstrap(tip);
      expect(result.status, result.stderr).toBe(0);
      for (const driver of drivers.slice(1)) expect(result.stdout).toContain('protected ' + driver);
      expect(result.stdout).toContain('candidate');
      expect(result.stdout).toContain('checked original: original data');
      expect(result.stdout).toContain('checked added: new data');
    });

    it('propagates a refusal from the protected bootstrap model checker', () => {
      const { newConfig, commit, runBootstrap } = fixture();
      writeFileSync(newConfig, 'reject');
      const result = runBootstrap(commit('reject proposed configuration'));
      expect(result.stderr).toContain('rejected configuration added');
      expect(result.status).not.toBe(0);
    });

    it('refuses an invalid proposed bootstrap registry', () => {
      const { registry, example, commit, runBootstrap } = fixture();
      writeFileSync(
        registry,
        JSON.stringify([{ ...example, configurations: ['original', 'invalid configuration'] }]),
      );
      const result = runBootstrap(commit('register an invalid configuration name'));
      expect(result.stderr).toContain('Invalid proposed model registry');
      expect(result.status).not.toBe(0);
    });

    it('uses the protected drift check and model runner when bootstrap is disabled', () => {
      const { base, head, env, run } = fixture();
      const result = run(base, head);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('protected drift.ts');
      expect(result.stdout).toContain('used protected model driver');
      expect(readFileSync(env.GITHUB_OUTPUT, 'utf8')).toContain('bootstrap=false\n');
    });

    it.each(['pull_request', 'merge_group'])(
      'plans the correct pinned comparison for %s',
      (event) => {
        const { base, head, tip, queueChecks, temp, writePolicy, git, commit, run } = fixture();
        git('checkout', '-q', '--detach', base);
        writePolicy({
          reviewerCount: 2,
          requiresFreshReview: true,
          checks: [...queueChecks, 'installed-release'],
        });
        const main = commit('advance protected main');
        const [target, candidate] = event === 'pull_request' ? [head, tip] : [base, head];
        const result = run(target, candidate, main, event);
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain('protected drift.ts');
        expect(result.stdout).toContain('used protected model driver at ' + base);
        expect(
          JSON.parse(readFileSync(join(temp, 'stendar-review-plan.json'), 'utf8')),
        ).toMatchObject({
          base,
          head: candidate,
          checks: queueChecks,
        });
      },
    );

    it('selects installed-release from the protected plan', () => {
      const { base, head, queueChecks, env, writePolicy, commit, run } = fixture();
      const ordinary = run(base, head);
      expect(ordinary.status, ordinary.stderr).toBe(0);
      expect(readFileSync(env.GITHUB_OUTPUT, 'utf8')).toContain('installed_release=false\n');
      writePolicy({
        reviewerCount: 2,
        requiresFreshReview: true,
        checks: [...queueChecks, 'installed-release'],
      });
      const selected = run(commit('require installation'), head);
      expect(selected.status, selected.stderr).toBe(0);
      expect(readFileSync(env.GITHUB_OUTPUT, 'utf8')).toContain('installed_release=true\n');
    });

    it.each([
      'legacy version',
      'no reviewer',
      'extra reviewers',
      'fresh review flag',
      'head pin',
      'queue checks',
    ] as const)('rejects a protected plan with invalid %s', (field) => {
      const { base, head, env, writePolicy, commit, run } = fixture();
      const overrides = {
        'legacy version': { version: 1 },
        'no reviewer': { reviewerCount: 0 },
        'extra reviewers': { reviewerCount: 3 },
        'fresh review flag': { requiresFreshReview: 'false' },
        'head pin': { head: base },
        'queue checks': { checks: [] },
      };
      writePolicy(overrides[field]);
      expect(run(commit('invalid plan'), head).status).not.toBe(0);
      expect(readFileSync(env.GITHUB_OUTPUT, 'utf8')).toBe('');
    });

    it.each(['ambiguous', 'unrelated'])('rejects %s protected ancestry', (ancestry) => {
      const { base, head, tip, env, git, commit, run } = fixture();
      git('checkout', '-q', '--detach', base);
      const selected = commit('advance protected main');
      const tree = git('rev-parse', base + '^{tree}');
      const mainMerge = git('commit-tree', tree, '-p', selected, '-p', head, '-m', 'main merge');
      const target =
        ancestry === 'ambiguous'
          ? git('commit-tree', tree, '-p', head, '-p', selected, '-m', 'stack merge')
          : git('commit-tree', tree, '-m', 'separate history');
      expect(run(target, tip, mainMerge).status).not.toBe(0);
      expect(readFileSync(env.GITHUB_OUTPUT, 'utf8')).toBe('');
      expect(readFileSync(env.GITHUB_ENV, 'utf8')).toBe('');
    });
  });

  it('checks renamed modelled paths against the mapping that owns each tree', () => {
    const protectedChecks = jobSteps('review-plan').find(
      (step) => step.name === 'Verify the models in the protected plan',
    )?.run;
    assert(protectedChecks);
    const directory = mkdtempSync(join(tmpdir(), 'model-drift-rename-'));
    const repo = join(directory, 'source');
    const oldPath = 'apps/phone-page/src/pairing.ts';
    const newPath = 'apps/phone-page/src/pairing-flow.ts';
    const model = 'formal/Pairing.tla';
    const mapping = 'formal/models.json';
    try {
      mkdirSync(repo);
      const write = (file: string, contents: string) => {
        mkdirSync(join(repo, dirname(file)), { recursive: true });
        writeFileSync(join(repo, file), contents);
      };
      const env = { ...isolatedChildEnvironment(), PATH: process.env.PATH };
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
          { cwd: repo, encoding: 'utf8', env },
        ).trim();
      const commit = (message: string) => {
        git('add', '.');
        git('commit', '-qm', message);
        return git('rev-parse', 'HEAD');
      };
      git('init', '-q');
      for (const path of [...MODELLED_PATHS, ...MODEL_PATHS]) write(path, path);
      copyFileSync(join(root, mapping), join(repo, mapping));
      copyFileSync(join(root, 'formal/drift.ts'), join(repo, 'formal/drift.ts'));
      write('scripts/ci/run-planned-models.ts', 'console.log("after protected drift");');
      const original = readFileSync(join(repo, mapping), 'utf8');
      const base = commit('protected model inventory');
      git('mv', oldPath, newPath);
      write(mapping, original.replace(oldPath, newPath));
      const moved = commit('rename mapped source');
      git('commit', '--allow-empty', '-qm', 'Model-Unchanged: preserves the pairing flow');
      const explained = git('rev-parse', 'HEAD');
      git('checkout', '-q', '--detach', moved);
      write(model, 'updated model');
      const updated = commit('update its model');
      write(mapping, original.replace(oldPath, newPath + '.missing'));
      const missing = commit('declare a missing target');
      const run = (tree: string, head: string, command: string) => {
        git('checkout', '-q', '--detach', tree);
        return spawnSync('bash', ['-ec', command], {
          cwd: repo,
          encoding: 'utf8',
          env: {
            ...env,
            RUNNER_TEMP: directory,
            GITHUB_WORKSPACE: repo,
            TURBO_SCM_BASE: base,
            TURBO_SCM_HEAD: head,
            GITHUB_STEP_SUMMARY: '/dev/null',
          },
        });
      };
      for (const status of ['planned', 'bootstrap']) {
        writeFileSync(
          join(directory, 'stendar-review-plan.json'),
          JSON.stringify({ status, models: [] }),
        );
        const accepted = run(base, updated, protectedChecks);
        expect(accepted.status, accepted.stderr).toBe(0);
        expect(run(base, explained, protectedChecks).status).toBe(0);
        const refusal = run(base, moved, protectedChecks);
        expect(refusal.status).not.toBe(0);
        expect(refusal.stderr).toContain('but not formal/Pairing.tla');
      }
      const candidateCheck = jobSteps('pull-request-static').find(
        (step) => step.name === 'Check the proposed formal model mapping',
      )?.run;
      assert(candidateCheck);
      expect(run(updated, updated, candidateCheck).status).toBe(0);
      const invalid = run(missing, missing, candidateCheck);
      expect(invalid.status).not.toBe(0);
      expect(invalid.stderr).toContain(newPath + '.missing');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('runs Integration and source verification on a merge group even when scope is skipped and waits for both', () => {
    const { jobs } = parsedWorkflow('ci.yml');
    const integration = jobs['integration-test'];
    const verifier = jobs['verify-stendar'];
    const required = jobs['pull-request-checks'];

    for (const job of [integration, verifier]) {
      expect(job?.needs).toBe('scope');
      expect(job?.if).toBe(
        "${{ !cancelled() && (github.event_name == 'merge_group' || needs.scope.result == 'success') }}",
      );
      expect(job?.['continue-on-error'] ?? false).toBe(false);
    }
    expect(jobs['release-installed']?.needs).toEqual(['scope', 'review-plan']);
    expect(jobs['release-installed']?.if).toBe(
      "${{ !cancelled() && (needs.scope.result == 'success' || (github.event_name == 'merge_group' && needs.review-plan.result == 'success' && needs.review-plan.outputs.installed_release == 'true')) }}",
    );
    expect(new Set(required?.needs)).toEqual(
      new Set([
        'pull-request-static',
        'pull-request-unit-tests',
        'pull-request-model',
        'review-plan',
        'integration-test',
        'verify-stendar',
        'release-installed',
      ]),
    );
    expect(required?.['continue-on-error'] ?? false).toBe(false);
    expect(job(workflow('ci.yml'), 'pull-request-checks')).toContain('name: Pull request checks');
  });

  it('requires explicit success from every fast job and both merge-group jobs', () => {
    const [step] = jobSteps('pull-request-checks');
    const fast = {
      STATIC_RESULT: 'success',
      UNIT_RESULT: 'success',
      PLAN_RESULT: 'success',
    };

    assert(step?.run);
    expect(step.if).toBeUndefined();
    expect(step['continue-on-error'] ?? false).toBe(false);
    expect(step.env).toEqual({
      STATIC_RESULT: '${{ needs.pull-request-static.result }}',
      UNIT_RESULT: '${{ needs.pull-request-unit-tests.result }}',
      MODEL_RESULT: '${{ needs.pull-request-model.result }}',
      BOOTSTRAP: '${{ needs.review-plan.outputs.bootstrap }}',
      INTEGRATION_RESULT: '${{ needs.integration-test.result }}',
      SOURCE_VERIFIER_RESULT: '${{ needs.verify-stendar.result }}',
      PLAN_RESULT: '${{ needs.review-plan.result }}',
      INSTALLED_REQUIRED: '${{ needs.review-plan.outputs.installed_release }}',
      INSTALLED_RESULT: '${{ needs.release-installed.result }}',
    });
    const run = step.run;
    const status = (event: string, overrides = {}) =>
      spawnSync('bash', ['-c', run], {
        env: {
          ...isolatedChildEnvironment(),
          PATH: process.env.PATH,
          GITHUB_EVENT_NAME: event,
          GITHUB_STEP_SUMMARY: '/dev/null',
          INTEGRATION_RESULT: 'success',
          SOURCE_VERIFIER_RESULT: 'success',
          INSTALLED_REQUIRED: 'false',
          MODEL_RESULT: 'skipped',
          BOOTSTRAP: 'false',
          INSTALLED_RESULT: 'skipped',
          ...fast,
          ...overrides,
        },
      }).status;

    expect(
      status('pull_request', { INTEGRATION_RESULT: 'skipped', SOURCE_VERIFIER_RESULT: 'skipped' }),
    ).toBe(0);
    expect(status('merge_group')).toBe(0);
    for (const event of ['pull_request', 'merge_group']) {
      expect(status(event, { BOOTSTRAP: 'true', MODEL_RESULT: 'success' })).toBe(0);
      expect(status(event, { BOOTSTRAP: 'true', MODEL_RESULT: 'skipped' })).toBe(1);
      expect(status(event, { BOOTSTRAP: 'false', MODEL_RESULT: 'failure' })).toBe(1);
      expect(status(event, { BOOTSTRAP: 'false', MODEL_RESULT: 'success' })).toBe(1);
      expect(status(event, { BOOTSTRAP: '' })).toBe(1);
    }
    expect(status('merge_group', { INSTALLED_REQUIRED: 'true', INSTALLED_RESULT: 'success' })).toBe(
      0,
    );
    expect(
      status('pull_request', { INSTALLED_REQUIRED: 'true', INSTALLED_RESULT: 'skipped' }),
    ).toBe(0);
    const directory = mkdtempSync(join(tmpdir(), 'ci-summary-'));
    try {
      const summary = join(directory, 'summary');
      expect(
        status('merge_group', {
          GITHUB_STEP_SUMMARY: summary,
          INSTALLED_REQUIRED: 'true',
          INSTALLED_RESULT: 'failure',
        }),
      ).toBe(1);
      expect(readFileSync(summary, 'utf8')).toContain('| Installed release | failure |');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
    expect(status('merge_group', { INSTALLED_REQUIRED: '' })).toBe(1);
    for (const result of ['failure', 'skipped', 'cancelled', '']) {
      expect(status('merge_group', { INSTALLED_REQUIRED: 'true', INSTALLED_RESULT: result })).toBe(
        1,
      );
      for (const name of ['INTEGRATION_RESULT', 'SOURCE_VERIFIER_RESULT']) {
        expect(
          status('merge_group', { [name]: result }),
          `${name} = ${JSON.stringify(result)}`,
        ).toBe(1);
      }
      for (const name of Object.keys(fast)) {
        for (const event of ['pull_request', 'merge_group']) {
          expect(status(event, { [name]: result }), `${event}: ${name} = ${result}`).toBe(1);
        }
      }
    }
  });

  it('fails a fast-lane test that its lane promises instead of skipping it', () => {
    expect(job(workflow('ci.yml'), 'pull-request-unit-tests')).toContain(
      'STENDAR_TEST_LANE: ubuntu-latest',
    );
  });

  it('keeps the integration workload, the verifier, and the installed release out of fast jobs', () => {
    for (const name of ['pull-request-static', 'pull-request-unit-tests', 'pull-request-checks']) {
      for (const step of jobSteps(name)) {
        expect([step.run, step.uses].join('\n'), name).not.toMatch(
          /test:integration|verify-stendar|release-tarball/,
        );
      }
    }
  });

  it('runs every mutation slice weekly and by dispatch in its own workflow, never in CI, with its run and setup inside the job time budget', () => {
    const setupMinutes = 10;
    const step = Schema.Struct({
      run: Schema.optional(Schema.String),
      env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
      'timeout-minutes': Schema.optional(Schema.Union([Schema.Number, Schema.String])),
    });
    const mutation = Schema.decodeUnknownSync(
      Schema.Struct({
        on: Schema.Record(Schema.String, Schema.Unknown),
        jobs: Schema.Struct({
          'mutation-baseline': Schema.Struct({
            strategy: Schema.Struct({
              matrix: Schema.Struct({
                include: Schema.Array(
                  Schema.Struct({
                    slice: Schema.String,
                    'run-minutes': Schema.Number,
                    'job-minutes': Schema.Number,
                  }),
                ),
              }),
            }),
            steps: Schema.Array(step),
          }),
        }),
      }),
      { onExcessProperty: 'preserve' },
    )(load(workflow('mutation.yml')));
    const job = mutation.jobs['mutation-baseline'];
    const run = job.steps.find((candidate) => candidate.run === 'corepack pnpm mutation:baseline');
    const slices = job.strategy.matrix.include;

    expect(Object.keys(mutation.on).sort()).toEqual(['schedule', 'workflow_dispatch']);
    expect(mutation.on.schedule).toEqual([{ cron: '41 4 * * 1' }]);
    expect(slices.map((entry) => entry.slice).sort()).toEqual([...mutationSlices.keys()].sort());
    expect(
      slices.filter(
        (entry) =>
          !(
            entry['run-minutes'] > 0 &&
            entry['run-minutes'] + setupMinutes <= entry['job-minutes'] * budgetShare
          ),
      ),
    ).toEqual([]);
    expect(run?.env?.[sliceSetting]).toBe('${{ matrix.slice }}');
    expect(run?.['timeout-minutes']).toBe('${{ matrix.run-minutes }}');
    expect(workflow('ci.yml')).not.toContain('mutation:baseline');
  });

  it('splits a mutated file across slices into line ranges that cover it once, from its first line to its last, and never also mutates it whole', () => {
    const targets = [...mutationSlices.values()].flatMap((slice) => slice.mutate);
    const splitPaths = new Set(
      targets.flatMap((target) => (typeof target === 'string' ? [] : [target.path])),
    );
    const ranges = targets.flatMap((target) => {
      if (typeof target === 'string') return [];
      const range = /^(?<path>.+):(?<first>\d+)-(?<last>\d+)$/u.exec(mutatePattern(target))?.groups;
      return [{ path: range?.path, first: Number(range?.first), last: Number(range?.last) }];
    });

    expect(splitPaths.size).toBeGreaterThan(0);
    expect(
      targets.filter((target) => typeof target === 'string' && splitPaths.has(target)),
    ).toEqual([]);
    for (const path of splitPaths) {
      const lineCount = readFileSync(join(root, path), 'utf8').split('\n').length;
      const ordered = ranges
        .filter((range) => range.path === path)
        .toSorted((left, right) => left.first - right.first);
      expect(
        ordered.map(({ first, last }, index) => ({
          first,
          last,
          follows: index === 0 ? first === 1 : first === ordered[index - 1]!.last + 1,
        })),
        path,
      ).toEqual(ordered.map(({ first, last }) => ({ first, last, follows: true })));
      expect(ordered.at(-1)?.last, path).toBe(lineCount);
    }
  });

  it('measures the performance budgets daily and by dispatch in its own workflow, never in CI, keeps only the measurements, the redacted summary and the history, and saves the history only from main', () => {
    const steps = parseWorkflowJobs(workflow('performance.yml'))['performance-budgets']?.steps;
    assert(steps, 'performance.yml must define steps for performance-budgets');
    const measured = steps.findIndex(
      (step) =>
        step.run === 'bash .agents/skills/verify-stendar/helpers/verify-stendar.sh --performance',
    );
    const uploads = steps.filter((step) => step.uses?.startsWith('actions/upload-artifact@'));

    expect(Object.keys(parseWorkflowTriggers(workflow('performance.yml'))).sort()).toEqual([
      'schedule',
      'workflow_dispatch',
    ]);
    expect(measured).toBeGreaterThan(-1);
    expect(steps[measured + 1]?.run).toBe(
      'cat "$RUNNER_TEMP"/stendar-performance-evidence/*/performance.md | tee -a "$GITHUB_STEP_SUMMARY"',
    );
    expect(uploads.map(uploadPath)).toEqual([
      [
        '${{ runner.temp }}/stendar-performance-evidence/*/performance.json',
        '${{ runner.temp }}/stendar-performance-evidence/*/performance.md',
        '${{ runner.temp }}/stendar-performance-evidence/*/summary.json',
        '${{ runner.temp }}/performance-history/history.jsonl',
        '',
      ].join('\n'),
    ]);
    expect(steps.find((step) => step.uses?.startsWith('actions/cache/save@'))?.if).toContain(
      "github.ref == 'refs/heads/main'",
    );
    expect(workflow('ci.yml')).not.toContain('--performance');
  });

  it('checks formal models against the fast-lane commit range when the model or modelled code changes, without a dependency install', () => {
    const steps = jobSteps('pull-request-model');
    const runs = steps.map((step) => step.run);

    expect(runs).toContain(
      'node "${STENDAR_FORMAL_DIR:-formal}/check.ts" --if-changed "$TURBO_SCM_BASE" "$TURBO_SCM_HEAD"',
    );
    expect(runs).toContain(
      'node "${STENDAR_FORMAL_DIR:-formal}/conformance/generate.ts" --check --if-changed "$TURBO_SCM_BASE" "$TURBO_SCM_HEAD"',
    );
    expect(job(workflow('ci.yml'), 'pull-request-model')).not.toMatch(/pnpm install|cache:/);
  });

  it('checks out the triggering commit and full history without persisted credentials', () => {
    for (const name of [
      'secret-scan',
      'pull-request-static',
      'pull-request-unit-tests',
      'integration-test',
      'verify-stendar',
    ]) {
      const checkout = jobSteps(name).find((step) => step.name === 'Checkout');

      expect(checkout?.with?.['persist-credentials'], name).toBe(false);
      expect(checkout?.with?.['fetch-depth'], name).toBe(0);
      expect(checkout?.with, name).not.toHaveProperty('ref');
    }
    expect(job(workflow('ci.yml'), 'pull-request-checks')).not.toContain('actions/checkout');
  });

  it('isolates runs by ref and event and lets main pushes and merge groups finish', () => {
    const { concurrency } = readYaml(
      workflow('ci.yml'),
      Schema.Struct({
        concurrency: Schema.Struct({
          group: Schema.String,
          'cancel-in-progress': Schema.String,
        }),
      }),
    );

    expect(concurrency.group).toBe(
      'ci-${{ github.workflow }}-${{ github.ref }}-${{ github.event_name }}',
    );
    expect(concurrency['cancel-in-progress']).toBe(
      "${{ github.event_name != 'push' && github.event_name != 'merge_group' }}",
    );
  });

  it('keeps scheduled builds Ubuntu-only and extended checks opt-in', () => {
    const ci = workflow('ci.yml');
    expect(job(ci, 'build-test')).toContain('os: [ubuntu-latest]');
    expect(ci).not.toContain('macos-latest');
    expect(ci).not.toContain('windows-latest');
    expect(ci).toMatch(/extended_checks:[\s\S]*?default: false/);
    for (const name of ['supply-chain-firewall', 'dependency-audit']) {
      expect(job(ci, name), name).toContain(
        "github.event_name == 'workflow_dispatch' && inputs.extended_checks",
      );
    }
  });

  it('shards full unit tests while keeping exactly two coverage maps and one build cache writer', () => {
    const build = parsedWorkflow('ci.yml').jobs['build-test'];
    const steps = jobSteps('build-test');
    const unit = steps.find((step) => step.name === 'Run unit tests');
    const coverage = steps.find((step) => step.id === 'coverage');
    const reports = jobSteps('coverage-baseline').filter((step) =>
      step.uses?.startsWith('actions/download-artifact@'),
    );

    expect(build?.strategy).toEqual({
      'fail-fast': false,
      matrix: {
        os: ['ubuntu-latest'],
        packages: ['@stendar/cli', '!@stendar/cli'],
        shard:
          "${{ fromJSON((github.event_name == 'schedule' || inputs.coverage) && '[1]' || '[1,2]') }}",
      },
    });
    expect(unit?.if).toBe("github.event_name != 'schedule' && !inputs.coverage");
    expect(unit?.run).toBe(
      'corepack pnpm turbo test --concurrency=2 --filter=${{ matrix.packages }} -- --shard=${{ matrix.shard }}/2',
    );
    expect(coverage?.if).toBe("github.event_name == 'schedule' || inputs.coverage");
    expect(coverage?.run).toContain('--collect --concurrency=2 --filter=${{ matrix.packages }}');
    expect(coverage?.run).not.toContain('--shard');
    expect(reports.map((step) => step.with?.name)).toEqual(['coverage-maps-0', 'coverage-maps-1']);
    const writers = steps.filter(
      (step) => step.uses?.startsWith('actions/cache/save@') && step.with?.path === '.turbo/cache',
    );
    expect(writers).toHaveLength(1);
    expect(writers[0]?.if).toBe(
      "github.ref == 'refs/heads/main' && matrix.packages == '@stendar/cli' && matrix.shard == 1",
    );
  });

  it('runs property tests with a random seed only on the nightly schedule', () => {
    const ci = workflow('ci.yml');
    const turbo = readJson(
      'turbo.json',
      Schema.Struct({
        tasks: Schema.Struct({ test: Schema.Struct({ env: Schema.Array(Schema.String) }) }),
      }),
    );

    expect(job(ci, 'build-test')).toContain(
      "STENDAR_PROPERTY_SEED: ${{ github.event_name == 'schedule' && 'random' || '' }}",
    );
    expect(ci.match(/STENDAR_PROPERTY_SEED:/g)).toHaveLength(1);
    expect(turbo.tasks.test.env).toContain('STENDAR_PROPERTY_SEED');
  });

  it('builds the CLI before the verifier tests that launch it, even when only scripts change', () => {
    const turbo = readJson(
      'turbo.json',
      Schema.Struct({
        tasks: Schema.Record(
          Schema.String,
          Schema.Struct({ dependsOn: Schema.optionalKey(Schema.Array(Schema.String)) }),
        ),
      }),
    );

    expect(turbo.tasks['@stendar/verify-stendar#test']?.dependsOn).toContain('@stendar/cli#build');
  });

  it('runs every integration shard after the build and lets the other shards finish on failure', () => {
    const ci = workflow('ci.yml');
    const integrationJob = parsedWorkflow('ci.yml').jobs['integration-test'];
    expect(integrationJob?.strategy).toEqual({
      'fail-fast': false,
      matrix: { shard: Array.from({ length: 12 }, (_, index) => index + 1) },
    });
    const steps = jobSteps('integration-test');
    const build = steps.findIndex((step) => step.run === 'corepack pnpm turbo build');
    const integration = steps.findIndex(
      (step) =>
        step.run ===
        'corepack pnpm turbo run test:integration --only --log-order=stream --log-prefix=none -- --shard=${{ matrix.shard }}/${{ strategy.job-total }}',
    );

    expect(build).toBeGreaterThanOrEqual(0);
    expect(integration).toBeGreaterThan(build);
    for (const index of [build, integration]) {
      expect(steps[index]?.if).toBeUndefined();
      expect(steps[index]?.['continue-on-error'] ?? false).toBe(false);
    }
    expect(job(ci, 'build-test')).not.toContain('test:integration');
    expect(job(ci, 'build-test')).toContain('corepack pnpm check:test-discovery');
    expect(ci).toContain('.agents/skills/verify-stendar/helpers/verify-stendar.sh');
  });

  it("pins Node from .nvmrc before any step runs a TypeScript script with node, because a runner's default Node may not strip types", () => {
    const runsTypeScript = /(?:^|[\s;&|(])node\s+(?:\S+\s+)*?\S+\.[mc]?ts(?=[\s"');)]|$)/m;
    const unpinned = [...workflows()].flatMap(([file, content]) =>
      Object.entries(parseWorkflowJobs(content)).flatMap(([name, definition]) => {
        const steps = definition.steps ?? [];
        const pinnedAt = steps.findIndex(
          (step) =>
            step.uses?.startsWith('actions/setup-node@') === true &&
            step.with?.['node-version-file'] === '.nvmrc',
        );
        return steps.flatMap((step, index) =>
          step.run !== undefined &&
          runsTypeScript.test(step.run) &&
          (pinnedAt < 0 || pinnedAt > index)
            ? [`${file} ${name}: ${step.name ?? step.run}`]
            : [],
        );
      }),
    );

    expect(unpinned).toEqual([]);
  });

  it('starts a job clock first and checks the time budget last in every job that checks out the repository, outside the release workflows', () => {
    const unbudgeted = [...workflows()]
      .filter(([file]) => !releaseWorkflows.has(file))
      .flatMap(([file, content]) => {
        return Object.entries(parseWorkflowJobs(content)).flatMap(([name, definition]) => {
          const steps = definition.steps ?? [];
          if (!steps.some((step) => step.uses?.startsWith('actions/checkout@'))) return [];
          const limit = definition['timeout-minutes'];
          const first = steps[0];
          const last = steps.at(-1);
          return first?.run === 'echo "STENDAR_JOB_STARTED_AT=$(date +%s)" >> "$GITHUB_ENV"' &&
            first.if === undefined &&
            limit !== undefined &&
            last?.run === `node scripts/ci/job-time-budget.ts ${String(limit)}` &&
            last.if === undefined
            ? []
            : [`${file} ${name}`];
        });
      });

    expect(unbudgeted).toEqual([]);
  });

  it('runs the source verifier in gate mode and returns its failure even when diagnostics succeeds', () => {
    const verify = jobSteps('verify-stendar').find(
      (step) => step.name === 'Verify Stendar end states',
    );

    expect(verify?.if).toBeUndefined();
    expect(verify?.['continue-on-error'] ?? false).toBe(false);
    assert(verify?.run);
    expect(verify.run).toMatch(
      /^\s*bash \.agents\/skills\/verify-stendar\/helpers\/verify-stendar\.sh --gate >"\$helper_output" 2>&1$/m,
    );
    const scratch = mkdtempSync(join(tmpdir(), 'stendar-verifier-step-'));
    try {
      const helpers = join(scratch, '.agents/skills/verify-stendar/helpers');
      const diagnostics = join(scratch, 'scripts/ci');
      mkdirSync(helpers, { recursive: true });
      mkdirSync(diagnostics, { recursive: true });
      writeFileSync(join(diagnostics, 'verification-diagnostics.ts'), 'process.exitCode = 0;\n');
      for (const code of [0, 7]) {
        writeFileSync(join(helpers, 'verify-stendar.sh'), `exit ${String(code)}\n`);
        const result = spawnSync('bash', ['-c', verify.run], {
          cwd: scratch,
          env: { ...isolatedChildEnvironment(), PATH: process.env.PATH, RUNNER_TEMP: scratch },
        });
        expect(result.status).toBe(code);
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('uses the nonpublishing install test only in CI and keeps the release builder on the main-only path', () => {
    const steps = jobSteps('release-installed');
    const build = steps[installedRunOrder(steps).build]?.run;
    expect(build).toContain('release-tarball.ts --test-install --commit "$GITHUB_SHA"');
    expect(build).not.toContain('--channel');
    expect(workflow('release-build.yml')).not.toContain('--test-install');
  });

  it('builds the release tarball nightly, installs it into a temporary home, and then runs verify-stendar in installed mode against its bin directory', () => {
    const order = installedRunOrder(jobSteps('release-installed'));

    expect(order.build).toBeGreaterThanOrEqual(0);
    expect(order.install).toBeGreaterThan(order.build);
    expect(order.verify).toBeGreaterThan(order.install);
  });

  it('runs the native bindings load check in nightly build-test from its tracked new-tree script', () => {
    expect(job(workflow('ci.yml'), 'build-test')).toContain(
      'corepack pnpm --filter local-runtime exec node tests/redesign/assert-native-bindings-load.ts',
    );
    expect(
      existsSync(resolve(root, 'apps/local-runtime/tests/redesign/assert-native-bindings-load.ts')),
    ).toBe(true);
  });

  it('builds, smokes, and tests no frozen Rust executor in any workflow or package script', () => {
    const rustExecutorWork =
      /sandbox-wasi-executor|code-mode-interpreter|wasi-real-binary-guest|run-runtime-e2e|test:(?:wasi|code-mode)-e2e/;
    for (const [file, content] of workflows()) {
      expect(content, file).not.toMatch(rustExecutorWork);
    }
    const workspaceYaml = readFileSync(resolve(root, 'pnpm-workspace.yaml'), 'utf8');
    for (const packagePath of ['.', ...enumerateWorkspacePackages(root, workspaceYaml)]) {
      const { scripts = {} } = JSON.parse(
        readFileSync(resolve(root, packagePath, 'package.json'), 'utf8'),
      ) as { scripts?: Record<string, string> };
      for (const [name, command] of Object.entries(scripts)) {
        expect(`${name}: ${command}`, `${packagePath}/package.json`).not.toMatch(rustExecutorWork);
      }
    }
  });
});

const releaseContentsStep =
  /^STENDAR_RELEASE_TARBALL="\$RUNNER_TEMP\/release\/stendar-0\.1\.0-beta\.[^"]+-linux-x64\.tar\.gz" corepack pnpm test:release-contents$/m;

const parsedWorkflow = (name: string) =>
  readYaml(
    workflow(name),
    Schema.Struct({
      on: mapping,
      jobs: Schema.Record(
        Schema.String,
        Schema.Struct({
          needs: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
          if: Schema.optionalKey(Schema.Unknown),
          'continue-on-error': Schema.optionalKey(Schema.Unknown),
          permissions: Schema.optionalKey(mapping),
          strategy: Schema.optionalKey(mapping),
          uses: Schema.optionalKey(Schema.String),
          with: Schema.optionalKey(mapping),
          environment: Schema.optionalKey(Schema.Unknown),
          outputs: Schema.optionalKey(mapping),
          env: Schema.optionalKey(mapping),
          steps: optionalWorkflowSteps,
        }),
      ),
    }),
  );

const uploadPath = (step: WorkflowStep): string => {
  const path = step.with?.path;
  return typeof path === 'string' ? path : '';
};

function releaseSteps(): WorkflowStep[] {
  return Object.values(parsedWorkflow(releaseBuildWorkflow).jobs).flatMap(
    (entry) => entry.steps ?? [],
  );
}

describe('linux-x64 release build contracts', () => {
  it('installs the built tarball into a temporary home after the boot and runs verify-stendar in installed mode against its bin directory', () => {
    const steps = releaseSteps();
    const boot = steps.findIndex((step) =>
      /\bnode scripts\/ci\/release-boot\.ts\b/.test(step.run ?? ''),
    );
    const order = installedRunOrder(steps);

    expect(order.build).toBeGreaterThanOrEqual(0);
    expect(boot).toBeGreaterThan(order.build);
    expect(order.install).toBeGreaterThan(boot);
    expect(order.verify).toBeGreaterThan(order.install);
  });

  it('runs only when a release workflow calls it, with the release commit, number and channel as required inputs', () => {
    const parsed = parsedWorkflow(releaseBuildWorkflow);
    const { inputs } = Schema.decodeUnknownSync(Schema.Struct({ inputs: mapping }))(
      parsed.on.workflow_call,
    );

    expect(Object.keys(parsed.on)).toEqual(['workflow_call']);
    expect(inputs).toMatchObject({
      commit: { required: true, type: 'string' },
      beta: { required: true, type: 'string' },
      channel: { required: true, type: 'string' },
    });
  });

  it('passes inputs to scripts through step environment, never by expression in a script', () => {
    const scripts = [nightlyWorkflow, stableWorkflow, releaseBuildWorkflow].flatMap((name) =>
      Object.values(parsedWorkflow(name).jobs).flatMap((entry) =>
        (entry.steps ?? []).flatMap((step) => (step.run === undefined ? [] : [step.run])),
      ),
    );

    expect(scripts.length).toBeGreaterThan(0);
    for (const script of scripts) expect(script).not.toMatch(/\$\{\{/);
  });

  it('checks out the requested commit with full history, no persisted credentials, and no dependency cache', () => {
    const steps = releaseSteps();
    const checkout = steps.find((step) => step.uses?.startsWith('actions/checkout@'));
    const setupNode = steps.find((step) => step.uses?.startsWith('actions/setup-node@'));

    expect(checkout?.with).toEqual({
      ref: '${{ inputs.commit }}',
      'fetch-depth': 0,
      'persist-credentials': false,
    });
    expect(setupNode?.with).toEqual({ 'node-version-file': '.nvmrc' });
    expect(steps.some((step) => step.uses?.startsWith('actions/cache'))).toBe(false);
  });

  it('builds the tarball, checks its contents, boots it, and only then uploads the tarball, its SHA-256 file and its install script', () => {
    const steps = releaseSteps();
    const build = steps.findIndex((step) =>
      /\bnode scripts\/ci\/release-tarball\.ts\b/.test(step.run ?? ''),
    );
    const contents = steps.findIndex((step) => releaseContentsStep.test(step.run ?? ''));
    const boot = steps.findIndex((step) =>
      /\bnode scripts\/ci\/release-boot\.ts\b/.test(step.run ?? ''),
    );
    const upload = steps.findIndex(
      (step) =>
        step.uses?.startsWith('actions/upload-artifact@') && uploadPath(step).includes('.tar.gz'),
    );

    expect(build).toBeGreaterThanOrEqual(0);
    expect(contents).toBe(build + 1);
    expect(steps[contents]?.env).toEqual({ STENDAR_TEST_LANE: 'release-tarball' });
    expect(boot).toBeGreaterThan(contents);
    expect(upload).toBeGreaterThan(boot);
    expect(installedRunOrder(steps).verify).toBeLessThan(upload);
    expect(steps[upload]?.with).toMatchObject({
      path: stringMatching(
        /\.tar\.gz\n.*\.tar\.gz\.sha256\n.*-phone-page\.sha256\n.*\/install\.sh\n?$/s,
      ),
      'if-no-files-found': 'error',
    });
  });
  it('keeps only the redacted summary of the installed-release verifier as a report, also when the verifier ran and failed', () => {
    const steps = releaseSteps();
    const verify = installedRunOrder(steps).verify;
    const report = steps.findIndex((step) => uploadPath(step).endsWith('summary.json'));

    expect(report).toBe(verify + 1);
    expect(steps[report]?.uses).toMatch(/^actions\/upload-artifact@/);
    expect(steps[verify]?.id).toBe('verify');
    expect(steps[report]?.if).toBe("${{ !cancelled() && steps.verify.outcome != 'skipped' }}");
    expect(steps[report]?.with).toMatchObject({
      path: `\${{ runner.temp }}/stendar-installed-verifier-evidence/*/summary.json`,
      'if-no-files-found': 'error',
    });
  });
});

describe('nightly and stable release contracts', () => {
  const publishSteps = (name: string) => parsedWorkflow(name).jobs.publish?.steps ?? [];

  it('plans, builds its own channel through the shared release build, and only then publishes', () => {
    for (const [name, channel, jobIds] of [
      [nightlyWorkflow, 'nightly', ['plan', 'build', 'sea-addon-probe', 'publish']],
      [stableWorkflow, 'stable', ['plan', 'build', 'publish']],
    ] as const) {
      const { jobs } = parsedWorkflow(name);

      expect(Object.keys(jobs), name).toEqual(jobIds);
      expect(jobs.build?.uses, name).toBe(`./.github/workflows/${releaseBuildWorkflow}`);
      expect(jobs.build?.needs, name).toBe('plan');
      expect(jobs.build?.with, name).toEqual({
        commit: '${{ needs.plan.outputs.commit }}',
        beta: '${{ needs.plan.outputs.beta }}',
        channel,
      });
      expect(jobs.publish?.needs, name).toEqual(['plan', 'build']);
    }
  });

  it('publishes a nightly prerelease from main, on a schedule only in the public repository, and only when main moved', () => {
    const { on, jobs } = parsedWorkflow(nightlyWorkflow);
    const plan = jobs.plan?.steps?.find((step) => step.id === 'plan');
    const publish = publishSteps(nightlyWorkflow).at(-1);

    expect(Object.keys(on).sort()).toEqual(['schedule', 'workflow_dispatch']);
    expect(jobs.plan?.if).toBe(
      "github.ref == 'refs/heads/main' && (github.event_name == 'workflow_dispatch' || github.repository == 'StendarCorp/Stendar')",
    );
    expect(plan?.run).toBe('node scripts/ci/release-plan.ts nightly --commit "$GITHUB_SHA"');
    expect(jobs.build?.if).toBe("needs.plan.outputs.publish == 'true'");
    expect(jobs.publish?.environment).toBeUndefined();
    expect(publish?.run).toMatch(/--target "\$RELEASE_COMMIT"/);
    expect(publish?.run).toMatch(/--prerelease/);
    expect(publish?.run).toMatch(/--latest=false/);
  });

  it('observes admission without queue permissions and leaves merge groups to the judge', () => {
    const readOnly = {
      contents: 'read',
      actions: 'read',
      'pull-requests': 'read',
      checks: 'read',
      statuses: 'read',
    };
    const observer = parsedWorkflow(reviewCoverageWorkflow).jobs.observe;
    expect(observer?.permissions).toEqual(readOnly);
    expect(observer?.environment).toBeUndefined();
    expect(observer?.['continue-on-error']).toBe("${{ inputs.phase == 'admission' }}");
    const call = parsedWorkflow(mergeQueueWorkflow).jobs['observe-review'];
    expect(call?.permissions).toEqual(readOnly);
    expect(call?.uses).toBe(`./.github/workflows/${reviewCoverageWorkflow}`);
    expect(call?.if).toBe("github.ref == 'refs/heads/main'");
    expect(call?.needs).toBe('admit');
    expect(call?.with?.phase).toBe('admission');
    const planning = parsedWorkflow('ci.yml').jobs['review-plan']?.steps ?? [];
    const saved = planning.findIndex((step) => step.with?.name === 'stendar-review-plan');
    const models = planning.findIndex((step) => step.run?.includes('run-planned-models.ts'));
    expect(saved).toBeGreaterThan(-1);
    expect(models).toBeGreaterThan(saved);
  });

  it('passes every operator input of the review coverage observer to the recorder', () => {
    const { on } = readYaml(
      workflow(reviewCoverageWorkflow),
      Schema.Struct({
        on: Schema.Struct({ workflow_dispatch: Schema.Struct({ inputs: mapping }) }),
      }),
    );
    const env = parsedWorkflow(reviewCoverageWorkflow).jobs.observe?.steps?.find(
      (step) => step.run === 'node scripts/ci/review-coverage.ts',
    )?.env;
    const inputs = Object.keys(on.workflow_dispatch.inputs);
    expect(inputs).toContain('refresh-of');
    for (const input of inputs) {
      const name = input === 'pull-request' ? 'PR' : input.toUpperCase().replaceAll('-', '_');
      expect(env?.['REVIEW_' + name], input).toBe(`\${{ inputs.${input} }}`);
    }
  });

  it('checks the latest decision before handoff only by dispatch on main, read-only, without saving a decision or tolerating a failure', () => {
    const { on, jobs } = parsedWorkflow(reviewHandoffWorkflow);
    expect(Object.keys(on)).toEqual(['workflow_dispatch']);
    const handoff = readYaml(
      workflow(reviewHandoffWorkflow),
      Schema.Struct({
        'run-name': Schema.String,
        on: Schema.Struct({ workflow_dispatch: Schema.Struct({ inputs: mapping }) }),
      }),
    );
    expect(handoff['run-name']).toBe(
      'Review ${{ inputs.purpose }} PR ${{ inputs.pull-request }} ${{ inputs.head }} decision ${{ inputs.decision }}',
    );
    expect(handoff.on.workflow_dispatch.inputs.decision).toMatchObject({
      type: 'string',
      required: false,
    });
    expect(handoff.on.workflow_dispatch.inputs.purpose).toMatchObject({
      type: 'choice',
      default: 'diagnostic',
      options: ['diagnostic', 'handoff', 'prequeue'],
    });
    expect(jobs).toEqual({
      check: {
        if: "github.ref == 'refs/heads/main'",
        permissions: {
          contents: 'read',
          actions: 'read',
          'pull-requests': 'read',
          checks: 'read',
          statuses: 'read',
        },
        uses: `./.github/workflows/${reviewCoverageWorkflow}`,
        with: {
          phase: 'handoff',
          'pull-request': '${{ fromJSON(inputs.pull-request) }}',
          head: '${{ inputs.head }}',
          decision: '${{ inputs.decision }}',
        },
      },
    });
    const observer = parsedWorkflow(reviewCoverageWorkflow).jobs.observe;
    expect(
      observer?.steps?.find((step) => step.run === 'node scripts/ci/review-coverage.ts')?.env
        ?.REVIEW_EXPECTED_DECISION,
    ).toBe('${{ inputs.decision }}');
    expect(observer?.['continue-on-error']).not.toContain('handoff');
    expect(
      observer?.steps?.find((step) => step.uses?.startsWith('actions/upload-artifact@'))?.if,
    ).toBe("github.event_name == 'workflow_dispatch' && !inputs.phase");
  });

  it('stops the observer with a clear reason when the protected base lacks a script it runs', () => {
    const steps = parsedWorkflow(reviewCoverageWorkflow).jobs.observe?.steps;
    assert(steps);
    const loadIndex = steps.findIndex((step) => step.name === 'Load only the protected policy');
    const load = steps[loadIndex];
    assert(load?.run && load.env?.POLICY_SHA);
    const scripts = steps
      .slice(loadIndex + 1)
      .flatMap((step) => [...(step.run ?? '').matchAll(/\bnode (\S+\.ts)\b/g)])
      .flatMap(([, script]) => (script ? [script] : []));
    expect(scripts).toContain('scripts/ci/review-coverage.ts');
    const directory = mkdtempSync(join(tmpdir(), 'review-coverage-bootstrap-'));
    try {
      const env = { ...isolatedChildEnvironment(), PATH: process.env.PATH };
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
          { cwd: directory, encoding: 'utf8', env },
        ).trim();
      git('init', '-q');
      for (const script of scripts) {
        mkdirSync(join(directory, dirname(script)), { recursive: true });
        writeFileSync(join(directory, script), '');
      }
      git('add', '.');
      git('commit', '-qm', 'protected observer');
      const complete = git('rev-parse', 'HEAD');
      const summary = join(directory, 'summary');
      const observe = (policy: string) => {
        writeFileSync(summary, '');
        git('update-ref', 'refs/remotes/origin/main', 'HEAD');
        const result = spawnSync('bash', ['-e', '-c', load.run ?? ''], {
          cwd: directory,
          encoding: 'utf8',
          env: { ...env, POLICY_SHA: policy, GITHUB_STEP_SUMMARY: summary },
        });
        return { ...result, summary: readFileSync(summary, 'utf8') };
      };
      const ready = observe(complete);
      expect(ready.status, ready.stderr).toBe(0);
      for (const script of scripts) {
        git('switch', '-q', '--detach', complete);
        git('rm', '-q', script);
        git('commit', '-qm', 'base before ' + script);
        const lacking = git('rev-parse', 'HEAD');
        git('checkout', '-q', complete, '--', script);
        git('commit', '-qm', 'add ' + script);
        const result = observe(lacking);
        expect(result.status, script).not.toBe(0);
        expect(result.stdout + result.stderr).toContain(`${lacking} has no ${script}`);
        expect(result.summary).toContain('Review coverage could not be confirmed');
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('queues a pull request only by dispatch on main, after a read-only job in the same run attempt admits its reviewed head, through the merge-queue environment', () => {
    const { on, jobs } = parsedWorkflow(mergeQueueWorkflow);
    const admission = jobs.admit?.steps?.find((step) => step.id === 'admit');
    const mainOnly = "github.ref == 'refs/heads/main'";

    expect(Object.keys(on)).toEqual(['workflow_dispatch']);
    expect(Object.keys(jobs)).toEqual([
      'admit',
      'observe-review',
      'judge-review',
      'gate',
      'enqueue',
    ]);
    expect(jobs.admit?.if).toBe(mainOnly);
    expect(jobs.admit?.environment).toBeUndefined();
    expect(admission?.run).toBe('node scripts/ci/queue-admission.ts');
    expect(admission?.env).toEqual({
      GH_TOKEN: '${{ github.token }}',
      QUEUE_PULL_REQUEST: '${{ inputs.pull-request }}',
      QUEUE_HEAD: '${{ inputs.head }}',
    });
    expect(jobs.enqueue?.needs).toEqual(['admit', 'gate']);
    expect(jobs.admit?.outputs?.['run-attempt']).toBe('${{ github.run_attempt }}');
    expect(jobs.enqueue?.if).toBe(
      `!cancelled() && ${mainOnly} && needs.admit.outputs.run-attempt == github.run_attempt && needs.gate.result == 'success' && needs.gate.outputs.enqueue == 'true'`,
    );
    expect(jobs.enqueue?.environment).toBe('merge-queue');
    expect(jobs.enqueue?.steps?.at(-1)?.env?.QUEUE_PULL_REQUEST_ID).toBe(
      '${{ needs.admit.outputs.pull-request-id }}',
    );
  });

  it('normal single and dual reviews', { timeout: 120_000 }, () => {
    const single = reviewPolicyFixture();
    for (const outcome of [single.admission(), single.candidate(single.queue())])
      expect(refused(outcome)).toContain('No review decision is recorded for PR 7');
    single.decide('primary-ready', single.reviewed);
    expect(refused(single.admission())).toContain('No emergency exception applies either');
    single.decide('primary-ready');
    for (const outcome of [single.admission(), single.candidate(single.queue())]) {
      const summary = passed(outcome);
      expect(summary).toContain('Primary review reported ready');
      expect(summary).toContain('required reviewers 1');
    }

    const dual = reviewPolicyFixture({ dual: true });
    dual.decide('primary-ready');
    for (const outcome of [dual.admission(), dual.candidate(dual.queue())])
      expect(refused(outcome)).toContain('The second reviewer is still required');
    dual.decide('both-ready');
    for (const outcome of [dual.admission(), dual.candidate(dual.queue())]) {
      const summary = passed(outcome);
      expect(summary).toContain('Both reviewers reported ready');
      expect(summary).toContain('required reviewers 2');
    }
  });

  it('manual queue checks the candidate', { timeout: 120_000 }, () => {
    const readOnly = {
      contents: 'read',
      actions: 'read',
      'pull-requests': 'read',
      checks: 'read',
      statuses: 'read',
    };
    const call = parsedWorkflow(mergeQueueWorkflow).jobs['judge-review'];
    expect(call?.uses).toBe(`./.github/workflows/${reviewPolicyWorkflow}`);
    expect(call?.if).toBe("github.ref == 'refs/heads/main'");
    expect(call?.needs).toBe('admit');
    expect(call?.permissions).toEqual(readOnly);
    expect(call?.with).toEqual({
      'pull-request': '${{ fromJSON(inputs.pull-request) }}',
      head: '${{ inputs.head }}',
    });
    expect(parsedWorkflow(mergeQueueWorkflow).jobs.enqueue?.needs).toEqual(['admit', 'gate']);
    const policy = parsedWorkflow(reviewPolicyWorkflow);
    expect(Object.keys(policy.on)).toContain('merge_group');
    expect(Object.keys(policy.jobs)).toEqual(['judge']);
    const setupMinutes = 1;
    expect(planWaitMinutes + setupMinutes).toBeLessThanOrEqual(
      Number(parseWorkflowJobs(workflow(reviewPolicyWorkflow)).judge?.['timeout-minutes']) *
        budgetShare,
    );
    expect(policy.jobs.judge?.permissions).toEqual(readOnly);
    expect(policy.jobs.judge?.['continue-on-error']).toBe(
      "${{ github.event_name == 'workflow_dispatch' }}",
    );

    const fixture = reviewPolicyFixture();
    fixture.decide('primary-ready');
    passed(fixture.admission());
    const group = fixture.queue({ advance: true });
    expect(passed(fixture.candidate(group))).toContain(`queue ${group.next}..${group.candidate}`);
    fixture.api('commits/' + group.candidate, {
      sha: group.candidate,
      parents: [{ sha: group.next }],
      committer: { login: 'web-flow' },
      commit: { verification: { verified: true }, tree: { sha: 'f'.repeat(40) } },
    });
    expect(refused(fixture.candidate(group))).toContain(
      'differs from merging the reviewed head into the group base',
    );
    const mismatched = fixture.queue();
    expect(
      refused(
        fixture.candidate(mismatched, { GROUP_BASE: fixture.original, GITHUB_SHA: 'e'.repeat(40) }),
      ),
    ).toContain('not confirmed');
    const unplanned = fixture.queue();
    fixture.plan(5, fixture.base, unplanned.candidate, { reviewerCount: 2 });
    expect(refused(fixture.candidate(unplanned))).toContain(
      'Merge queue CI plan differs from the protected replay',
    );
  });

  type Fixture = ReturnType<typeof reviewPolicyFixture>;
  type Listing = { workflow_runs: Record<string, unknown>[] };
  const listed = (fixture: Fixture, path: string): unknown =>
    JSON.parse(readFileSync(join(fixture.root, path + '.response'), 'utf8'));
  const relist = (fixture: Fixture, path: string, change: Record<string, unknown>) => {
    const listing = listed(fixture, path) as Listing;
    return {
      ...listing,
      workflow_runs: listing.workflow_runs.map((run) => ({ ...run, ...change })),
    };
  };

  it(
    'hands off, checks before queueing and admits on the same trusted decision when enforcement is simulated',
    { timeout: 240_000 },
    () => {
      const ready = (outcome: Outcome) => {
        if (outcome.status !== 0 || !outcome.summary.includes('Ready to hand off'))
          throw new Error(`Expected a ready handoff:\n${outcome.summary}\n${outcome.stderr}`);
        return outcome.summary;
      };
      const notReady = (outcome: Outcome) => {
        if (outcome.status !== 1 || !outcome.summary.includes('Not ready to hand off'))
          throw new Error(`Expected a refused handoff:\n${outcome.summary}\n${outcome.stderr}`);
        return outcome.summary;
      };
      const enforced = (options: { dual?: boolean } = {}) => {
        const fixture = reviewPolicyFixture(options);
        fixture.enforce('enforced');
        return fixture;
      };
      const exception = 'Emergency exception for PR 7';

      const excepted = enforced();
      excepted.emergency();
      for (const outcome of [
        excepted.handoff(),
        excepted.handoff({ REVIEW_EXPECTED_DECISION: '40' }),
        excepted.admission(),
      ])
        expect(outcome.status === 0 ? outcome.summary : notReady(outcome)).toContain(exception);
      expect(ready(excepted.handoff())).toContain('exception run 40');
      expect(notReady(excepted.handoff({ REVIEW_EXPECTED_DECISION: '3' }))).toContain(
        'Expected decision run 3 for PR 7',
      );

      const single = enforced();
      single.decide('primary-ready');
      for (const outcome of [
        single.handoff(),
        single.handoff({ REVIEW_EXPECTED_DECISION: '3' }),
        single.admission(),
      ])
        expect(outcome.status === 0 ? outcome.summary : notReady(outcome)).toContain(
          'Primary review reported ready',
        );
      expect(ready(single.handoff())).toContain('decision run 3');

      const dual = enforced({ dual: true });
      dual.decide('primary-ready');
      expect(notReady(dual.handoff())).toContain('The second reviewer is still required');
      expect(refused(dual.admission())).toContain('The second reviewer is still required');
      dual.decide('both-ready');
      expect(ready(dual.handoff())).toContain('Both reviewers reported ready');
      expect(passed(dual.admission())).toContain('Both reviewers reported ready');

      const held = enforced();
      held.emergency();
      held.decide('hold');
      expect(notReady(held.handoff())).toContain('Review of PR 7 is on hold');
      expect(refused(held.admission())).toContain('Review of PR 7 is on hold');

      const expired = enforced();
      expired.emergency(
        {},
        new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      );
      for (const outcome of [notReady(expired.handoff()), refused(expired.admission())])
        expect(outcome).not.toContain(exception);

      const moved = enforced();
      moved.emergency();
      moved.pullRequestAt(moved.reviewed);
      for (const outcome of [notReady(moved.handoff()), refused(moved.admission())])
        expect(outcome).not.toContain(exception);
      const advanced = enforced();
      advanced.emergency();
      advanced.api('commits/main', { sha: advanced.original });
      for (const outcome of [notReady(advanced.handoff()), refused(advanced.admission())])
        expect(outcome).not.toContain(exception);

      const disabled = reviewPolicyFixture();
      disabled.emergency();
      expect(notReady(disabled.handoff())).toContain(
        'No recent review decision from main for PR 7',
      );
      disabled.decide('primary-ready');
      expect(ready(disabled.handoff())).toContain('Primary review reported ready');

      const unknown = reviewPolicyFixture();
      unknown.enforce('on');
      unknown.decide('primary-ready');
      expect(notReady(unknown.handoff())).toContain('review-enforcement.json');

      for (const [label, history] of [
        ['unreadable exception history', 'not json'],
        ['exception history without runs', { total_count: 1 }],
        [
          'ambiguous exception history',
          {
            workflow_runs: [1, 2].map(() => ({
              display_title: 'Emergency review for PR 7',
              run_number: 9,
            })),
          },
        ],
      ] as const) {
        const unread = enforced();
        unread.api(unread.emergencyHistory, history);
        const summary = notReady(unread.handoff());
        expect(summary, label).toContain('by hand before recording anything');
        expect(summary, label).not.toContain('record its actual decision');
        expect(summary, label).not.toContain('Do not record another decision');
        expect(refused(unread.admission()), label).not.toContain(exception);
      }

      const artifacts = 'actions/runs/3/artifacts?name=review-decision';
      const unconfirmed = (label: string, fixture: Fixture) => {
        const summary = notReady(fixture.handoff());
        expect(summary, label).toContain('by hand before recording anything');
        expect(summary, label).not.toContain('record its actual decision');
        expect(summary, label).not.toContain('Do not record another decision');
        expect(refused(fixture.admission()), label).not.toContain(exception);
      };
      const reviewed = () => {
        const fixture = enforced();
        fixture.decide('primary-ready');
        return fixture;
      };
      const firstRead: readonly (readonly [string, (fixture: Fixture) => void])[] = [
        [
          'a decision run that failed',
          (f) => f.api(f.pilotHistory, relist(f, f.pilotHistory, { conclusion: 'failure' })),
        ],
        [
          'a decision run that has not finished',
          (f) =>
            f.api(
              f.pilotHistory,
              relist(f, f.pilotHistory, { status: 'in_progress', conclusion: null }),
            ),
        ],
        [
          'a decision run without its artifact',
          (f) => f.api(artifacts, { total_count: 0, artifacts: [] }),
        ],
        [
          'a decision that does not match its recording run',
          (f) => f.api(f.pilotHistory, relist(f, f.pilotHistory, { head_sha: f.original })),
        ],
      ];
      const secondRead: readonly (readonly [string, (fixture: Fixture) => void])[] = [
        [
          'a decision that disappears',
          (f) => f.later(f.pilotHistory, { total_count: 0, workflow_runs: [] }),
        ],
        [
          'a decision listed again with another actor',
          (f) =>
            f.later(
              f.pilotHistory,
              relist(f, f.pilotHistory, { actor: { login: 'someone-else' } }),
            ),
        ],
        [
          'a decision run listed again as failed',
          (f) => f.later(f.pilotHistory, relist(f, f.pilotHistory, { conclusion: 'failure' })),
        ],
        [
          'a decision artifact that expires',
          (f) => {
            const listing = listed(f, artifacts) as { artifacts: Record<string, unknown>[] };
            f.later(artifacts, {
              ...listing,
              artifacts: listing.artifacts.map((artifact) => ({ ...artifact, expired: true })),
            });
          },
        ],
      ];
      for (const [label, change] of [...firstRead, ...secondRead]) {
        const fixture = reviewed();
        change(fixture);
        unconfirmed(`${label} on a review decision`, fixture);
      }
      for (const [label, change] of [
        ['an exception that disappears', { total_count: 0, workflow_runs: [] }],
        ['an exception run listed again as failed', undefined],
      ] as const) {
        const fixture = enforced();
        fixture.emergency();
        fixture.later(
          fixture.emergencyHistory,
          change ?? relist(fixture, fixture.emergencyHistory, { conclusion: 'failure' }),
        );
        unconfirmed(label, fixture);
      }

      const replaced = reviewed();
      const judgedListing = listed(replaced, replaced.pilotHistory);
      replaced.decide('hold', replaced.head, 4);
      const holdListing = listed(replaced, replaced.pilotHistory);
      replaced.api(replaced.pilotHistory, judgedListing);
      replaced.later(replaced.pilotHistory, holdListing);
      const later = notReady(replaced.handoff());
      expect(later).toContain('Review decision changed during comparison');
      expect(later).toContain('Do not record another decision');
      expect(later).not.toContain('by hand before recording anything');

      const renewed = enforced();
      renewed.emergency();
      const [first] = (listed(renewed, renewed.emergencyHistory) as Listing).workflow_runs;
      renewed.later(renewed.emergencyHistory, {
        total_count: 2,
        workflow_runs: [{ ...first, id: 41, run_number: 41 }, first],
      });
      const renewal = notReady(renewed.handoff());
      expect(renewal).toContain('Emergency exception changed during comparison');
      expect(renewal).toContain('Do not record another decision');
      expect(renewal).not.toContain('by hand before recording anything');

      const excepted40 = () => {
        const fixture = enforced();
        fixture.emergency();
        return fixture;
      };
      const exceptionArtifacts = 'actions/runs/40/artifacts?name=emergency-review-authorization';
      const planArtifacts = 'actions/runs/2/artifacts?name=stendar-review-plan';
      const unavailable: readonly (readonly [string, () => Fixture])[] = [
        [
          'an exception run without its artifact',
          () => {
            const f = excepted40();
            f.api(exceptionArtifacts, { total_count: 0, artifacts: [] });
            return f;
          },
        ],
        [
          'an exception artifact whose digest does not match',
          () => {
            const f = excepted40();
            const listing = listed(f, exceptionArtifacts) as {
              artifacts: Record<string, unknown>[];
            };
            f.api(exceptionArtifacts, {
              ...listing,
              artifacts: listing.artifacts.map((artifact) => ({
                ...artifact,
                digest: 'sha256:' + '0'.repeat(64),
              })),
            });
            return f;
          },
        ],
        [
          'an exception run that has not finished',
          () => {
            const f = excepted40();
            f.api(
              f.emergencyHistory,
              relist(f, f.emergencyHistory, { status: 'in_progress', conclusion: null }),
            );
            return f;
          },
        ],
        [
          'an exception run listed with a conclusion GitHub does not use',
          () => {
            const f = excepted40();
            f.api(f.emergencyHistory, relist(f, f.emergencyHistory, { conclusion: 'mystery' }));
            return f;
          },
        ],
        [
          'an exception run listed without its actor',
          () => {
            const f = excepted40();
            f.api(f.emergencyHistory, relist(f, f.emergencyHistory, { actor: null }));
            return f;
          },
        ],
        [
          'a review plan that has no artifact',
          () => {
            const f = reviewed();
            f.api(planArtifacts, { total_count: 0, artifacts: [] });
            return f;
          },
        ],
        [
          'an exception whose review plan has no artifact',
          () => {
            const f = excepted40();
            f.api(planArtifacts, { total_count: 0, artifacts: [] });
            return f;
          },
        ],
      ];
      for (const [label, make] of unavailable) unconfirmed(label, make());
      for (const [label, change] of [
        ['an exception run that failed', { conclusion: 'failure' }],
        ['an exception run from another branch', { head_branch: 'copy-of-main' }],
        ['an exception run that was rerun', { run_attempt: 2 }],
      ] as const) {
        const refusedException = excepted40();
        refusedException.api(
          refusedException.emergencyHistory,
          relist(refusedException, refusedException.emergencyHistory, change),
        );
        const summary = notReady(refusedException.handoff());
        expect(summary, label).toContain('record its actual decision');
        expect(summary, label).not.toContain('by hand before recording anything');
      }

      const reordered = excepted40();
      const [judgedRun] = (listed(reordered, reordered.emergencyHistory) as Listing).workflow_runs;
      reordered.later(reordered.emergencyHistory, {
        total_count: 2,
        workflow_runs: [{ ...judgedRun, id: 39, run_number: 41 }, judgedRun],
      });
      const laterSequence = notReady(reordered.handoff());
      expect(laterSequence).toContain('Emergency exception changed during comparison');
      expect(laterSequence).toContain('Do not record another decision');
      const earlier = excepted40();
      const [earlierRun] = (listed(earlier, earlier.emergencyHistory) as Listing).workflow_runs;
      earlier.later(earlier.emergencyHistory, {
        total_count: 1,
        workflow_runs: [{ ...earlierRun, id: 41, run_number: 39 }],
      });
      const earlierSequence = notReady(earlier.handoff());
      expect(earlierSequence).toContain('by hand before recording anything');
      expect(earlierSequence).not.toContain('Do not record another decision');

      const observed = excepted40();
      const sameListing = listed(observed, observed.emergencyHistory);
      observed.later(
        observed.emergencyHistory,
        sameListing,
        relist(observed, observed.emergencyHistory, { conclusion: 'failure' }),
      );
      expect(ready(observed.handoff())).toContain('exception run 40');

      const ciRun = 'actions/runs/2';
      const exceptionListed = (change: Record<string, unknown>) => () => {
        const f = excepted40();
        f.api(f.emergencyHistory, relist(f, f.emergencyHistory, change));
        return f;
      };
      const ciListed = (change: Record<string, unknown>) => () => {
        const f = reviewed();
        f.api(ciRun, { ...(listed(f, ciRun) as Record<string, unknown>), ...change });
        return f;
      };
      const incomplete: readonly (readonly [string, () => Fixture])[] = [
        ['an exception run listed without its repository', exceptionListed({ repository: null })],
        ['an exception run listed without its workflow path', exceptionListed({ path: null })],
        ['an exception run listed without its branch', exceptionListed({ head_branch: null })],
        ['an exception run listed without its attempt', exceptionListed({ run_attempt: null })],
        ['an exception run listed without its status', exceptionListed({ status: null })],
        [
          'an exception run listed with a short commit',
          exceptionListed({ head_sha: 'a'.repeat(12) }),
        ],
        [
          'an exception run listed with an unreadable time',
          exceptionListed({ created_at: 'yesterday' }),
        ],
        ['a review CI run listed without its actor', ciListed({ actor: null })],
        ['a review CI run listed without its attempt', ciListed({ run_attempt: null })],
        [
          'a review CI run that has not finished',
          ciListed({ status: 'in_progress', conclusion: null }),
        ],
      ];
      for (const [label, make] of incomplete) unconfirmed(label, make());
      for (const [label, make] of [
        [
          'an exception run from another repository',
          exceptionListed({ repository: { full_name: 'other/app' } }),
        ],
        [
          'an exception run from another workflow',
          exceptionListed({ path: '.github/workflows/other.yml' }),
        ],
        [
          'an exception run naming an unknown commit',
          exceptionListed({ head_sha: 'f'.repeat(40) }),
        ],
        ['a review CI run that was rerun', ciListed({ run_attempt: 2 })],
        ['a review CI run that failed', ciListed({ conclusion: 'failure' })],
      ] as const) {
        const summary = notReady(make().handoff());
        expect(summary, label).toContain('record its actual decision');
        expect(summary, label).not.toContain('by hand before recording anything');
      }
    },
  );

  function recordedRequests(log: string) {
    return log.split('\n').filter(Boolean);
  }

  it('counts duplicate queue requests even when they have the same arguments', () => {
    const call = 'api graphql enqueuePullRequest pullRequest=PR_7 head=abc';
    expect(recordedRequests('')).toEqual([]);
    expect(recordedRequests(call + '\n')).toHaveLength(1);
    const duplicates = recordedRequests(call + '\n' + call + '\n');
    expect(duplicates).toHaveLength(2);
    expect(duplicates).toEqual([call, call]);
  });

  it(
    'requests queue entry once, only after a successful judgment of the current comparison',
    { timeout: 240_000 },
    () => {
      const mainOnly = "github.ref == 'refs/heads/main'";
      const readOnly = {
        contents: 'read',
        actions: 'read',
        'pull-requests': 'read',
        checks: 'read',
        statuses: 'read',
      };
      const { jobs } = parsedWorkflow(mergeQueueWorkflow);
      expect(Object.keys(jobs)).toEqual([
        'admit',
        'observe-review',
        'judge-review',
        'gate',
        'enqueue',
      ]);
      const gateJob = jobs.gate;
      expect(gateJob?.needs).toEqual(['admit', 'judge-review']);
      expect(gateJob?.if).toBe(`!cancelled() && ${mainOnly} && needs.admit.result == 'success'`);
      expect(gateJob?.environment).toBeUndefined();
      expect(gateJob?.permissions).toEqual(readOnly);
      expect(gateJob?.outputs?.enqueue).toBe('${{ steps.gate.outputs.enqueue }}');
      const gateStep = gateJob?.steps?.find((step) => step.id === 'gate');
      expect(gateStep?.run).toBe('node scripts/ci/queue-gate.ts');
      expect(gateStep?.env).toEqual({
        GH_TOKEN: '${{ github.token }}',
        QUEUE_PULL_REQUEST: '${{ inputs.pull-request }}',
        QUEUE_HEAD: '${{ inputs.head }}',
        QUEUE_JUDGMENT: '${{ needs.judge-review.outputs.judgment }}',
      });
      expect(jobs.enqueue?.needs).toEqual(['admit', 'gate']);
      expect(jobs.enqueue?.if).toBe(
        `!cancelled() && ${mainOnly} && needs.admit.outputs.run-attempt == github.run_attempt && needs.gate.result == 'success' && needs.gate.outputs.enqueue == 'true'`,
      );
      expect(jobs.enqueue?.permissions).toEqual(readOnly);
      function runs(condition: unknown, context: Record<string, string>) {
        assert(typeof condition === 'string');
        return condition.split(' && ').every((term) => {
          if (term === '!cancelled()') return context['cancelled'] !== 'true';
          const sides = term.split(' == ');
          assert(sides.length === 2, term);
          const [left, right] = sides.map((side) => {
            const literal = /^'(.*)'$/.exec(side);
            if (literal) return literal[1];
            const value = context[side];
            assert(value !== undefined, side);
            return value;
          });
          return left === right;
        });
      }
      const settled = {
        cancelled: 'false',
        'github.ref': 'refs/heads/main',
        'github.run_attempt': '1',
        'needs.admit.result': 'success',
        'needs.admit.outputs.run-attempt': '1',
      };
      for (const judge of ['success', 'failure', 'cancelled', 'skipped'])
        expect(
          runs(gateJob?.if, { ...settled, 'needs.judge-review.result': judge }),
          `gate after a judge that ended ${judge}`,
        ).toBe(true);
      for (const gate of ['success', 'failure', 'cancelled', 'skipped'])
        for (const entry of ['true', 'false', ''])
          expect(
            runs(jobs.enqueue?.if, {
              ...settled,
              'needs.gate.result': gate,
              'needs.gate.outputs.enqueue': entry,
            }),
            `enqueue after a gate that ended ${gate} with entry '${entry}'`,
          ).toBe(gate === 'success' && entry === 'true');
      const policy = readYaml(
        workflow(reviewPolicyWorkflow),
        Schema.Struct({
          on: Schema.Struct({
            workflow_call: Schema.Struct({
              outputs: Schema.Record(Schema.String, Schema.Struct({ value: Schema.String })),
            }),
          }),
          jobs: Schema.Struct({ judge: Schema.Struct({ outputs: mapping }) }),
        }),
      );
      expect(policy.on.workflow_call.outputs.judgment?.value).toBe(
        '${{ jobs.judge.outputs.judgment }}',
      );
      expect(policy.jobs.judge.outputs.judgment).toBe('${{ steps.judge.outputs.judgment }}');

      const afterMint = jobs.enqueue?.steps?.slice(1) ?? [];
      assert(afterMint.length);
      function requests(
        fixture: ReturnType<typeof reviewPolicyFixture>,
        judgment: string,
        afterGate?: () => void,
        target = { number: 7, head: fixture.head },
        now?: number,
      ) {
        const number = String(target.number);
        const bin = join(fixture.root, 'enqueue-bin');
        mkdirSync(bin, { recursive: true });
        const log = join(fixture.root, 'enqueue.log');
        writeFileSync(log, '');
        writeFileSync(
          join(bin, 'gh'),
          `#!/bin/sh
if [ "$GH_TOKEN" = reader ]; then
  [ -z "$QUEUE_JUDGMENT$QUEUE_CONFIRMATION$QUEUE_HEAD$QUEUE_PULL_REQUEST$QUEUE_PULL_REQUEST_ID$UNRELATED_SENTINEL" ] || exit 1
  exec ../gh "$@"
fi
[ "$GH_TOKEN" = writer ] || exit 1
printf '%s\\n' "$*" >> ../enqueue.log
`,
          { mode: 0o700 },
        );
        const runner = { PATH: `${bin}:${process.env.PATH}`, UNRELATED_SENTINEL: 'private' };
        const dispatcher = 'dispatcher';
        fixture.api('collaborators/dispatcher/permission', { permission: 'write' });
        const outcome = fixture.gate(judgment, {
          ...runner,
          GH_TOKEN: 'reader',
          GITHUB_TRIGGERING_ACTOR: dispatcher,
          QUEUE_PULL_REQUEST: number,
          QUEUE_HEAD: target.head,
        });
        if (afterGate) {
          passed(outcome);
          expect(outcome.output).not.toContain('confirmation=advisory');
        }
        if (!/^enqueue=true$/m.test(outcome.output)) return 0;
        afterGate?.();
        const values: Record<string, string> = {
          '${{ steps.token.outputs.token }}': 'writer',
          '${{ github.token }}': 'reader',
          '${{ inputs.pull-request }}': number,
          '${{ inputs.head }}': target.head,
          '${{ needs.admit.outputs.pull-request-id }}': 'PR_' + number,
          '${{ needs.gate.outputs.confirmation }}':
            /^confirmation=(.+)$/m.exec(outcome.output)?.[1] ?? '',
        };
        for (const step of afterMint) {
          assert(typeof step.run === 'string');
          const env: Record<string, string> = {};
          for (const [key, expression] of Object.entries(step.env ?? {})) {
            assert(typeof expression === 'string');
            const value = values[expression];
            assert(value !== undefined);
            env[key] = value;
          }
          const result = spawnSync('bash', ['-e', '-c', step.run], {
            cwd: fixture.repo,
            encoding: 'utf8',
            env: {
              ...isolatedChildEnvironment(),
              ...runner,
              GITHUB_REPOSITORY: 'org/app',
              GITHUB_SHA: fixture.base,
              GITHUB_RUN_ATTEMPT: '1',
              GITHUB_TRIGGERING_ACTOR: dispatcher,
              ...(now === undefined
                ? {}
                : {
                    NODE_OPTIONS:
                      '--import=data:text/javascript,' +
                      encodeURIComponent('Date.now = () => ' + now),
                  }),
              ...env,
            },
          });
          if (env.GH_TOKEN === 'writer') expect(result.status, result.stderr).toBe(0);
          if (result.status !== 0) break;
        }
        const calls = recordedRequests(readFileSync(log, 'utf8'));
        for (const call of calls) {
          expect(call).toContain('api graphql');
          expect(call).toContain('enqueuePullRequest');
          expect(call).toContain('pullRequest=PR_' + number);
          expect(call).toContain('head=' + target.head);
        }
        return calls.length;
      }
      function checkOlderRuns(fixture: Fixture, judgment: string, history: string) {
        const original = listed(fixture, history) as Listing;
        const [newest] = original.workflow_runs;
        assert(newest);
        for (const [label, change, expected] of [
          ['missing status', { status: undefined }, 0],
          ['unfinished success', { status: 'in_progress' }, 0],
          ['unknown conclusion', { conclusion: 'unknown' }, 0],
          ['unknown status', { status: 'paused', conclusion: null }, 0],
          ['failed', { conclusion: 'failure' }, 1],
          ['cancelled', { conclusion: 'cancelled' }, 1],
          ['queued', { status: 'queued', conclusion: null }, 1],
          [
            'another PR',
            { display_title: String(newest.display_title).replace(/7$/, '8'), status: 'paused' },
            1,
          ],
        ] as const) {
          const older = { ...newest, id: 1, run_number: 1, ...change };
          expect
            .soft(
              requests(fixture, judgment, () =>
                fixture.api(history, { total_count: 2, workflow_runs: [newest, older] }),
              ),
              history + ' older run ' + label,
            )
            .toBe(expected);
          fixture.api(history, original);
        }
      }
      function checkHistoryBoundary(fixture: Fixture, judgment: string) {
        const path = fixture.pilotHistory;
        const empty = listed(fixture, path);
        const other = (id: number) => ({
          id,
          run_number: id,
          display_title: 'Review coverage for PR 8',
        });
        const laterDecision = { ...other(1), display_title: 'Review coverage for PR 7' };
        for (const [label, created_at, next, expected] of [
          ['invalid text', 'yesterday', other(1), 0],
          ['date only', '2025-12-31', other(1), 0],
          ['offset', '2025-12-31T23:00:00+01:00', other(1), 0],
          ['impossible day', '2025-02-30T00:00:00Z', other(1), 0],
          ['numeric time', 1735689600, other(1), 0],
          ['null time', null, other(1), 0],
          ['older than opening', '2025-12-31T23:59:59.999Z', laterDecision, 1],
          ['equal to opening', '2026-01-01T00:00:00Z', laterDecision, 0],
          ['after opening', '2026-01-01T00:00:00.1Z', laterDecision, 0],
          ['absent with decision', undefined, laterDecision, 0],
          ['absent without decision', undefined, other(1), 1],
        ] as const) {
          const first = Array.from({ length: 99 }, (_, i) => other(101 - i));
          expect
            .soft(
              requests(fixture, judgment, () => {
                fixture.api(path, {
                  total_count: 101,
                  workflow_runs: [...first, { ...other(2), created_at }],
                });
                fixture.api(path + '&page=2', { total_count: 101, workflow_runs: [next] });
              }),
              'review history boundary ' + label,
            )
            .toBe(expected);
          fixture.api(path, empty);
        }
      }
      const judgmentOf = (outcome: Outcome) => /^judgment=(.*)$/m.exec(outcome.output)?.[1] ?? '';

      const fixture = reviewPolicyFixture();
      fixture.enforce('enforced');
      const failed = fixture.admission();
      refused(failed);
      expect(judgmentOf(failed)).toBe('');
      expect(requests(fixture, judgmentOf(failed))).toBe(0);
      fixture.decide('primary-ready');
      const judged = fixture.admission();
      passed(judged);
      const judgment = judgmentOf(judged);
      expect(JSON.parse(judgment)).toEqual({
        pullRequest: 7,
        base: fixture.base,
        head: fixture.head,
        runAttempt: 1,
        evidence: {
          record: { id: 3, sequence: 3, actor: 'operator', base: fixture.base },
          exception: null,
          digest: matching.stringMatching(/^[a-f0-9]{64}$/),
        },
      });
      for (const [unjudged, label] of [
        ['', 'pending'],
        ['not json', 'unreadable'],
        [JSON.stringify({ pullRequest: 7, head: fixture.head }), 'incomplete'],
        [JSON.stringify({ ...JSON.parse(judgment), pullRequest: 8 }), 'another pull request'],
        [JSON.stringify({ ...JSON.parse(judgment), runAttempt: 2 }), 'another attempt'],
      ] as const)
        expect(requests(fixture, unjudged), label).toBe(0);
      expect(requests(fixture, judgment), 'authorized reads without queue or runner inputs').toBe(
        1,
      );
      checkOlderRuns(fixture, judgment, fixture.pilotHistory);

      fixture.api('commits/main', { sha: fixture.original });
      expect(requests(fixture, judgment), 'main moved').toBe(0);
      fixture.api('commits/main', { sha: fixture.base });
      fixture.pullRequestAt(fixture.reviewed);
      expect(requests(fixture, judgment), 'head moved').toBe(0);
      fixture.pullRequestAt(fixture.head);
      fixture.api('commits/main', 'not a commit');
      expect(requests(fixture, judgment), 'unreadable main').toBe(0);
      fixture.api('commits/main', { sha: fixture.base });
      expect(requests(fixture, judgment)).toBe(1);
      fixture.enforce('on');
      expect(requests(fixture, judgment), 'unknown mode').toBe(0);

      const waiting = reviewPolicyFixture();
      const other = waiting.pullRequest(8, { 'notes/other.md': 'other' });
      waiting.enforce('enforced');
      other.decide('primary-ready');
      waiting.decide('primary-ready');
      const prior = judgmentOf(waiting.admission());
      const independent = judgmentOf(
        waiting.admission({ REVIEW_PR: '8', REVIEW_HEAD: other.head }),
      );
      expect
        .soft(
          requests(waiting, prior, () => waiting.decide('hold', waiting.head, 82)),
          'hold while awaiting the environment',
        )
        .toBe(0);
      expect(requests(waiting, independent, undefined, other), 'independent PR').toBe(1);

      const access = reviewPolicyFixture();
      const unaffected = access.pullRequest(8, { 'notes/peer.md': 'peer' });
      access.enforce('enforced');
      access.pullRequestAt(access.head, { user: { login: 'author' } });
      access.api('collaborators/author/permission', { permission: 'write' });
      unaffected.decide('primary-ready');
      access.decide('primary-ready');
      const peer = judgmentOf(access.admission({ REVIEW_PR: '8', REVIEW_HEAD: unaffected.head }));
      const accepted = judgmentOf(access.admission());
      for (const account of ['author', 'dispatcher', 'operator']) {
        const path = 'collaborators/' + account + '/permission';
        expect
          .soft(
            requests(access, accepted, () => access.api(path, { permission: 'read' })),
            account + ' lost write access after gate',
          )
          .toBe(0);
        access.api(path, { permission: 'write' });
      }
      expect
        .soft(
          requests(access, accepted, () => access.pullRequestAt(access.head)),
          'changed author after gate',
        )
        .toBe(0);
      access.pullRequestAt(access.head, { user: { login: 'author' } });
      const statuses = 'commits/' + access.head + '/status?per_page=100&page=1';
      expect
        .soft(
          requests(access, accepted, () =>
            access.api(statuses, {
              total_count: 2,
              statuses: [{ id: 1, context: 'ci', state: 'success' }],
            }),
          ),
          'incomplete status history',
        )
        .toBe(0);
      access.requiredCheck('success');
      const checks = 'commits/' + access.head + '/check-runs?check_name=ci&filter=latest';
      for (const state of ['failure', 'pending']) {
        expect
          .soft(
            requests(access, accepted, () => access.requiredCheck(state)),
            state + ' required status after gate',
          )
          .toBe(0);
        access.requiredCheck('success');
        expect
          .soft(
            requests(access, accepted, () =>
              access.api(checks + '&per_page=100&page=1', {
                total_count: 1,
                check_runs: [
                  {
                    id: 7,
                    name: 'ci',
                    status: state === 'failure' ? 'completed' : 'in_progress',
                    conclusion: state === 'failure' ? 'failure' : null,
                  },
                ],
              }),
            ),
            state + ' required check run after gate',
          )
          .toBe(0);
        access.requiredCheck('success');
      }
      const rules = 'rules/branches/main?per_page=100&page=';
      const requireChecks = (appId?: number, page = 1) =>
        access.api(rules + String(page), [
          {
            type: 'required_status_checks',
            parameters: { required_status_checks: [{ context: 'ci', integration_id: appId }] },
          },
        ]);
      expect
        .soft(
          requests(access, accepted, () => requireChecks(99)),
          'changed required check app',
        )
        .toBe(0);
      requireChecks(99);
      const reportCheck = (id: number) =>
        access.api(checks + '&per_page=100&page=1', {
          total_count: 1,
          check_runs: [
            { id: 7, name: 'ci', status: 'completed', conclusion: 'success', app: { id } },
          ],
        });
      reportCheck(99);
      const bound = judgmentOf(access.admission());
      expect(requests(access, bound), 'required app reported success').toBe(1);
      expect
        .soft(
          requests(access, bound, () => reportCheck(98)),
          'reporting app changed after gate',
        )
        .toBe(0);
      access.requiredCheck('success');
      access.api(
        rules + '1',
        Array.from({ length: 100 }, () => ({ type: 'creation' })),
      );
      requireChecks(undefined, 2);
      expect(
        requests(access, accepted, () => {
          access.api(statuses, {
            total_count: 2,
            statuses: [
              { id: 2, context: 'informational', state: 'pending' },
              { id: 1, context: 'ci', state: 'success' },
            ],
          });
        }),
        'unrelated pending status',
      ).toBe(1);
      access.requiredCheck('failure');
      expect(requests(access, peer, undefined, unaffected), 'independent checks').toBe(1);

      const delayed = reviewPolicyFixture();
      delayed.enforce('enforced');
      delayed.emergency();
      const authorized = judgmentOf(delayed.admission());
      checkOlderRuns(delayed, authorized, delayed.emergencyHistory);
      checkHistoryBoundary(delayed, authorized);
      const expiry = Date.parse(String(delayed.authorization().expiresAt));
      expect(
        requests(delayed, authorized, undefined, undefined, expiry - 1),
        'valid exception',
      ).toBe(1);
      const issued = String(delayed.authorization().issuedAt);
      const history = delayed.emergencyHistory;
      const original = listed(delayed, history);
      for (const [label, created_at, expected] of [
        ['same UTC second', issued.replace('.000Z', 'Z'), 1],
        ['missing creation time', undefined, 0],
        ['different creation time', new Date(Date.parse(issued) - 1000).toISOString(), 0],
        ['non-UTC creation time', issued.replace('Z', '+00:00'), 0],
      ] as const) {
        expect
          .soft(
            requests(delayed, authorized, () =>
              delayed.api(history, relist(delayed, history, { created_at })),
            ),
            label,
          )
          .toBe(expected);
        delayed.api(history, original);
      }
      expect
        .soft(requests(delayed, authorized, undefined, undefined, expiry), 'expired after gate')
        .toBe(0);
      expect
        .soft(
          requests(delayed, authorized, () => {
            passed(delayed.record({}, undefined, 41));
            delayed.publishEmergency({}, 41);
          }),
          'replacement after gate',
        )
        .toBe(0);

      const changed = reviewPolicyFixture();
      changed.enforce('enforced');
      changed.decide('primary-ready');
      const ready = judgmentOf(changed.admission());
      expect
        .soft(
          requests(changed, ready, () => changed.api('commits/main', { sha: changed.original })),
          'main advanced after gate while the pull request still reports the reviewed base',
        )
        .toBe(0);
      changed.api('commits/main', { sha: changed.base });
      expect
        .soft(
          requests(changed, ready, () =>
            changed.pullRequestAt(changed.head, {
              base: { ref: 'main', repo: { id: 1 }, sha: changed.original },
            }),
          ),
          'main advanced after gate',
        )
        .toBe(0);
      changed.pullRequestAt(changed.head);
      expect
        .soft(
          requests(changed, ready, () => changed.ciRun(2, changed.head, { run_attempt: 2 })),
          'rerun after gate',
        )
        .toBe(0);
      changed.ciRun(2, changed.head);
      expect
        .soft(
          requests(changed, ready, () => changed.decide('hold')),
          'changed decision artifact after gate',
        )
        .toBe(0);

      const disabled = reviewPolicyFixture();
      expect(requests(disabled, '')).toBe(1);
    },
  );

  it('proposed policy cannot replace protected policy', () => {
    const { jobs } = parsedWorkflow(reviewPolicyWorkflow);
    const steps = jobs.judge?.steps;
    assert(steps);
    const loadIndex = steps.findIndex((step) => step.name === 'Load only the protected policy');
    const load = steps[loadIndex];
    assert(load?.run);
    expect(steps.slice(0, loadIndex).some((step) => /\bnode\b|\bpnpm\b/.test(step.run ?? ''))).toBe(
      false,
    );
    const scripts = steps
      .slice(loadIndex + 1)
      .flatMap((step) => [...(step.run ?? '').matchAll(/\bnode (\S+\.ts)\b/g)])
      .flatMap(([, script]) => (script ? [script] : []));
    expect(scripts).toEqual([
      'scripts/ci/install-corepack.ts',
      'scripts/ci/review-policy.ts',
      'scripts/ci/job-time-budget.ts',
    ]);
    for (const file of [reviewPolicyWorkflow, emergencyReviewWorkflow])
      expect(workflow(file), file).not.toMatch(/\bvars\.|\bsecrets\.|STENDAR_EMERGENCY_REVIEW/);

    const directory = mkdtempSync(join(tmpdir(), 'review-policy-load-'));
    try {
      const env = { ...isolatedChildEnvironment(), PATH: process.env.PATH };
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
          { cwd: directory, encoding: 'utf8', env },
        ).trim();
      const writeAll = (text: string) => {
        for (const script of scripts) {
          mkdirSync(join(directory, dirname(script)), { recursive: true });
          writeFileSync(join(directory, script), text);
        }
      };
      git('init', '-q');
      writeFileSync(join(directory, 'README.md'), 'fixture\n');
      git('add', '.');
      git('commit', '-qm', 'before the policy');
      const bare = git('rev-parse', 'HEAD');
      writeAll('protected\n');
      git('add', '.');
      git('commit', '-qm', 'protected policy');
      const main = git('rev-parse', 'HEAD');
      git('switch', '-q', '-c', 'proposal');
      writeAll('proposed\n');
      git('add', '.');
      git('commit', '-qm', 'proposed policy');
      git('switch', '-q', '--detach', main);
      git('merge', '-q', '--no-ff', '-m', 'pull request merge', 'proposal');
      const pullRequest = git('rev-parse', 'HEAD');
      const firstEntry = git('commit-tree', `${pullRequest}^{tree}`, '-p', main, '-m', 'entry');
      const stacked = git(
        'commit-tree',
        `${pullRequest}^{tree}`,
        '-p',
        firstEntry,
        '-m',
        'stacked',
      );
      const run = (sha: string, mainAt = main) => {
        const summary = join(directory, '.summary');
        const githubEnv = join(directory, '.env');
        writeFileSync(summary, '');
        writeFileSync(githubEnv, '');
        git('update-ref', 'refs/remotes/origin/main', mainAt);
        git('switch', '-q', '--detach', '--force', sha);
        const result = spawnSync('bash', ['-e', '-c', load.run ?? ''], {
          cwd: directory,
          encoding: 'utf8',
          env: { ...env, GITHUB_SHA: sha, GITHUB_STEP_SUMMARY: summary, GITHUB_ENV: githubEnv },
        });
        return {
          ...result,
          summary: readFileSync(summary, 'utf8'),
          environment: readFileSync(githubEnv, 'utf8'),
          loaded: scripts.map((script) =>
            existsSync(join(directory, script))
              ? readFileSync(join(directory, script), 'utf8')
              : '',
          ),
        };
      };
      for (const sha of [pullRequest, firstEntry, stacked]) {
        const loaded = run(sha);
        expect(loaded.status, loaded.stderr).toBe(0);
        expect(git('rev-parse', 'HEAD')).toBe(main);
        expect(loaded.loaded).toEqual(scripts.map(() => 'protected\n'));
        expect(loaded.environment).toBe(`REVIEW_POLICY_SHA=${main}\n`);
      }
      const lacking = run(pullRequest, bare);
      expect(lacking.status).not.toBe(0);
      expect(lacking.stdout).toContain(`The protected policy ${bare} has no ${scripts[0]}`);
      expect(lacking.summary).toContain('Review coverage is not confirmed');
      expect(lacking.environment).toBe('');
      git('switch', '-q', '--orphan', 'unrelated');
      writeAll('proposed\n');
      git('add', '.');
      git('commit', '-qm', 'unrelated history');
      const unrelated = run(git('rev-parse', 'HEAD'));
      expect(unrelated.status).not.toBe(0);
      expect(unrelated.summary).toContain('needs one common ancestor');
      expect(unrelated.environment).toBe('');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('publishes a stable release only on a v tag push, through the stable-release environment', () => {
    const { on, jobs } = parsedWorkflow(stableWorkflow);
    const plan = jobs.plan?.steps?.find((step) => step.id === 'plan');
    const publish = publishSteps(stableWorkflow).at(-1);

    expect(on).toEqual({ push: { tags: ['v*'] } });
    expect(plan?.run).toBe('node scripts/ci/release-plan.ts stable --ref "$GITHUB_REF"');
    expect(jobs.publish?.environment).toBe('stable-release');
    expect(publish?.run).toMatch(/--verify-tag/);
    expect(publish?.run).not.toMatch(/--prerelease/);
  });

  it('checks the SHA-256, attests the tarball and its install script, and publishes them with their source commit, in that order', () => {
    for (const name of [nightlyWorkflow, stableWorkflow]) {
      const steps = publishSteps(name);
      const check = steps.findIndex((step) =>
        (step.run ?? '').includes('sha256sum --check --strict'),
      );
      const attest = steps.findIndex((step) =>
        step.uses?.startsWith('actions/attest-build-provenance@'),
      );
      const publish = steps.findIndex((step) => /\bgh release create\b/.test(step.run ?? ''));

      expect(check, name).toBeGreaterThan(0);
      expect(attest, name).toBe(check + 1);
      expect(publish, name).toBe(attest + 1);
      expect(steps[attest]?.with?.['subject-path'], name).toMatch(
        /linux-x64\.tar\.gz\n.*\/release\/install\.sh\n?$/s,
      );
      expect(steps[publish]?.run, name).toContain(
        'Source: https://github.com/${GITHUB_REPOSITORY}/tree/${RELEASE_COMMIT}.',
      );
      expect(steps[publish]?.run, name).toContain(
        `gh attestation verify \${tarball} --repo \${GITHUB_REPOSITORY} --signer-workflow \${GITHUB_REPOSITORY}/.github/workflows/${name}`,
      );
    }
  });

  it('lists in the release notes the pull requests merged since the previous release of its channel, as the plan names it', () => {
    for (const name of [nightlyWorkflow, stableWorkflow]) {
      const { jobs } = parsedWorkflow(name);
      const run = publishSteps(name).find((step) =>
        /\bgh release create\b/.test(step.run ?? ''),
      )?.run;

      expect(jobs.plan?.outputs?.previous, name).toBe('${{ steps.plan.outputs.previous }}');
      expect(jobs.publish?.env?.RELEASE_PREVIOUS, name).toBe('${{ needs.plan.outputs.previous }}');
      expect(run, name).toMatch(/\s--generate-notes\s/);
      expect(run, name).toMatch(/\s--notes-start-tag "\$RELEASE_PREVIOUS"\s*$/);
    }
  });

  it('publishes beside the tarball the SHA-256 of the phone page that the release expects a relay to serve', () => {
    for (const name of [nightlyWorkflow, stableWorkflow]) {
      const run = publishSteps(name).find((step) =>
        /\bgh release create\b/.test(step.run ?? ''),
      )?.run;

      expect(run, name).toMatch(
        /gh release create "\$RELEASE_TAG" "\$tarball" "\$\{tarball\}\.sha256" "\$phone_page" install\.sh \\/,
      );
      expect(run, name).toContain(
        'phone_page="stendar-0.1.0-beta.${RELEASE_BETA}-phone-page.sha256"',
      );
      expect(run, name).toContain('stendar --version');
    }
  });
});

describe('release install command contracts', () => {
  it('gives in the release notes the curl and wget commands that install the release through its own attested install script', () => {
    for (const name of [nightlyWorkflow, stableWorkflow]) {
      const run = parsedWorkflow(name).jobs.publish?.steps?.find((step) =>
        /\bgh release create\b/.test(step.run ?? ''),
      )?.run;

      expect(run, name).toContain(
        "curl --proto '=https' --tlsv1.2 -fsSL https://github.com/${GITHUB_REPOSITORY}/releases/download/${RELEASE_TAG}/install.sh | sh",
      );
      expect(run, name).toContain(
        'wget -qO- https://github.com/${GITHUB_REPOSITORY}/releases/download/${RELEASE_TAG}/install.sh | sh',
      );
      expect(run, name).toContain(
        `gh attestation verify install.sh --repo \${GITHUB_REPOSITORY} --signer-workflow \${GITHUB_REPOSITORY}/.github/workflows/${name}`,
      );
    }
  });
});

describe('nightly release tarball contents contracts', () => {
  it('checks the tarball contents in the release-tarball lane right after the nightly build and before the install', () => {
    const steps = jobSteps('release-installed');
    const order = installedRunOrder(steps);
    const contents = steps.findIndex((step) => releaseContentsStep.test(step.run ?? ''));

    expect(order.build).toBeGreaterThanOrEqual(0);
    expect(contents).toBe(order.build + 1);
    expect(steps[contents]?.env).toEqual({ STENDAR_TEST_LANE: 'release-tarball' });
    expect(order.install).toBeGreaterThan(contents);
  });
});

describe('Corepack install contracts', () => {
  it('installs the pinned Corepack after Node and before any step that runs corepack, in every job of every workflow', () => {
    const unprepared = [...workflows().keys()].flatMap((name) =>
      Object.entries(parsedWorkflow(name).jobs).flatMap(([job, entry]) => {
        const steps = entry.steps ?? [];
        const node = steps.findIndex((step) => step.uses?.startsWith('actions/setup-node@'));
        const install = steps.findIndex(
          (step) => step.run?.trim() === 'node scripts/ci/install-corepack.ts',
        );
        const firstUse = steps.findIndex((step) =>
          /(?:^|[\s;&|(])corepack\s/u.test(step.run ?? ''),
        );
        const prepared = node !== -1 && node < install && install < firstUse;
        return firstUse === -1 || prepared ? [] : [`${name} ${job}`];
      }),
    );

    expect(unprepared).toEqual([]);
  });
});
