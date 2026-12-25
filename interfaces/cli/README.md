# @stendar/cli

Command-line interface for the Stendar daemon and offline verification of exported audit evidence. The private package ships in the release tarball. See [supported release platforms](https://docs.stendar.com/getting-started/installation/#supported-platforms). Platform branches in the workspace code do not imply release support.

## Run from the monorepo

```bash
pnpm turbo run build --filter=@stendar/cli
node interfaces/cli/dist/bin/stendar.js --help
```

Run both from the repository root. The build also builds the daemon package that the CLI starts.

`stendar --version` prints the release version and its source commit, such as `0.1.0-beta.1 (commit <sha>)`. The release build writes them into the release program as its release stamp asset. A workspace build carries no such asset and prints `0.0.0 (development build, no release stamp)`.

A release also prints `Phone page SHA-256: <sha256>` on the next line: the page SHA-256 of the phone page that this release expects a relay to serve. The release build carries the `dist/page.sha256` that the [phone page](https://github.com/StendarCorp/Stendar/blob/main/apps/phone-page/README.md) build writes into the release program as its phone-page digest asset, and publishes the same bytes on the release page as `stendar-<version>-phone-page.sha256`. A workspace build carries no such asset and prints no such line.

## Build the linux-x64 release tarball

Two workflows publish releases, and both build through the shared `Release build` workflow. Each commit on `main` has one release number `n`, the count of commits it contains, so `n` rises each time `main` moves and both channels give the same commit the version `0.1.0-beta.<n>`.

- `Nightly prerelease` runs each day in StendarCorp/Stendar, and on dispatch from `main` in any copy of the repository, such as a fork. When no `nightly-*` tag marks the head of `main` yet, it builds that commit and publishes the GitHub prerelease `nightly-0.1.0-beta.<n>` at it.
- `Stable release` runs when a maintainer pushes the tag `v0.1.0-beta.<n>` to a commit that a nightly prerelease of the same number built, for example `git tag v0.1.0-beta.<n> nightly-0.1.0-beta.<n>`. It refuses any other tag. Its publish job runs in the `stable-release` environment, which waits for the maintainer's approval.

The shared build runs `scripts/ci/release-tarball.ts`, which builds `stendar-0.1.0-beta.<n>-linux-x64.tar.gz` and its `.sha256` file, then prints the archive digest. The tarball holds `bin/stendar`, one executable that carries the Node runtime pinned by `.nvmrc` and checked against `scripts/security/node-artifacts.json` together with every shipped module and data file. Beside it sit the launcher links `bin/stendar-mcp-stdio` and `bin/stendar-mcp-http`, the two compiled addons in `lib/`, the licence and third-party notices, and the root `README.md`.

The build then runs `scripts/ci/release-boot.ts`. The script unpacks the tarball into a fresh home with no `node` on PATH, runs setup, reaches the daemon with `stendar status`, gets an `initialize` response from `stendar-mcp-stdio`, and stops the daemon. The workflow also installs the tarball and runs the installed verifier. After the checks pass, it uploads the archive, archive digest, and phone page digest.

Each publish job checks the archive SHA-256 and records a GitHub build attestation for the tarball. It attaches the tarball and both digest files and includes a link to the source commit and the `gh attestation verify` command in the notes. Only the publish jobs may write. They check out nothing and run no repository code. Only the stable publish job may read its environment's secrets. `scripts/security/check-workflow-hardening.ts` checks these boundaries.

## Install a release

[Verify the downloaded tarball](https://docs.stendar.com/getting-started/#1-check-the-tarball). Run the commands from its directory and set `version` to the version in its filename.

```bash
version=0.1.0-beta.394
tar -xzf "stendar-${version}-linux-x64.tar.gz"
"./stendar-${version}/bin/stendar" install
```

The installer copies the release to `${XDG_DATA_HOME:-~/.local/share}/stendar/releases/<version>` with no group or other write permission. It points `stendar/current` at it and links `stendar`, `stendar-mcp-stdio`, and `stendar-mcp-http` in `~/.local/bin` to the launchers under `current`. Add `~/.local/bin` to PATH when prompted. The user install needs no root or network, and starts nothing. Installing the same version again reinstalls its files.

Install refuses an older or newer version over the installed one, or a `~/.local/bin` entry or `current` entry that is not a link Stendar manages. To move to a different beta build, follow [the stop, uninstall, and fresh install steps](https://docs.stendar.com/getting-started/installation/#move-to-a-new-beta-build), including `install --set-aside-old-data` when the old data needs to move.

Install and uninstall refuse with `in-progress` while another install or uninstall holds `~/.stendar-install.lock`. They refuse with `data-inside-program` when the state directory, config directory, or encrypted secret file is inside `current` or the `releases` tree, or its path passes through either location. This applies to paths set through the environment as well. The daemon and both commands resolve a relative `STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE` against the state directory after following its links. These refusals exit `2` and change nothing. A relative state or config override, including its XDG variable, fails with `INVALID_INSTALLATION_PATHS` and exits `3`.

To remove a user install, stop the daemon and run `stendar uninstall`. It refuses while the daemon runs. On success it removes the release directories, `current`, and the three launcher links. It keeps and prints the state and config directories. Remove the `stendar` entry from each AI client.

For a Linux system service, follow the [headless server install](https://docs.stendar.com/guides/headless-server/#install-and-set-up).

## AI client setup

```bash
stendar mcp setup claude-code
stendar mcp setup codex --name codex-work --scope exchange:plan actions:read --expires-in 30d
```

Use `codex` for Codex CLI and the ChatGPT desktop app, which reads Codex's configuration. A watched client can get `actions:approve-on-card`. On the agent-computer profile, `stendar mcp setup` issues unattended credentials without that scope. On a system service install, run setup with `sudo` and `--for-user <account>` for the agent's account. See [MCP client setup](https://docs.stendar.com/guides/mcp/#choose-an-ai-client) for attendance and SSH configuration.

`stendar mcp setup <client>` needs the login passphrase. `<client>` is `claude-desktop`, `claude-code`, `cursor`, or `codex`. It issues an agent credential named after the client or `--name`, with the default scopes the MCP tools use and a 90-day lifetime. `--scope` may only narrow the scopes, and `--expires-in` may only shorten the lifetime. It writes the secret to `<config directory>/agent-credentials/<name>.credential` with mode 0600 in a 0700 directory, through a temporary file and a rename, and then revokes the credential that the file held before. A lock file beside it lets only one setup for a name run at a time, and a second one exits 2 before it issues anything. A lock file that is unreadable or cannot be taken exits 3 and names the file. If the directory cannot be synced to disk after the rename, it keeps the new credential, revokes the old one, and exits 3, naming the new credential to revoke if the system restarts before the disk catches up. It then names the setup command to run again, with the same `--name`, `--scope`, `--expires-in`, and `--print-only`. The expiry reminder and the pending-route message name that same command. The command it names carries no environment variable, so set `STENDAR_LOCAL_RUNTIME_CONFIG_DIR` again if you used it. When it cannot read a credential from the old file, for example because the path was a symbolic link, it revokes nothing and names `stendar credential list` so you can find and revoke the old one. It prints the file path and the expiry.

Before it issues the credential, setup reads the client's `stendar` entry: `~/.claude.json` after it finds `claude` on PATH, `codex mcp get stendar --json`, or `~/.cursor/mcp.json`. When the program is missing or the configuration cannot be read or parsed, it exits 2 with `MCP_CLIENT_NOT_FOUND`, `MCP_CLIENT_CONFIG_UNREADABLE`, or `MCP_CLIENT_COMMAND_FAILED`, issues nothing, and names what to fix and the `--print-only` command. After it issues the credential, it adds the entry, which starts the absolute path of `~/.local/bin/stendar-mcp-stdio` with `--credential <name>`. It runs `claude mcp add --scope user` or `codex mcp add` with no shell, a short list of environment variables, and a 30-second limit. For Cursor it sets only `mcpServers.stendar`, writes the file through a temporary file and a rename, and first copies a file it changes to `~/.cursor/mcp.json.stendar-backup`. An entry that already starts the same command is left as it was. The JSON result reports `clientConfig` as `written` with `added`, `updated`, or `unchanged`, as `printed` with a reason, or as `not-written`. A failed change keeps the credential, prints the entry, and exits 2.

Setup prints the entry instead of adding it for `--print-only`, for `--for-user` and `--ssh`, for Claude Desktop, and for Cursor under WSL. Under WSL it also prints the `wsl.exe` form for Windows clients, with commands quoted for PowerShell. The `stendar local mcp` commands report that `stendar mcp setup` replaced them. See [what the setup command changes](https://docs.stendar.com/guides/mcp/#what-the-setup-command-changes).

## Setup and daemon operation

```bash
stendar setup
stendar daemon start
stendar daemon status
stendar doctor
stendar daemon stop
```

`stendar setup` starts the composed daemon and performs first enrollment through the admission descriptor it hands that daemon. No daemon listens for enrollment admission on a socket. In a release build, it first prints a line naming the release's licence, the GNU Affero General Public License version 3 only, with the paths of `LICENSE` and `LICENSE-ADDITIONAL-PERMISSION`. The login passphrase enters through a protected prompt or a secret file descriptor. Setup can create recovery codes and an approval route for the enrolled human. Recovery codes appear once. When setup stops after admission without enrolling, including after Ctrl-C, it cancels its enrollment attempt and stops the daemon it started, so the next run can start at once. Setup leaves that daemon running only when the daemon reports an enrollment that is pending, complete, or in recovery, and prints `The daemon that setup started could not be stopped.` when a stop fails. A SIGINT, SIGTERM, or SIGHUP at any point from the start of that daemon until enrollment completes also stops it, including while setup waits for admission or reads the enrollment state after it. A setup process killed with SIGKILL leaves its attempt pending and its daemon running for up to ten minutes. While a daemon already runs, setup reads no passphrase. It reports `Already initialized.` for an enrolled installation and refuses a pending attempt or a recovery. In every other case it exits `2` with `daemon_running` and names `stendar daemon stop`, then `stendar setup`. `stendar daemon start` exits `2` with `not_set_up` unless the config directory holds a readable enrollment record with a completed enrollment receipt. It reads no passphrase and names `stendar setup` as the next step. When the record `enrollment-receipt.json` cannot be read, the message names its path and says to repair or remove it first. When setup finds the installation already enrolled, it rewrites a record that is missing, cannot be read, or holds no completed receipt or human ID before it reports `Already initialized.`. When setup starts the daemon, the daemon reports the human ID before it confirms its clock. The rewrite keeps every field that still parses, except a receipt that names a different human than the daemon reports, which it replaces. After that, `stendar daemon start` and the commands that log in work again. When the daemon was already running, setup cannot learn the human ID. It keeps the human ID the record holds. When it rewrites the record with that ID, it says the human ID is unverified, and when the record holds none, it says so. Either way it says to run `stendar daemon stop`, then `stendar setup` again, so that setup takes the human ID from the daemon it starts. A human ID longer than 128 characters or with a control character counts as none, because the daemon refuses it, and setup drops it from the record. Until setup takes the human ID from a daemon it starts, with no human ID, `stendar status`, the curated commands that log in, and every client-protocol command run with `--login` exit `2` with `enrolled human unavailable` before they read a passphrase, and `stendar doctor` exits `5` with its `login_refused` part. An unverified human ID that names another human makes those logins fail as rejected authentication. A record rebuilt after it was missing holds no attempt ID, so `stendar setup --receipt` reports that an enrollment attempt identifier is required. When setup cannot write the record, for example because it is a directory, setup exits `2` with `enrollment_record_unwritable`, names the path and, when there is one, the error code, and leaves the enrolled daemon running.

Setup records encrypted-file custody in the installation's configuration, as `custody.json` in the config directory, before it starts the daemon the first time. It offers no other custody mode. When setup starts the daemon, it first asks for an unlock passphrase on a protected prompt, `Unlock passphrase: ` and then `Confirm unlock passphrase: `, or, with `--automation`, reads it from the descriptor that `--unlock-secret-fd <fd>` names. The unlock passphrase decrypts the stored secrets each time the daemon starts. It proves nothing about a human; the login passphrase still does that. Non-interactive setup needs `--unlock-secret-fd` and `--automation`, and setup refuses an empty unlock passphrase or one that is not valid UTF-8 before it records custody or starts a daemon. Setup refuses a login passphrase equal to the unlock passphrase after NFKC normalization with `The unlock passphrase must differ from the login passphrase.` and exit `2`. Before the first daemon start of an installation, setup reads the login passphrase right after the unlock passphrase and refuses an equal one before it starts the daemon, so a refusal leaves no daemon and no custody file and the next run can choose either passphrase again. On an installation that already started once, setup compares after admission, before it sends the login passphrase, cancels its enrollment attempt, and stops the daemon it started. For that comparison setup keeps a digest of the unlock passphrase, and on a first start the login passphrase it read early, in memory only, and wipes both before it exits. The daemon also refuses the login passphrase itself, with the same message and exit `2`, when the login passphrase as sent or after NFKC normalization derives, with the custody file's salt, to the key that unlocked custody. It keeps neither the login passphrase nor the key it derived for the comparison. Because the daemon holds only the key derived from the unlock passphrase as entered, it does not catch an unlock passphrase that equals the login passphrase only after NFKC normalization, such as one typed with full-width letters.

`stendar daemon start` asks for the unlock passphrase on a protected prompt, `Unlock passphrase: `, or, with `--automation`, reads it from `--unlock-secret-fd <fd>`. Without a terminal and without that descriptor it exits `2` with `terminal-required` and starts nothing. Setup and `stendar daemon start` hand the unlock passphrase to the daemon on an inherited file descriptor. The daemon reads that descriptor once and closes it. No argument, environment variable, log line, or result carries the unlock passphrase. The daemon reads the custody mode from `custody.json` and fails closed at startup when the record is missing, unreadable, or names a mode it cannot use. It no longer reads `STENDAR_LOCAL_RUNTIME_SECRET_STORE` or `STENDAR_LOCAL_RUNTIME_SECRET_STORE_PASSPHRASE`. The launcher watches the daemon it spawns. When the daemon exits before it becomes reachable, `stendar daemon start` reports the exit at once. The daemon hands the launcher a closed reason code on a startup-failure descriptor, with no message, path, or stack. A wrong unlock passphrase reports `unlock passphrase rejected` and exits `2`. Every other failed start exits `3` with the code in the result's `code`: `custody_file_missing`, `custody_unavailable`, `installation_occupied`, `legacy_state_layout`, `migration_blocked`, `lineage_mismatch`, `database_files_refused`, `socket_in_use`, or `socket_not_private` from the daemon, and `untyped` when the daemon exits without a code. `custody_file_missing` means the encrypted custody file is gone after a start published the installation identity. A missing `custody.json` reports `custody_unavailable`. The launcher types its own failures: `release_files_missing`, with the path it could not find, when a file the release ships is missing beside the program, or the `local-runtime` package is missing from a build from source, `socket_in_use` when a program answers on the daemon socket while nothing holds the daemon lock, `start_in_progress` while another start holds the start lock, `start_lock_unavailable` when the start lock cannot be taken for another reason, `start_lock_release_failed` when it cannot be removed afterward, and `readiness_timeout` when the daemon does not become reachable in time. A refused directory adds `reason: "directory_refused"` to the refusal. The run record stores the code, except for a `socket_in_use` that the launcher reports itself, `start_in_progress`, `start_lock_unavailable`, `start_lock_release_failed`, and `directory_refused`, and `stendar doctor` shows its step. A start that fails before a daemon process exists records no process ID.

`stendar daemon start --locked` starts a daemon that holds no secret, so it reads no passphrase and refuses `--unlock-secret-fd` and `--automation`. The launcher sets `STENDAR_START_LOCKED=1` only in the daemon's environment and strips it from its own. The locked daemon opens only the lock file `occupancy.sqlite`, binds no socket, and writes an owner-only lock marker beside the socket path, such as `runtime-locked` beside `runtime.sock`. The daemon records its own run and tells the command when it is locked. The command then reports `locked`, or `already-locked` when the run state is already `locked`. It refuses a daemon that already runs unlocked with `running_unlocked` and exit `2`, before it reads input and without touching that daemon. The run state is `locked` while the recorded process still runs and the marker is a regular file that the daemon's account owns and that only it can write. MCP returns `runtime_locked` with `stendar daemon unlock` for that state. A plain `stendar daemon start` refuses a locked daemon with `runtime_locked` and exit `2`. `stendar daemon unlock` on a user installation takes the start lock, reads the unlock passphrase from the terminal only, stops the locked daemon, and starts it unlocked. Before it reads the passphrase it takes the run state from the run record, the lock marker and an authenticated liveness answer. It reports `already-unlocked` only when the daemon answers, since that answer wins over the run record, and names no process ID; `not_running` with exit `2` when it holds the daemon lock itself and nothing is on the socket, `not_responding` with exit `3` when the recorded process runs without answering or a marker, and `daemon_unconfirmed` with exit `3` when something else is or may be in the way. If the locked process exits after the passphrase is read, it still starts the daemon unlocked. When that start fails, it starts the daemon locked again and reports `unlock-failed` with the start's `reason` and `detail` and `relocked`, plus `relockReason`, `relockDetail`, the `runState` checked afterwards and `nothingRuns` when the locked start fails, including a file or process error while it starts, and exits `2`. When that check itself fails, `runState` is `unknown` and `runStateDetail` gives the error, and the reasons for both failed starts stay in the result. `nothingRuns` is `true` only when the command holds the daemon lock itself and nothing is on the socket. Otherwise the message points to `stendar doctor` instead of saying that nothing runs. The result carries the reason because the locked restart replaces the run record that doctor reads.

On Linux, setup and `stendar daemon start` refuse a state or config directory on a `drvfs`, `9p`, or `virtiofs` mount, such as the WSL drive mount `/mnt/c`. They also refuse a mount whose source or options name a Windows drive or share. Those mounts cannot hold owner-only permissions. The refusal exits `2` and names the directory and the mount. Choose a directory in the Linux file system and set `STENDAR_LOCAL_RUNTIME_STATE_DIR` or `STENDAR_LOCAL_RUNTIME_CONFIG_DIR` to it. The CLI detects WSL from the kernel release. Under WSL, setup prints the `instanceIdleTimeout=-1` setting for the `[general]` section of `%USERPROFILE%\.wslconfig`. With it, every WSL distribution stays running and keeps its memory until `wsl --shutdown` or a Windows restart. The setting needs WSL 2.5.4 or later. Setup runs `wsl.exe --version` from the `C:` drive through WSL interop and, when WSL is older or its version cannot be read, says to update or check it.

`stendar daemon status` reports the daemon's run state: `running`, `locked`, `never_started`, `not_started_since_restart`, `stopped`, `exited_unexpectedly`, `failed_to_start`, `not_responding`, `record_unreadable`, or `unknown`. A daemon that answers liveness is `running`. Otherwise the state comes from the daemon lock and from the run record, which each daemon writes when it starts and which stop, start and setup complete when it ends. A daemon stopped with `stendar daemon stop` stays `stopped` after a reboot. Any other recorded state from before a reboot reports `not_started_since_restart`. The result also says whether the host boot ID is `known` or `unknown`. When it is unknown, status cannot tell a restart from an exit. No command deletes the run record, and the next successful start replaces it. When a process that the run record does not name holds the daemon lock, when the lock file cannot be opened, or when something may hold the daemon socket but the liveness check fails, status reports `unknown` with the reason in `runStateDetail`. When the liveness check fails that way but the recorded process still runs, status keeps `locked` or `not_responding`, and `not_responding` gives the reason. Status exits `3` for `record_unreadable` and `unknown`, and `0` for every other state.

`stendar daemon stop` and `stendar daemon start` treat a daemon recorded under a different known boot ID as not running, so stop sends it no signal and start launches a new daemon. Every command that says that no daemon runs, or that changes what a daemon uses, first takes the lock on `occupancy.sqlite` that each daemon holds while it runs, and keeps it until its work ends or just before it spawns the daemon. `DaemonHold` in `@stendar/client-protocol/no-daemon` is the only way to it, for the service's lock too. Each question about a daemon has the answers no, yes and cannot tell, and a command gets that lock only when every answer is no. Each write to what a daemon uses checks first that the file at the lock's path is still the one that the command holds. A command that loses the lock before its work ends or before it spawns the daemon spawns nothing and says that it could not rely on the lock. `daemon-occupied.ts` words that report from the record that the hold keeps, and says what Stendar did and saw, without a reason that it does not know. `installation-changes.ts` is the one module that changes the installation. The host that a command gets can only ask the system questions, a launch turn starts one daemon process, and a lint rule keeps file writes, started programs and signals out of the command modules. Before it starts the system service, a command removes a lock marker that an earlier daemon left. `path-look.ts` in `@stendar/client-protocol` looks at each path that decides whether a daemon runs. It answers absent, present or unreadable, and only a missing file or directory counts as absent. A lint rule refuses any other look, and lists the modules that never look for a daemon, each with its reason. A stop that waits for its daemon to end looks again instead, until its wait is over. When another process has the lock, the file cannot be locked, or something answers or may answer on the daemon socket, stop, start and unlock exit `3` with `daemon_unconfirmed`, setup exits `4`, and install and uninstall refuse. Start reports a socket that answers as `socket_in_use`. Each names the process or file and the step that clears it, and signals nothing that the run record does not name. When another daemon takes the lock between that release and the spawned daemon's own attempt, start reports `installation_occupied` and leaves the other daemon running. When either boot ID is unknown, they compare only the process ID and start ticks. Setup, stop, and start share one start lock. While another setup, stop, or start holds it, stop reports `unavailable` with `another daemon start is in progress`, start reports `start_in_progress`, both exit `3`, setup exits `4` with the same text, and stop sends no signal. When the start lock cannot be taken for another reason, stop and start exit `3` with `start_lock_unavailable` in the result's `code`, start nothing, and send no signal. When the lock file holds no valid process ID, the message names that file. For an error with an error code, such as a filesystem without hard links, the message is `daemon start lock could not be taken` followed by the code, such as `(EPERM)`. When this account may not look into the state directory, the message adds the step. `closedDirectoryOver` in `path-look.ts` finds the directory that is closed, which can be one above the state directory or behind a link, for every command that meets this. The step is to switch to the account that owns that directory, or to repair it when this account owns it. Setup exits `4` with the same message, or `3` when it may not even look for the database there, with that step too. The state directory must support hard links. When the start lock cannot be removed after the command's work, stop and start exit `3` with `start_lock_release_failed` in the result's `code` and the message `daemon start lock could not be released` followed by the error code, such as `(EIO)`, and a pointer to `stendar daemon status`. Setup exits `4` with that message. This result replaces the command's own result, so a daemon may have started or stopped. When setup kept a daemon before the release failed, its cleanup still stops that daemon. While the lock file names setup's own process, cleanup uses that lock and tries once more to remove it. Otherwise cleanup takes the lock as usual. When another process holds the lock, cleanup sends no signal, and like any failed cleanup stop it reports `The daemon that setup started could not be stopped.` When that daemon has exited but something else is in the way, cleanup says so and names the step. Unless that second removal succeeds, the lock file stays until the next setup, stop, or start reclaims it after the command exits. A lock that another process replaced is left in place. A daemon that cannot write its run record starts all the same and logs that. When a command cannot record how a daemon ended, it warns that `stendar daemon status` may show an older run, and its result stays the same. Stop also gives the reason in `historyDetail`. When the daemon that setup spawned does not answer enrollment admission or does not become ready, setup stops it, records `failed_to_start` with `readiness_timeout`, or with the daemon's code when it exited, and exits `4`. To stop a daemon they spawned, start and setup send SIGTERM and wait up to ten seconds for it to exit. If it still runs, they send SIGKILL and wait up to ten more seconds before they report the result. They hold the start lock until that stop ends.

`stendar doctor` prints the doctor report on stdout: `{"kind":"doctor","parts":[...]}`. Each part has its `kind`, `state`, a typed `cause`, and `needsAction`, and a part with a next step carries one `step`. The host checks come first and need no daemon: the Node version against this package's `engines.node`, the platform, the trust record, the installation layout and any directory override, a state or config directory on a Windows drive mount, and the run state that `stendar daemon status` reports. Under WSL they add the distribution, the Linux user, and the keep-alive setting. A reported value, such as the Node version or the Linux user, sits in the part's `subjectLabel`. A trust record that does not exist yet needs no action, because the run state gives the step. A daemon that failed to start adds a `start_failure` part whose cause is the typed reason. When the daemon answers liveness, doctor logs in as the enrolled human and appends the human view of `doctor.read`. A login that does not complete adds the `login_refused` part. The human view adds one `messaging_channel` part for an open messaging channel, with its state, the decision mode in `subjectLabel`, the seconds since its last successful poll in `ageSeconds`, and any conflict as its cause. The agent view never includes it. Under WSL, doctor reads `.wslconfig` from the Windows profile folder, which it finds by running PowerShell from the `C:` drive through WSL interop, with no shell and a 10-second limit. It prints the location as `%USERPROFILE%\.wslconfig`, never as a path. When `.wslconfig` has the keep-alive setting, doctor also runs `wsl.exe --version` from the `C:` drive the same way, because WSL before 2.5.4 ignores the setting.

On the agent's own computer profile, stderr starts with the install profile lines. Stderr then carries one line for each part that needs action, then the notice `Review this report before you send it to anyone.` Doctor exits `0` only when it read the daemon's parts and no part needs action. Otherwise it exits `5` and prints the report as the `result` of the `{"requestId", "result"}` envelope. Right after a daemon restart, the login can be refused until the clock leaves its stability window of about one minute, so doctor exits `5` until then. Doctor deletes no file, and it shows no diagnostic entries.

`stendar status` reports whether the daemon is reachable. Before enrollment it prints the enrollment state, writes `not enrolled` on stderr, and asks for no passphrase. After enrollment it asks for the login passphrase and also reports the clock state.

A command that needs a human session asks for the login passphrase, or reads it from `--secret-fd <fd>`, and logs in for that command. The session lasts ten minutes by default. The CLI keeps the session key in memory for the command process. A daemon restart invalidates the session.

## Credentials, requests, and routes

When stdout is a pipe or a file, or with `--json`, a command prints each result as one JSON line on stdout. When stdout is a terminal, it shows the same result one field per line, as `name: value`, with lists and objects nested under their name. Names, codes, and values keep their JSON spelling. A name or text value that holds a space, a quote, a backslash, or a character outside printable ASCII, or that is spelled like a JSON number, `true`, `false`, or `null`, or starts with `[` or `{`, shows in double quotes with JSON escapes. Empty text shows as `""`. The rest of this file writes results in their JSON form. A curated command that succeeds prints its result alone. A curated command that exits non-zero prints the envelope `{"requestId", "result"}` instead. `requestId` is the ID of the last request the command sent to the runtime, or a generated `req_` ID when the command failed before it sent one. The exit codes are `2` for a rejection, `3` for a protocol error such as a wrong login passphrase, `4` when the runtime socket is unavailable, and `6` when a change may still complete after the daemon failed to answer it. A retired command exits `2` with its retired result in the envelope.

The daemon may have started a change before it answered `500 MALFORMED_RESPONSE` or `503 REQUEST_TIMEOUT`. When a curated command gets either answer to an operation that is not a read, it prints `outcome-unknown` with the code, the operation ID and the idempotency key, or `null` when the operation has none, and exits `6`. A connection to the daemon that is lost after the command sent such an operation reports the same way with the code `CONNECTION_LOST`. Any other failure that leaves no answer after the command sent the operation reports the same way with the code `ANSWER_LOST`. Stderr says that the change may still complete. A connection that fails before the command sent the request exits `4`, and stderr says that the request was not sent, so it changed nothing. When the operation keeps an idempotency record and the command sent it a key, stderr also prints the `stendar operation-recover <operation> <idempotency-key> --login` command that checks it. For any other operation, stderr names the command's own check, such as `stendar emergency list` after `stendar emergency stop`. After `stendar recovery-codes invalidate`, stderr names the set ID and version it asked to invalidate, `stendar recovery-codes show` as the check, and `stendar recovery-codes invalidate --set <set-id>` to invalidate that set only while it is still active, and it says not to run `stendar recovery-codes invalidate` without `--set` to find out, because after a replace that invalidates the new set. When the answer that was lost belongs to the begin or accept step of a request that the command created itself, as in `stendar credential issue`, `stendar emergency authority`, `stendar standing-authorizations request`, `stendar policy request`, `stendar valuation parity request-on` and `stendar capability-controls enable-live`, the result also carries `requestId`. Stderr then says not to run the command again, because that creates a second request and accepting both makes the change twice. It names `stendar requests show <request-id>` to check the request and `stendar requests decide <request-id> --accept` to accept it if it is still pending, and it says that the change can still complete for up to 2 minutes, while the request's decision challenge lives. When the lost answer belonged to the accept of a credential request, in `stendar credential issue` or `stendar requests decide --accept`, stderr also names `stendar requests receipt <request-id>`, which prints the exact ID of a credential whose secret the command did not print, so you can revoke it with `stendar credential revoke <credential-id>`. While the receipt says `pending`, revoke nothing. A lost answer from an earlier step, such as the routing retry before an accept, or from the accept of a request that issues no credential, names only the request check. `stendar requests decide`, `stendar connections fulfill` and `stendar connections decline` carry the request ID they acted on in `requestId` too, and stderr names it. When running the command again is harmless, as for `stendar audit export`, `stendar recovery-codes replace` or `stendar emergency self-stop`, stderr says to run it again. After `stendar exchange plan`, stderr says that a stored plan stays inert and moves no money, that running the command again stores another plan, and to propose only a plan ID and digest that a command printed. Every other check says to run the command again only if it did not take effect. `stendar invoke` reports a lost answer the same way for any operation whose description does not name a read state effect, and names `stendar operation-recover` when the operation keeps an idempotency record. Otherwise it says not to invoke the operation again to find out, because a second invoke can make the change twice. `stendar recover` reports a lost answer from its recovery step with the attempt ID. Given the client key it used, `stendar recover --receipt` checks the attempt. Without it, stderr says to check whether the replacement login passphrase logs in. Run the same `stendar recover` again, with the same recovery code, only if the recovery did not take effect. `stendar setup` reports a lost enrollment completion that left no receipt the same way. Running `stendar setup` again checks it: when the enrollment completed, setup answers `Already initialized` and enrolls no second human. If that enrollment created recovery codes, they were in the lost answer, so replace them with `stendar recovery-codes replace`. When the receipt shows that the enrollment completed and created recovery codes, setup records the enrollment and finishes the steps that follow it, such as starting the system service, then exits `2` with `recovery_codes_not_shown`, and names `stendar recovery-codes replace`, because the codes were only in the lost answer. When setup cannot write the enrollment record, it uses the failure code `enrollment_record_unwritable` instead and also names the record and how to repair it. If one of the steps after the enrollment fails, setup reports that failure instead, and stderr still says that the codes were never shown and names the replace command. `stendar mcp setup` reports a lost answer the same way and writes no credential file. After its begin or accept step, stderr names `stendar requests show <request-id>` and `stendar requests decide <request-id> --reject` while the request is still pending. After its accept step, it also names `stendar requests receipt <request-id>`, which prints the exact ID of the agent credential if the request was accepted, and `stendar credential revoke <credential-id>` to revoke it before you run setup again. After its begin step, it says that no credential was issued. When setup cannot tell whether it revoked the credential the file held before, it exits `6` and names `stendar credential list` and `stendar credential revoke <credential-id>` to check and finish the revoke. `stendar messaging telegram connect`, at its connect or confirm step, and `stendar messaging telegram decisions` also report `outcome-unknown`, exit `6`, and name `stendar messaging status` as the check. A refusal that the daemon sends before it runs the operation, such as `429 RATE_LIMITED`, still exits `3`. Connections commands retry a change once with the same idempotency key. When either try got `500 MALFORMED_RESPONSE` or `503 REQUEST_TIMEOUT`, they report that code this way even if the other try was refused or lost. When a try lost its connection after it sent the change and the other try was lost or refused too, they report `CONNECTION_LOST` the same way.

```bash
stendar credential issue --kind agent --name reader --scope audit:read
stendar credential issue --kind agent --name reader --scope audit:read --expires-in 30d
stendar credential list
stendar credential revoke <credential-id>
stendar requests list
stendar requests show <request-id>
stendar requests receipt <request-id>
stendar requests decide <request-id> --accept
stendar routes list
stendar routes set global --primary self
stendar routes history global
```

Credential issuance uses the control-change and human-decision path. The credential secret appears once, on stderr when stderr is a terminal or on the descriptor that `--output-fd <fd>` names. `credential issue` and `requests decide --accept` of an issuance accept `--output-fd`. Without a terminal or `--output-fd`, both exit `2` before they create, route, or decide the request. If the secret cannot be shown after acceptance, the command exits `3` and prints the credential ID with `stendar credential revoke <credential-id>`. Revoke that credential and issue a new one. The JSON receipt does not contain the secret. A revoked credential fails on its next request. A create request that the runtime refuses prints the rejection as the envelope `result` and exits `2`. When a name, scope, or document field looks like a credential, key, or recovery code, the rejection lists each flagged field in `fieldIssues` with the code `SECRET_MATERIAL_SHAPED`, and stderr names the field, such as `proposal.displayName`, without repeating its value.

`--expires-in <duration>` is optional. The duration is a positive whole number followed by `m` for minutes, `h` for hours, or `d` for days. The CLI turns it into an expiry date when it sends the request. For any other value, the CLI exits `2` with `INVALID_DURATION` and creates no request. Without `--expires-in`, the runtime sets the expiry to the time it creates the request plus 90 days. The request stores that date, the approver sees it in the decision prompt, and the issued credential expires on exactly that date. The 90 days count from the request, not from approval. A credential approved a day after its request expires 89 days after issue. A request that no one decides within 24 hours expires. The runtime refuses to issue a credential that expires more than 365 days after issue.

If setup declined the global route, credential issuance remains pending. Set the route, list the request, and decide it as the authenticated human.

## Connections

```bash
stendar connections add coinbase --label "Coinbase main"
stendar connections requests --limit 20 --cursor <cursor>
stendar connections fulfill <requestId>
stendar connections decline <requestId>
stendar connections list --limit 20 --cursor <cursor>
stendar connections show <connectionId>
stendar connections refresh <connectionId>
stendar connections disconnect <connectionId>
stendar books balances --connection <connectionId> --limit 50 --cursor <cursor>
```

`connections add coinbase` creates, claims, and fulfills an enrollment request in one interaction. `requests`, `fulfill`, and `decline` answer an agent's request. `list`, `show`, `refresh`, and `disconnect` manage connections, and `books balances` lists the balances that observations publish. Each command needs a human login and accepts `--secret-fd <fd>` for the login passphrase. `add coinbase` and `fulfill` read the key from the terminal prompt, from stdin when the login passphrase comes from `--secret-fd`, or from `--key-fd <fd>`. No flag or environment variable carries the key. The [connections guide](https://docs.stendar.com/guides/connections/) and the [Coinbase guide](https://docs.stendar.com/guides/coinbase/) describe each step.

## Proposals and financial controls

```bash
stendar proposals --help
stendar actions --help
stendar restart-hold --help
stendar standing-authorizations --help
stendar policy --help
stendar emergency --help
stendar approval-settings --help
stendar books --help
```

The [financial controls guide](https://docs.stendar.com/guides/financial-controls/) describes each group, and the sections below list their commands.

## Recovery codes and audit

```bash
stendar recovery-codes show
stendar recovery-codes replace
stendar recovery-codes invalidate --set <set-id>
stendar recover
stendar audit read --limit 10 --cursor <cursor>
stendar audit verify
stendar audit export
```

`stendar recovery-codes show` prints the active set's ID, version and remaining code count. Replacing recovery codes displays the new set once and invalidates the old set. `stendar recovery-codes invalidate --set <set-id>` invalidates that set only while it is the active set. Otherwise it changes nothing, says that the named set is already invalid, and exits `2`. Without `--set`, it invalidates whichever set is active. `stendar recover` replaces the named login passphrase authenticator after a valid recovery-code ceremony. It does not reuse an existing human session. It asks for the replacement login passphrase twice at the terminal, or, with `--automation`, reads it once from `--replacement-fd <fd>`.

`stendar audit read` reads one page of audit records. `--limit` accepts 1 to 50 and defaults to 50. Any other limit exits `2` before the command connects. Pass the page's `nextCursor` as `--cursor` to read the next page. A cursor works only for the caller that received it and expires after ten minutes.

Audit export writes a derived JSONL copy and a signed evidence manifest. Export failure does not make the audit chain unreadable or stop later audit appends.

## Messaging channels

```bash
stendar messaging telegram token replace --bot-token-fd <fd>
stendar messaging telegram disconnect
stendar messaging status
```

`stendar messaging telegram token replace` replaces the bot token of the active Telegram messaging channel with a new token for the same bot. It reads the token without echo, or from the descriptor that `--bot-token-fd` names, and never from an argument or the environment. The channel keeps its account and decision settings, and the previous token leaves custody. When Telegram still accepts the previous token, as it does when you pass the same token, the command warns that anyone who holds that token can still read and edit the bot's messages.

A 409 from Telegram's `getUpdates`, or a webhook that `getWebhookInfo` reports, means someone else holds the bot token. Stendar then records a conflict on the channel, removes the buttons from its messages, and pauses Telegram decisions until a token replace clears it. `stendar messaging status` prints the conflict and writes its one next step on stderr: revoke the token in `@BotFather` and run `stendar messaging telegram token replace`. A conflict before you confirm the Telegram account ends the connect, and `stendar messaging telegram connect` reports it.

`stendar messaging telegram disconnect` ends the active channel, removes the buttons from its open messages, and deletes its bot token from custody. For a channel that is still connecting, it cancels the connect. When the connection to the daemon drops before a disconnect or token replace replies, the command reads the stored channel instead, for up to 30 seconds. It reports the disconnect or replace when the stored state shows it. Otherwise it prints `disconnect-unconfirmed` or `replace-unconfirmed` with the stored state and exits `6`, and stderr says that the change may still complete and names `stendar messaging status` as the check. Each token replace sends a new replace request ID, and the daemon stores the ID of the last replace that committed on the channel as `credentialReplaceRequestId`. A replace counts as shown only when the stored channel is active and holds this command's own ID. A conflict, a decision mode change, or another token replace in that time prints `replace-unconfirmed` and exits `6`. After a lost token replace reply it always prints the previous-token warning.

## Support bundle

```bash
stendar support-bundle <file>
```

`stendar support-bundle` writes one new file, with mode `0600`, at the path you name. It holds the release version, the platform, the `stendar doctor` report, the newest 200 daemon log lines run again through the shared log redaction, and the event types and times of the newest 50 audit records, without amounts, addresses, or account identifiers. When the daemon answers liveness, it logs in as doctor does, under the same terminal rule, and reads `doctor.read` and `audit.read` in one session. When the daemon is down or the login is refused, the audit section says `not_read` with the reason. It refuses a path that exists with exit `2`, and exits `3` with the error code when it cannot create the file. Stdout carries the `support-bundle-written` result, and stderr says what the file holds, that Stendar sent nothing, and that you may email it to support@stendar.com. The command opens no network connection.

## Look up a disclosure failure

```bash
stendar diagnostics show <reference>
stendar diagnostics clear
```

A `DISCLOSURE_FAILED` result from `stendar invoke` or `stendar query` exits `2` and names its reference on stderr. `diagnostics show` prints the local entry for that reference, which names the operation, the output schema, the failure phase, and the output field paths without any refused value. `diagnostics clear` deletes the local diagnostics file and the daemon's stderr logs. The daemon keeps the newest 1,000 entries in `diagnostics.v1.jsonl` in the state directory, readable only by your OS account, and also writes each entry to its stderr log. See the [CLI guide](https://docs.stendar.com/guides/cli/) for exit codes and redaction.

## Actions and the restart hold

```bash
stendar actions list --state scheduled --limit 20
stendar actions show <action-id>
stendar actions cancel <action-id>
stendar restart-hold show
stendar restart-hold set --on
stendar restart-hold set --off
```

`actions cancel` sends a fresh idempotency key and request ID with each run. `restart-hold set` reads the current hold and sets it against that version, so a concurrent change returns `version_conflict`.

## Proposals

```bash
stendar proposals list --limit 20
stendar proposals decide <action-id> --approve --approval-validity 30m
stendar proposals decide <action-id> --approve --pin-policy --approval-validity no-expiry
stendar proposals decide <action-id> --request-changes
stendar proposals decide <action-id> --reject
stendar proposals review
stendar proposals retry-routing <action-id>
```

`proposals list` shows the pending proposals assigned to you with their decision material. `proposals decide` takes exactly one of `--approve`, `--request-changes`, or `--reject`. Only `--approve` accepts `--pin-policy`, which keeps the evaluated policy revision, and `--approval-validity`, which takes `no-expiry` or a whole number of minutes, hours, or days such as `30m`, `4h`, or `2d`. Without `--approval-validity`, the configured approval setting applies. The command finds the proposal in your assignment list and begins a fresh decision challenge bound to that material. With `--approve`, it checks that the challenge's prompt names the same action, plan, and decision material as your assignment list, shows that material on the terminal, and approves only after you type `yes`. `--approve` refuses `--automation` and `--secret-fd`, so the login passphrase is typed at the terminal. Unless stdin and stderr are both a terminal, `--approve` prints `proposals-decide-declined`, exits `2`, and makes no decision call. The command then signs the challenge and prints only the decision result. A proposal that is not in your list prints `unknown`.

`proposals review` logs in once, reads at most ten pages of the proposals assigned to you, and walks them oldest first. It shows each proposal's listed material, after checking it against its digest, and reads one answer: `yes` approves, `reject` rejects, `changes` requests changes, and any other answer of up to seven characters skips. A skip begins no challenge. After a deciding answer, it reads the assignment list again, stopping at the page that holds the proposal, and skips the proposal unless its versions and material are unchanged. It then begins a decision challenge, checks that the challenge's prompt carries the material it showed, and signs that challenge. Approvals send no pin and no approval validity. A changed, ended or stale proposal is skipped, and so is a `challenge_expired`, `policy_denied` or `emergency_stop` result. `authentication_required`, an `AUTHENTICATION_REJECTED` or `AUTHENTICATION_REQUIRED` refusal of the login session, `clock_uncertain`, Ctrl-C, Ctrl-D, `no` at a page prompt, a longer answer, a key that does not print, and a terminal refusal stop the run with exit `2`. A malformed daemon answer, including a begun prompt that does not carry the shown material, stops it with exit `3`, and a refused assignment read or any other failed request stops it too. A malformed answer to a decision it sent says that decision's outcome is unknown and names `stendar actions show` for it. Each stop says how many proposals it decided. An outcome-unknown decision stops the run and names `stendar actions show` for that action. It needs a terminal on stdin and stderr, and refuses `--automation` and `--secret-fd`. When it finishes, or stops with exit `2`, it prints one `reviewed` summary.

`proposals retry-routing` reads the action and retries routing against that version, for a proposal that has no assignment yet.

## Emergency controls

```bash
stendar emergency list
stendar emergency authority --capability resume --scope global
stendar emergency stop --scope workspace:<workspace-id>
stendar emergency resume --scope workspace:<workspace-id>
stendar emergency self-stop --principal-kind agent --principal-id <principal-id> --disable
stendar emergency revoke-authority --capability resume --scope global
```

`--scope` takes `global`, `workspace:<id>`, `connector:<bindingId>`, or `self:<agent|automation>:<principalId>`. A human holds no emergency authority until `emergency authority` grants it. That command creates an emergency-authority request and, when the route assigns the request to you, accepts it in the same session. Otherwise it prints `emergency-authority-pending` with the request ID. `emergency stop` and `emergency resume` send a fresh idempotency key and request ID with each run. `emergency revoke-authority` revokes your own active emergency authority for that capability and exact scope and prints `revoked` with the count. `--human <humanId>` revokes another human's grant instead. When no matching grant is active, it prints `none_active` and exits 2.

Every agent and automation can stop itself by default. `emergency self-stop` takes exactly one of `--enable` or `--disable`. Without `--expected-version`, it retries once against the current version after a `version_conflict`. With `--expected-version`, it prints the conflict. When `emergency stop` or `emergency resume` names a `self` scope, or `emergency self-stop` names a principal, and the runtime has no identity record for that principal, the command prints `{ "kind": "unknown" }`, names the unknown agent or automation on stderr, and exits 2.

## Approval settings

```bash
stendar approval-settings show
stendar approval-settings set --key global --validity 30m
stendar approval-settings set --key effect_type:exchange --validity no-expiry
stendar approval-settings set --key effect_type:exchange --validity default
```

`approval-settings set` takes `default`, `no-expiry`, or a whole number of minutes, hours, or days. `default` clears the override for that key, so an effect type falls back to the global setting and the global key falls back to the built-in fifteen minutes. The command reads the current settings and writes against the version stored for that key, so a concurrent change returns `version_conflict`.

## Standing authorizations

```bash
stendar standing-authorizations list
stendar standing-authorizations list --limit 20 --cursor <cursor>
stendar standing-authorizations request --file grant.json
stendar standing-authorizations revoke <id>
```

`standing-authorizations list` prints one page of grants, newest first, as one result and exits `0` on `listed`. `--limit` and `--cursor` are optional, and the command sends only the ones you give. The runtime accepts a limit from 1 to 100, returns at most 50 grants when you omit it, and returns fewer when a page would exceed its 64 KiB output bound. Pass the page's `nextCursor` as `--cursor` to read the next page. A cursor works only for the caller that received it, expires after ten minutes, and does not survive a daemon restart. The runtime answers any other limit or cursor with `invalid-request` or an invocation rejection, and the command exits `2`.

`standing-authorizations request` reads one JSON object of at most 16,384 bytes from `--file` before it connects. You choose every limit. The file must name `perActionNotional`, `rollingNotional`, and `rollingCount`, and the command refuses a file without one and names the missing field. A file without `expiry` gets an `at` expiry 30 days from now. A grant that never expires needs `{"kind":"no_expiry"}` written in the file. The command passes the document to the runtime otherwise unchanged, and the runtime validates it. Before it creates the request, the command prints a permission interrupt to stderr. The interrupt lists every limit and filter and the expiry, with its exact end date, time, and zone. It shows each account, instrument, and binding on its own labelled row, such as `Account: "..."`, at most eight per list followed by a row that counts the rest. Next come one summary row per list, such as `Accounts: any` or `Accounts: 3 listed above`. After them come the sides, postures, limits, and expiry, and last the effect, subject, and workspace, next to the prompt. Those names and IDs appear as quoted strings with every character outside printable ASCII escaped. Each row that holds one fits in 80 columns, and a name or ID too long for its row is shortened to its start, `...`, and its end, so two long values that share a start and an end look the same. So on a terminal at least 80 columns wide, a name or ID cannot add a line, hide one, or push the terms after it off the screen. A limit with a very long amount or window can wrap, but it holds only digits and fixed words. The interrupt ends with `Any agent with a shell on this OS account can use this standing authorization.` Each `unbounded` limit needs its own confirmation. At a terminal, you type `no per-action limit`, `no rolling notional limit`, or `no rolling count limit`, and then `yes`. Without a terminal, the command refuses with `NO_LIMIT_CONFIRMATION_REQUIRED` unless you pass the matching `--confirm-no-per-action-limit`, `--confirm-no-rolling-notional-limit`, or `--confirm-no-rolling-count-limit`. An agent with a shell can pass these flags too. `requests decide <id> --accept` exits `3` as a malformed response, and decides nothing, when a standing-authorization request has no document it can show. Otherwise it needs a terminal, because an agent may have written the request. Without one it shows nothing, says that a person must accept it at a terminal, exits `2` with `requests-decide-declined`, and decides nothing, even with the `--confirm-no-*` flags. At a terminal it shows the same interrupt and asks for the same phrases and `yes`. A `--confirm-no-*` flag passed there replaces that limit's typed phrase. At a terminal, both `standing-authorizations request` and `requests decide` need stderr on the terminal, and the interrupt, each phrase prompt, and the `yes` prompt must fit on one screen together. Each answer counts only when typed after its own prompt appears. When stderr is piped or redirected, the terminal is too small, a resize while a prompt waits leaves the terms unable to fit, or typed input keeps arriving for a full second, with no pause of 50 milliseconds, before the interrupt or a prompt appears, the command says why, prints `command-failed` with `STANDING_AUTHORIZATION_DECLINED`, exits `2`, and creates or decides nothing. `stendar requests show <id>` prints the full request, including any value after the eighth in a list. Before it accepts any request, it reads the request again, and when the proposal differs from the one it read first it exits `2` with `REQUEST_CHANGED` and decides nothing. The command creates a standing-authorization request and, when the route assigns the request to you, accepts it in the same session and prints `standing-authorization-created`. Otherwise it prints `standing-authorization-pending` with the request ID. Before the interrupt it reads which grants and requests already have the document, and when an active grant has it the command creates no request, names that grant, prints `same-terms-grant-active` with the grant's ID in `sameTermsActive`, and exits `2`. The [financial controls guide](https://docs.stendar.com/guides/financial-controls/) describes that path and the pending requests the interrupt names. `standing-authorizations revoke` reads the list page by page until it finds the grant, then revokes against the version listed. An ID absent from every page prints `unknown` and exits `2`. A list page that repeats a cursor it already returned exits `3` as a malformed response.

## Policy

```bash
stendar policy show
stendar policy show --revision 2
stendar policy request --file policy.json
stendar policy request --file policy.json --expected-revision 4
```

`policy request` reads its document under the same file rules. Without `--expected-revision`, it reads the active revision first and requests the change against it. When the active revision has moved on by the time the change is accepted, the decision returns `action_stale`, which the command prints before exiting `2`. It does not retry.

## Books

```bash
stendar books orders
stendar books fills --limit 10
stendar books acquisitions --cursor <cursor>
stendar books fees
stendar books observations
```

Each books command lists one page and exits `0` on `listed`. `--limit` and `--cursor` are optional, and the command sends only the ones you give. The runtime accepts a limit from 1 to 100 and returns at most 50 entries when you omit it. Pass the page's `nextCursor` as `--cursor` to read the next page. A cursor works only for the command and human that received it, expires after ten minutes, and does not survive a daemon restart. The runtime answers any other limit or cursor with `invalid-request` or an invocation rejection, and the command exits `2`.

When the daemon does not serve a curated command's operation, the command prints the discovery result, `operation-unavailable` with the operation ID and any restoring unit and blocker, as the envelope `result` and exits `2`.

`stendar --help` is the command inventory.

## Automation

Every command that logs you in reads the login passphrase at the terminal you opened. A login passphrase piped on standard input or passed with `--secret-fd <fd>` is refused with `terminal-required` and exit `2`, unless the command also carries `--automation`. `stendar doctor` reports that refusal as its `login_refused` part instead. Use `--automation` only for a script you wrote and run yourself. The flag is hidden from `--help`, and no refusal names it.

When an environment variable shows that an AI client such as Claude Code, Codex, Copilot, Gemini CLI, or Cline started the command, Stendar writes a notice line or asks for a typed confirmation before it reads the login passphrase or the unlock passphrase. Before you type a passphrase at the terminal, Stendar writes the notice line `An AI agent may have started this command. Type your passphrase only if you started it yourself.` above the passphrase prompt. A command writes the notice line once, before the first passphrase that you type at the terminal. Stendar then discards anything typed before the passphrase prompt appeared. It does the same before every later passphrase prompt at a marked terminal, including `Confirm login passphrase: ` and `Confirm unlock passphrase: `.

When `--automation` reads a passphrase from standard input or a descriptor, Stendar instead asks you to type `confirm` at the controlling terminal first. `--automation` does not skip that confirmation. A command that reads both passphrases from descriptors asks once. The notice line does not count as that confirmation, so a command that wrote it still asks before it reads a later passphrase from a descriptor. A command with no terminal that can confirm it is refused with `confirmation-required`, and a wrong confirmation is refused with `confirmation-mismatch`. On native Windows, the console is the command's own standard input, so a command whose standard input is not the console refuses at once instead of waiting. The login passphrase prompt, the confirmation, and setup's choice prompts each give up with `terminal-timeout` when they receive no input within 120 seconds. On a terminal that cannot hide typing, the login and unlock passphrase prompts and setup's choice prompts refuse with `terminal-required`. When the terminal itself cannot be read, they refuse with `terminal-unreadable`. Both exit `2`. Setup's choice prompts and the notice line also need stderr on the terminal. When stderr is piped or redirected, a command that would write the notice line says that the terms are shown only on a terminal and exits `2` before it asks for the passphrase. The confirmation and setup's choice prompts need the prompt, any text above the confirmation or choice prompt, and the longest answer to fit on the terminal. When typed input keeps arriving for a full second, with no pause of 50 milliseconds, before the terms, a choice prompt, the confirmation, or a passphrase prompt at a marked terminal appears, Stendar shows none of them, says that typed input kept arriving, and exits `2`.

Setup and `stendar daemon start` read the unlock passphrase under the same rule. `--unlock-secret-fd <fd>` works only with `--automation`. Without it, the option is refused with `terminal-required` and exit `2`, and so is a start with neither a terminal nor `--unlock-secret-fd`. On native Windows, `--unlock-secret-fd 0` with standard input redirected from a file also needs `--automation`.

Never give the login passphrase, the unlock passphrase, or a key to an agent. When an agent asks for one, run the command yourself in a terminal you opened.

## Programmatic use

`createCli` returns a configured Commander program.

```ts
import { createCli } from '@stendar/cli';

await createCli().parseAsync(process.argv);
```

## Configuration

- `STENDAR_LOCAL_RUNTIME_CONFIG_DIR`: optional absolute installation configuration directory.
- `STENDAR_LOCAL_RUNTIME_STATE_DIR`: optional absolute installation state directory.
- `STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE`: optional path of the encrypted secret file. A relative value resolves against the state directory.

On Linux, a system install takes precedence over both directory overrides. For a per-user Linux release, the config directory defaults to `$XDG_CONFIG_HOME/stendar` and the state directory to `$XDG_STATE_HOME/stendar`. When unset, `XDG_CONFIG_HOME` and `XDG_STATE_HOME` default to `~/.config` and `~/.local/state`.

If the config directory contains `install-profile.json`, Stendar uses its `stateDirectory` field in place of the default. At runtime, an absolute path in `STENDAR_LOCAL_RUNTIME_STATE_DIR` overrides both the recorded directory and the default. Stendar rejects a profile record without `stateDirectory` even when you set the override.

Unset `STENDAR_LOCAL_RUNTIME_STATE_DIR` before you change profiles with `stendar setup`. With the override set, setup refuses the change and exits `2` without writing `install-profile.json`. This also applies when you select `agent-computer` on a fresh install.

On a fresh install, `stendar setup --profile agent-computer` records `~/stendar/state`. If you already have state, setup keeps it in its current directory.

`stendar install` uses `XDG_DATA_HOME`, which defaults to `~/.local/share`. The CLI reads these values from its own environment. It does not read a `.env` file from its working directory.

## Client protocol

These commands talk to a local runtime that is already listening. They do not start the daemon.

```bash
stendar capabilities
stendar describe <operation>
stendar invoke <operation> --input <json> --contract-version <n> --input-digest <sha256> --output-digest <sha256> --contract-digest <sha256>
stendar query <kind> --contract-version <n> --contract-digest <sha256>
stendar operation-recover <operation> <idempotency-key>
stendar wait <recordType>:<recordId> --after <version> --for <duration>
```

Add `--login` to establish a human session from a login passphrase prompt. Otherwise pass a non-human credential on stdin or with `--secret-fd`. These commands reject `--passphrase`, `--secret`, `--password`, `STENDAR_PASSPHRASE`, `STENDAR_SECRET`, `STENDAR_PASSWORD`, and `STENDAR_LOCAL_RUNTIME_SECRET_STORE_PASSPHRASE`. `--request-id` pins the envelope identifier.

Stdout is an envelope with the request id and, where the command has one, the idempotency key. That envelope is written for success, rejection, protocol error, and connection failure. Stderr is human text. Exit codes are 0 for success, 2 for rejection, 3 for a protocol error, 4 for connection failure, and 6 when a change may still complete. A connection that fails before the request was sent exits 4 and says that the request changed nothing. A connection lost after `stendar invoke` sent a change reports `outcome-unknown` with the code `CONNECTION_LOST` and exits 6. A read whose connection is lost after it was sent exits 4 and says that the connection to the daemon was lost before it answered. A missing or mismatched trust record says to repair the installation trust record. A missing socket says the runtime socket is unavailable. Neither message suggests sending the login passphrase to the endpoint.

For a per-user Linux install, look for `installation-trust.json` in the [config directory](#configuration) and `ipc/runtime.sock` in the state directory. Darwin and Windows use the Stendar application directory by default. You can override either directory with an absolute path in `STENDAR_LOCAL_RUNTIME_CONFIG_DIR` or `STENDAR_LOCAL_RUNTIME_STATE_DIR`.

If the socket path exceeds 107 bytes on Linux or 103 bytes on Darwin, Stendar uses `/tmp/stendar-<uid>/<digest>.sock`. The root stays `/tmp` regardless of `TMPDIR` or `XDG_RUNTIME_DIR`. The digest is the first 16 hex characters of the SHA-256 hash of the resolved state directory path. To find the same socket, `stendar`, the daemon, and the MCP server must resolve the same state directory. The daemon refuses a socket or socket directory that another user owns or others can open, with `socket_not_private`.

## Retired local commands

The legacy `stendar local` commands are retired. Each one exits `2` and prints its retired result, which names the replacement command or the unit that restores the capability, such as `stendar local wallet signer-key list is unavailable until M7.` `stendar local connector` and `stendar local setup`, including `setup credential-requests`, point at `stendar connections`. `stendar connector scaffold` reports the same result as `stendar local byo`.

`stendar local setup secret-store configure` was retired, because `stendar setup` records custody. `stendar init` and `stendar migrate-strategy` were retired too. Each one exits `2` with the retired result, such as `stendar init was retired.`

## Safety

The client-protocol commands refuse secrets in flags and environment variables. Pass secrets on stdin or `--secret-fd`, or use `--login` for the login passphrase. The CLI checks the installation trust record before it sends the login passphrase. Money-affecting actions go through policy and approval. Stendar does not take custody of funds.

Every flag that reads a secret from a descriptor, such as `--secret-fd`, `--unlock-secret-fd`, or `--key-fd`, reads only a file, pipe, or socket. On Linux and macOS, that descriptor must also have been open when the command started. The flag refuses a terminal, a pipe the command can also write, and a descriptor other than standard input that names the command's own standard output or standard error. A mistaken descriptor fails at once instead of waiting for input that never comes.

## Docs

- Documentation: https://docs.stendar.com
- CLI guide: https://docs.stendar.com/guides/cli/

## Evidence verification

```bash
stendar evidence verify <manifest> --public-key <path> --export <path>
```

`evidence verify` checks an audit export's manifest digest and signature offline, against the lineage Ed25519 public key PEM and the derived JSONL export. It connects to no daemon. It prints the verification as indented JSON, with or without `--json`, and exits non-zero when the manifest does not verify.
