import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';
import { matching } from '../matchers.js';
import { ruleOwners } from '../rule-owners.js';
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

describe('integration: the tls-policy owners list', () => {
  const entries = [
    ['tls-policy/verified-connections', verified],
    ['tls-policy/one-web-request-owner', oneOwner],
  ].flatMap(([rule = '', code = '']) => ruleOwners(rule).map(({ path }) => [path, code] as const));

  it.each(entries)('%s exists and still needs its entry for %s', (path, code) => {
    const absolute = join(repositoryRoot, path);
    expect(existsSync(absolute), `${path} is listed but does not exist`).toBe(true);
    const { output } = lintAsWorkspaceFile({
      path: 'control/src/resources/web-request.ts',
      source: readFileSync(absolute, 'utf8'),
    });
    expect(output, `${path} needs no entry; remove it from the owners`).toContain(code);
  });
});
