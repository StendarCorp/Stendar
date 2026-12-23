import * as installation from '@stendar/client-protocol/installation';
import * as lockHelper from '@stendar/client-protocol/lock-helper';
import * as noDaemon from '@stendar/client-protocol/no-daemon';
import * as protocol from '@stendar/client-protocol';
import { expect, it } from 'vitest';
import packageManifest from '../package.json' with { type: 'json' };

it('exports no way to take or read the daemon lock, or to look at the daemon socket, beside the question whether a daemon runs', () => {
  const entries = {
    '.': protocol,
    './installation': installation,
    './lock-helper': lockHelper,
    './no-daemon': noDaemon,
  };
  const reaching = Object.entries(entries).flatMap(([entry, module]) =>
    Object.keys(module)
      .filter((name) => /DaemonLock|ServiceLock|ListenerAt/u.test(name))
      .map((name) => `${entry} ${name}`),
  );

  expect(Object.keys(entries)).toEqual(Object.keys(packageManifest.exports));
  expect(reaching).toEqual(['./installation DaemonLockLost', './lock-helper runServiceLockHelper']);
});
