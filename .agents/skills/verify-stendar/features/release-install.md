# Release install and uninstall

A user installs an unpacked release tarball into their home directory with `stendar install`, reinstalls it, cannot downgrade it, and removes the program with `stendar uninstall` while state and config stay.

## Sub-features

- Install into a fresh home: the release directory, `current`, and the three `~/.local/bin` links
- The PATH hint when PATH lacks `~/.local/bin`
- No process and no state or config after install
- Reinstall of the installed version
- Refusal of an older version
- Uninstall refusal while the daemon runs
- Uninstall that keeps state and config

## How to get to it (user POV)

Run:

```bash
tar -xzf stendar-0.1.0-beta.<n>-linux-x64.tar.gz
stendar-0.1.0-beta.<n>/bin/stendar install
stendar setup
stendar daemon stop
stendar uninstall
```

## Driving it with the verification helper

The scenario runs only on an installed build, named by `STENDAR_VERIFY_INSTALLED_BIN`. It runs the `bin/stendar` launcher of that installed release with `HOME` set to a fresh directory under the scratch root and `PATH=/usr/bin:/bin`.

The feature passes when:

- `stendar install` exits 0, creates `~/.local/share/stendar/releases/<version>` with no group or other write permission, points `current` at it, links `stendar`, `stendar-mcp-http`, and `stendar-mcp-stdio` in `~/.local/bin` to the launchers under `current`, and the linked `stendar --version` prints the version.
- The install names `~/.local/bin` for PATH.
- No process runs from the home and no state or config directory exists after install.
- A second install of the same version reports `reinstalled`, restores a removed launcher, and drops a stray file.
- In another fresh home, the scenario installs the release, renames its release directory to the next beta number, and points `current` at it. Installing the original release then returns `older-version`, copies nothing, and leaves `current` pointing to the renamed directory.
- After `stendar setup` through the linked launcher, `stendar uninstall` refuses with `daemon-running`. After `stendar daemon stop`, it removes the release directories, `current`, and the three links, keeps every entry in the state and config directories, prints both, and tells the user to remove the `stendar` entry from each client.
- After that uninstall, `stendar install` from the same unpacked release reports `repaired`, links every launcher again, keeps every entry in the state and config directories, and says to run `stendar daemon start`.
- No output or daemon log contains the login passphrase or the unlock passphrase.

Evidence:

- `release-install-01-install.json`
- `release-install-02-reinstall.json`
- `release-install-03-older-refused.json`
- `release-install-04-uninstall-refused.json`
- `release-install-05-uninstall.json`
- `release-install-06-repair.json`

## Gotchas

The scenario does not start the runner's daemon for its checks. The daemon that setup starts in the scenario home belongs to that home, and the scenario stops it with `stendar daemon stop` even when a check fails.

For the migration and release checks, see [persistence and release coverage](README.md#persistence-and-release-coverage).

The helper does not drive `sudo stendar install --system`, `sudo stendar setup --system` with either `--unlock-source`, `sudo stendar daemon unlock`, or `sudo stendar uninstall --system`. They need root and a host where systemd 251 or later is PID 1, and they write `/opt/stendar`, `/usr/local/bin`, `/etc/stendar`, `/etc/credstore.encrypted`, `/var/lib/stendar`, and a unit in `/etc/systemd/system`, which no scratch home can hold. Prove them in a disposable privileged container that boots systemd, after `mount --make-rshared /` so the unit's credential appears, and record that evidence on the PR.
