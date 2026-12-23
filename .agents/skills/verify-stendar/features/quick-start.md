# Quick start walkthrough

The scenario follows the Quick start page in `docs/src/content/docs/getting-started/index.md` using one unpacked release. It checks install, PATH, setup at a terminal, a same-build daemon restart, AI client setup, and doctor.

## Sub-features

- `./stendar-<version>/bin/stendar install` from the unpacked tarball, with the PATH hint
- `command -v stendar` and `stendar --version` once `~/.local/bin` is on PATH
- `stendar setup` at a terminal: the route and recovery-code questions, then the unlock and login passphrases, each twice
- A route answer that setup does not offer and an unlock confirmation that does not match, each asked again in the same run
- `stendar daemon status` reports a running daemon after setup
- `stendar daemon stop`, then `stendar daemon start` with the unlock passphrase at a terminal
- `stendar mcp setup claude-code` with the login passphrase at a terminal, run again while the daemon reports `CLOCK_UNCERTAIN`, which adds the `stendar` entry through `claude mcp add`
- `stendar doctor` with the login passphrase at a terminal
- No passphrase in any output or daemon log

## How to get to it (user POV)

Follow the Quick start page. On Linux it runs:

```bash
tar -xzf stendar-<version>-linux-x64.tar.gz
./stendar-<version>/bin/stendar install
export PATH="$HOME/.local/bin:$PATH"
command -v stendar
stendar --version
stendar setup
stendar daemon stop
stendar daemon start
stendar daemon status
stendar mcp setup claude-code
stendar doctor
```

## Driving it with the verification helper

The scenario runs only on an installed build, named by `STENDAR_VERIFY_INSTALLED_BIN`, and needs util-linux `script`. It copies that release into `~/Downloads/stendar-<version>` of a fresh home under the scratch root, as the unpacked tarball, and runs every command with `HOME` set to that home. `stendar install` runs with `PATH=/usr/bin:/bin`. Every later command runs with `~/.local/bin` first on PATH, through the installed links. Setup, `stendar daemon start`, `stendar mcp setup claude-code`, and `stendar doctor` run at a pseudo-terminal and get their answers and passphrases typed at their prompts. Setup first answers `yes` to the route question and types an unlock confirmation that does not match. It then answers `global` and `decline` and types matching passphrases. A stand-in `claude` program in a folder on PATH after `~/.local/bin` logs its arguments, exits 1 unless the second argument is `add`, and writes the entry it was given to `~/.claude.json`, as `claude mcp add --scope user` does.

The feature passes when:

- `stendar install` exits 0, reports `installed`, and says to add `~/.local/bin` to PATH.
- `command -v stendar` prints `~/.local/bin/stendar`, and `stendar --version` prints the release version and its commit.
- `stendar setup` exits 0, reports `enrolled` and says why it asked again after each wrong answer, and `stendar daemon status` then reports `"runState":"running"`.
- `stendar daemon stop` exits 0, `stendar daemon start` exits 0 and reports `started`, and `stendar daemon status` reports `"runState":"running"`.
- `stendar mcp setup claude-code` exits 0, writes `~/.config/stendar/agent-credentials/claude-code.credential` with mode 0600, and reports `clientConfig` `written` and `added` through the stand-in `claude`. The stand-in ran once, as `claude mcp add --scope user stendar -- ~/.local/bin/stendar-mcp-stdio --credential claude-code`, and `~/.claude.json` holds that `stendar` entry.
- `stendar doctor` exits 0 and reports the `running`, `enrolled`, and `clock_trusted` causes.
- No command output or daemon log contains the login passphrase or the unlock passphrase.

Evidence:

- `quick-start-01-install.json`
- `quick-start-02-path.json`
- `quick-start-03-setup.json`
- `quick-start-04-daemon.json`
- `quick-start-05-mcp-setup.json`
- `quick-start-06-doctor.json`

## Gotchas

For the migration and release checks, see [persistence and release coverage](README.md#persistence-and-release-coverage).

Right after a daemon start, the daemon confirms its clock, and a command that logs in reports `CLOCK_UNCERTAIN` with the seconds to wait. The page tells the user to run the command again, and the scenario does the same for up to five minutes.

The scenario stops at the first step that fails, because each step needs the one before it. It stops the daemon in its home even when a step fails.

The scenario skips the attestation and SHA-256 checks, because the installed build names no tarball, and the WSL steps, because CI runs native Linux.

CI has no `claude` program, so the stand-in proves the command that Stendar runs and not that Claude Code accepts it.
