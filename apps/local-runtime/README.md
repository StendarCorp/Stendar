# Local runtime application

This package builds the local-runtime daemon. The package executable, start command, and root export all select `dist/composition/executable-entry.js`.

## Run from the monorepo

The CLI starts and stops the daemon. Started on its own, the daemon exits at once, because it reads its custody record and unlock passphrase only from what `stendar setup` and `stendar daemon start` hand it. Build the CLI, which builds this package too, and run it from the repository root:

```bash
pnpm turbo run build --filter=@stendar/cli
node interfaces/cli/dist/bin/stendar.js setup
node interfaces/cli/dist/bin/stendar.js daemon status
```

The daemon reads installation paths from the operating-system defaults. Absolute `STENDAR_LOCAL_RUNTIME_CONFIG_DIR` and `STENDAR_LOCAL_RUNTIME_STATE_DIR` values replace those defaults.

## Composition custody input

`local-runtime/composition` exports `productionDaemonProgram` and `ProductionDaemonInput`. The optional `protectedSecretCustody` input is an acquisition factory whose type is `typeof configuredProtectedSecretCustody`, defined in [`configured-protected-secret-custody.ts`](https://github.com/StendarCorp/Stendar/blob/main/apps/local-runtime/src/adapters/configured-protected-secret-custody.ts). It receives the effective environment, the configuration and state directories, the unlock passphrase descriptor, and the installation custody scope, and returns the configured custody as an Effect.

Without the input, the composition calls `configuredProtectedSecretCustody`, which selects custody from the custody record that setup writes in the configuration directory. For an encrypted-file result, the daemon acquires the occupancy lock on the returned `filePath` before using the returned custody for all secret operations. The production executable supplies no factory override.

## Safety boundaries

Local-runtime owns secrets, policy, human decisions, execution, and audit on the user-operated host. Owner-restricted IPC and installation-authenticated TLS do not protect against malicious code running as the installation owner, input capture, or a compromised daemon process.

The daemon refuses a state directory in the legacy layout. It does not import, reset, copy, or delete existing state. Capabilities the daemon does not serve report as unavailable.

Do not publish this package or add npm credentials. The approved release process bundles local-runtime into signed application artifacts.
