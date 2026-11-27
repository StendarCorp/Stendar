# Stendar verification feature map

This map lists the user-observable end states that `verify-stendar` proves without a live financial rail.

- [Isolated daemon and doctor](daemon-and-doctor.md)
- [Credential issuance and revocation](credential-revocation.md)
- [Human request decisions](request-decision.md)
- [Unavailable capability families](unavailable-capabilities.md)
- [Local audit integrity](audit-evidence.md)
- [Login passphrase terminal rule](terminal-rule.md)
- [Support bundle](support-bundle.md)
- [Release install and uninstall](release-install.md)
- [AI client setup](mcp-setup.md)
- [Remote agent endpoint](mcp-remote.md)
- [Quick Start walkthrough](quick-start.md)
- [Deterministic-venue exchange lifecycle](exchange-lifecycle.md)
- [Telegram messaging channel](messaging-decision.md)
- [Paired phone through a relay](paired-phone.md)
- [Standing authorization consumption](standing-authorization.md)
- [Emergency stop](emergency-stop.md)
- [Proposal decisions](proposal-decision.md)
- [MCP stdio slice](mcp-stdio-slice.md)
- [Connector enrollment and observation](connection-enrollment-observation.md)
- [Coinbase exchange lifecycle](coinbase-exchange-lifecycle.md)
- [Approval card](approval-card.md)

The full helper drives every feature in one isolated run. `daemon-and-doctor`, `credential-revocation`, `request-decision`, `unavailable-capabilities`, `paired-phone`, `audit-evidence`, `terminal-rule`, and `support-bundle` use the production entry, `apps/local-runtime/dist/composition/executable-entry.js`. `paired-phone` also starts a real `stendar-relay` on a loopback port and acts as the phone, because the relay is a separate program and not part of either entry. `release-install`, `mcp-setup`, `mcp-remote`, and `quick-start` also use the production entry and run only on an installed build. `exchange-lifecycle`, `messaging-decision`, `standing-authorization`, `emergency-stop`, `proposal-decision`, `mcp-stdio-slice`, `connection-enrollment-observation`, `coinbase-exchange-lifecycle`, and `approval-card` each start the verification entry, `tooling/verification-venue/dist/entrypoint.js`, on fresh state. A source-only check does not count as feature coverage.
