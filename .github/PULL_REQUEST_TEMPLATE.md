## Problem

<!-- Describe the user's problem this PR solves. -->

## Solution

<!-- Briefly explain how this change solves it. Do not list changes file by file. -->

## Validation

<!-- Describe how this was tested. Include relevant command output if useful. -->

## Checklist

- [ ] I have run the validation that `AGENTS.md` selects for this change and recorded the results
- [ ] I have added/updated tests as needed
- [ ] If this fixes a bug or a review finding, it follows "Fix bug classes at the source" in `AGENTS.md`
- [ ] I have updated docs as needed
- [ ] If docs changed, I have run `pnpm --filter @stendar/docs build`
- [ ] If public package metadata/exports changed, I checked the package README and package contents
- [ ] I did not add secrets, wallet files, raw credentials, or production-only config
- [ ] If dependencies changed, I reviewed lockfile integrity and avoided unreviewed git URL, tarball URL, or lifecycle-script additions
- [ ] If GitHub Actions changed, I did not add `pull_request_target`, kept permissions least-privilege, and pinned third-party actions by full commit SHA
- [ ] If release/publish workflows changed, I did not add shared dependency caches to those jobs
