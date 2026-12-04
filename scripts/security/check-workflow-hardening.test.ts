import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { dump } from 'js-yaml';
import { describe, expect, it } from 'vitest';

import {
  findWorkflowHardeningViolations,
  findWorkflowViolations,
  outsideTextTriggers,
  readWorkflows,
} from './check-workflow-hardening.ts';

const CHECKER_CLI_PATH = fileURLToPath(new URL('./check-workflow-hardening.ts', import.meta.url));
const WORKFLOW_DIRECTORY = fileURLToPath(new URL('../../.github/workflows', import.meta.url));
const CACHE_SHA = '55cc8345863c7cc4c66a329aec7e433d2d1c52a9';
const mainOnly = "github.ref == 'refs/heads/main'";

type Step = Record<string, unknown>;
type Job = Record<string, unknown>;

const checkout: Step = {
  name: 'Checkout',
  uses: `actions/checkout@${'a'.repeat(40)}`,
  with: { 'persist-credentials': false },
};
const restore: Step = {
  name: 'Restore',
  uses: `actions/cache/restore@${CACHE_SHA}`,
  with: { path: 'store', key: 'store-key' },
};
const save: Step = {
  name: 'Save',
  if: mainOnly,
  uses: `actions/cache/save@${CACHE_SHA}`,
  with: { path: 'store', key: 'store-key' },
};
const scan: Step = {
  name: 'Scan',
  run: 'gitleaks git --config .gitleaks.toml --redact --ignore-gitleaks-allow --no-banner',
};

interface Fixture {
  on?: unknown;
  permissions?: unknown;
  job?: Job;
  steps?: Step[];
}

function fixture(overrides: Fixture = {}): string {
  const {
    on = { pull_request: null, push: { branches: ['main'] } },
    job = {},
    steps = [checkout, restore, save, scan],
  } = overrides;
  const permissions =
    'permissions' in overrides ? overrides.permissions : { contents: 'read', 'id-token': 'none' };
  const workflow = {
    name: 'Fixture',
    on,
    permissions,
    jobs: {
      test: { 'runs-on': 'ubuntu-latest', permissions: { contents: 'read' }, steps, ...job },
    },
  };
  return dump(workflow, { skipInvalid: true });
}

const violations = (content: string) => findWorkflowViolations('fixture.yml', content);
const noSecretsFix =
  'remove the reference, because only the stable release publish job reads its protected environment secrets';

describe('workflow hardening check', () => {
  it('passes every committed workflow', () => {
    expect(findWorkflowHardeningViolations(readWorkflows(WORKFLOW_DIRECTORY))).toEqual([]);
  });

  it('passes a fixture that restores on every ref, saves only on main, and redacts the secret scan', () => {
    expect(violations(fixture())).toEqual([]);
  });

  it('allows a read-only workflow to check merge groups targeting main', () => {
    const on = { merge_group: { types: ['checks_requested'], branches: ['main'] } };

    expect(violations(fixture({ on }))).toEqual([]);
  });

  it.each([
    ['pull_request_target', { pull_request_target: null }],
    ['workflow_run', { workflow_run: { workflows: ['CI'] } }],
    ['pull_request_target', 'pull_request_target'],
    ['workflow_run', ['push', 'workflow_run']],
  ])('rejects a workflow triggered by %s in the form %j', (trigger, on) => {
    expect(violations(fixture({ on }))).toEqual([
      `fixture.yml runs on ${trigger}, which gives code from outside pull requests a privileged token; use pull_request`,
    ]);
  });

  const outsideTextForms: Record<string, unknown> = {
    issues: { issues: { types: ['opened'] } },
    issue_comment: 'issue_comment',
    discussion: ['push', 'discussion'],
    discussion_comment: { discussion_comment: null },
    pull_request_review: { pull_request_review: { types: ['submitted'] } },
    pull_request_review_comment: ['pull_request_review_comment'],
  };

  it('refuses exactly the six events that outside text can start, each with a fixture form', () => {
    const outsideTextEvents = [
      'discussion',
      'discussion_comment',
      'issue_comment',
      'issues',
      'pull_request_review',
      'pull_request_review_comment',
    ];
    expect([...outsideTextTriggers].sort()).toEqual(outsideTextEvents);
    expect(Object.keys(outsideTextForms).sort()).toEqual(outsideTextEvents);
  });

  it.each(Object.entries(outsideTextForms))(
    'rejects a workflow that outside text can start through %s in the form %j',
    (trigger, on) => {
      expect(violations(fixture({ on }))).toEqual([
        `fixture.yml runs on ${trigger}, which lets anyone who can write an issue, comment or review start a job that reads their text; start the workflow from a push, pull request, schedule or dispatch instead`,
      ]);
    },
  );

  it('rejects a workflow without top-level permissions', () => {
    expect(violations(fixture({ permissions: undefined }))).toEqual([
      'fixture.yml workflow declares no permissions; set read or none scopes, or {} when it needs none',
    ]);
  });

  it('rejects a workflow or job that grants write access or a blanket permission string', () => {
    expect(
      violations(
        fixture({
          permissions: { contents: 'write', 'id-token': 'none' },
          job: { permissions: 'read-all' },
        }),
      ),
    ).toEqual([
      'fixture.yml workflow grants contents: "write"; grant only read or none',
      'fixture.yml jobs.test sets permissions to "read-all"; use a mapping of read or none scopes, or {}',
    ]);
  });

  it('rejects a job that grants write access under read-only workflow permissions', () => {
    expect(
      violations(fixture({ job: { permissions: { contents: 'read', 'id-token': 'write' } } })),
    ).toEqual(['fixture.yml jobs.test grants id-token: "write"; grant only read or none']);
  });

  it.each([
    ['the default', { name: 'Checkout', uses: `actions/checkout@${'a'.repeat(40)}` }],
    ['an explicit true', { ...checkout, with: { 'persist-credentials': true } }],
    [
      'a mixed-case action name',
      { ...checkout, uses: `Actions/Checkout@${'a'.repeat(40)}`, with: {} },
    ],
  ])('rejects a checkout that keeps the job token on disk through %s', (_form, step) => {
    expect(violations(fixture({ steps: [step] }))).toEqual([
      'fixture.yml jobs.test.steps[0] (Checkout) leaves the job token in .git/config for later steps to read; set with.persist-credentials: false',
    ]);
  });

  it('rejects a job that inherits the workflow permissions instead of declaring its own', () => {
    expect(violations(fixture({ job: { permissions: undefined } }))).toEqual([
      'fixture.yml jobs.test declares no permissions; set read or none scopes, or {} when it needs none',
    ]);
  });

  it.each([
    ['a step environment value', { ...checkout, env: { TOKEN: '${{ secrets.DEPLOY_KEY }}' } }],
    ['bracket access in a script', { name: 'Run', run: "echo ${{ secrets['DEPLOY_KEY'] }}" }],
    ['the whole context', { name: 'Run', run: 'echo ${{ toJSON(secrets) }}' }],
    ['a bare step condition', { name: 'Run', if: "secrets.DEPLOY_KEY != ''", run: 'true' }],
  ])('rejects a workflow that reads the secrets context through %s', (_form, step) => {
    expect(violations(fixture({ steps: [step] }))).toEqual([
      `fixture.yml jobs.test reads the secrets context; ${noSecretsFix}`,
    ]);
  });

  it('reads the secrets context past a quoted closing brace inside an expression', () => {
    expect(
      violations(
        fixture({ steps: [{ name: 'Run', run: "echo ${{ '}}' || secrets.DEPLOY_KEY }}" }] }),
      ),
    ).toEqual([`fixture.yml jobs.test reads the secrets context; ${noSecretsFix}`]);
  });

  it('rejects the secrets context outside any job', () => {
    expect(violations(fixture().concat('env:\n  TOKEN: ${{ secrets.DEPLOY_KEY }}\n'))).toEqual([
      `fixture.yml reads the secrets context; ${noSecretsFix}`,
    ]);
  });

  it('rejects a job that passes secrets to a called workflow', () => {
    expect(
      violations(
        fixture({
          job: { 'runs-on': undefined, steps: undefined, uses: './x.yml', secrets: 'inherit' },
        }),
      ),
    ).toEqual([`fixture.yml jobs.test passes secrets to a called workflow; ${noSecretsFix}`]);
  });

  it('rejects the combined cache action, which saves on every ref', () => {
    expect(
      violations(fixture({ steps: [{ ...restore, uses: `actions/cache@${CACHE_SHA}` }] })),
    ).toEqual([
      `fixture.yml jobs.test.steps[0] (Restore) uses actions/cache, which saves a cache on every ref; restore with actions/cache/restore and save with actions/cache/save under if: ${mainOnly}`,
    ]);
  });

  it('rejects a setup action cache input, which saves on every ref', () => {
    expect(
      violations(
        fixture({
          steps: [
            {
              name: 'Setup Node.js',
              uses: `actions/setup-node@${'b'.repeat(40)}`,
              with: { cache: 'pnpm' },
            },
          ],
        }),
      ),
    ).toEqual([
      `fixture.yml jobs.test.steps[0] (Setup Node.js) sets with.cache, which saves a cache on every ref; restore with actions/cache/restore and save with actions/cache/save under if: ${mainOnly}`,
    ]);
  });

  it.each([
    ['no condition', undefined],
    [
      'a condition that also allows other refs',
      `${mainOnly} || github.event_name == 'pull_request'`,
    ],
    ['a condition on another ref', "github.ref == 'refs/heads/dev'"],
  ])('rejects a cache save step with %s', (_form, condition) => {
    expect(violations(fixture({ steps: [{ ...save, if: condition }] }))).toEqual([
      `fixture.yml jobs.test.steps[0] (Save) saves a cache off main; add if: ${mainOnly}`,
    ]);
  });

  it('accepts a cache save step limited to main by its job or by a narrower step condition', () => {
    expect(
      violations(fixture({ job: { if: mainOnly }, steps: [{ ...save, if: undefined }] })),
    ).toEqual([]);
    expect(
      violations(
        fixture({
          steps: [
            { ...save, if: `\${{ success() && ${mainOnly} && steps.r.outputs.hit != 'true' }}` },
          ],
        }),
      ),
    ).toEqual([]);
  });

  it.each([
    ['no redaction', 'gitleaks git --config .gitleaks.toml --ignore-gitleaks-allow --no-banner'],
    ['partial redaction', 'gitleaks git --redact=50 --ignore-gitleaks-allow'],
    [
      'no redaction after a line continuation',
      './gitleaks git \\\n  --config .gitleaks.toml \\\n  --ignore-gitleaks-allow \\\n  --no-banner',
    ],
  ])('rejects a secret scan with %s', (_form, run) => {
    expect(violations(fixture({ steps: [{ name: 'Scan', run }] }))).toEqual([
      'fixture.yml jobs.test.steps[0] (Scan) runs gitleaks without full redaction; add --redact so the log never shows a matched value',
    ]);
  });

  it.each([
    ['git', 'gitleaks git --config .gitleaks.toml --redact --no-banner'],
    ['detect', 'gitleaks detect --source . --redact --ignore-gitleaks-allowed'],
    ['disabled', 'gitleaks git --redact --ignore-gitleaks-allow=false'],
  ])('rejects a scan that honours inline allow markers (%s)', (_mode, run) => {
    expect(violations(fixture({ steps: [{ name: 'Scan', run }] }))).toEqual([
      'fixture.yml jobs.test.steps[0] (Scan) runs gitleaks without --ignore-gitleaks-allow; add it so an inline allow marker cannot hide a finding',
    ]);
  });

  it.each([
    ['dir', 'gitleaks dir tree --redact --ignore-gitleaks-allow'],
    ['directory', 'gitleaks directory tree --redact --ignore-gitleaks-allow'],
    ['file', './gitleaks  file tree --redact --ignore-gitleaks-allow'],
    [
      'detect without git',
      'gitleaks detect --source tree --no-git --redact --ignore-gitleaks-allow',
    ],
  ])('rejects a gitleaks directory scan run as %s', (_form, run) => {
    expect(violations(fixture({ steps: [{ name: 'Scan', run }] }))).toEqual([
      'fixture.yml jobs.test.steps[0] (Scan) runs a gitleaks directory scan, which passes when gitleaks cannot read a file; scan files through node scripts/security/check-gitleaks-coverage.ts, which plants a token in each file and fails when one is not read',
    ]);
  });

  describe('release publish jobs', () => {
    const download: Step = {
      name: 'Download',
      uses: `actions/download-artifact@${'c'.repeat(40)}`,
      with: { name: 'tarball', path: 'release' },
    };
    const attest: Step = {
      name: 'Attest',
      uses: `actions/attest-build-provenance@${'d'.repeat(40)}`,
      with: { 'subject-path': 'release/stendar.tar.gz' },
    };
    const publishStep: Step = {
      name: 'Publish',
      env: { GH_TOKEN: '${{ github.token }}' },
      run: 'sha256sum --check stendar.tar.gz.sha256\ngh release create "$TAG" stendar.tar.gz',
    };
    const writeScopes = { contents: 'write', 'id-token': 'write', attestations: 'write' };
    const signingStep: Step = {
      name: 'Sign',
      env: { RELEASE_SIGNING_KEY: '${{ secrets.SIGNING_KEY }}' },
      run: 'sha256sum --check stendar.tar.gz.sha256',
    };

    interface ReleaseFixture {
      on?: unknown;
      publish?: Job;
      build?: Job;
    }

    function release(overrides: ReleaseFixture = {}): string {
      const { on = { schedule: [{ cron: '0 5 * * *' }], workflow_dispatch: null } } = overrides;
      return dump(
        {
          name: 'Release fixture',
          on,
          permissions: { contents: 'read', 'id-token': 'none' },
          jobs: {
            build: {
              'runs-on': 'ubuntu-latest',
              permissions: { contents: 'read' },
              steps: [checkout, { name: 'Build', run: 'corepack pnpm install --frozen-lockfile' }],
              ...overrides.build,
            },
            publish: {
              needs: 'build',
              'runs-on': 'ubuntu-latest',
              permissions: writeScopes,
              steps: [download, attest, publishStep],
              ...overrides.publish,
            },
          },
        },
        { skipInvalid: true },
      );
    }

    const stable = (overrides: ReleaseFixture = {}) =>
      release({
        on: { push: { tags: ['v*'] }, workflow_dispatch: null },
        ...overrides,
        publish: { environment: 'stable-release', ...overrides.publish },
      });

    it('lets the nightly publish job write a release and an attestation without checking out code', () => {
      expect(findWorkflowViolations('.github/workflows/nightly.yml', release())).toEqual([]);
    });

    it('lets only the stable publish job, in the stable-release environment, read a signing secret', () => {
      const signed = stable({ publish: { steps: [download, signingStep, attest, publishStep] } });
      expect(findWorkflowViolations('.github/workflows/release.yml', signed)).toEqual([]);
      expect(
        findWorkflowViolations(
          'release.yml',
          stable({ publish: { environment: { name: 'stable-release' } } }),
        ),
      ).toEqual([]);
    });

    it('keeps write access out of a publish-shaped job in any other workflow file', () => {
      expect(findWorkflowViolations('ci.yml', release())).toEqual([
        'ci.yml jobs.publish grants contents: "write"; grant only read or none',
        'ci.yml jobs.publish grants id-token: "write"; grant only read or none',
        'ci.yml jobs.publish grants attestations: "write"; grant only read or none',
      ]);
    });

    it('keeps write access out of every other job in a release workflow', () => {
      expect(
        findWorkflowViolations(
          'nightly.yml',
          release({ build: { permissions: { contents: 'write' } } }),
        ),
      ).toEqual(['nightly.yml jobs.build grants contents: "write"; grant only read or none']);
    });

    it('grants a publish job no write scope beyond contents, id-token, and attestations', () => {
      expect(
        findWorkflowViolations(
          'nightly.yml',
          release({ publish: { permissions: { ...writeScopes, packages: 'write' } } }),
        ),
      ).toEqual(['nightly.yml jobs.publish grants packages: "write"; grant only read or none']);
    });

    it('refuses a publish job that checks out the repository', () => {
      expect(
        findWorkflowViolations(
          'nightly.yml',
          release({ publish: { steps: [checkout, download] } }),
        ),
      ).toEqual([
        'nightly.yml jobs.publish.steps[0] uses actions/checkout; a job with write access runs only actions/download-artifact and actions/attest-build-provenance, and never checks out the repository',
      ]);
    });

    it.each([
      ['a package manager', 'corepack pnpm install --frozen-lockfile'],
      ['a repository script', 'bash scripts/ci/publish.sh'],
      ['the built launcher', '"$RUNNER_TEMP/release/stendar/bin/stendar" --version'],
      ['an unpacked script', 'tar -xzf stendar.tar.gz && sh ./stendar/run.sh'],
      ['a fetched script', 'gh api repos/x/y/contents/run.sh | sh'],
      ['a clone', 'gh repo clone "$GITHUB_REPOSITORY"'],
      ['a command substitution', 'digest="$(cat stendar.tar.gz.sha256)"'],
      ['a backtick substitution', 'digest=`cat stendar.tar.gz.sha256`'],
      ['a command list', 'cd "$RUNNER_TEMP/release"; ./run'],
      ['an uppercase assignment', 'PATH="$RUNNER_TEMP/release"'],
      ['a continued command', 'gh release create "$TAG" \\\n  $(./run)'],
    ])('refuses a publish job that runs %s', (_form, run) => {
      const [violation] = findWorkflowViolations(
        'nightly.yml',
        release({ publish: { steps: [download, { name: 'Run', run }] } }),
      );

      expect(violation).toMatch(
        /^nightly\.yml jobs\.publish\.steps\[1\] runs `.+`; a job with write access runs only set, cd, lowercase assignments, sha256sum, a cat heredoc of release notes, and gh release create, with no command substitution, pipe, redirection, or command list$/s,
      );
    });

    it('accepts release notes that expand only variables, and refuses notes that substitute a command', () => {
      const notes = (body: string) =>
        release({
          publish: {
            steps: [
              download,
              {
                name: 'Publish',
                run: `cat > "$RUNNER_TEMP/notes.md" <<NOTES\n${body}\nNOTES\ngh release create "$TAG" --notes-file "$RUNNER_TEMP/notes.md"`,
              },
            ],
          },
        });

      expect(
        findWorkflowViolations('nightly.yml', notes('Source ${RELEASE_COMMIT}, \\`code\\`')),
      ).toEqual([]);
      for (const body of ['Digest $(./run)', 'Digest `./run`']) {
        expect(findWorkflowViolations('nightly.yml', notes(body)), body).toEqual([
          'nightly.yml jobs.publish.steps[1] writes release notes that substitute a command; escape each backtick and use only $NAME expansions',
        ]);
      }
    });

    it('refuses a publish job whose environment or shell could load code', () => {
      expect(
        findWorkflowViolations(
          'nightly.yml',
          release({
            publish: {
              env: { BASH_ENV: 'release/run.sh' },
              steps: [download, { name: 'Run', shell: 'python {0}', run: 'gh release create x' }],
            },
          }),
        ),
      ).toEqual([
        'nightly.yml jobs.publish.steps[1] runs in shell python {0}; use bash',
        'nightly.yml jobs.publish sets BASH_ENV; a job with write access sets only GH_TOKEN and RELEASE_ variables, so no variable can load code into its shell',
      ]);
      expect(
        findWorkflowViolations(
          'nightly.yml',
          release({ publish: { defaults: { run: { shell: 'sh' } } } }),
        ),
      ).toEqual(['nightly.yml jobs.publish sets defaults.run.shell to sh; use bash']);
      expect(
        findWorkflowViolations(
          'nightly.yml',
          release({ publish: { defaults: { run: { shell: ['bash', 'sh'] } } } }),
        ),
      ).toEqual(['nightly.yml jobs.publish sets defaults.run.shell to bash,sh; use bash']);
      expect(
        findWorkflowViolations(
          'nightly.yml',
          release({ publish: { defaults: { run: { shell: { program: 'bash' } } } } }),
        ),
      ).toEqual(['nightly.yml jobs.publish sets defaults.run.shell to [object Object]; use bash']);
    });

    it('refuses a publish job that calls another workflow with its write access', () => {
      expect(
        findWorkflowViolations(
          'nightly.yml',
          release({ publish: { 'runs-on': undefined, steps: undefined, uses: './build.yml' } }),
        ),
      ).toEqual([
        'nightly.yml jobs.publish calls another workflow; a job with write access runs its own steps',
      ]);
    });

    it('refuses a signing secret in the nightly publish job, in the stable build job, or outside the stable-release environment', () => {
      expect(
        findWorkflowViolations(
          'nightly.yml',
          release({ publish: { steps: [download, signingStep, attest, publishStep] } }),
        ),
      ).toEqual([`nightly.yml jobs.publish reads the secrets context; ${noSecretsFix}`]);
      expect(
        findWorkflowViolations(
          'release.yml',
          stable({ build: { steps: [checkout, signingStep] } }),
        ),
      ).toEqual([`release.yml jobs.build reads the secrets context; ${noSecretsFix}`]);
      expect(
        findWorkflowViolations(
          'release.yml',
          stable({ publish: { environment: 'production', steps: [download, signingStep] } }),
        ),
      ).toEqual(['release.yml jobs.publish must run in the stable-release environment']);
    });

    it('refuses write access in a release workflow that runs on pull requests or branch pushes', () => {
      expect(
        findWorkflowViolations(
          'release.yml',
          stable({ on: { pull_request: null, push: { branches: ['main'], tags: ['v*'] } } }),
        ),
      ).toEqual([
        'release.yml runs on pull_request, so its publish job may not write; trigger a release only on a schedule, by dispatch, or by a tag push',
        'release.yml runs on a branch push, so its publish job may not write; trigger a release only on a schedule, by dispatch, or by a tag push',
      ]);
    });
  });

  it('fails from the command line on a workflow that breaks a rule and names the rule', () => {
    const directory = mkdtempSync(join(tmpdir(), 'workflow-hardening-'));
    try {
      writeFileSync(join(directory, 'passing.yml'), fixture());
      writeFileSync(join(directory, 'failing.yaml'), fixture({ on: 'pull_request_target' }));
      const result = spawnSync(process.execPath, [CHECKER_CLI_PATH, directory], {
        cwd: directory,
        encoding: 'utf8',
      });

      expect(result.status).toBe(1);
      expect(result.stderr).toBe(
        'failing.yaml runs on pull_request_target, which gives code from outside pull requests a privileged token; use pull_request\n',
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
