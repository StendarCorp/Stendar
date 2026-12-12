# Contributing

When live trading is enabled, Stendar can submit orders using real funds. Outside contributions are open in the areas listed below.

## What is open

These contributions are welcome:

- Bug reports and feature requests, through the GitHub issue templates.
- Questions, in [Discussions Q&A](https://github.com/StendarCorp/Stendar/discussions/categories/q-a) or by email to support@stendar.com. Never post a passphrase, key or token there.
- Pull requests that fix a bug, a test, or the documentation outside the money path.

The money path is not open to outside pull requests yet. It is the code that holds keys, passphrases, or recovery codes, decides who may act, or plans, places, or records orders. Today it includes `control/`, `features/`, `ai/mcp/`, the local runtime, the Coinbase provider, and the passphrase, approval, and emergency commands in `interfaces/cli/`. The build, release, and supply-chain files are closed too: `.github/workflows/`, `scripts/ci/`, `scripts/security/`, `patches/`, `package.json` files, and `pnpm-lock.yaml`. A maintainer closes an outside pull request that changes it. Report a bug in that code as an issue instead.

Never report a security vulnerability in an issue or a pull request. Follow [SECURITY.md](https://github.com/StendarCorp/Stendar/blob/main/SECURITY.md).

## Propose a change

1. For anything larger than a small fix, open an issue first. Describe the problem, not only the change you want. A maintainer answers whether a pull request would be accepted.
2. Fork [StendarCorp/Stendar](https://github.com/StendarCorp/Stendar), where development happens, and open your pull request against its `main` branch.
3. Follow the product principles and repository rules in [AGENTS.md](https://github.com/StendarCorp/Stendar/blob/main/AGENTS.md), whether you write the change yourself or with a coding agent. Its "Setup and delivery" section is the maintainers' own process and does not apply to you. Commit under your own name.
4. Fill in the pull request template, including the checks you ran and what they printed.
5. Sign the contributor licence agreement when the bot asks.

## Follow your contribution

Open the **Checks** tab on your pull request to see its automated results. If a maintainer accepts your change, they restate it and open a maintainer-owned pull request for delivery. Once the delivery pull request is open, the maintainer closes your original pull request with a link to it. Follow that link to see the checks and when your change lands. Once the maintainer-owned pull request enters the queue, its **Conversation** tab shows the queue status. The queue checks the proposed merge with the latest `main`. [GitHub's guide to viewing merge queues](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/merging-a-pull-request-with-a-merge-queue#viewing-merge-queues)

## Sign the contributor licence agreement

Every contributor signs Stendar's contributor licence agreement (CLA) before their change can merge. This includes contributors whose change a maintainer remakes and credits in the delivery pull request. A bot checks each pull request and posts a link to sign when your signature is missing. You sign once.

The CLA grants Stendar a licence to your contribution. It does not assign your copyright to Stendar, so you keep it.

## Licence of your contribution

Your contribution is licensed under the licence of the files it changes. That is the GNU Affero General Public License, version 3 only, for the runtime, and the Apache License 2.0 for the SDK package `sdk/core`, which holds its own `LICENSE` file.
