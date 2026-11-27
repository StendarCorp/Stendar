import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseAgentCredentialName } from '@stendar/control/lifecycle';
import { afterEach, describe, expect, it } from 'vitest';
import {
  noRemoteServerOptions,
  portOfServiceFile,
  remoteService,
  remoteServicePath,
  serviceFilesOf,
} from '../src/integration/remote-service.js';

const name = parseAgentCredentialName('grok-bot');
if (name === undefined) throw new Error('fixture credential name is invalid');

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('the service file for stendar-mcp-http', () => {
  it('keeps systemd from expanding a percent sign, a dollar sign or a space in a path', () => {
    const service = remoteService({
      host: { kind: 'systemd-user', home: '/home/ada' },
      name,
      launcher: '/home/ada/my tools/100%/$HOME/stendar-mcp-http',
      options: noRemoteServerOptions,
      environment: { STENDAR_LOCAL_RUNTIME_CONFIG_DIR: '/home/ada/$a "b"' },
    });

    expect(service.contents).toContain(
      'ExecStart="/home/ada/my tools/100%%/$$HOME/stendar-mcp-http" --credential grok-bot\n',
    );
    expect(service.contents).toContain(
      'Environment="STENDAR_LOCAL_RUNTIME_CONFIG_DIR=/home/ada/$a \\"b\\""\n',
    );
  });

  it('writes a launchd agent that keeps the server running and escapes its arguments', () => {
    const service = remoteService({
      host: { kind: 'launchd', home: '/Users/ada' },
      name,
      launcher: '/Users/ada/<bin>/stendar-mcp-http',
      options: {
        port: 7342,
        allowedHosts: ['agent.example.com'],
        secondLock: { kind: 'tailscale-login', logins: ['ada@example.com'] },
      },
      environment: {},
    });

    expect(service.path).toBe(
      '/Users/ada/Library/LaunchAgents/com.stendar.mcp-http.grok-bot.plist',
    );
    expect(service.contents).toContain('<string>/Users/ada/&lt;bin&gt;/stendar-mcp-http</string>');
    expect(service.contents).toContain(
      '<string>--tailscale-login</string>\n    <string>ada@example.com</string>',
    );
    expect(service.contents).toContain('<key>KeepAlive</key>\n  <true/>');
    expect(service.contents).not.toContain('EnvironmentVariables');
    expect(service.start).toEqual([
      'launchctl bootout gui/$(id -u)/com.stendar.mcp-http.grok-bot 2>/dev/null || true',
      'launchctl bootstrap gui/$(id -u) /Users/ada/Library/LaunchAgents/com.stendar.mcp-http.grok-bot.plist',
    ]);
  });

  it('restarts a running server so new flags take effect, and runs a system unit as the agent with its home', () => {
    const service = remoteService({
      host: { kind: 'systemd-system', account: 'grok', home: '/home/grok bot' },
      name,
      launcher: '/usr/local/bin/stendar-mcp-http',
      options: noRemoteServerOptions,
      environment: {},
    });

    expect(service.contents).toContain('User=grok\nEnvironment="HOME=/home/grok bot"\n');
    expect(service.contents).not.toContain('WorkingDirectory');
    expect(service.start.at(-1)).toBe(
      'sudo systemctl restart stendar-mcp-http-grok-bot_grok.service',
    );
    expect(service.contents).toContain('PrivateTmp=yes\n');
  });

  it('gives a user unit the shared /tmp, where the daemon socket of a long state path lives', () => {
    const service = remoteService({
      host: { kind: 'systemd-user', home: '/home/ada' },
      name,
      launcher: '/home/ada/.local/bin/stendar-mcp-http',
      options: noRemoteServerOptions,
      environment: {},
    });

    expect(service.contents).not.toContain('PrivateTmp');
  });

  it('names a system unit after the account too, so two accounts with one remote name get two units', () => {
    const alice = remoteServicePath(
      { kind: 'systemd-system', account: 'alice', home: '/home/alice' },
      name,
    );
    const bob = remoteServicePath(
      { kind: 'systemd-system', account: 'bob', home: '/home/bob' },
      name,
    );

    expect(alice).toBe('/etc/systemd/system/stendar-mcp-http-grok-bot_alice.service');
    expect(bob).toBe('/etc/systemd/system/stendar-mcp-http-grok-bot_bob.service');
  });

  it('reads back the port a systemd unit or a launchd agent serves, and the default without --listen', () => {
    const on = (kind: 'systemd-user' | 'launchd', port: number | undefined) =>
      remoteService({
        host: kind === 'launchd' ? { kind, home: '/Users/ada' } : { kind, home: '/home/ada' },
        name,
        launcher: '/home/ada/.local/bin/stendar-mcp-http',
        options: { ...noRemoteServerOptions, port },
        environment: {},
      }).contents;

    expect(on('systemd-user', 7342)).toContain(
      'ExecStart=/home/ada/.local/bin/stendar-mcp-http --credential grok-bot --listen 127.0.0.1:7342\n',
    );
    expect(portOfServiceFile(on('systemd-user', 7342))).toBe(7342);
    expect(portOfServiceFile(on('launchd', 7343))).toBe(7343);
    expect(portOfServiceFile(on('systemd-user', undefined))).toBe(7341);
    expect(portOfServiceFile(on('launchd', undefined))).toBe(7341);
  });

  it('writes no service file for a word that holds a control character', () => {
    expect(() =>
      remoteService({
        host: { kind: 'systemd-user', home: '/home/ada' },
        name,
        launcher: '/home/ada/.local/bin/stendar-mcp-http',
        options: noRemoteServerOptions,
        environment: { STENDAR_LOCAL_RUNTIME_CONFIG_DIR: '/home/ada/a\nExecStartPre=/bin/sh' },
      }),
    ).toThrow('a service file word holds a control character');
  });

  it('reads only unit files, and lets a drop-in ExecStart set the port a unit serves', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'stendar-remote-service-'));
    roots.push(home);
    const units = path.join(home, '.config', 'systemd', 'user');
    const unit = (port: number) =>
      `[Service]\nExecStart=/bin/stendar-mcp-http --credential grok-bot --listen 127.0.0.1:${port}\n`;
    mkdirSync(path.join(units, 'stendar-mcp-http-grok-bot.service.d'), { recursive: true });
    writeFileSync(path.join(units, 'stendar-mcp-http-grok-bot.service'), unit(7342));
    writeFileSync(
      path.join(units, 'stendar-mcp-http-grok-bot.service.d', 'override.conf'),
      `[Service]\nExecStart=\n${unit(7350).split('\n')[1] ?? ''}\n`,
    );
    writeFileSync(path.join(units, 'stendar-mcp-http-grok-bot.service~'), unit(7343));
    writeFileSync(path.join(units, 'stendar-mcp-http-old.service.dpkg-old'), unit(7344));
    symlinkSync(
      path.join(units, 'stendar-mcp-http-grok-bot.service'),
      path.join(units, 'stendar-mcp-http-linked.service'),
    );

    const files = serviceFilesOf({ kind: 'systemd-user', home });

    expect(files.map((file) => path.basename(file.path))).toEqual([
      'stendar-mcp-http-grok-bot.service',
    ]);
    expect(files.map((file) => portOfServiceFile(file.contents))).toEqual([7350]);
    expect(serviceFilesOf({ kind: 'launchd', home })).toEqual([]);
  });
});
