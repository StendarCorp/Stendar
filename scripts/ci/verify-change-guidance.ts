export const failureGuidance: Readonly<Record<string, string>> = {
  'invalid-comparison':
    'Pass the live base and the final head as commit SHAs that share one merge base and differ in at least one path: node scripts/ci/verify-change.ts <base-sha> <head-sha>. Fetch origin main first, and in a shallow clone run git fetch --unshallow origin main. A head already merged into the base has nothing to verify.',
  'evidence-unavailable':
    'Point STENDAR_VERIFY_EVIDENCE_DIR, or the default ~/.local/state/stendar-verifier, at a writable directory outside the repository and run again.',
  'checkout-not-clean':
    'Commit or remove tracked edits and untracked authored files, check out the head commit, and run again.',
  'feature-verification-unavailable':
    'Fix the feature-verification error named in the cause, which scripts/ci/feature-verification.ts raised for the changed registrations, then run again.',
  'feature-verification-failed':
    'Update the registered runtime scenario and matching feature map named in the failure, or give a Verifier-Exemption reason, then run again.',
  'merged-tree-unavailable':
    'Fetch both commits (git fetch origin) and check that git worktree add works in this checkout, then run again.',
  'merge-conflict':
    'Merge the live base into the branch, resolve the conflicts, commit, and run again with the new head.',
  'merged-install-failed':
    'Read install.log in the evidence directory, make pnpm install --frozen-lockfile pass on the merged tree, commit, and run again.',
  'script-tests-failed':
    'Read script-tests.log in the evidence directory, fix each failing test under scripts/ at its source, commit, and run again. The change touched scripts/, so the root script tests run before the authored-files check.',
  'authored-files-evidence-invalid':
    'Run pnpm check:authored-files from a clean checkout and make it write its report, then run again.',
  'authored-files-failed':
    'Read the authored-files report in the evidence directory and fix each listed file: remove the comment or suppression, move or fold a Markdown file as its placement message says, classify a new file in scripts/security/authored-files.json, or give a new file an owning module root in scripts/ci/modules.json. pnpm check:authored-files repeats these checks.',
  'format-failed': 'Run pnpm format:fix, commit the result, and run again.',
  'lint-failed':
    'Run pnpm lint and fix each finding at its source as its message says, then commit and run again.',
  'typecheck-failed':
    'Read typecheck.log in the evidence directory, fix the type errors (pnpm build, then pnpm typecheck), commit, and run again.',
  'type-aware-lint-failed':
    'Run pnpm build, then pnpm lint:types, and fix each finding at its source as its message says, then commit and run again.',
  'advised-commands-failed':
    'A command that Stendar tells a person to run does not parse with the CLI. Read advised-commands.log in the evidence directory, fix each listed string in product source or documentation so that it names a command and flags the CLI has, and rerun pnpm check:advised-commands. A plain documentation change runs this check too.',
  'log-error-names-failed':
    'The error names, error codes or SQLite result codes in control/src/resources/log-error-tags.generated.ts no longer match the producers that declare them, or a producer builds an error name this check cannot read. Read log-error-names.log in the evidence directory, fix each producer the check names, run node scripts/security/check-log-error-names.ts --write to regenerate the module, commit both, and run again. Never edit the generated module by hand.',
  'model-replays-failed':
    'The change touched a formal model, the code it describes or the test that replays its cases against that code, and that test is not shown to have passed. evidence.modelReplays names each such test and what is wrong with it: a failed or skipped test, or a file that Vitest did not collect. Read model-replays.log in the evidence directory for the case. Fix the code when the model is right. When the rule itself changed, change the model, run node formal/conformance/generate.ts, and commit the changed cases with it. The replays of each model are listed in formal/models.json.',
  'static-checks-failed':
    'Read static-checks.log in the evidence directory and fix each check it names as that check says. node scripts/ci/run-static-checks.ts <base-sha> <head-sha> repeats them: it runs every check step of the secret-scan, pull-request-static and pull-request-model jobs in .github/workflows/ci.yml that notChecks in that script does not list. Then commit and run again.',
  'integration-failed':
    'A changed path is under a money path root or a harness root in scripts/ci/integration-selection.json, so the exchange integration files ran. Read integration.log in the evidence directory, fix the product or the test, and rerun a file with pnpm test:integration <file>. When no file matched, fix the test prefixes in scripts/ci/integration-selection.json.',
  'fix-proof-unavailable':
    'A fix commit changed source, and the check that its test fails on the base could not run. Read fix-proof-head.log and fix-proof-base.log in the evidence directory, fix the git, install or isolation error the cause names, and run again.',
  'fix-proof-failed':
    'A fix commit changed source, so a test the change adds or edits must fail by assertion on the base, with the fix left out, and pass on the merged tree. Read fix-proof-report.json in the evidence directory and its verdict. missing-test: add a regression test. not-reproduced: make the test fail without the fix. base-cannot-run: write the test against the interface the base already has, so that it loads and fails by assertion there. head-fails: make the changed tests pass. When the test cannot run on the base because the fix must change that interface, give the reason in a "Fix-Proof-Exemption: <reason>" commit trailer for review.',
  'verifier-failed':
    'Read verifier.stdout.log and verifier.stderr.log in the evidence directory and the failing <scenario>.result.json in the verifier run directory, fix the product or the scenario, and rerun that scenario with bash .agents/skills/verify-stendar/helpers/verify-stendar.sh --scenario <name>.',
  'verifier-evidence-invalid':
    'The full verifier did not report fresh evidence. Run it again from a clean checkout and read verifier.stdout.log in the evidence directory.',
  'checkout-changed':
    'Leave the checkout untouched while verify:change runs. Restore the head commit and run again.',
  'merged-cleanup-failed':
    'Remove the leftover merged worktree with git worktree remove --force <path> and git worktree prune, then run again.',
};
