import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CREDENTIAL_SECRET_PREFIX, containsSecretMaterial } from '@stendar/control/contracts';
import { generateRecoveryCodeMaterial } from '@stendar/control/identity/recovery/assembly';
import { newAgentRemoteToken } from '@stendar/control/lifecycle';
import { ConsoleLogger, logRedactor } from '@stendar/core/logger';
import type { SecretFormName } from '@stendar/core/secret-forms';
import { matching } from '../matchers.ts';

const [compactRecoveryCode = ''] = generateRecoveryCodeMaterial().codes;
const groupedRecoveryCode = (compactRecoveryCode.match(/.{4}/gu) ?? []).join('-');
const telegramBotToken = `123456789:AA${randomBytes(25).toString('base64url')}`;
const secretsByForm = {
  stendarSecret: [
    {
      name: 'an agent credential secret',
      value: `${CREDENTIAL_SECRET_PREFIX}ncr_${randomBytes(16).toString('hex')}_${randomBytes(32).toString('base64url')}`,
    },
    { name: 'a remote agent token', value: newAgentRemoteToken() },
  ],
  recoveryCode: [{ name: 'a grouped recovery code', value: groupedRecoveryCode }],
  compactRecoveryCode: [{ name: 'a compact recovery code', value: compactRecoveryCode }],
  telegramBotToken: [{ name: 'a Telegram bot token', value: telegramBotToken }],
  privateKey: [
    {
      name: 'a Coinbase EC private key',
      value: String(
        generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({
          format: 'pem',
          type: 'sec1',
        }),
      ),
    },
  ],
} satisfies Record<SecretFormName, readonly { readonly name: string; readonly value: string }[]>;
const stendarSecrets = Object.values(secretsByForm).flat();
const contexts = [
  { context: 'in free text', of: (value: string) => `request failed near ${value} for coinbase` },
  { context: 'in a JSON string', of: (value: string) => JSON.stringify({ note: `near ${value}` }) },
  { context: 'after a percent escape', of: (value: string) => `GET /v1/x?q=%3D${value}&venue=1` },
  { context: 'after an escaped line break', of: (value: string) => JSON.stringify(`a\n${value}`) },
  { context: 'right after a long s', of: (value: string) => `near ſ${value} for coinbase` },
  { context: 'right before a long s', of: (value: string) => `near ${value}ſ for coinbase` },
  { context: 'right after a Kelvin sign', of: (value: string) => `near K${value} for coinbase` },
  {
    context: 'right before a Kelvin sign',
    of: (value: string) => `near ${value}K for coinbase`,
  },
];
const cases = [
  ...stendarSecrets.flatMap((secret) => contexts.map((context) => ({ ...secret, ...context }))),
  {
    name: 'a Telegram bot token',
    value: telegramBotToken,
    context: 'in its Bot API URL',
    of: (value: string) => `fetch failed for https://api.telegram.org/bot${value}/getUpdates`,
  },
];
const secretPieces = (value: string): readonly string[] =>
  value.split('\n').filter((line) => line.length > 16 && !line.startsWith('-----'));

describe('a Stendar secret in text', () => {
  it.each(cases.map((secret) => [`${secret.name} ${secret.context}`, secret] as const))(
    'is removed from the log line and flagged by the disclosure scan for %s',
    (_title, { value, of }) => {
      const text = of(value);
      const redacted = logRedactor().text(text);

      expect({
        logged: secretPieces(value).filter((piece) => redacted.includes(piece)),
        flagged: containsSecretMaterial(text),
      }).toEqual({ logged: [], flagged: true });
    },
  );
});

const base64urlKey = ['aB3dE5fG7', 'J9kL1mN3pQ5rS7_U9vW1xY'].join('-');
const hexKey = (bytes: number): string => `9f${randomBytes(bytes - 1).toString('hex')}`;
const urlKeys = [
  ['a version segment', base64urlKey, (key: string) => `https://eth-mainnet.example/v2/${key}`],
  ['a hex key', hexKey(16), (key: string) => `https://mainnet.example/v3/${key}`],
  [
    'a key before a last slash',
    hexKey(20),
    (key: string) => `https://calm-lake.example.pro/${key}/`,
  ],
  ['a chain name', hexKey(32), (key: string) => `https://rpc.example.com/eth/${key}`],
  ['a nested rpc path', hexKey(20), (key: string) => `https://ethereum.example/v1/rpc/${key}`],
  [
    'the host alone',
    ['x7Kd93mQp2Z', 't8Rw4Lb6Yc1'].join(''),
    (key: string) => `https://gateway.example/${key}`,
  ],
  ['a UUID key', randomUUID(), (key: string) => `https://eth-mainnet.example/${key}`],
  ['a web socket URL', base64urlKey, (key: string) => `wss://eth-mainnet.example/ws/v2/${key}`],
  ['a query name of its own', base64urlKey, (key: string) => `https://lb.example/rpc?dkey=${key}`],
  ['the user name', base64urlKey, (key: string) => `https://${key}@rpc.example/v1`],
] as const;
const urlQuotings = [
  ['plain', (url: string) => `fetch failed for ${url}, retrying`],
  ['quoted', (url: string) => `HTTP request failed. URL: "${url}"`],
  ['in brackets', (url: string) => `connect (${url})`],
  ['JSON', (url: string) => JSON.stringify({ url })],
  ['escaped slashes', (url: string) => `url "${url.replaceAll('/', '\\/')}"`],
] as const;
const removed = '[REDACTED]';

describe('an API key in a URL', () => {
  it.each(
    urlKeys.flatMap(([place, key, url]) =>
      urlQuotings.map(([quoting, line]) => ({
        place,
        quoting,
        key,
        of: () => line(url(key)),
        expected: line(url(removed)),
      })),
    ),
  )('is the only part that the log line loses after $place, $quoting', ({ of, expected }) => {
    expect(logRedactor().text(of())).toBe(expected);
  });

  it.each(urlKeys)(
    'is removed with the URL that another URL carries, after %s',
    (_place, key, url) => {
      const carried = encodeURIComponent(url(key));

      expect(logRedactor().text(`GET https://p.example/?to=${carried}&n=1`)).toBe(
        `GET https://p.example/?to=${removed}&n=1`,
      );
    },
  );

  it('is the only part of the URL that is removed', () => {
    expect(
      logRedactor().text(`POST https://eth-mainnet.example/v2/${base64urlKey}?limit=5 (429).`),
    ).toBe('POST https://eth-mainnet.example/v2/[REDACTED]?limit=5 (429).');
  });

  it.each([
    'https://github.com/StendarCorp/Stendar/releases/download/v0.1.0/stendar-linux-x64.tar.gz',
    'https://docs.example.com/guides/how-to-connect-2-agents-in-2026/#what-the-daemon-log-holds',
    'https://docs.example.com/How-To-Read-A-Log/Application%20Support',
    'https://api.example.com/api/v3/orders?product_id=BTC-USD&start=2026-12-22T01:24:02.123Z',
    'https://api.example.com/getUSDCBalanceHistoryForPortfolio',
    'https://explorer.example/address/0x52908400098527886E0F7030069857D2E4169EE7',
    'http://127.0.0.1:43110/assets/index-BxK3f9aQ.js:1:200',
    `file:///opt/app/${base64urlKey}/main.js:4:2`,
  ])('leaves %s, which holds none', (url) => {
    expect(logRedactor().text(`at ${url}`)).toBe(`at ${url}`);
  });
});

const namedSecret = randomBytes(18).toString('base64url');
const secretNames = [
  'passwd',
  'pwd',
  'passcode',
  'sessionid',
  'id_token',
  'client_assertion',
  'signature',
  'signing_key',
  'github_token',
  'GITHUB_TOKEN_V2',
  'db_passwd',
  'webhookSignature',
  'x-session-id-2',
  'api_token.v3',
];

const linesHolding: readonly (readonly [string, (login: string, secret: string) => string])[] = [
  ...secretNames.flatMap(
    (name) =>
      [
        [
          `${name}=`,
          (_login: string, secret: string) => `login failed ${name}=${secret} at step 2`,
        ],
        [`${name} in JSON`, (_login: string, secret: string) => `{"${name}":"${secret}","n":1}`],
      ] as const,
  ),
  ['a PRIVATE-TOKEN header', (_login, secret) => `PRIVATE-TOKEN: ${secret}`],
  ['a GitHub-Token header', (_login, secret) => `GitHub-Token: ${secret}`],
  ['-p', (_login, secret) => `spawn sshpass -p ${secret} ssh host`],
  ['a quoted -p', (_login, secret) => `spawn docker login -u ada -p "${secret}" host`],
  ['-p in a list', (_login, secret) => `[ 'docker', '-p', '${secret}', 'host' ]`],
  ['-u', (login) => `spawn curl -u ${login} https://api.example`],
  ['a quoted -u', (login) => `spawn curl -u '${login}' https://api.example`],
  ['--proxy-user=', (login) => `spawn curl --proxy-user=${login} https://api.example`],
  ['--user in a list', (login) => `[ 'curl', '--user', '${login}', 'x' ]`],
  ['-u in a JSON string', (login) => JSON.stringify({ command: `curl -u "${login}" x` })],
  ['a pair in JSON', (_login, secret) => JSON.stringify([{ name: 'access_token', value: secret }])],
  [
    'another pair in JSON',
    (_login, secret) => JSON.stringify({ key: 'api_key', value: secret, n: 1 }),
  ],
];

describe('a secret under its name or flag', () => {
  it.each(linesHolding)('is the only part that the log line loses after %s', (_place, line) => {
    expect(logRedactor().text(line(`ada:${namedSecret}`, namedSecret))).toBe(
      line(`ada:${removed}`, removed),
    );
  });

  it.each(linesHolding.filter(([place]) => place.includes('quoted') || place.includes('JSON')))(
    'is removed to the closing quote when it holds a space after %s',
    (_place, line) => {
      const spaced = `a ${namedSecret}`;

      expect(logRedactor().text(line(`ada:${spaced}`, spaced))).toBe(
        line(`ada:${removed}`, removed),
      );
    },
  );

  it.each([
    ['a session name', 'Cookie: ', `sessionid=a; csrf=${namedSecret}`, '\nnext line'],
    ['a token', 'Cookie: ', `token=a; csrf=${namedSecret}`, '\nnext line'],
    ['a quoted session', "'set-cookie: ", `session_id="a b"; id=${namedSecret}`, "', 'x'"],
  ])(
    'is removed with the whole cookie line that opens with %s',
    (_name, before, cookies, after) => {
      expect(logRedactor().text(`${before}${cookies}${after}`)).toBe(`${before}${removed}${after}`);
    },
  );

  it.each([
    ['a URL', (url: string) => url],
    ['a URL with escaped slashes', (url: string) => url.replaceAll('/', '\\/')],
  ])('is removed with the user name in %s', (_name, spelled) => {
    expect(logRedactor().text(spelled(`https://ada:${namedSecret}@rpc.example/v1`))).toBe(
      spelled(`https://${removed}@rpc.example/v1`),
    );
  });

  it.each(secretNames)('is removed from the log context under %s', (name) => {
    expect(logRedactor().value({ [name]: namedSecret })).toEqual({ [name]: '[REDACTED]' });
  });

  it.each([
    'ssh -p 22 host',
    'docker run -p 127.0.0.1:8080:80/tcp image',
    'podman run -u 1000:1000 image',
    'mkdir -p /var/lib/app && mkdir -p ./cache',
    'scan -u https://api.example/',
    'git push -u origin main',
    'id_token_type=jwt sessionIdleMinutes=5 token0=USDC',
    '{"name":"Content-Type","value":"text/html"}',
  ])('is not seen in %s', (line) => {
    expect(logRedactor().text(line)).toBe(line);
  });

  it.each([
    ['sshpass -p 22 ssh host', `sshpass -p ${removed} ssh host`],
    ['docker login -p 8080:80 host', `docker login -p ${removed} host`],
    ['tool -p /var/lib/app', `tool -p ${removed}`],
    ['ssh -p twenty-two host', `ssh -p ${removed} host`],
    ['curl -u 1000:1000 host', `curl -u 1000:${removed} host`],
    ['tool --user=1000:1000', `tool --user=1000:${removed}`],
  ])('gives the expected line for a flag, case %#', (line, expected) => {
    expect(logRedactor().text(line)).toBe(expected);
  });

  it.each([
    [`signature: h/Cookie:/,${namedSecret}`, `signature: ${removed}`],
    [`pwd=@@Cookie=>Bearer ${namedSecret}=>`, `pwd=${removed}`],
    [`sessionid: [token=>]${namedSecret} x`, `sessionid: ${removed} x`],
    [`body { value: '${namedSecret}', name: 'pwd', id: 7 } sent`, `body ${removed} sent`],
    [`can't send { name: 'pwd', value: '${namedSecret}' }`, `can't send ${removed}`],
    [`{"id":7,"note":{"name":"pwd","value":"${namedSecret}`, `{"id":7,"note":${removed}`],
    [`{"note":"token=${namedSecret}","note":"b"}`, `{"note":"token=${removed}","note":"b"}`],
    [`{"value":"${namedSecret}","name":"pwd","name":"b"} sent`, `${removed} sent`],
  ])('gives the expected line for a field, case %#', (line, expected) => {
    expect(logRedactor().text(line)).toBe(expected);
  });
});

const secret = namedSecret;
const records: readonly { readonly held: unknown; readonly expected: unknown }[] = [
  { held: { name: 'pwd', value: secret }, expected: { name: 'pwd', value: removed } },
  { held: { value: secret, name: 'pwd' }, expected: { value: removed, name: 'pwd' } },
  {
    held: { Key: 'api_key', type: 'text', Value: secret, n: 1 },
    expected: { Key: 'api_key', type: 'text', Value: removed, n: 1 },
  },
  {
    held: {
      headers: [
        { name: 'Private-Token', value: secret },
        { name: 'Accept', value: '*/*' },
      ],
    },
    expected: {
      headers: [
        { name: 'Private-Token', value: removed },
        { name: 'Accept', value: '*/*' },
      ],
    },
  },
  {
    held: [
      ['Cookie', `a=${secret}; b=2`],
      ['Accept', '*/*'],
    ],
    expected: [
      ['Cookie', removed],
      ['Accept', '*/*'],
    ],
  },
  {
    held: ['Private-Token', secret, 'Accept', '*/*'],
    expected: ['Private-Token', removed, 'Accept', '*/*'],
  },
  {
    held: { code: 1, spawnargs: ['tool', '--password', secret, 'x'] },
    expected: { code: 1, spawnargs: ['tool', '--password', removed, 'x'] },
  },
  {
    held: ['curl', '-u', `ada:${secret}`, 'x'],
    expected: ['curl', '-u', `ada:${removed}`, 'x'],
  },
  { held: ['sshpass', '-p', 12_345, 'ssh'], expected: ['sshpass', '-p', removed, 'ssh'] },
  { held: ['sshpass', '-p', '22', 'ssh'], expected: ['sshpass', '-p', removed, 'ssh'] },
  { held: ['curl', '-u', '1000:1000'], expected: ['curl', '-u', `1000:${removed}`] },
  {
    held: { kty: 'OKP', crv: 'Ed25519', x: 'x0', d: secret, meta: { d: secret, n: 1 } },
    expected: { kty: 'OKP', crv: 'Ed25519', x: 'x0', d: removed, meta: { d: removed, n: 1 } },
  },
  {
    held: { password: 12_345, session_id: { a: 'b' }, signature: null, 'password hint': 'x' },
    expected: {
      password: removed,
      session_id: removed,
      signature: removed,
      'password hint': removed,
    },
  },
  {
    held: { message: `login failed: token=${secret} at step 2`, 'a"b': 'line\n"two"' },
    expected: { message: `login failed: token=${removed} at step 2`, 'a"b': 'line\n"two"' },
  },
  ...[
    { name: 'pool', value: 'SOL-USDC' },
    { name: 7, value: 'x' },
    ['password', 'email', 'token', 'name'],
    ['ssh', '-p', '22', 'host'],
    ['docker', 'run', '-p', '127.0.0.1:8080:80/tcp', 'image'],
    ['podman', 'run', '-u', '1000:1000', 'image'],
    ['mkdir', '-p', '/var/lib/app'],
    ['git', 'push', '-u', 'origin', 'main'],
    ['ada', 7, 0.5, true, null, { pool: 'SOL-USDC' }, ['a "quoted" word', 'C:\\x\n']],
    { d: 1, code: 'ECONNREFUSED', details: { errno: -111, port: 443 } },
  ].map((held) => ({ held, expected: held })),
];
const parsed = (text: string): unknown => JSON.parse(text);
const loggedAndReadBack = (held: unknown): unknown => {
  const payloads: unknown[] = [];
  const write = (_level: string, payload: string): void => {
    payloads.push(parsed(payload));
  };
  new ConsoleLogger({}, { write }).info('sent', { held });
  return logRedactor().value(payloads);
};
const readings: readonly {
  readonly form: string;
  readonly read: (held: unknown) => unknown;
  readonly logged?: (expected: unknown) => unknown;
}[] = [
  { form: 'a log context', read: (held) => logRedactor().value(held) },
  {
    form: 'compact JSON',
    read: (held) => parsed(logRedactor().text(JSON.stringify(held))),
  },
  {
    form: 'spaced JSON',
    read: (held) => parsed(logRedactor().text(JSON.stringify(held, null, 2))),
  },
  {
    form: 'JSON in a JSON string',
    read: (held) => {
      const text = parsed(logRedactor().text(JSON.stringify(JSON.stringify(held))));
      return parsed(String(text));
    },
  },
  {
    form: 'JSON inside a sentence',
    read: (held) =>
      parsed(
        logRedactor()
          .text(`it's sent: ${JSON.stringify(held)} (2)`)
          .replace(/^it's sent: (.*) \(2\)$/u, '$1'),
      ),
  },
  {
    form: 'a logged line read back',
    read: loggedAndReadBack,
    logged: (held) => [matching.objectContaining({ context: { held }, msg: 'sent' })],
  },
];

describe('one record in every form', () => {
  it.each(
    records.flatMap(({ held, expected }, row) =>
      readings.map(({ form, read, logged = (value: unknown) => value }) => ({
        row,
        form,
        held,
        expected: logged(expected),
        read,
      })),
    ),
  )('comes out as row $row expects when it is $form', ({ held, expected, read }) => {
    expect(read(held)).toEqual(expected);
  });

  const nested = (record: string, strings: number): string =>
    strings === 0 ? record : nested(JSON.stringify({ m: record }), strings - 1);

  it.each([0, 1, 2])('keeps its other members inside %i JSON strings', (strings) => {
    const line = (value: string) => nested(JSON.stringify({ value, name: 'pwd', id: 7 }), strings);

    expect(logRedactor().text(line(secret))).toBe(line(removed));
  });

  it('is removed whole inside a third JSON string, where text rules read it', () => {
    const record = JSON.stringify({ value: secret, name: 'pwd', id: 7 });

    expect(logRedactor().text(nested(record, 3))).toBe(nested(removed, 3));
  });

  it('keeps the digits of a number that a parser would round', () => {
    const line = (value: string) =>
      `{"value":"${value}","name":"pwd","size":12345678901234567890,"price":1.10,"top":1e400}`;

    expect(logRedactor().text(line(secret))).toBe(line(removed));
  });

  it.each(['{ "a" : [ 1, 2.0 ],  "b":"\\u0041" }', '{"b":1,"b":2}', '[1, 2', '{"a":1}}'])(
    'stays byte for byte when nothing in it is removed: %s',
    (line) => {
      expect(logRedactor().text(line)).toBe(line);
    },
  );
});
