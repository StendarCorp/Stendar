import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';
import { matching } from '../matchers.js';
import { ruleConnections, ruleOwners } from '../rule-owners.js';
import { lintAsWorkspaceFile, lintWorkspaceCases } from '../workspace-fixture.js';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const verified = 'tls-policy(verified-connections)';
const oneOwner = 'tls-policy(one-web-request-owner)';

const unverified = [
  [
    'an https request without the setting',
    "import { request } from 'node:https';\nrequest('https://a.test/').end();",
  ],
  [
    'an https get with other options',
    "import { get } from 'https';\nget('https://a.test/', { timeout: 1 });",
  ],
  [
    'a renamed tls connect with the check off',
    "import { connect as open } from 'node:tls';\nopen({ host: 'a.test', rejectUnauthorized: false });",
  ],
  [
    'a setting that is not written as true',
    "import { connect } from 'node:tls';\nexport const open = (rejectUnauthorized: boolean) => connect({ host: 'a.test', rejectUnauthorized });",
  ],
  [
    'options the rule cannot read',
    "import { connect, type ConnectionOptions } from 'node:tls';\nexport const open = (options: ConnectionOptions) => connect(options);",
  ],
  [
    'options spread after the setting',
    "import { connect, type ConnectionOptions } from 'node:tls';\nexport const open = (options: ConnectionOptions) => connect({ rejectUnauthorized: true, ...options });",
  ],
  [
    'an https agent without the setting',
    "import { Agent } from 'node:https';\nexport const agent = new Agent({ keepAlive: true });",
  ],
  [
    'the shared https agent',
    "import { globalAgent } from 'node:https';\nexport const agent = globalAgent;",
  ],
  [
    'an http2 connection without the setting',
    "import { connect } from 'node:http2';\nexport const session = connect('https://a.test/');",
  ],
  [
    'a ws socket without the setting',
    "import { WebSocket } from 'ws';\nexport const socket = new WebSocket('wss://a.test/', { maxPayload: 1 });",
  ],
  [
    'a default ws import without the setting',
    "import Socket from 'ws';\nexport const socket = new Socket('wss://a.test/');",
  ],
  [
    'a subclass of the ws socket',
    "import { WebSocket } from 'ws';\nexport class Socket extends WebSocket {}",
  ],
  [
    'a request function passed as a value',
    "import { request } from 'node:https';\nexport const clients = [request];",
  ],
  [
    'a namespace import',
    "import * as https from 'node:https';\nexport const ask = () => https.request('https://a.test/');",
  ],
  ['a default import', "import tls from 'node:tls';\nexport const ask = () => tls.connect(443);"],
  ['a re-export', "export { connect } from 'node:tls';"],
  ['a re-export of the whole module', "export * from 'node:https';"],
  ['a dynamic import', "export const tls = import('node:' + 'tls');"],
  ['a require', "export const tls = require('node:tls');"],
  ['an import-equals require', "import tls = require('node:tls');\nexport { tls };"],
  ['a getBuiltinModule', "export const tls = process.getBuiltinModule('node:tls');"],
  [
    'options that turn the check off elsewhere',
    'export const options = { rejectUnauthorized: false };',
  ],
  ['a quoted setting', "export const options = { 'rejectUnauthorized': 0 };"],
  [
    'a setting assigned later',
    'export const set = (options: Record<string, unknown>) => { options.rejectUnauthorized = false; };',
  ],
  [
    'a setting assigned by its text',
    "export const set = (options: object) => Reflect.set(options, 'rejectUnauthorized', false);",
  ],
  [
    'a replaced host name check',
    'export const options = { rejectUnauthorized: true, checkServerIdentity: () => undefined };',
  ],
] as const;

const otherClients = [
  ['fetch', "export const answer = fetch('https://a.test/');"],
  ['fetch passed as a value', 'export const client = { fetch };'],
  ['fetch as a default', 'export const ask = (send = fetch) => send;'],
  ['fetch of the global object', "export const answer = globalThis.fetch('https://a.test/');"],
  ['a computed global fetch', "export const answer = globalThis['fetch']('https://a.test/');"],
  ['fetch destructured from the global object', 'export const { fetch: send } = globalThis;'],
  ['the global WebSocket', "export const socket = new WebSocket('wss://a.test/');"],
  ['the global EventSource', "export const source = new EventSource('https://a.test/');"],
  ['an undici import', "import { request } from 'undici';\nexport { request };"],
  ['a dynamic undici import', "export const undici = import('undici');"],
] as const;

const accepted = [
  [
    'connections that set the check',
    [
      "import { Agent, createServer, request } from 'node:https';",
      "import { connect, createSecureContext, type TLSSocket } from 'node:tls';",
      "import { WebSocket, type RawData } from 'ws';",
      'export const ask = (ca: string | undefined) =>',
      "  request(new URL('https://a.test/'), {",
      '    rejectUnauthorized: true,',
      '    ...(ca === undefined ? {} : { ca }),',
      '  });',
      "export const socket: TLSSocket = connect({ host: 'a.test', rejectUnauthorized: true });",
      'export const agent = new Agent({ rejectUnauthorized: true });',
      "export const relay = new WebSocket('wss://a.test/', { rejectUnauthorized: true });",
      'export const open = relay.readyState === WebSocket.OPEN;',
      'export const server = createServer({ key: "", cert: "" });',
      'export const context = createSecureContext();',
      'export type Data = RawData;',
    ].join('\n'),
  ],
  [
    'types and members that share a name with a web client',
    [
      'export type Send = typeof fetch;',
      'export interface Options { readonly rejectUnauthorized: true }',
      'export const ask = (handler: { fetch: (url: string) => void }) => handler.fetch("a");',
      'export const local = (fetch: () => void) => fetch();',
    ].join('\n'),
  ],
] as const;

const checked = (cases: readonly (readonly [string, string])[], parent = 'control/src') => {
  const { errors } = lintWorkspaceCases(
    parent,
    'module.ts',
    cases.map(([, source]) => `${source}\n`),
  );
  return Object.fromEntries(cases.map(([name], index) => [name, errors[index]?.split('\n')]));
};

const every = (cases: readonly (readonly [string, string])[], expected: unknown) =>
  Object.fromEntries(cases.map(([name]) => [name, expected]));

describe('integration: TLS connections verify the server certificate', () => {
  it.each(['control/src', 'scripts/ci'])('rejects each other form in %s', (parent) => {
    expect(checked(unverified, parent)).toEqual(
      every(unverified, matching.arrayContaining([verified])),
    );
  });

  it.each(['control/src', 'scripts/ci'])('rejects each other web client in %s', (parent) => {
    expect(checked(otherClients, parent)).toEqual(
      every(otherClients, matching.arrayContaining([oneOwner])),
    );
  });

  it('accepts connections that set the check, and unrelated names', () => {
    for (const codes of Object.values(checked(accepted))) {
      expect(codes).not.toContain(verified);
      expect(codes).not.toContain(oneOwner);
    }
  });
});

const codesIn = (path: string, source: string) => {
  const { output } = lintAsWorkspaceFile({ path, source });
  if (output.startsWith('Failed to')) throw new Error(output);
  return output.match(/tls-policy\([\w-]+\)/gu) ?? [];
};

const listedRules = [
  {
    rule: 'tls-policy/verified-connections',
    code: verified,
    setup: "import { connect } from 'node:tls';\n",
    connection: "connect({ path: 'a.sock', rejectUnauthorized: false })",
    otherForms: [
      "connect({ path: 'a.sock', rejectUnauthorized: false, checkServerIdentity: () => undefined })",
      "connect({ path: 'a.sock', rejectUnauthorized: 0 })",
      "connect({ path: 'a.sock' })",
      '{ rejectUnauthorized: false }',
    ],
  },
  {
    rule: 'tls-policy/one-web-request-owner',
    code: oneOwner,
    setup: '',
    connection: "fetch('https://a.test/')",
    otherForms: [
      '[fetch]',
      "globalThis.fetch('https://a.test/')",
      "new WebSocket('wss://a.test/')",
    ],
  },
];

describe.each(listedRules)(
  'integration: the connections listed for $rule',
  ({ rule, code, setup, connection, otherForms }) => {
    const entries = ruleConnections(rule).map(
      ({ path, declaration }) => [path, declaration] as const,
    );
    const within = (declaration: string, ...values: readonly string[]) =>
      `${setup}export const ${declaration} = () => [${values.join(', ')}];\n`;

    it.each(entries)('%s still holds the one connection of its entry', (path) => {
      const absolute = join(repositoryRoot, path);
      expect(existsSync(absolute), `${path} is listed but does not exist`).toBe(true);
      const source = readFileSync(absolute, 'utf8');
      expect(codesIn(path, source)).toEqual([]);
      expect(
        codesIn('control/src/resources/web-request.ts', source),
        `${path} needs no entry; remove it from the connections`,
      ).toContain(code);
    });

    it.each(entries)('%s is refused with a second connection', (path, declaration) => {
      const source = readFileSync(join(repositoryRoot, path), 'utf8');
      expect(codesIn(path, `${source}\n${within('second', connection)}`)).toEqual([code]);
      expect(codesIn(path, within(declaration, connection))).toEqual([]);
      expect(codesIn(path, within(declaration, connection, connection))).toEqual([code]);
    });

    it.each(entries)(
      '%s is refused with its connection elsewhere or in another form',
      (path, declaration) => {
        expect(codesIn(path, within('other', connection))).toEqual([code]);
        for (const form of otherForms)
          expect(codesIn(path, within(declaration, form)), form).toContain(code);
      },
    );
  },
);

describe('integration: the files that may name the certificate settings', () => {
  const entries = ruleOwners('tls-policy/verified-connections').map(({ path }) => [path] as const);

  it.each(entries)('%s still needs its entry and may open no unverified connection', (path) => {
    const source = readFileSync(join(repositoryRoot, path), 'utf8');
    expect(
      codesIn('control/src/resources/web-request.ts', source),
      `${path} needs no entry; remove it from the owners`,
    ).toContain(verified);
    expect(codesIn(path, source)).toEqual([]);
    expect(
      codesIn(
        path,
        `${source}\nimport { connect } from 'node:tls';\nexport const open = () => connect(443);\n`,
      ),
    ).toEqual([verified]);
  });
});
