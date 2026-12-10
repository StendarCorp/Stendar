# Verify Stendar

From the repository root, run the [verification script](https://github.com/StendarCorp/Stendar/blob/main/tooling/verify-stendar/verify-stendar.sh) to build and exercise the daemon, CLI and MCP server. It uses fresh state and a deterministic venue. It starts its own daemons and needs no broker credentials.

```sh
tooling/verify-stendar/verify-stendar.sh
tooling/verify-stendar/verify-stendar.sh --gate
tooling/verify-stendar/verify-stendar.sh --scenario daemon-and-doctor
```

The [scenario registry](https://github.com/StendarCorp/Stendar/blob/main/tooling/verify-stendar/src/scenarios/registry.ts) lists the available scenarios. To check an installed release, set `STENDAR_VERIFY_BUILD=installed` and point `STENDAR_VERIFY_INSTALLED_BIN` at its bin directory.

The script prints the evidence directory when it exits. Set `STENDAR_VERIFY_EVIDENCE_DIR` to choose its parent. The default is `${XDG_STATE_HOME:-$HOME/.local/state}/stendar/verification`.
