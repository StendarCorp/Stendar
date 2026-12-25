---
title: FAQ
description: What Stendar can trade, who can approve a proposal, which data leaves your computer, and how to manage your installation.
---

## Before you install

### What is Stendar and who is it for?

Stendar lets you set rules for an agent that trades on Coinbase Advanced Trade. A plan previews an order. Proposing it can place a real trade immediately if your rules allow it or a standing authorization covers it. Read [How Stendar works](/getting-started/how-it-works/) and the [Risk Disclosure](https://stendar.com/legal/risk/) before connecting an account.

### Can the agent withdraw or transfer my money?

Stendar has no withdrawal or transfer tool. Use a dedicated Coinbase portfolio and a view-only key for balances. Add trade permission only if you intend to trade. Leave transfer off. Stendar refuses a transfer-enabled key unless you pass `--accept-withdrawal-risk`. Anyone who obtains the key can use its Coinbase permissions directly. Even a trade-only key can lose the portfolio through bad trades. See [Connect Coinbase](/guides/coinbase/).

### Does Stendar Corp. see my keys, orders, or balances?

The installed software does not automatically send your exchange key, orders, balances, or audit log to Stendar Corp. Coinbase receives order requests. Your SI client can send context to its provider. If you connect Telegram, it can read proposal messages. A hosted computer's operator can access its files.

The optional [phone relay](/guides/paired-phones/#what-the-relay-sees) sees connection metadata and forwards encrypted traffic. Its host also serves the page that displays your proposals. See the [Privacy Policy](https://stendar.com/legal/privacy-policy/) for details about the software and website.

### What does it cost?

The beta and the Stendar-operated phone relay are free. You can [install Stendar](/getting-started/) without a Coinbase account. Coinbase charges trading fees. Your SI client and hosting provider may also charge you.

<span id="which-exchanges-and-ai-clients-work"></span>

### Which exchanges and SI clients work?

The beta supports market orders on Coinbase Advanced Trade. [Choose an SI client](/guides/mcp/#choose-an-si-client) lists setup options for Linux and Windows. Check the [Windows setup notes](/guides/mcp/#print-the-entry-instead) for Cursor on WSL. A connected client may run tools without showing [approval cards](/guides/mcp/#approve-on-a-card).

### Is macOS supported?

The beta supports Linux and Windows 11 with WSL 2. It has no native macOS build. Check the [supported platforms](/getting-started/installation/#supported-platforms) before downloading.

### Can I practise without real money?

Stendar has no paper trading. You can connect an SI client without Coinbase or read balances with a view-only key. Planning a Coinbase order requires trade permission and acceptance of [weak recovery](/guides/live-controls/#weak-recovery). Once you accept that risk, you can [plan with live trading off](/guides/live-controls/#no-paper-mode-on-coinbase) if the other checks pass. A plan alone places no order.

## After you install

### What happens when my computer is off or asleep?

The daemon stops processing proposals and messages. Orders already at Coinbase can still fill. Check [outstanding actions](/guides/troubleshooting/#work-that-can-still-settle) before proposing another order.

After a reboot, a local install needs `stendar daemon start`. A [locked daemon](/guides/cli/#start-locked-and-unlock-later) needs `stendar daemon unlock`. A [system service](/guides/headless-server/#reboots-outages-and-a-locked-service) starts at boot and can unlock automatically.

### What if I forget a passphrase?

If you saved a recovery code, `stendar recover` lets you replace your login passphrase. Recovery codes cannot open the encrypted secret file. If you forget your unlock passphrase, [check the recovery steps](/guides/troubleshooting/#you-forgot-a-passphrase) before starting over. A fresh installation has empty books and a new audit log.

### Can the agent approve its own orders?

The ordinary trading tools cannot approve a proposal. A client with card approvals enabled can answer a card without showing it to you. Stendar records that answer as yours. A new watched client starts with cards on by default. Run `stendar credential list` to review each setting. To review every trade yourself, check that the [global approval route](/guides/troubleshooting/#approval-route) sends proposals to you. Check [your approval rules](/guides/financial-controls/#require-approval-for-each-trade) and the [limits of sharing an OS account](/guides/security/#agents-on-your-os-account).

### How do I approve an order when I am away from my computer?

Keep the daemon awake and enable decisions for the channel you choose. A [paired phone](/guides/paired-phones/) needs a passkey to approve. [Check the phone page](/guides/paired-phones/#check-the-page-the-relay-serves) before pairing. If it differs from the expected page, use the terminal until it matches.

A [Telegram tap](/guides/telegram-decisions/#the-weakness) requires only access to your Telegram account. A channel cap limits one approval. Set [rolling limits](/guides/live-controls/#capability-controls) to bound repeated orders.

### How do I update to a new build?

Check open orders at Coinbase and wait for outstanding actions to settle before stopping the daemon. Each beta build starts with fresh data. Follow the instructions for a [local installation](/getting-started/installation/#move-to-a-new-beta-build) or [system service](/guides/headless-server/#move-to-a-new-build). Stendar makes no automatic update checks. Watch the [releases page](https://github.com/StendarCorp/Stendar/releases).

### Where do I get help or report a bug or a vulnerability?

Report vulnerabilities [privately](/guides/security/#report-a-vulnerability). For setup help, run `stendar doctor` and follow [Troubleshooting](/guides/troubleshooting/). [Review diagnostic files](/guides/troubleshooting/#share-the-report-with-support) before emailing them. Keep secrets and account identifiers out of [public reports](/guides/troubleshooting/#get-help).
