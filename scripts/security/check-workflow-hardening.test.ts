import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { dump, load } from 'js-yaml';
import { describe, expect, it } from 'vitest';

import {
  actionPin,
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
  'remove the reference, because only the stable release publish job and the merge queue token step read their protected environment secrets';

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

    it('refuses a variable at the workflow level that could load code into the publish job', () => {
      expect(
        findWorkflowViolations(
          'release.yml',
          stable().replace('jobs:', 'env:\n  NODE_OPTIONS: --import=./run.mjs\njobs:'),
        ),
      ).toEqual([
        'release.yml sets NODE_OPTIONS; a job with write access sets only GH_TOKEN and RELEASE_ variables, so no variable can load code into its shell',
      ]);
    });

    it('refuses variables that the workflow or the publish job sets from an expression, which the check cannot read', () => {
      const unread = (where: string) =>
        `${where} sets env from an expression; a job with write access names each variable, so the check can refuse one that loads code into its shell`;
      expect(
        findWorkflowViolations(
          'release.yml',
          stable().replace('jobs:', 'env: ${{ fromJSON(inputs.env) }}\njobs:'),
        ),
      ).toEqual([unread('release.yml')]);
      expect(
        findWorkflowViolations(
          'release.yml',
          stable({ publish: { env: '${{ fromJSON(inputs.env) }}' } }),
        ),
      ).toEqual([unread('release.yml jobs.publish')]);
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

  describe('action manifest pin', () => {
    const sha = 'f418cff399f7aef4c2f0ad47e25ca7a6abbdd6fc';

    it('names an action at its full manifest SHA', () => {
      expect(
        actionPin(
          { 'actions/create-github-app-token': { version: 'v3.4.0', sha } },
          'actions/create-github-app-token',
        ),
      ).toBe(`actions/create-github-app-token@${sha}`);
    });

    it.each([
      [
        'a manifest that is not a mapping',
        ['actions/checkout'],
        'has no entry for actions/checkout',
      ],
      ['a missing entry', {}, 'has no entry for actions/checkout'],
      [
        'an entry that is not a mapping',
        { 'actions/checkout': sha },
        'has no entry for actions/checkout',
      ],
      [
        'a missing SHA',
        { 'actions/checkout': { version: 'v7.0.1' } },
        'pins actions/checkout to undefined',
      ],
      ['an empty SHA', { 'actions/checkout': { sha: '' } }, 'pins actions/checkout to ""'],
      [
        'a short SHA',
        { 'actions/checkout': { sha: sha.slice(0, 12) } },
        `pins actions/checkout to "${sha.slice(0, 12)}"`,
      ],
      [
        'an uppercase SHA',
        { 'actions/checkout': { sha: sha.toUpperCase() } },
        `pins actions/checkout to "${sha.toUpperCase()}"`,
      ],
      ['a tag', { 'actions/checkout': { sha: 'v7.0.1' } }, 'pins actions/checkout to "v7.0.1"'],
    ])('refuses %s instead of pinning to it', (_case, manifest, message) => {
      expect(() => actionPin(manifest, 'actions/checkout')).toThrow(message);
    });
  });

  describe('merge queue job', () => {
    const manifest: unknown = JSON.parse(
      readFileSync(new URL('./workflow-actions.json', import.meta.url), 'utf8'),
    );
    const pinned = (name: string) => actionPin(manifest, name);
    const tokenStep: Step = {
      name: 'Token',
      id: 'token',
      uses: pinned('actions/create-github-app-token'),
      with: {
        'app-id': '${{ secrets.QUEUE_APP_ID }}',
        'private-key': '${{ secrets.QUEUE_APP_PRIVATE_KEY }}',
        'permission-contents': 'write',
        'permission-merge-queues': 'write',
        'permission-pull-requests': 'write',
      },
    };
    const enqueueRun = `set -euo pipefail
gh api graphql -f query='mutation($pullRequest: ID!, $head: GitObjectID!) { enqueuePullRequest(input: {pullRequestId: $pullRequest, expectedHeadOid: $head}) { mergeQueueEntry { position } } }' -f pullRequest="$QUEUE_PULL_REQUEST_ID" -f head="$QUEUE_HEAD"
`;
    const { jobs } = load(readFileSync(join(WORKFLOW_DIRECTORY, 'merge-queue.yml'), 'utf8')) as {
      jobs: { enqueue: { steps: [Step, { run: string }, Step] } };
    };
    const enqueuePermissions = {
      contents: 'read',
      actions: 'read',
      'pull-requests': 'read',
      checks: 'read',
      statuses: 'read',
    };
    const confirmationStep: Step = {
      name: 'Confirm',
      env: {
        GH_TOKEN: '${{ github.token }}',
        QUEUE_PULL_REQUEST: '${{ inputs.pull-request }}',
        QUEUE_PULL_REQUEST_ID: '${{ needs.admit.outputs.pull-request-id }}',
        QUEUE_HEAD: '${{ inputs.head }}',
        QUEUE_CONFIRMATION: '${{ needs.gate.outputs.confirmation }}',
      },
      run: jobs.enqueue.steps[1].run,
    };
    const queueEnv = {
      GH_TOKEN: '${{ steps.token.outputs.token }}',
      QUEUE_PULL_REQUEST_ID: '${{ needs.admit.outputs.pull-request-id }}',
      QUEUE_HEAD: '${{ inputs.head }}',
    };
    const enqueueStep = (run = enqueueRun): Step => ({ name: 'Enqueue', env: queueEnv, run });
    const sameAttempt = `!cancelled() && ${mainOnly} && needs.admit.outputs.run-attempt == github.run_attempt && needs.gate.result == 'success' && needs.gate.outputs.enqueue == 'true'`;
    const differs = (path: string) =>
      `merge-queue.yml jobs.enqueue${path} differs from the one enqueue job this check allows; the enqueue job needs admit and gate, runs on main unless cancelled, in the same run attempt and only when the gate succeeds and asks for entry, on ubuntu-24.04 in its environment with read access only to contents, actions, pull requests, checks and statuses, and runs only the pinned token action, the pinned read-only confirmation with the job token, and the one enqueue script with the App token, QUEUE_PULL_REQUEST_ID and QUEUE_HEAD`;
    const admitDiffers = (path: string) =>
      `merge-queue.yml jobs.admit${path} differs from the one admit job this check allows; the admit job runs on main on ubuntu-24.04 with read access to contents, pull requests, checks and statuses, outputs only the pull request id from its admit step and the run attempt, and runs only the job clock, checkout and setup-node at their manifest SHAs, the admission script with GH_TOKEN, QUEUE_PULL_REQUEST and QUEUE_HEAD, and the time budget`;
    const gateDiffers = (path: string) =>
      `merge-queue.yml jobs.gate${path} differs from the one gate job this check allows; the gate job needs admit and judge-review, runs on main unless cancelled and only after admit succeeds, on ubuntu-24.04 with no environment and read access to contents, actions, pull requests, checks and statuses, outputs only enqueue and confirmation from its gate step, and runs only the job clock, checkout and setup-node at their manifest SHAs, the queue gate script with GH_TOKEN, QUEUE_PULL_REQUEST, QUEUE_HEAD and QUEUE_JUDGMENT, and the time budget`;
    const gateStep: Step = {
      name: 'Gate',
      id: 'gate',
      env: {
        GH_TOKEN: '${{ github.token }}',
        QUEUE_PULL_REQUEST: '${{ inputs.pull-request }}',
        QUEUE_HEAD: '${{ inputs.head }}',
        QUEUE_JUDGMENT: '${{ needs.judge-review.outputs.judgment }}',
      },
      run: 'node scripts/ci/queue-gate.ts',
    };
    const gateSteps: Step[] = [
      { name: 'Clock', run: 'echo "STENDAR_JOB_STARTED_AT=$(date +%s)" >> "$GITHUB_ENV"' },
      { uses: pinned('actions/checkout'), with: { 'persist-credentials': false } },
      { uses: pinned('actions/setup-node'), with: { 'node-version-file': '.nvmrc' } },
      gateStep,
      { run: 'node scripts/ci/job-time-budget.ts 5' },
    ];
    const admitStep: Step = {
      name: 'Admit',
      id: 'admit',
      env: {
        GH_TOKEN: '${{ github.token }}',
        QUEUE_PULL_REQUEST: '${{ inputs.pull-request }}',
        QUEUE_HEAD: '${{ inputs.head }}',
      },
      run: 'node scripts/ci/queue-admission.ts',
    };
    const admitSteps: Step[] = [
      { name: 'Clock', run: 'echo "STENDAR_JOB_STARTED_AT=$(date +%s)" >> "$GITHUB_ENV"' },
      { uses: pinned('actions/checkout'), with: { 'persist-credentials': false } },
      { uses: pinned('actions/setup-node'), with: { 'node-version-file': '.nvmrc' } },
      admitStep,
      { run: 'node scripts/ci/job-time-budget.ts 5' },
    ];

    interface QueueFixture {
      on?: unknown;
      env?: unknown;
      defaults?: unknown;
      enqueue?: Job;
      admit?: Job;
      gate?: Job;
      jobs?: Record<string, Job>;
    }

    function queue(overrides: QueueFixture = {}): string {
      const { on = { workflow_dispatch: { inputs: { head: { type: 'string' } } } } } = overrides;
      return dump(
        {
          name: 'Queue fixture',
          on,
          permissions: { contents: 'read', 'id-token': 'none' },
          env: overrides.env,
          defaults: overrides.defaults,
          jobs: {
            ...overrides.jobs,
            admit: {
              name: 'Admit the pull request',
              if: mainOnly,
              'runs-on': 'ubuntu-24.04',
              permissions: {
                contents: 'read',
                'pull-requests': 'read',
                checks: 'read',
                statuses: 'read',
              },
              'timeout-minutes': 5,
              outputs: {
                'pull-request-id': '${{ steps.admit.outputs.pull-request-id }}',
                'run-attempt': '${{ github.run_attempt }}',
              },
              steps: admitSteps,
              ...overrides.admit,
            },
            gate: {
              name: 'Check the trusted review judgment',
              needs: ['admit', 'judge-review'],
              if: `!cancelled() && ${mainOnly} && needs.admit.result == 'success'`,
              'runs-on': 'ubuntu-24.04',
              permissions: {
                contents: 'read',
                actions: 'read',
                'pull-requests': 'read',
                checks: 'read',
                statuses: 'read',
              },
              'timeout-minutes': 5,
              outputs: {
                enqueue: '${{ steps.gate.outputs.enqueue }}',
                confirmation: '${{ steps.gate.outputs.confirmation }}',
              },
              steps: gateSteps,
              ...overrides.gate,
            },
            enqueue: {
              name: 'Queue the reviewed head',
              needs: ['admit', 'gate'],
              if: sameAttempt,
              'runs-on': 'ubuntu-24.04',
              environment: 'merge-queue',
              permissions: enqueuePermissions,
              'timeout-minutes': 5,
              steps: [tokenStep, confirmationStep, enqueueStep()],
              ...overrides.enqueue,
            },
          },
        },
        { skipInvalid: true },
      );
    }

    const queueViolations = (content: string) => findWorkflowViolations('merge-queue.yml', content);
    const withSteps = (...steps: Step[]) => queue({ enqueue: { steps } });

    it('refuses to queue on gate output alone after waiting for the environment', () => {
      expect(queueViolations(withSteps(tokenStep, enqueueStep()))).toEqual([differs('.steps')]);
    });

    it('passes a dispatch-only enqueue job on main that hands its environment key only to the token step and makes the one enqueue call with the reviewed head', () => {
      expect(queueViolations(queue())).toEqual([]);
    });

    it('refuses the queue key in another workflow file or another job of the queue workflow, in any letter case', () => {
      expect(findWorkflowViolations('ci.yml', queue())).toEqual([
        `ci.yml jobs.enqueue reads the secrets context; ${noSecretsFix}`,
      ]);
      expect(findWorkflowViolations('ci.yml', queue().replaceAll('secrets.', 'SECRETS.'))).toEqual([
        `ci.yml jobs.enqueue reads the secrets context; ${noSecretsFix}`,
      ]);
      expect(queueViolations(queue().replace(/^ {2}enqueue:/m, '  queue:'))).toEqual([
        `merge-queue.yml jobs.queue reads the secrets context; ${noSecretsFix}`,
      ]);
    });

    it.each([
      ['push', { push: { branches: ['main'] }, workflow_dispatch: null }],
      ['pull_request', ['pull_request', 'workflow_dispatch']],
      ['schedule', { schedule: [{ cron: '0 5 * * *' }] }],
    ])('refuses a queue workflow that %s can start', (trigger, on) => {
      expect(queueViolations(queue({ on }))).toEqual([
        `merge-queue.yml runs on ${trigger}, so its enqueue job may not read the queue App key; start it only by workflow_dispatch`,
      ]);
    });

    it.each([
      ['another environment', { environment: 'production' }, '.environment'],
      ['no environment', { environment: undefined }, '.environment'],
      ['an environment with a URL', { environment: { name: 'merge-queue' } }, '.environment'],
      ['no condition', { if: undefined }, '.if'],
      ['no check of the run attempt', { if: mainOnly }, '.if'],
      ['a negated condition', { if: `!(${sameAttempt})` }, '.if'],
      ['a condition that always runs', { if: `always() && ${sameAttempt}` }, '.if'],
      ['no admission job before it', { needs: [] }, '.needs'],
      ['no wait for the gate', { needs: 'admit' }, '.needs'],
      [
        'no check of the gate',
        {
          if: `!cancelled() && ${mainOnly} && needs.admit.outputs.run-attempt == github.run_attempt`,
        },
        '.if',
      ],
      [
        'an entry request from a gate that did not succeed',
        {
          if: `!cancelled() && ${mainOnly} && needs.admit.outputs.run-attempt == github.run_attempt && needs.gate.outputs.enqueue == 'true'`,
        },
        '.if',
      ],
      [
        'no main commit access',
        { permissions: { ...enqueuePermissions, contents: undefined } },
        '.permissions.contents',
      ],
      [
        'no Actions history access',
        { permissions: { ...enqueuePermissions, actions: undefined } },
        '.permissions.actions',
      ],
      [
        'no check run access',
        { permissions: { ...enqueuePermissions, checks: undefined } },
        '.permissions.checks',
      ],
      [
        'no commit status access',
        { permissions: { ...enqueuePermissions, statuses: undefined } },
        '.permissions.statuses',
      ],
      [
        'additional GITHUB_TOKEN access',
        { permissions: { ...enqueuePermissions, issues: 'read' } },
        '.permissions.issues',
      ],
      ['a self-hosted runner', { 'runs-on': ['self-hosted'] }, '.runs-on'],
      ['a matrix', { strategy: { matrix: { attempt: [1, 2] } } }, '.strategy'],
      ['a container', { container: { image: 'node:26' } }, '.container'],
      ['services', { services: { cache: { image: 'redis' } } }, '.services'],
      ['outputs', { outputs: { token: 'none' } }, '.outputs'],
      ['a job variable', { env: { BASH_ENV: 'run.sh' } }, '.env'],
      ['job variables from an expression', { env: '${{ fromJSON(inputs.env) }}' }, '.env'],
      ['a job default shell', { defaults: { run: { shell: 'sh' } } }, '.defaults'],
      [
        'a timeout from an expression',
        { 'timeout-minutes': '${{ inputs.timeout }}' },
        '.timeout-minutes',
      ],
      ['a called workflow', { uses: './queue.yml', steps: undefined }, '.steps'],
    ])('refuses an enqueue job with %s', (_case, enqueue, path) => {
      expect(queueViolations(queue({ enqueue }))).toEqual([differs(path)]);
    });

    it.each([
      [
        'a bypassed read',
        [tokenStep, { ...confirmationStep, run: 'true' }, enqueueStep()],
        '.steps[1].run',
      ],
      [
        'an added command during confirmation',
        [
          tokenStep,
          { ...confirmationStep, run: jobs.enqueue.steps[1].run + '\necho confirmed' },
          enqueueStep(),
        ],
        '.steps[1].run',
      ],
      [
        'a confirmation that ignores errors',
        [tokenStep, { ...confirmationStep, 'continue-on-error': true }, enqueueStep()],
        '.steps[1].continue-on-error',
      ],
      [
        'the writer credential during confirmation',
        [
          tokenStep,
          {
            ...confirmationStep,
            env: { ...(confirmationStep.env as Step), GH_TOKEN: queueEnv.GH_TOKEN },
          },
          enqueueStep(),
        ],
        '.steps[1].env.GH_TOKEN',
      ],
      [
        'an advisory override during confirmation',
        [
          tokenStep,
          {
            ...confirmationStep,
            env: { ...(confirmationStep.env as Step), QUEUE_CONFIRMATION: 'advisory' },
          },
          enqueueStep(),
        ],
        '.steps[1].env.QUEUE_CONFIRMATION',
      ],
      ['a delay after confirmation', [confirmationStep, tokenStep, enqueueStep()], '.steps[0].id'],
      ['a checkout first', [checkout, tokenStep, confirmationStep, enqueueStep()], '.steps'],
      ['a second token step', [tokenStep, tokenStep, confirmationStep, enqueueStep()], '.steps'],
      ['a second enqueue', [tokenStep, confirmationStep, enqueueStep(), enqueueStep()], '.steps'],
      [
        'a token permission left at read',
        [
          {
            ...tokenStep,
            with: { ...(tokenStep.with as Step), 'permission-merge-queues': 'read' },
          },
          confirmationStep,
          enqueueStep(),
        ],
        '.steps[0].with.permission-merge-queues',
      ],
      [
        'a token permission the enqueue does not need',
        [
          {
            ...tokenStep,
            with: { ...(tokenStep.with as Step), 'permission-workflows': 'write' },
          },
          confirmationStep,
          enqueueStep(),
        ],
        '.steps[0].with.permission-workflows',
      ],
      [
        'token step variables',
        [{ ...tokenStep, env: { NODE_OPTIONS: '--require ./x' } }, confirmationStep, enqueueStep()],
        '.steps[0].env',
      ],
      [
        'a head from another expression',
        [
          tokenStep,
          confirmationStep,
          { ...enqueueStep(), env: { ...queueEnv, QUEUE_HEAD: '${{ github.sha }}' } },
        ],
        '.steps[2].env.QUEUE_HEAD',
      ],
      [
        'a variable that loads code into the enqueue shell',
        [
          tokenStep,
          confirmationStep,
          { ...enqueueStep(), env: { ...queueEnv, BASH_ENV: 'run.sh' } },
        ],
        '.steps[2].env.BASH_ENV',
      ],
      [
        'enqueue variables from an expression',
        [tokenStep, confirmationStep, { ...enqueueStep(), env: '${{ fromJSON(inputs.env) }}' }],
        '.steps[2].env',
      ],
      [
        'another shell',
        [tokenStep, confirmationStep, { ...enqueueStep(), shell: 'python {0}' }],
        '.steps[2].shell',
      ],
      [
        'an expression in a step name',
        [
          tokenStep,
          confirmationStep,
          { ...enqueueStep(), name: 'Queue ${{ steps.token.outputs.token }}' },
        ],
        '.steps[2].name',
      ],
    ])('refuses enqueue steps with %s', (_case, steps, path) => {
      expect(queueViolations(withSteps(...steps))).toEqual([differs(path)]);
    });

    it.each([
      ['an extra command', `${enqueueRun}printenv GH_TOKEN\n`],
      ['a heredoc', `cat > "$RUNNER_TEMP/x" <<EOF\nEOF\n${enqueueRun}`],
      [
        'a mutation hidden behind a comma',
        enqueueRun.replace(
          '{ mergeQueueEntry { position } } }',
          '{ mergeQueueEntry { position } } m: mergePullRequest,(input: {pullRequestId: $pullRequest}) { clientMutationId } }',
        ),
      ],
      ['a null head', enqueueRun.replace('expectedHeadOid: $head', 'expectedHeadOid: null')],
      ['a literal head', enqueueRun.replace('"$QUEUE_HEAD"', `'${'f'.repeat(40)}'`)],
      ['an expression for the head', enqueueRun.replace('"$QUEUE_HEAD"', "'${{ inputs.head }}'")],
      [
        'a queue jump',
        enqueueRun.replace('expectedHeadOid: $head', 'expectedHeadOid: $head, jump: true'),
      ],
    ])('refuses an enqueue script with %s', (_case, run) => {
      expect(queueViolations(withSteps(tokenStep, confirmationStep, enqueueStep(run)))).toEqual([
        differs('.steps[2].run'),
      ]);
    });

    it.each([
      ['a tag', 'actions/create-github-app-token@v3'],
      ['a SHA other than the manifest pin', `actions/create-github-app-token@${'e'.repeat(40)}`],
    ])(
      'refuses a token action named by %s, which could run other code with the queue key',
      (_case, uses) => {
        expect(
          queueViolations(withSteps({ ...tokenStep, uses }, confirmationStep, enqueueStep())),
        ).toEqual([
          differs('.steps[0].uses'),
          'merge-queue.yml jobs.enqueue reads the secrets context outside its token step; pass the queue App key only to the token action as its credentials',
        ]);
      },
    );

    it.each([
      ['no admit job', { admit: undefined }, ''],
      [
        'another output',
        { outputs: { 'pull-request-id': '${{ inputs.pull-request }}' } },
        '.outputs.pull-request-id',
      ],
      [
        'a step that keeps going after a failure',
        { 'continue-on-error': true },
        '.continue-on-error',
      ],
      [
        'statuses access left out',
        { permissions: { contents: 'read', 'pull-requests': 'read', checks: 'read' } },
        '.permissions.statuses',
      ],
      [
        'an extra step before admission',
        { steps: [{ run: 'echo NODE_OPTIONS=--import=./x.mjs >> "$GITHUB_ENV"' }, ...admitSteps] },
        '.steps',
      ],
      [
        'another admission script',
        {
          steps: admitSteps.map((step) =>
            step === admitStep
              ? { ...admitStep, run: 'echo pull-request-id=x >> "$GITHUB_OUTPUT"' }
              : step,
          ),
        },
        '.steps[3].run',
      ],
      [
        'a checkout at another SHA',
        { steps: admitSteps.map((step, index) => (index === 1 ? checkout : step)) },
        '.steps[1].uses',
      ],
    ])(
      'refuses an admit job with %s, because the enqueue job trusts what it admits',
      (_case, admit, path) => {
        const content =
          path === ''
            ? queue().replace(/^ {2}admit:[\s\S]*?(?=^ {2}gate:)/m, '')
            : queue({ admit });
        expect(queueViolations(content)).toEqual([admitDiffers(path)]);
      },
    );

    it.each([
      ['no gate job', { gate: undefined }, ''],
      ['no wait for the judge', { needs: 'admit' }, '.needs'],
      ['a run after a failed admission', { if: `!cancelled() && ${mainOnly}` }, '.if'],
      ['the queue environment', { environment: 'merge-queue' }, '.environment'],
      [
        'actions access left out',
        {
          permissions: {
            contents: 'read',
            'pull-requests': 'read',
            checks: 'read',
            statuses: 'read',
          },
        },
        '.permissions.actions',
      ],
      [
        'a forged confirmation',
        { outputs: { enqueue: '${{ steps.gate.outputs.enqueue }}', confirmation: 'advisory' } },
        '.outputs.confirmation',
      ],
      [
        'an output that always asks for entry',
        { outputs: { enqueue: 'true' } },
        '.outputs.enqueue',
      ],
      [
        'a step that keeps going after a failure',
        { 'continue-on-error': true },
        '.continue-on-error',
      ],
      [
        'a judgment from another job',
        {
          steps: gateSteps.map((step) =>
            step === gateStep
              ? {
                  ...gateStep,
                  env: {
                    ...(gateStep.env as Step),
                    QUEUE_JUDGMENT: '${{ needs.admit.outputs.run-attempt }}',
                  },
                }
              : step,
          ),
        },
        '.steps[3].env.QUEUE_JUDGMENT',
      ],
      [
        'another gate script',
        {
          steps: gateSteps.map((step) =>
            step === gateStep
              ? { ...gateStep, run: 'echo enqueue=true >> "$GITHUB_OUTPUT"' }
              : step,
          ),
        },
        '.steps[3].run',
      ],
    ])(
      'refuses a gate job with %s, because the enqueue job trusts what it passes',
      (_case, gate, path) => {
        const content =
          path === ''
            ? queue().replace(/^ {2}gate:[\s\S]*?(?=^ {2}enqueue:)/m, '')
            : queue({ gate });
        expect(queueViolations(content)).toEqual([gateDiffers(path)]);
      },
    );

    it.each([
      ['a step variable', { env: { '${{ secrets.QUEUE_APP_PRIVATE_KEY }}': 'x' }, run: 'env' }],
      [
        'an action input',
        {
          uses: pinned('actions/checkout'),
          with: { 'persist-credentials': false, '${{ secrets.QUEUE_APP_PRIVATE_KEY }}': 'x' },
        },
      ],
    ])('refuses the queue key written as the name of %s in another job', (_case, step) => {
      const steal = queue({
        jobs: {
          steal: {
            'runs-on': 'ubuntu-24.04',
            environment: 'merge-queue',
            permissions: {},
            steps: [step],
          },
        },
      });
      expect(queueViolations(steal)).toEqual([
        `merge-queue.yml jobs.steal reads the secrets context; ${noSecretsFix}`,
      ]);
    });

    it('refuses the queue key outside the token credentials', () => {
      const leaked: Step = {
        ...enqueueStep(),
        env: { ...queueEnv, GH_TOKEN: '${{ secrets.QUEUE_APP_PRIVATE_KEY }}' },
      };
      expect(queueViolations(withSteps(tokenStep, confirmationStep, leaked))).toEqual([
        differs('.steps[2].env.GH_TOKEN'),
        'merge-queue.yml jobs.enqueue reads the secrets context outside its token step; pass the queue App key only to the token action as its credentials',
      ]);
    });

    it('refuses a workflow variable or default shell that would reach the enqueue job', () => {
      const loads = (name: string) =>
        `merge-queue.yml sets ${name}; the merge queue job sets only GH_TOKEN and QUEUE_ variables, so no variable can load code into its shell`;
      expect(
        queueViolations(
          queue({ env: { NODE_OPTIONS: '--import=./run.mjs', 'BASH_FUNC_gh%%': '() { true; }' } }),
        ),
      ).toEqual([loads('NODE_OPTIONS'), loads('BASH_FUNC_gh%%')]);
      expect(queueViolations(queue({ env: '${{ fromJSON(inputs.env) }}' }))).toEqual([
        'merge-queue.yml sets env from an expression; the merge queue job names each variable, so the check can refuse one that loads code into its shell',
      ]);
      expect(queueViolations(queue({ defaults: { run: { shell: 'sh' } } }))).toEqual([
        'merge-queue.yml sets defaults.run.shell to sh; use bash',
      ]);
    });
  });

  describe('reusable workflow calls', () => {
    const called = './.github/workflows/called.yml';
    const refused = 'GitHub refuses the call and never starts the job';
    const calledWorkflow = (inputs: Record<string, unknown>) =>
      dump({
        name: 'Called',
        on: { workflow_call: { inputs } },
        permissions: { contents: 'read' },
        jobs: {
          work: {
            'runs-on': 'ubuntu-24.04',
            permissions: { contents: 'read' },
            steps: [{ run: 'true' }],
          },
        },
      });
    const callerWorkflow = (on: unknown, passed: unknown, uses = called) =>
      dump({
        name: 'Caller',
        on,
        permissions: { contents: 'read' },
        jobs: { observe: { permissions: { contents: 'read' }, uses, with: passed } },
      });
    const dispatch = {
      workflow_dispatch: {
        inputs: {
          'pull-request': { type: 'number', required: true },
          flag: { type: 'boolean' },
          head: { type: 'string', required: true },
          phase: { type: 'choice', options: ['a', 'b'] },
        },
      },
    };
    const calledInputs = {
      'pull-request': { type: 'number' },
      flag: { type: 'boolean' },
      head: { type: 'string' },
    };
    const callViolations = (
      on: unknown,
      passed: unknown,
      inputs: Record<string, unknown> = calledInputs,
      uses = called,
    ) =>
      findWorkflowHardeningViolations([
        { file: '.github/workflows/caller.yml', content: callerWorkflow(on, passed, uses) },
        { file: '.github/workflows/called.yml', content: calledWorkflow(inputs) },
      ]);
    const mismatch = (input: string, value: string, actual: string, expected: string) =>
      `.github/workflows/caller.yml jobs.observe.with.${input} gives ${value}, ${actual}, to the ${expected} input of ${called}; ${refused}, so pass a ${expected} literal or convert the value with fromJSON(...)`;
    const unconfirmed = (input: string, value: string, outcomes: string, expected: string) =>
      `.github/workflows/caller.yml jobs.observe.with.${input} gives ${value} to the ${expected} input of ${called}, and this check can't confirm it is a ${expected} because it can be ${outcomes}; GitHub refuses the call when the value is not a ${expected}, so pass a ${expected} literal or a value whose type this check can confirm`;

    it('refuses a dispatch number input passed straight to a number input, because the inputs context gives it as a string', () => {
      expect(
        callViolations(dispatch, {
          'pull-request': '${{ inputs.pull-request }}',
          head: '${{ inputs.head }}',
        }),
      ).toEqual([
        mismatch('pull-request', '${{ inputs.pull-request }}', 'which can be a string', 'number'),
      ]);
    });

    it('accepts the dispatch number converted with fromJSON, a dispatch boolean and a number literal', () => {
      expect(
        callViolations(dispatch, {
          'pull-request': '${{ fromJSON(inputs.pull-request) }}',
          flag: '${{ inputs.flag }}',
          head: '${{ inputs.head }}',
        }),
      ).toEqual([]);
      expect(callViolations(dispatch, { 'pull-request': 245, flag: false })).toEqual([]);
    });

    it('accepts a called workflow passing its own typed workflow_call inputs on', () => {
      const passOn = { workflow_call: { inputs: calledInputs } };
      expect(
        callViolations(passOn, {
          'pull-request': '${{ inputs.pull-request }}',
          flag: '${{ inputs.flag }}',
        }),
      ).toEqual([]);
    });

    it('refuses an input that a dispatch trigger can give as a string even when a workflow_call trigger types it, naming only the runs GitHub refuses', () => {
      const both = { ...dispatch, workflow_call: { inputs: calledInputs } };
      expect(callViolations(both, { 'pull-request': '${{ inputs.pull-request }}' })).toEqual([
        `.github/workflows/caller.yml jobs.observe.with.pull-request gives \${{ inputs.pull-request }}, which can be a number or a string depending on how the workflow starts, to the number input of ${called}; GitHub refuses the call and never starts the job on any run where the value is not a number, so pass a number literal or convert the value with fromJSON(...)`,
      ]);
      const stringOnBoth = {
        ...dispatch,
        workflow_call: { inputs: { ...calledInputs, 'pull-request': { type: 'string' } } },
      };
      expect(
        callViolations(stringOnBoth, { 'pull-request': '${{ inputs.pull-request }}' }),
      ).toEqual([
        mismatch('pull-request', '${{ inputs.pull-request }}', 'which can be a string', 'number'),
      ]);
    });

    it('refuses a string or choice value, a quoted number and an expression of unknown type for a typed input', () => {
      expect(
        callViolations(dispatch, {
          'pull-request': '245',
          flag: '${{ inputs.phase }}',
        }),
      ).toEqual([
        mismatch('pull-request', '"245"', 'which can be a string', 'number'),
        mismatch('flag', '${{ inputs.phase }}', 'which can be a string', 'boolean'),
      ]);
      expect(
        callViolations(dispatch, { 'pull-request': '${{ github.event.inputs.pull-request }}' }),
      ).toEqual([
        unconfirmed(
          'pull-request',
          '${{ github.event.inputs.pull-request }}',
          "a value this check can't type",
          'number',
        ),
      ]);
    });

    it('types what fromJSON returns from its argument rather than accepting every conversion', () => {
      expect(
        callViolations(dispatch, {
          'pull-request': '${{ fromJSON(inputs.flag) }}',
          flag: "${{ fromJSON('245') }}",
          head: '${{ inputs.head }}',
        }),
      ).toEqual([
        mismatch(
          'pull-request',
          '${{ fromJSON(inputs.flag) }}',
          'which can be a boolean',
          'number',
        ),
        mismatch('flag', "${{ fromJSON('245') }}", 'which can be a number', 'boolean'),
      ]);
      expect(
        callViolations(dispatch, {
          'pull-request': '${{ fromJSON(inputs.head) }}',
          flag: '${{ fromJSON(github.event.inputs.flag) }}',
          head: 'x',
        }),
      ).toEqual([
        unconfirmed(
          'pull-request',
          '${{ fromJSON(inputs.head) }}',
          'whatever JSON the string input of workflow_dispatch holds',
          'number',
        ),
        unconfirmed(
          'flag',
          '${{ fromJSON(github.event.inputs.flag) }}',
          "a value this check can't type",
          'boolean',
        ),
      ]);
      expect(
        callViolations(dispatch, {
          'pull-request': "${{ fromJSON('245') }}",
          flag: "${{ fromJSON('true') }}",
          head: 'x',
        }),
      ).toEqual([]);
    });

    it('refuses an input that another trigger of the calling workflow does not give', () => {
      const pushToo = { ...dispatch, push: { branches: ['main'] } };
      expect(
        callViolations(pushToo, {
          'pull-request': '${{ fromJSON(inputs.pull-request) }}',
          head: '${{ inputs.head }}',
        }),
      ).toEqual([
        unconfirmed(
          'pull-request',
          '${{ fromJSON(inputs.pull-request) }}',
          'a number or nothing when the workflow starts from push',
          'number',
        ),
      ]);
      const callWithoutIt = {
        ...dispatch,
        workflow_call: { inputs: { flag: { type: 'boolean' } } },
      };
      expect(
        callViolations(callWithoutIt, {
          'pull-request': '${{ fromJSON(inputs.pull-request) }}',
          flag: '${{ inputs.flag }}',
        }),
      ).toEqual([
        unconfirmed(
          'pull-request',
          '${{ fromJSON(inputs.pull-request) }}',
          'a number or nothing when the workflow starts from workflow_call',
          'number',
        ),
      ]);
    });

    it('counts only inputs the caller passes itself as supplied, not inherited object properties', () => {
      expect(
        callViolations(
          dispatch,
          { head: '${{ inputs.head }}' },
          {
            ...calledInputs,
            head: { type: 'string', required: true },
            constructor: { type: 'string', required: true },
            toString: { type: 'string', required: true },
          },
        ),
      ).toEqual([
        `.github/workflows/caller.yml jobs.observe leaves out constructor, which ${called} requires; ${refused}, so pass it`,
        `.github/workflows/caller.yml jobs.observe leaves out toString, which ${called} requires; ${refused}, so pass it`,
      ]);
    });

    it('refuses an input the called workflow does not declare and a required input left out', () => {
      expect(
        callViolations(
          dispatch,
          { head: '${{ inputs.head }}', round: 1 },
          { ...calledInputs, phase: { type: 'string', required: true } },
        ),
      ).toEqual([
        `.github/workflows/caller.yml jobs.observe.with.round names an input that ${called} does not declare; ${refused}, so remove it or declare it under on.workflow_call.inputs`,
        `.github/workflows/caller.yml jobs.observe leaves out phase, which ${called} requires; ${refused}, so pass it`,
      ]);
    });

    it('refuses a call to a local workflow that is missing or cannot be called, and inputs given as one expression', () => {
      const missing = './.github/workflows/missing.yml';
      expect(callViolations(dispatch, { head: 'x' }, calledInputs, missing)).toEqual([
        `.github/workflows/caller.yml jobs.observe calls ${missing}, which is not a workflow in this directory with an on.workflow_call trigger; ${refused}, so call a workflow that declares on.workflow_call`,
      ]);
      expect(callViolations(dispatch, '${{ inputs }}')).toEqual([
        `.github/workflows/caller.yml jobs.observe passes its inputs as "\${{ inputs }}"; give with as a mapping of named inputs so each one can be checked`,
      ]);
    });

    it('leaves a call to another repository to that repository', () => {
      expect(
        callViolations(
          dispatch,
          { anything: 1 },
          calledInputs,
          `octo/tools/.github/workflows/x.yml@${'b'.repeat(40)}`,
        ),
      ).toEqual([]);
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
