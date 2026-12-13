# Verify Stendar

From the repository root, run the [verification script](https://github.com/StendarCorp/Stendar/blob/main/.agents/skills/verify-stendar/helpers/verify-stendar.sh) to build and exercise the daemon, CLI and MCP server.

```sh
.agents/skills/verify-stendar/helpers/verify-stendar.sh
.agents/skills/verify-stendar/helpers/verify-stendar.sh --gate
.agents/skills/verify-stendar/helpers/verify-stendar.sh --scenario daemon-and-doctor
```

The [scenario registry](https://github.com/StendarCorp/Stendar/blob/main/tooling/verify-stendar/src/scenarios/registry.ts) lists the scenarios. To check an installed release, set `STENDAR_VERIFY_BUILD=installed` and point `STENDAR_VERIFY_INSTALLED_BIN` at its bin directory. Scenarios that compose workspace modules run only on workspace builds.

The [fake Coinbase scenarios](https://github.com/StendarCorp/Stendar/blob/main/.agents/skills/verify-stendar/SKILL.md#scenarios-against-a-fake-coinbase-exchange) run the production daemon on both builds. They need a private mount namespace and a local HTTPS listener on port 443. For a local run as a non-root user, set `STENDAR_VERIFY_ALLOW_SUDO=1` only if you authorize the verifier to use `sudo -n --preserve-env=NODE_OPTIONS`, which passes your own Node options to root. Missing privileges fail those scenarios.

The runner uses each scenario's CI selection when `GITHUB_ACTIONS` is set. It records unmet platform requirements and fails if the platform prevents every selected scenario from running. A missing required pseudo-terminal on Linux fails its scenario.

Each daemon and financial fixture uses isolated state. The runner does not read user state or broker credentials or place orders on a live rail. Typed secrets must be at least 16 characters. The runner redacts them from transcripts and evidence.

The script prints the evidence directory when it exits. Set `STENDAR_VERIFY_EVIDENCE_DIR` to choose its parent. The default is `${XDG_STATE_HOME:-$HOME/.local/state}/stendar-verifier`, separate from the installation's state.
