import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { Schema } from 'effect';
import { describe, expect, it } from 'vitest';
import { ruleOwners, ruleSettings } from '../rule-owners.js';
import { lintWorkspaceCases, lintWorkspaceFixture } from '../workspace-fixture.js';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const code = 'opener-policy(owned)';

function hits(sources: readonly string[]): readonly number[] {
  return lintWorkspaceCases('tests/integration', 'contract.test.ts', sources).errors.map(
    (errors) => errors.split('\n').filter((error) => error === code).length,
  );
}

const fixtures = '../../../apps/local-runtime/tests/fixtures/redesign';
const listener = '../../../apps/local-runtime/src/adapters/client-protocol-listener.js';

const opened = {
  'the production listener': `import { createTlsLocalIpcClientProtocolListener } from '${listener}';\nexport const open = createTlsLocalIpcClientProtocolListener;`,
  'the test listener under another name': `import { startTlsLocalIpcTestListener as start } from '${fixtures}/tls-local-ipc-listener.js';\nexport const open = start;`,
  'the test listener in a directory of the caller': `import { startTlsLocalIpcTestListenerIn } from '${fixtures}/tls-local-ipc-listener.js';\nexport const open = startTlsLocalIpcTestListenerIn;`,
  'a listener client': `import { connectToLocalIpc } from '${fixtures}/tls-local-ipc-listener.js';\nexport const open = connectToLocalIpc;`,
  'a listener through a namespace': `import * as fixture from '${fixtures}/tls-local-ipc-listener.js';\nexport const open = fixture.connectToLocalIpc;`,
  'a listener that is exported again': `export { connectToLocalIpc } from '${fixtures}/tls-local-ipc-listener.js';`,
  'every export of a listener module': `export * from '${fixtures}/tls-local-ipc-listener.js';`,
  'a socket server': "import { createServer } from 'node:net';\nexport const open = createServer;",
  'a socket server without the node prefix':
    "import { createServer } from 'net';\nexport const open = createServer;",
  'a TLS connection': "import { connect } from 'node:tls';\nexport const open = connect;",
  'a web server': "import { createServer } from 'node:http';\nexport const open = createServer;",
  'a web socket server':
    "import { WebSocketServer } from 'ws';\nexport const open = new WebSocketServer({ port: 0 });",
  'the built-in web socket': "export const open = new WebSocket('ws://127.0.0.1');",
  'a web request': "import { request } from 'node:http';\nexport const open = request;",
  'a default import': "import net from 'node:net';\nexport const open = net.createServer;",
  'a loaded module': "export const open = (await import('node:net')).createServer;",
  'a constructed socket': "import { Socket } from 'node:net';\nexport const socket = new Socket();",
  'a directory beside owned resources':
    "import { mkdtemp } from 'node:fs/promises';\nimport { openServer } from '../../owned-resources.js';\nexport const open = [mkdtemp, openServer];",
  'a directory beside owned listeners': `import { mkdtemp } from 'node:fs/promises';\nimport { openListener } from '${fixtures}/owned-local-ipc.js';\nexport const open = [mkdtemp, openListener];`,
  'the file system beside owned resources':
    "import * as fs from 'node:fs';\nimport { openServer } from '../../owned-resources.js';\nexport const open = [fs.mkdtempSync, openServer];",
};

const accepted = {
  'the owned openers': `import { openListener } from '${fixtures}/owned-local-ipc.js';\nimport { openServer, temporaryDirectory } from '../../owned-resources.js';\nexport const open = [openListener, openServer, temporaryDirectory];`,
  'types alone':
    "import type { Server } from 'node:net';\nimport { type TLSSocket } from 'node:tls';\nexport type Opened = Server | TLSSocket;",
  'a check for a socket':
    "import { Socket } from 'node:net';\nexport const socket = (value: unknown): Socket | undefined =>\n  value instanceof Socket ? value : undefined;",
  'an expected socket':
    "import { Socket } from 'node:net';\nimport { expect, it } from 'vitest';\nit('holds a socket', () => {\n  expect(process.stdin).toBeInstanceOf(Socket);\n});",
  'other exports of the same modules': `import { isIP } from 'node:net';\nimport { createTlsListenerIdentity } from '${fixtures}/tls-local-ipc-listener.js';\nexport const other = [isIP, createTlsListenerIdentity];`,
  'a directory in a file without owned resources':
    "import { mkdtemp } from 'node:fs/promises';\nexport const open = mkdtemp;",
};

const casesWithHits = (
  cases: Readonly<Record<string, string>>,
  holds: (count: number) => boolean,
): readonly string[] => {
  const found = hits(Object.values(cases));
  return Object.keys(cases).filter((_, index) => holds(found[index] ?? 0));
};

describe('integration: a test opens a listener, server or connection through its owner', () => {
  it('rejects each way to open one by hand', () => {
    expect(casesWithHits(opened, (count) => count === 0)).toEqual([]);
  });

  it('accepts the owned openers and imports that open nothing', () => {
    expect(casesWithHits(accepted, (count) => count > 0)).toEqual([]);
  });

  it('names the owned openers as the fix', () => {
    const { output } = lintWorkspaceFixture({
      parent: 'tests/integration',
      files: { 'contract.test.ts': `${opened['a socket server']}\n` },
    });
    expect(output).toContain('tests/owned-resources.ts');
    expect(output).toContain('tests/fixtures/redesign/owned-local-ipc.ts');
    expect(output).toContain('A suppression comment is not the fix');
  });
});

const unmovedFiles = 44;

describe('integration: the opener-policy lists', () => {
  const unmoved = ruleSettings(
    'opener-policy/owned',
    Schema.Struct({ unmoved: Schema.Array(Schema.String) }),
  ).flatMap((options) => options.unmoved);

  it('lists only files that still open something by hand', () => {
    const listed = [...ruleOwners('opener-policy/owned').map(({ path }) => path), ...unmoved];
    expect(listed.filter((path) => !existsSync(join(repositoryRoot, path)))).toEqual([]);
    const found = hits(listed.map((path) => readFileSync(join(repositoryRoot, path), 'utf8')));
    expect(listed.filter((_, index) => found[index] === 0)).toEqual([]);
  });

  it('lets the number of unmoved files only go down', () => {
    expect(unmoved).toHaveLength(unmovedFiles);
  });
});
