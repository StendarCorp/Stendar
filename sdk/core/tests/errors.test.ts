import { generateKeyPairSync } from 'node:crypto';
import { inspect } from 'node:util';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { isSensitiveContextKey, sanitizeErrorText } from '../src/errors.js';

describe('sanitizeErrorText', () => {
  it('redacts secret-shaped material and sensitive assignments from free-form text', () => {
    const evmPrivateKey = `0x${'cd'.repeat(32)}`;

    expect(
      sanitizeErrorText(
        'fetch failed apiKey=top-level-secret Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.signaturepad12',
      ),
    ).toBe('fetch failed apiKey=[REDACTED] [REDACTED]');
    expect(
      sanitizeErrorText(`GET https://api.example/?apiKey=live-secret failed with ${evmPrivateKey}`),
    ).toBe('GET https://api.example/?apiKey=[REDACTED] failed with [REDACTED]');
    expect(sanitizeErrorText('token=nested-secret')).toBe('token=[REDACTED]');
  });

  it('leaves text without secrets unchanged', () => {
    expect(sanitizeErrorText('rpc timeout at https://api.example/')).toBe(
      'rpc timeout at https://api.example/',
    );
  });
});

const sensitiveKeys = [
  'token',
  'password',
  'passphrase',
  'unlockPassphrase',
  'loginPassphrase',
  'seedPhrase',
  'recoveryCodes',
  'botToken',
  'walletSecret',
  'agentCredential',
  'config.password',
  'CB-ACCESS-PASSPHRASE',
  'secret',
  'apiKey',
  'clientSecret',
  'client_secret',
  'access_token',
  'refresh_token',
  'account_number',
  'routingNumber',
  'privateKey',
  'mnemonic',
  'seed',
] as const;
const assignmentForms = [
  { form: 'k=v', line: (key: string) => `failed ${key}=planted-value-1 at step` },
  {
    form: "k: 'v'",
    line: (key: string) => `Error: refused { code: 'EAUTH', ${key}: 'planted-value-1' }`,
  },
  { form: '"k":"v"', line: (key: string) => `{"level":"error","${key}":"planted-value-1"}` },
  { form: 'k="v"', line: (key: string) => `failed ${key}="planted-value-1" at step` },
] as const;

describe.each(assignmentForms)('sanitizeErrorText on a $form assignment', ({ line }) => {
  it.each(sensitiveKeys)('removes the value assigned to %s and keeps the key', (key) => {
    const sanitized = sanitizeErrorText(line(key));

    expect({
      leaked: sanitized.includes('planted-value-1'),
      keptKey: sanitized.includes(key),
    }).toEqual({ leaked: false, keptKey: true });
  });
});

const propertySeed = process.env.STENDAR_PROPERTY_SEED ?? '';
const assertProperty = <Values>(property: fc.IProperty<Values>): void => {
  fc.assert(
    property,
    propertySeed === 'random' ? {} : { seed: propertySeed === '' ? 1 : Number(propertySeed) },
  );
};

const plantedLeaf = 'planted-leaf-7';
const plantedBytes = Buffer.from(plantedLeaf);
const plantedByteForms = [
  [...plantedBytes].map((byte) => byte.toString(16)).join(' '),
  [...plantedBytes].join(', '),
  [...plantedBytes].join(','),
];
const leafString = fc
  .tuple(fc.string({ maxLength: 6 }), fc.string({ maxLength: 6 }))
  .map(([before, after]) => `${before}${plantedLeaf}${after}`);
const longLeafString = fc
  .tuple(fc.string({ maxLength: 6 }), fc.string({ maxLength: 6 }))
  .map(
    ([before, after]) => `${'a'.repeat(30)}${before}\n${plantedLeaf}${'b'.repeat(30)}\n${after}`,
  );
const valueHoldingLeaf = fc.letrec<{ node: unknown }>((tie) => ({
  node: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    leafString,
    longLeafString,
    fc.constant(Buffer.from(plantedBytes)),
    fc.constant(new Uint8Array(plantedBytes)),
    fc.array(tie('node'), { minLength: 1, maxLength: 4 }),
    fc.dictionary(fc.string({ maxLength: 8 }), tie('node'), { minKeys: 1, maxKeys: 4 }),
    fc.array(tie('node'), { minLength: 1, maxLength: 3 }).map((values) => new Set(values)),
    fc
      .array(fc.tuple(fc.string({ maxLength: 8 }), tie('node')), { minLength: 1, maxLength: 3 })
      .map((entries) => new Map(entries)),
  ),
})).node;
const serializations = [
  { form: 'compact JSON', of: (value: unknown) => JSON.stringify(value) },
  { form: 'spaced JSON', of: (value: unknown) => JSON.stringify(value, null, 2) },
  {
    form: 'JSON inside a JSON string',
    of: (value: unknown) => JSON.stringify(JSON.stringify(value)),
  },
  {
    form: 'util.inspect',
    of: (value: unknown) => inspect(value, { depth: null, breakLength: Infinity }),
  },
  { form: 'multi-line util.inspect', of: (value: unknown) => inspect(value, { depth: null }) },
] as const;
const leaks = (text: string): boolean =>
  text.includes(plantedLeaf) || plantedByteForms.some((form) => text.includes(form));

describe.each(serializations)('sanitizeErrorText on a sensitive key in $form', ({ of }) => {
  it('removes every string and byte under the key, however deeply the value nests it', () => {
    assertProperty(
      fc.property(
        fc.constantFrom(...sensitiveKeys),
        valueHoldingLeaf,
        fc.boolean(),
        (key, value, asMap) => {
          const holder = asMap
            ? new Map<string, unknown>([
                [key, value],
                ['venue', 'coinbase'],
              ])
            : { [key]: value, venue: 'coinbase' };
          expect(leaks(sanitizeErrorText(`provider refused ${of(holder)}`))).toBe(false);
        },
      ),
    );
  });
});

const privateKeyPems = [
  generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({
    format: 'pem',
    type: 'sec1',
  }),
  generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }),
].map(String);
const pemRenderings = [
  ...serializations.map(
    ({ of }) =>
      (key: string, pem: string) =>
        of({ [key]: pem }),
  ),
  (key: string, pem: string) => inspect(new Map([[key, pem]])),
  (key: string, pem: string) => inspect({ outer: { [key]: pem } }),
  (key: string, pem: string) => `${key}=${pem}`,
  (key: string, pem: string) => `${key}: ${pem}`,
];
const bodyPieces = (pem: string): readonly string[] =>
  pem
    .split('\n')
    .filter((line) => line.length > 0 && !line.startsWith('-----'))
    .flatMap((line) =>
      Array.from({ length: Math.floor(line.length / 16) }, (_, index) =>
        line.slice(index * 16, index * 16 + 16),
      ),
    );

describe('sanitizeErrorText on a PEM private key', () => {
  it('leaves no piece of the key body under any key, in any rendering', () => {
    assertProperty(
      fc.property(
        fc.constantFrom(...sensitiveKeys, 'material'),
        fc.constantFrom(...privateKeyPems),
        fc.constantFrom(...pemRenderings),
        (key, pem, render) => {
          const sanitized = sanitizeErrorText(`refused ${render(key, pem)}`);
          expect(bodyPieces(pem).filter((piece) => sanitized.includes(piece))).toEqual([]);
        },
      ),
    );
  });
});

describe('sanitizeErrorText on a sensitive key whose value has a secret shape', () => {
  it('removes the whole value, including what follows the shape', () => {
    assertProperty(
      fc.property(
        fc.constantFrom(...sensitiveKeys),
        fc.constantFrom(
          `0x${'ab'.repeat(32)}`,
          '3'.repeat(88),
          'eyJhbGciOiJ.eyJzdWIiOiJ.c2lnbmF0dXJl',
        ),
        fc.stringMatching(/^[A-Za-z0-9]{1,12}$/),
        (key, shape, suffix) => {
          const sanitized = sanitizeErrorText(`${key}=${shape}${suffix}-tail`);
          expect(sanitized.includes(`${suffix}-tail`)).toBe(false);
        },
      ),
    );
  });
});

describe('sanitizeErrorText on any unquoted value', () => {
  it('leaves no character of the value, whatever brackets or quotes it holds', () => {
    assertProperty(
      fc.property(
        fc.constantFrom(...sensitiveKeys),
        fc
          .stringMatching(/^[^\s&;,"'>][^\s&;,"']{0,15}$/)
          .filter((value) => !value.startsWith('//')),
        (key, value) => {
          const sanitized = sanitizeErrorText(`${key}=${value} next1`);
          expect(sanitized.slice(0, key.length + 1)).toBe(`${key}=`);
          expect(sanitized.slice(key.length + 1)).toMatch(
            /^(?:\\*`)?\[REDACTED\](?:\\*`)?(?: next1)?$/,
          );
        },
      ),
    );
  });
});

describe('sanitizeErrorText on large hostile text', () => {
  it.each([
    ['a:[', ''],
    ['a=b {', ''],
    ['password:[', ''],
    [' token: "', ''],
    ['x\\\\', ''],
    ['eyJ_', ''],
    ['eyj', '.aaaaaaaaaaa.aaaaaaaaaaa'],
    [`${'a'.repeat(87)}eyJ`, '.aaaaaaaaaaa.aaaaaaaaaaa'],
  ])('redacts 2 MiB of %j in linear time', (unit, tail) => {
    const text = `${unit.repeat(Math.ceil((2 * 1024 * 1024) / unit.length))}${tail}`;
    const started = performance.now();
    sanitizeErrorText(text);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe('sanitizeErrorText on one very long run', () => {
  it.each([
    '',
    '0x',
    'Bearer ',
    '12345:',
    'stendar_mcp_',
    'token=',
    ['-----BEGIN', 'PRIVATE KEY-----'].join(' '),
  ])('redacts %j and then 8 MiB of letters without throwing', (lead) => {
    expect(sanitizeErrorText(`${lead}${'a'.repeat(8 * 1024 * 1024)}`)).toContain('[REDACTED]');
  });
});

describe('sanitizeErrorText on values longer than one token', () => {
  it.each([
    [
      'an authorization scheme and its credential',
      'Authorization: Basic dXNlcjpwYXNz',
      'dXNlcjpwYXNz',
    ],
    ['every word of a mnemonic', 'restore failed mnemonic: abandon ability able', 'ability'],
    ['every word of a comma-joined mnemonic', 'mnemonic=abandon,ability,able', 'ability'],
    ['every capitalized word of a seed phrase', 'seedPhrase: Abandon Ability Able', 'Ability'],
    ['a value after a Map arrow', "Map(1) { 'password' => 'arrow-planted' }", 'arrow-planted'],
    ['the bytes of a Buffer', '{ privateKey: <Buffer 30 31 32> }', '30 31 32'],
    ['the password in a URL', 'connect https://ada:url-planted@rpc.example/v1', 'url-planted'],
    [
      'a URL password with no user name',
      'connect https://:url-planted@rpc.example/v3/x',
      'url-planted',
    ],
    [
      'a Telegram bot token in its Bot API URL',
      'GET https://api.telegram.org/bot123456789:AAbot-planted-token-value-0123456789/getMe',
      'bot-planted-token',
    ],
    [
      'the body of a PEM private key that never ends',
      '-----BEGIN PRIVATE KEY-----\nMIIEpemplanted',
      'MIIEpemplanted',
    ],
    ['a quoted value that never closes', 'refused token: "abc-planted', 'abc-planted'],
    ['a value in escaped JSON', String.raw`body {\"apiKey\":\"esc-planted\"}`, 'esc-planted'],
  ])('removes %s', (_name, line, planted) => {
    expect(sanitizeErrorText(line)).not.toContain(planted);
  });
});

const finalSecretWords = [
  'token',
  'seed',
  'auth',
  'authorization',
  'secret',
  'password',
  'passphrase',
  'credential',
  'credentials',
  'mnemonic',
] as const;
const compoundKeyWithFinalSecretWord = fc
  .tuple(
    fc.array(fc.tuple(fc.stringMatching(/^[a-z][a-z0-9]{0,7}$/), fc.constantFrom('_', '-', '.')), {
      minLength: 1,
      maxLength: 3,
    }),
    fc.constantFrom(...finalSecretWords),
    fc.constantFrom(
      (word: string) => word,
      (word: string) => word.toUpperCase(),
      (word: string) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`,
    ),
  )
  .map(([parts, word, casing]) =>
    casing(`${parts.map(([part, separator]) => `${part}${separator}`).join('')}${word}`),
  );
const compoundKeyForms = [
  ...assignmentForms,
  { form: 'k: "v"', line: (key: string) => `refused ${key}: "planted-value-1"` },
  { form: 'k: v', line: (key: string) => `refused ${key}: planted-value-1 at step` },
] as const;

describe('isSensitiveContextKey on a key whose last part after a separator is a secret word', () => {
  it('reports the key as sensitive', () => {
    assertProperty(
      fc.property(compoundKeyWithFinalSecretWord, (key) => {
        expect(isSensitiveContextKey(key)).toBe(true);
      }),
    );
  });
});

describe('sanitizeErrorText on a key whose last part after a separator is a secret word', () => {
  it('removes the assigned value and keeps the key in each quoted and unquoted form', () => {
    assertProperty(
      fc.property(
        compoundKeyWithFinalSecretWord,
        fc.constantFrom(...compoundKeyForms),
        (key, { line }) => {
          const sanitized = sanitizeErrorText(line(key));
          expect({
            leaked: sanitized.includes('planted-value-1'),
            keptKey: sanitized.includes(key),
          }).toEqual({ leaked: false, keptKey: true });
        },
      ),
    );
  });
});

describe('sanitizeErrorText on keys that name no secret', () => {
  it('leaves token metadata, URLs, and times unchanged', () => {
    const text = "inputToken: 'USDC' tokenMint=So111 at https://api.example/ 12:30 Error: x";

    expect(sanitizeErrorText(text)).toBe(text);
  });
});

describe('isSensitiveContextKey', () => {
  it('matches compound credential keys without matching token metadata', () => {
    expect(isSensitiveContextKey('walletPrivateKey')).toBe(true);
    expect(isSensitiveContextKey('x-api-key')).toBe(true);
    expect(isSensitiveContextKey('inputToken')).toBe(false);
    expect(isSensitiveContextKey('tokenMint')).toBe(false);
  });
});

const mainRedactorKeyExact = new Set([
  'privatekey',
  'secretkey',
  'mnemonic',
  'seed',
  'apiprivatekey',
  'apikey',
  'password',
  'secret',
  'token',
  'authorization',
  'auth',
  'credential',
  'credentials',
]);
const mainRedactorKeyTerms = [
  'apiprivatekey',
  'privatekey',
  'secretkey',
  'apikey',
  'authtoken',
  'accesstoken',
  'refreshtoken',
  'sessiontoken',
  'bearertoken',
  'clientsecret',
  'apisecret',
];
const mainRedactorKeySensitive = (key: string): boolean => {
  const compactKey = key.replace(/[^a-z0-9]/gi, '').toLowerCase();
  return (
    mainRedactorKeyExact.has(compactKey) ||
    mainRedactorKeyTerms.some((term) => compactKey.includes(term))
  );
};
const mainRedactor = (text: string): string =>
  text
    .replace(
      /[1-9A-HJ-NP-Za-km-z]{86,88}|0x[0-9a-fA-F]{64}|bearer\s+[A-Za-z0-9._~+/=-]{16,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gi,
      '[REDACTED]',
    )
    .replace(
      /(^|[?&;,\s])(api[_-]?private[_-]?key|private[_-]?key|secret[_-]?key|api[_-]?key|authorization|credentials?|mnemonic|password|token|secret|seed|auth)\s*([:=])\s*(?!\/\/)([^\s&;,"']+)/gi,
      (match, prefix: string, key: string, separator: string, value: string) =>
        value.length === 0 || !mainRedactorKeySensitive(key)
          ? match
          : `${prefix}${key}${separator}[REDACTED]`,
    );

const joiningFragment = fc.oneof(
  fc.constantFrom(
    ...sensitiveKeys,
    'authorization',
    'credentials',
    'auth',
    'secret_key',
    'api-private-key',
  ),
  fc.constantFrom('=', ': ', ':', ' = ', '="', ": '", ' => ', '":"', '\\":\\"'),
  fc.constantFrom(' ', '\n', '?', '&', ';', ',', '{', '}', '[', ']', '(', ')', '<', '>', '`'),
);
const valueFragment = fc.oneof(
  fc.constantFrom(
    `0x${'4f'.repeat(32)}`,
    '5'.repeat(87),
    'Bearer abcdefghijklmnopqrstu',
    'eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.c2lnbmF0dXJlMTIz',
    '-----BEGIN EC PRIVATE KEY-----\nMHcCAQEEIBodyLine\n-----END EC PRIVATE KEY-----',
  ),
  fc.stringMatching(/^[\x21-\x7e]{6,12}$/),
);
const textFragments = fc.array(
  fc.oneof(
    joiningFragment.map((text) => ({ text, value: false })),
    valueFragment.map((text) => ({ text, value: true })),
  ),
  { minLength: 1, maxLength: 12 },
);
const sixCharacterPieces = (text: string): readonly string[] =>
  Array.from({ length: Math.max(0, text.length - 5) }, (_, index) => text.slice(index, index + 6));

describe('sanitizeErrorText against the redactor it replaced', () => {
  it('removes every six-character piece of a value that the replaced redactor removed', () => {
    assertProperty(
      fc.property(textFragments, (fragments) => {
        const text = fragments.map((fragment) => fragment.text).join('');
        const before = mainRedactor(text);
        const after = sanitizeErrorText(text);
        const kept = fragments
          .filter((fragment) => fragment.value)
          .flatMap((fragment) => sixCharacterPieces(fragment.text))
          .filter((piece) => !before.includes(piece) && after.includes(piece));
        expect(kept).toEqual([]);
      }),
    );
  });
});

const plantedTaggedValue = 'planted-value-2';
const indexedAndTaggedForms = [
  {
    form: "o['k'] = 'v'",
    line: (key: string, value: string) => `set h['${key}'] = '${value}' ok`,
    redacted: "set h['token'] = '[REDACTED]' ok",
  },
  {
    form: 'o["k"]="v"',
    line: (key: string, value: string) => `set h["${key}"]="${value}" ok`,
    redacted: 'set h["token"]="[REDACTED]" ok',
  },
  {
    form: 'o[`k`] = v',
    line: (key: string, value: string) => `set h[\`${key}\`] = ${value}; ok`,
    redacted: 'set h[`token`] = [REDACTED]; ok',
  },
  {
    form: 'o[k]=v',
    line: (key: string, value: string) => `set h[${key}]=${value}; ok`,
    redacted: 'set h[token]=[REDACTED]; ok',
  },
  {
    form: "o[ 'k' ] = 'v'",
    line: (key: string, value: string) => `set h[ '${key}' ] = '${value}' ok`,
    redacted: "set h[ 'token' ] = '[REDACTED]' ok",
  },
  {
    form: "o[\\n'k'\\n] = 'v'",
    line: (key: string, value: string) => `set h[\n'${key}'\n] = '${value}' ok`,
    redacted: "set h[\n'token'\n] = '[REDACTED]' ok",
  },
  {
    form: "o['k'] += 'v'",
    line: (key: string, value: string) => `set h['${key}'] += '${value}' ok`,
    redacted: "set h['token'] += '[REDACTED]' ok",
  },
  {
    form: 'o[:k] = v',
    line: (key: string, value: string) => `set params[:${key}] = ${value}; ok`,
    redacted: 'set params[:token] = [REDACTED]; ok',
  },
  {
    form: '{ :k => "v" }',
    line: (key: string, value: string) => `set { :${key} => "${value}" } ok`,
    redacted: 'set { :token => "[REDACTED]" } ok',
  },
  {
    form: 'call :k => "v"',
    line: (key: string, value: string) => `authenticate :${key} => "${value}" ok`,
    redacted: 'authenticate :token => "[REDACTED]" ok',
  },
  {
    form: "o['k'] ||= 'v'",
    line: (key: string, value: string) => `set h['${key}'] ||= '${value}' ok`,
    redacted: "set h['token'] ||= '[REDACTED]' ok",
  },
  {
    form: '<k>v</k>',
    line: (key: string, value: string) => `body <${key}>${value}</${key}> ok`,
    redacted: 'body <token>[REDACTED]</token> ok',
  },
  {
    form: '<k a="1">v</k>',
    line: (key: string, value: string) => `body <${key} encoding="utf-8">${value}</${key}> ok`,
    redacted: 'body <token encoding="utf-8">[REDACTED]</token> ok',
  },
  {
    form: 'multi-line <k>',
    line: (key: string, value: string) => `body <${key}>\n  ${value}\n</${key}> ok`,
    redacted: 'body <token>[REDACTED]</token> ok',
  },
  {
    form: '<ns:k>v</ns:k>',
    line: (key: string, value: string) => `body <ns:${key}>${value}</ns:${key}> ok`,
    redacted: 'body <ns:token>[REDACTED]</ns:token> ok',
  },
  {
    form: '<k> with CDATA',
    line: (key: string, value: string) => `body <${key}><![CDATA[${value}]]></${key}> ok`,
    redacted: 'body <token>[REDACTED]</token> ok',
  },
  {
    form: '<k> with a child element',
    line: (key: string, value: string) => `body <${key}><value>${value}</value></${key}> ok`,
    redacted: 'body <token>[REDACTED]</token> ok',
  },
  {
    form: '<k> with a < inside the value',
    line: (key: string, value: string) => `body <${key}>ab<c${value}</${key}> ok`,
    redacted: 'body <token>[REDACTED]</token> ok',
  },
  {
    form: 'unclosed <k>v',
    line: (key: string, value: string) => `body <${key}>${value}\nnext line`,
    redacted: 'body <token>[REDACTED]\nnext line',
  },
] as const;

describe.each(indexedAndTaggedForms)(
  'sanitizeErrorText on a sensitive key in $form',
  ({ line, redacted }) => {
    it('replaces only the value', () => {
      expect(sanitizeErrorText(line('token', plantedTaggedValue))).toBe(redacted);
    });

    it.each(sensitiveKeys)('removes the value under %s and keeps the key', (key) => {
      const sanitized = sanitizeErrorText(line(key, plantedTaggedValue));

      expect({
        leaked: sanitized.includes(plantedTaggedValue),
        keptKey: sanitized.includes(key),
      }).toEqual({ leaked: false, keptKey: true });
    });
  },
);

describe('sanitizeErrorText on bracket indexes and tags that name no secret', () => {
  it.each([
    ['a bracket index', "headers['content-type'] = 'json'"],
    ['an element', '<venue>coinbase</venue>'],
    ['a placeholder in usage text', 'Usage: stendar pair <token> [--relay <url>]'],
    ['a placeholder followed by more lines', 'expected <password> argument\norder=42 failed'],
    ['a placeholder followed by punctuation', 'expected <token>, got none'],
    ['a generic type', 'list<Token> items failed at step 3'],
    ['a generic type in parentheses', 'Promise<Token>) failed at step 3'],
    ['a self-closing element', '<token />\nline two\n</token>'],
    [
      'a placeholder before a later element of the same name',
      'usage: pair <token>\nstep 2 ok\nreply <token>S</token>',
    ],
  ])('leaves %s unchanged apart from a later element', (_name, text) => {
    expect(sanitizeErrorText(text)).toBe(
      text.replace('<token>S</token>', '<token>[REDACTED]</token>'),
    );
  });
});

const spacedSecretNames = [
  'seed phrase',
  'recovery phrase',
  'secret phrase',
  'private key',
  'secret key',
  'api key',
  'client secret',
  'access token',
  'refresh token',
  'session token',
  'bot token',
] as const;
const spacedNameForms = [
  {
    form: 'k: words',
    line: (name: string) => `restore failed, ${name}: abandon ability able about`,
  },
  { form: 'k = "v"', line: (name: string) => `set ${name} = "abandon-ability-able"` },
  { form: 'k=v', line: (name: string) => `set ${name}=abandon-ability-able; done` },
  { form: '{"k": "v"}', line: (name: string) => `{"${name}": "abandon ability able about"}` },
  { form: "{'k': 'v'}", line: (name: string) => `{'${name}': 'abandon ability able about'}` },
  { form: '"k"="v"', line: (name: string) => `set "${name}"="abandon-ability-able"` },
  { form: 'o["k"] = "v"', line: (name: string) => `set h["${name}"] = "abandon ability able"` },
] as const;
const nameCasings = [
  (name: string) => name,
  (name: string) => name.toUpperCase(),
  (name: string) => name.replace(/\b[a-z]/g, (letter) => letter.toUpperCase()),
] as const;

describe.each(spacedNameForms)(
  'sanitizeErrorText on a two-word secret name in $form',
  ({ line }) => {
    it.each(spacedSecretNames)(
      'removes the value under %s in any case and keeps the name',
      (secretName) => {
        const leakedPattern = secretName.endsWith('phrase')
          ? /abandon|ability|able|about/i
          : /abandon/i;
        const results = nameCasings.map((casing) => {
          const name = casing(secretName);
          const sanitized = sanitizeErrorText(line(name));
          return {
            name,
            leaked: leakedPattern.test(sanitized),
            keptName: sanitized.includes(name),
          };
        });

        expect(results.filter(({ leaked, keptName }) => leaked || !keptName)).toEqual([]);
      },
    );
  },
);

describe('sanitizeErrorText on two words that name no secret', () => {
  it.each(['order status: filled at step 3', '{"order status": "filled"}'])(
    'leaves %s unchanged',
    (text) => {
      expect(sanitizeErrorText(text)).toBe(text);
    },
  );
});
