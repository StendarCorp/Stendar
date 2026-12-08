import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { SEED_SETTING, propertyRunParameters } from './support/property-runs.js';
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

const assertProperty = <Values>(property: fc.IProperty<Values>, runs?: number): void => {
  fc.assert(
    property,
    propertyRunParameters(
      process.env[SEED_SETTING],
      runs === undefined ? undefined : { seeded: runs, random: runs },
    ),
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
  it('leaves no character of the value, whatever brackets, quotes or slashes it holds', () => {
    assertProperty(
      fc.property(
        fc.constantFrom(...sensitiveKeys),
        fc
          .stringMatching(/^[^\s&;,"'][^\s&;,"']{0,15}$/)
          .filter((value) => value !== '//' && !/^[)\]}]+$/u.test(value) && !value.startsWith('>')),
        (key, value) => {
          const sanitized = sanitizeErrorText(`${key}=${value} next1`);
          expect(sanitized.slice(0, key.length + 1)).toBe(`${key}=`);
          expect(sanitized.slice(key.length + 1)).toMatch(
            /^>?(?:\\*`)?\[REDACTED\](?:\\*`)?(?: next1)?$/,
          );
        },
      ),
    );
  });

  it('leaves a value that is only the two slashes that open a comment', () => {
    expect(sanitizeErrorText('token=// next1')).toBe('token=// next1');
  });

  it.each([
    ['an arrow and the brace that closes the object', '{ apiKey => }'],
    ['a colon and the brace that closes the object', '{ token: }'],
    ['an equals sign and the bracket that closes the list', '[ token= ]'],
    ['an equals sign and the parenthesis that closes the call', '( token= )'],
    ['an arrow and the brace that closes a printed map', 'Map(1) { token => }'],
  ])('leaves a key followed by %s, which assigns no value', (_name, text) => {
    expect(sanitizeErrorText(text)).toBe(text);
  });
});

const plantedFreeText = 'planted-value-19';
const charactersBeforeKey = [
  '',
  'é',
  'ñ',
  '東',
  '٣',
  'á',
  '“',
  '«',
  '—',
  '、',
  '​',
  '.',
  ':',
  ';',
  '!',
  '(',
  ')',
  '/',
  '>',
  ' ',
  '\t',
  ' ',
  '　',
  ' expected "" ',
  " msg: '-' ",
  ' _x.',
  ' --x.',
  ' 1x.',
  ' -x.',
  ' $',
  ' _',
  ' a$',
  ' a.$',
  ' a$_',
  ' a$1',
  ' a$.',
  ' token: a: ',
  ' --token a: ',
  ' auth: failed: ',
  ' password: ',
  ' token: password: ',
  ' token: auth:\n',
  ' authorization => ',
  ' authorization: Bearer ',
  ' {"label":"password:",',
  " 'token=' ",
  String.raw` {\"password\":\"token:\",`,
] as const;
const holderQuotes = ['', "'", '"', '`', String.raw`\'`, String.raw`\"`] as const;
const valueSeparators = [' ', '\t', ' ', ' ', '　'] as const;
const trailingContexts = ['', ' at step 2', `, '--retries=2' ]`, ' }', ';', '\n next=1'] as const;
const headerLineKeys = ['Cookie', 'cookie', 'Set-Cookie', 'set-cookie'] as const;
const headerPairKeys = [
  'Cookie',
  'set-cookie',
  'Authorization',
  'proxy-authorization',
  'X-Api-Key',
  'CB-ACCESS-SIGN',
  'x-amz-security-token',
] as const;
const wordListKeys = ['mnemonic', 'seedPhrase', 'recoveryPhrase', 'seed'] as const;
const flagKeys = sensitiveKeys.filter((key) => !key.includes('.'));
const keyCasings = [
  (key: string) => key,
  (key: string) => key.toUpperCase(),
  (key: string) => key.toLowerCase(),
] as const;

const pickFrom = <Value>(values: readonly Value[], index: number): Value => {
  const value = values[index % values.length];
  if (value === undefined) throw new Error('a planted shape list is empty');
  return value;
};

const tokenValues = [
  plantedFreeText,
  `//${plantedFreeText}`,
  `a=${plantedFreeText}`,
  `é${plantedFreeText}`,
  `${plantedFreeText}=x`,
  `0x${plantedFreeText}`,
] as const;
const quotedValues = (delimiter: string): readonly string[] => {
  const other = delimiter.endsWith("'") ? '`' : "'";
  return [
    plantedFreeText,
    `theme=dark; session=${plantedFreeText}`,
    `name=O${other}Brien; session=${plantedFreeText}`,
    `a=b${other}; s=${plantedFreeText}`,
    `a=b\\${delimiter}; s=${plantedFreeText}`,
    `é ${plantedFreeText}`,
    `C:\\\\${delimiter}, ${delimiter}token${delimiter}: ${delimiter}${plantedFreeText}`,
  ];
};
const headerValues = (holder: string): readonly string[] => {
  const inner = holder === '' ? "'" : holder.slice(-1);
  const otherQuote = inner === '"' ? "'" : '"';
  return [
    `session=${plantedFreeText}`,
    `theme=dark; session=${plantedFreeText}`,
    `name=O${inner}Brien; session=${plantedFreeText}`,
    `a=b${inner}; s=${plantedFreeText}`,
    `a=b\\${inner}; s=${plantedFreeText}`,
    `é=1; s=${plantedFreeText}`,
    `theme=${otherQuote}dark${otherQuote}, s=${plantedFreeText}`,
    `a=1; Path=/, s=${plantedFreeText}`,
  ];
};
const wordListValues = (separator: string): readonly string[] => [
  `abandon${separator}ability${separator}${plantedFreeText}`,
  `1.abandon${separator}2.ability${separator}3.${plantedFreeText}`,
  `abandon,${separator}co-op,${separator}${plantedFreeText}`,
  `Abandon${separator}Ability${separator}${plantedFreeText} (12 words)`,
  `1.${separator}abandon${separator}2.${separator}${plantedFreeText}`,
  `1)${separator}abandon${separator}2)${separator}${plantedFreeText}`,
  `co-op${separator}abandon${separator}${plantedFreeText}`,
];

const chainedValues = (separator: string): readonly string[] => [
  `password:${separator}${plantedFreeText}`,
  `$1password:${separator}${plantedFreeText}`,
  `_password:${separator}${plantedFreeText}`,
  `$_seed:${separator}${plantedFreeText}`,
  `x$_apiKey=$1seed:${separator}${plantedFreeText}`,
  `secret:${separator}token:${separator}${plantedFreeText}`,
];

type PickValue = (values: readonly string[]) => string;
interface PlantedForm {
  readonly form: string;
  readonly keys: readonly string[];
  readonly holderBounds: boolean;
  readonly body: (key: string, pick: PickValue, separator: string, holder: string) => string;
}
const plantedForms: readonly PlantedForm[] = [
  {
    form: 'k=v',
    keys: sensitiveKeys,
    holderBounds: true,
    body: (key, pick) => `${key}=${pick(tokenValues)}`,
  },
  {
    form: 'k: v',
    keys: sensitiveKeys,
    holderBounds: true,
    body: (key, pick) => `${key}: ${pick(tokenValues)}`,
  },
  {
    form: 'k = v',
    keys: sensitiveKeys,
    holderBounds: true,
    body: (key, pick) => `${key} = ${pick(tokenValues)}`,
  },
  {
    form: 'k\uff1av',
    keys: sensitiveKeys,
    holderBounds: true,
    body: (key, pick) => `${key}\uff1a${pick(tokenValues)}`,
  },
  {
    form: 'k\u200b: v',
    keys: sensitiveKeys,
    holderBounds: true,
    body: (key, pick) => `${key}\u200b: ${pick(tokenValues)}`,
  },
  {
    form: 'k=k2: v',
    keys: sensitiveKeys,
    holderBounds: true,
    body: (key, pick, separator) => `${key}=${pick(chainedValues(separator))}`,
  },
  {
    form: 'k: k2: v',
    keys: sensitiveKeys,
    holderBounds: true,
    body: (key, pick, separator) => `${key}: ${pick(chainedValues(separator))}`,
  },
  {
    form: 'k := v',
    keys: sensitiveKeys,
    holderBounds: true,
    body: (key, pick) => `${key} := ${pick(tokenValues)}`,
  },
  {
    form: 'k:: v',
    keys: sensitiveKeys,
    holderBounds: true,
    body: (key, pick) => `${key}:: ${pick(tokenValues)}`,
  },
  {
    form: 'k := "v"',
    keys: sensitiveKeys,
    holderBounds: false,
    body: (key, pick) => `${key} := "${pick(quotedValues('"'))}"`,
  },
  {
    form: 'k:"v"',
    keys: sensitiveKeys,
    holderBounds: false,
    body: (key, pick) => `${key}:"${pick(quotedValues('"'))}"`,
  },
  {
    form: "k: 'v'",
    keys: sensitiveKeys,
    holderBounds: false,
    body: (key, pick) => `${key}: '${pick(quotedValues("'"))}'`,
  },
  {
    form: '"k":"v"',
    keys: sensitiveKeys,
    holderBounds: false,
    body: (key, pick) => `"${key}":"${pick(quotedValues('"'))}"`,
  },
  {
    form: 'k=`v`',
    keys: sensitiveKeys,
    holderBounds: false,
    body: (key, pick) => `${key}=\`${pick(quotedValues('`'))}\``,
  },
  {
    form: '--k=v',
    keys: flagKeys,
    holderBounds: true,
    body: (key, pick) => `--${key}=${pick(tokenValues)}`,
  },
  {
    form: '--k v',
    keys: flagKeys,
    holderBounds: true,
    body: (key, pick, separator) => `--${key}${separator}${pick(tokenValues)}`,
  },
  {
    form: '-k v',
    keys: flagKeys,
    holderBounds: true,
    body: (key, pick, separator) => `-${key}${separator}${pick(tokenValues)}`,
  },
  {
    form: 'header: pairs',
    keys: headerLineKeys,
    holderBounds: true,
    body: (key, pick, _separator, holder) => `${key}: ${pick(headerValues(holder))}`,
  },
  {
    form: "'header': pairs",
    keys: headerLineKeys,
    holderBounds: true,
    body: (key, pick, _separator, holder) => `'${key}': ${pick(headerValues(holder))}`,
  },
  {
    form: '"header": pairs',
    keys: headerLineKeys,
    holderBounds: true,
    body: (key, pick, _separator, holder) => `"${key}": ${pick(headerValues(holder))}`,
  },
  {
    form: '--header=pairs',
    keys: headerLineKeys,
    holderBounds: true,
    body: (key, pick, _separator, holder) => `--${key}=${pick(headerValues(holder))}`,
  },
  {
    form: "'header', 'value' pair",
    keys: headerPairKeys,
    holderBounds: false,
    body: (key, pick) => `'${key}', '${pick(quotedValues("'"))}'`,
  },
  {
    form: String.raw`\'header\', \'value\' pair`,
    keys: headerPairKeys,
    holderBounds: false,
    body: (key, pick) => `\\'${key}\\', \\'${pick(quotedValues(String.raw`\'`))}\\'`,
  },
  {
    form: String.raw`\"header\", \"value\" pair`,
    keys: headerPairKeys,
    holderBounds: false,
    body: (key, pick) => `\\"${key}\\", \\"${pick(quotedValues(String.raw`\"`))}\\"`,
  },
  {
    form: 'word list, then another key',
    keys: wordListKeys,
    holderBounds: true,
    body: (key, pick, separator) =>
      `${key}: abandon${separator}ability${separator}${pick(['wallet.passphrase', 'x.apiSecret', 'passphrase', '2fa-token'])} = ${plantedFreeText}`,
  },
  {
    form: 'k: word list',
    keys: wordListKeys,
    holderBounds: true,
    body: (key, pick, separator) => `${key}: ${pick(wordListValues(separator))}`,
  },
  {
    form: 'k=word list',
    keys: wordListKeys,
    holderBounds: true,
    body: (key, pick, separator) => `${key}=${pick(wordListValues(separator))}`,
  },
  {
    form: '<k attr="v"/>',
    keys: sensitiveKeys,
    holderBounds: false,
    body: (key, pick) => `<${key} value="${pick(quotedValues('"'))}"/>`,
  },
  {
    form: "<k a='x' attr='v'>",
    keys: sensitiveKeys,
    holderBounds: false,
    body: (key, pick) => `<${key} id='x' value='${pick(quotedValues("'"))}'>`,
  },
  {
    form: '<k attr=v />',
    keys: sensitiveKeys,
    holderBounds: false,
    body: (key, pick) => `<${key} value=${pick(tokenValues)} />`,
  },
  {
    form: '<e key="k" value="v"/>',
    keys: sensitiveKeys,
    holderBounds: false,
    body: (key, pick) => `<add key="${key}" value="${pick(quotedValues('"'))}"/>`,
  },
  {
    form: '<e x:Key="k" value="v"/>',
    keys: sensitiveKeys,
    holderBounds: false,
    body: (key, pick) => `<add x:Key="${key}" value="${pick(quotedValues('"'))}"/>`,
  },
  {
    form: '<e key="k">v</e>',
    keys: sensitiveKeys,
    holderBounds: false,
    body: (key, pick) => `<entry key="${key}">${pick(tokenValues)}</entry>`,
  },
  {
    form: '<e key="x k">v</e>',
    keys: sensitiveKeys,
    holderBounds: false,
    body: (key, pick) => `<entry key="x ${key}">${pick(tokenValues)}</entry>`,
  },
  {
    form: '<e note="a<b>" key="k">v</e>',
    keys: sensitiveKeys,
    holderBounds: false,
    body: (key, pick) => `<entry note="a<b/>" key="${key}">${pick(tokenValues)}</entry>`,
  },
  {
    form: '<a note="x <e key="k">v</e>',
    keys: sensitiveKeys,
    holderBounds: false,
    body: (key, pick) => `<a note="x <entry key="${key}">${pick(tokenValues)}</entry>`,
  },
  {
    form: '<a note="x <e note="a>b" key="k">v</e>',
    keys: sensitiveKeys,
    holderBounds: false,
    body: (key, pick) => `<a note="x <entry note="a>b" key="${key}">${pick(tokenValues)}</entry>`,
  },
  {
    form: 'k! (:symbol => v)',
    keys: sensitiveKeys,
    holderBounds: false,
    body: (key, pick) => `${key}! (:x => ${pick(tokenValues)})`,
  },
  {
    form: 'k @a, X::Y, 10 => v',
    keys: sensitiveKeys,
    holderBounds: true,
    body: (key, pick) => `${key} @a, X::Y, 10 => ${pick(tokenValues)}`,
  },
  {
    form: 'k :"symbol" => "v"',
    keys: sensitiveKeys,
    holderBounds: false,
    body: (key, pick) => `${key} :"x" => "${pick(quotedValues('"'))}"`,
  },
  {
    form: 'k(:symbol => "v")',
    keys: sensitiveKeys,
    holderBounds: false,
    body: (key, pick) => `${key}(:x => "${pick(quotedValues('"'))}")`,
  },
  {
    form: 'k "a", :symbol => v',
    keys: sensitiveKeys,
    holderBounds: true,
    body: (key, pick, separator) => `${key} "a", :x${separator}=>${separator}${pick(tokenValues)}`,
  },
  {
    form: 'k :symbol => "v"',
    keys: sensitiveKeys,
    holderBounds: false,
    body: (key, pick) => `${key} :x => "${pick(quotedValues('"'))}"`,
  },
  {
    form: 'k :symbol => v',
    keys: sensitiveKeys,
    holderBounds: true,
    body: (key, pick, separator) => `${key} :x${separator}=>${separator}${pick(tokenValues)}`,
  },
];
const formNamed = (name: string): PlantedForm => {
  const form = plantedForms.find((candidate) => candidate.form === name);
  if (form === undefined) throw new Error(`no planted form is named ${name}`);
  return form;
};
const plantedFormNames = plantedForms.map((form) => form.form);
const holderBoundFormNames = plantedForms
  .filter((form) => form.holderBounds)
  .map((form) => form.form);
const keyIndexes = fc.nat({ max: 23 });
const casingIndexes = fc.nat({ max: 2 });
const valueIndexes = fc.nat({ max: 7 });

const plantedBody = (
  form: PlantedForm,
  { keyIndex, casingIndex, separator, valueIndex, holder }: PlantedChoices,
): string =>
  form.body(
    pickFrom(keyCasings, casingIndex)(pickFrom(form.keys, keyIndex)),
    (values) => pickFrom(values, valueIndex),
    separator,
    holder,
  );

interface PlantedChoices {
  readonly keyIndex: number;
  readonly casingIndex: number;
  readonly separator: string;
  readonly valueIndex: number;
  readonly holder: string;
}

describe('sanitizeErrorText on a secret planted in generated free text', () => {
  it('leaves no planted secret, whatever precedes the key, quotes the value or follows the line', () => {
    assertProperty(
      fc.property(
        fc.constantFrom(...charactersBeforeKey),
        fc.constantFrom(...holderQuotes),
        fc.constantFrom(...plantedFormNames),
        keyIndexes,
        casingIndexes,
        fc.constantFrom(...valueSeparators),
        valueIndexes,
        fc.constantFrom(...trailingContexts),
        (before, holder, formName, keyIndex, casingIndex, separator, valueIndex, trailing) => {
          const lead = before === '' ? '' : `fetch failed${before}`;
          const body = plantedBody(formNamed(formName), {
            keyIndex,
            casingIndex,
            separator,
            valueIndex,
            holder,
          });
          const text = `${lead}${holder}${body}${trailing}`;

          expect({ text, leaked: sanitizeErrorText(text).includes(plantedFreeText) }).toEqual({
            text,
            leaked: false,
          });
        },
      ),
      4000,
    );
  });
});

const siblingContexts = [
  { after: `, '--retries=2' ]`, kept: `'--retries=2'` },
  { after: ', x: 1 }', kept: 'x: 1' },
  { after: ') at step 2', kept: 'at step 2' },
  { after: '], later', kept: 'later' },
  { after: '} tail', kept: 'tail' },
] as const;

describe('sanitizeErrorText on a secret a holder quote bounds', () => {
  it('leaves the text after the closing quote whole and removes the planted secret', () => {
    assertProperty(
      fc.property(
        fc.constantFrom('[ ', '{ x: ', 'spawn (', 'failed, ', 'at '),
        fc.constantFrom("'", '"', '`'),
        fc.constantFrom(...holderBoundFormNames),
        keyIndexes,
        casingIndexes,
        fc.constantFrom(...valueSeparators),
        valueIndexes,
        fc.constantFrom(...siblingContexts),
        (prefix, holder, formName, keyIndex, casingIndex, separator, valueIndex, sibling) => {
          const body = plantedBody(formNamed(formName), {
            keyIndex,
            casingIndex,
            separator,
            valueIndex,
            holder,
          });
          const text = `${prefix}${holder}${body}${holder}${sibling.after}`;
          const sanitized = sanitizeErrorText(text);

          expect({
            text,
            leaked: sanitized.includes(plantedFreeText),
            kept: sanitized.includes(sibling.kept),
          }).toEqual({ text, leaked: false, kept: true });
        },
      ),
      4000,
    );
  });
});

const scanCharacters = [
  'a',
  'Z',
  '1',
  '$',
  '_',
  '.',
  '-',
  '\\',
  '"',
  "'",
  '`',
  ' ',
  '\t',
  '\u00a0',
  ':',
  '=',
  '>',
  ';',
  ',',
  '[',
  ']',
  '{',
  '}',
  '(',
  ')',
  '<',
  '/',
  '+',
  '&',
  '\r',
  '\n',
  '\u00e9',
  '\u200b',
] as const;
const characterUnits = [
  ...scanCharacters,
  ...scanCharacters.flatMap((first) => scanCharacters.map((second) => `${first}${second}`)),
  'a1-',
  'a1.',
  '$_$-$.$0',
].flatMap((unit) => [
  { unit, tail: '' },
  { unit, tail: 'a' },
]);
const keyShapes = [
  (key: string) => `${key}=a `,
  (key: string) => `${key}: a', `,
  (key: string) => `'${key}': a', `,
  (key: string) => `'${key}: a', `,
  (key: string) => `"${key}":"a",`,
  (key: string) => `"${key}": a", `,
  (key: string) => `--${key} a `,
  (key: string) => `'--${key}', '`,
  (key: string) => `'${key}', '`,
  (key: string) => `${key}:[`,
  (key: string) => `\`${key}=a `,
  (key: string) => `x '${key}: a=b'; s=S `,
  (key: string) => `<${key} a="`,
  (key: string) => `<${key} a=`,
  (key: string) => `<${key} a='b' `,
  (key: string) => `<a key="${key}" v=`,
  (key: string) => `${key} :a => `,
  (key: string) => `${key} :a `,
  (key: string) => `${key} "a", `,
  (key: string) => `${key}(:a, `,
  (key: string) => `${key} {:a, `,
  (key: string) => `${key} @a.b::C, `,
  (key: string) => `<a key="${key} x" `,
  (key: string) => `<a key=${key}>`,
] as const;
const keyedUnits = [
  ...['token', 'Cookie'].flatMap((key) =>
    keyShapes.map((shape) => ({ unit: shape(key), tail: 'a' })),
  ),
  { key: '<a', unit: ' key="token" v=1', tail: '>' },
  { key: 'token ', unit: ':a, ', tail: '=> a' },
  { unit: 'mnemonic: a ', tail: '' },
  { unit: 'seed=a, ', tail: '' },
  { unit: 'token: a: ', tail: '' },
  { unit: 'a: token=', tail: '' },
  { head: ' ', key: 'token: ', unit: 'a: ', tail: '' },
  { head: ' ', key: '--token ', unit: 'a: ', tail: '' },
  { head: ' ', key: 'token: ', unit: 'token: ', tail: '' },
  { unit: 'password: "token: ', tail: '' },
  { unit: '--token --token ', tail: 'a' },
  { unit: 'password:', tail: 'a' },
  { unit: 'password: `token=`', tail: '' },
  { unit: 'password: "token: " + ', tail: '' },
  { unit: 'token := ', tail: 'a' },
  { unit: '(secret=', tail: '' },
  { head: ' ', key: 'password=', unit: 'x(token=', tail: '' },
  { unit: 'token:x(token:', tail: '' },
  { unit: 'secret=Bearer {', tail: '' },
  { unit: 'secret=Bearer [', tail: '' },
  { unit: 'secret=Bearer (', tail: '' },
  { unit: '--token x(--password ', tail: '' },
  { unit: 'token=a{apiKey=a, ', tail: '' },
  { unit: 'seed=a[-secret a ', tail: '' },
  { unit: '-cookie +', tail: '=' },
  { unit: '--cookie x ', tail: '=' },
  { unit: '-password {a ', tail: '=' },
  { unit: '--token [a ', tail: ':' },
  { unit: '{kty:a,d:', tail: '' },
  { unit: 'a=b {', tail: '' },
  { unit: 'eyJ_', tail: '' },
  { unit: 'eyj', tail: '.aaaaaaaaaaa.aaaaaaaaaaa' },
  { unit: `${'a'.repeat(87)}eyJ`, tail: '.aaaaaaaaaaa.aaaaaaaaaaa' },
];
const nestedOpeners = (key: string, inner: string): GrowingText => ({
  name: JSON.stringify(`${key}...\\"${inner}...`),
  text: (size) => {
    const fewest = Math.ceil(Math.sqrt((2 * size) / 3));
    return `${key}${Array.from({ length: fewest + 1 }, (_, index) => `${'\\'.repeat(fewest + index)}"${inner}`).join('')}`;
  },
});
const nestedOpenerTexts = [
  nestedOpeners('password: ', 'token: '),
  nestedOpeners('--password ', '--token '),
  nestedOpeners('password: ', '--token '),
  nestedOpeners('{"password":', 'token:'),
  nestedOpeners('<a k=', ' <a k='),
  nestedOpeners('<entry key="token" v=', ' <entry key="token" v='),
];
const GROWTH_LIMIT_PER_SIZE_STEP = 2;
const TIMER_NOISE_MILLISECONDS = 2;

const millisecondsToRedact = (text: string, runs: number): number =>
  Math.min(
    ...Array.from({ length: runs }, () => {
      const started = performance.now();
      sanitizeErrorText(text);
      return performance.now() - started;
    }),
  );

interface RepeatedUnit {
  readonly unit: string;
  readonly tail: string;
  readonly head?: string;
  readonly key?: string;
}

interface GrowingText {
  readonly name: string;
  readonly text: (size: number) => string;
}

const repeatedTexts = (units: readonly RepeatedUnit[]): readonly GrowingText[] =>
  units.map(({ unit, tail, head = '', key = '' }) => ({
    name: JSON.stringify(`${head}...${key}${unit}...${tail}`),
    text: (size) =>
      `${head.repeat(head === '' ? 0 : Math.ceil(size / 2 / head.length))}${key}${unit.repeat(Math.ceil(size / unit.length))}${tail}`,
  }));

const superLinearTexts = (
  texts: readonly GrowingText[],
  { length, step }: { readonly length: number; readonly step: number },
): readonly string[] =>
  texts.flatMap(({ name, text }) => {
    const short = text(length);
    const long = text(step * length);
    for (let runs = 1; runs <= 3; runs += 1) {
      const shortTime = millisecondsToRedact(short, runs);
      const longTime = millisecondsToRedact(long, runs);
      const limit = GROWTH_LIMIT_PER_SIZE_STEP * step * shortTime + TIMER_NOISE_MILLISECONDS;
      if (longTime <= limit) return [];
    }
    return [name];
  });

describe('sanitizeErrorText on large hostile text', () => {
  it('takes no more than linear time on a repeated one- or two-character unit', () => {
    sanitizeErrorText('warm up token=a Cookie: a');
    expect(superLinearTexts(repeatedTexts(characterUnits), { length: 4 * 1024, step: 4 })).toEqual(
      [],
    );
  }, 120_000);

  const repeatedKeyHeaderOrTokenStartTimeoutMs = 240_000;
  it(
    'takes no more than linear time on a repeated key, header or token start',
    () => {
      expect(superLinearTexts(repeatedTexts(keyedUnits), { length: 512 * 1024, step: 4 })).toEqual(
        [],
      );
    },
    repeatedKeyHeaderOrTokenStartTimeoutMs,
  );

  it('takes no more than linear time on quotes that each open with one more backslash', () => {
    expect(superLinearTexts(nestedOpenerTexts, { length: 128 * 1024, step: 16 })).toEqual([]);
  }, 120_000);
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
    [
      'every accented word of a mnemonic',
      'restore failed mnemonic: abandon \u00e1baco able',
      '\u00e1baco',
    ],
    [
      'every ideographic word of a mnemonic',
      'restore failed mnemonic: abandon \u3042\u3044\u3053\u304f able',
      '\u3042\u3044\u3053\u304f',
    ],
    ['every word of a comma-joined mnemonic', 'mnemonic=abandon,ability,able', 'ability'],
    [
      'every word of a mnemonic that no-break spaces join',
      'restore failed mnemonic: abandon ability able',
      'ability',
    ],
    [
      'every word of a mnemonic that ideographic spaces join',
      'mnemonic: abandon　ability　able',
      'ability',
    ],
    ['every numbered word of a mnemonic', 'mnemonic: 1.abandon 2.ability 3.able', '2.ability'],
    ['every hyphenated word of a mnemonic', 'mnemonic: abandon co-op able', 'co-op'],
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
      `${['-----BEGIN', 'PRIVATE KEY-----'].join(' ')}\nMIIEpemplanted`,
      'MIIEpemplanted',
    ],
    ['a quoted value that never closes', 'refused token: "abc-planted', 'abc-planted'],
    ['a value in escaped JSON', String.raw`body {\"apiKey\":\"esc-planted\"}`, 'esc-planted'],
    [
      'the body of a PGP private key block',
      [
        ['-----BEGIN PGP', 'PRIVATE KEY BLOCK-----'].join(' '),
        '',
        'lQOYBpgpplanted',
        ['-----END PGP', 'PRIVATE KEY BLOCK-----'].join(' '),
      ].join('\n'),
      'lQOYBpgpplanted',
    ],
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

const plantedSecret = randomBytes(24).toString('base64url');
const quotedArgument = (argument: string): string => inspect(['node', 'stendar', argument]);

describe('sanitizeErrorText on secrets named by a header, a flag, an environment name or a key member', () => {
  it.each([
    ['a key that a single quote directly precedes', `failed 'api_key=${plantedSecret}'`],
    ['a key that a double quote directly precedes', `failed "api_key=${plantedSecret}"`],
    ['a flag assignment in an inspected argument list', quotedArgument(`--token=${plantedSecret}`)],
    ['a password flag assignment', `spawn stendar --password=${plantedSecret} now`],
    ['a passphrase flag and its next argument', `spawn stendar --passphrase ${plantedSecret} now`],
    [
      'a passphrase flag and its next element in an inspected argument list',
      inspect(['stendar', '--passphrase', plantedSecret]),
    ],
    ['a cookie after another cookie', `Cookie: theme=dark; session=${plantedSecret}`],
    ['a set-cookie value', `set-cookie: session=${plantedSecret}; Path=/; HttpOnly`],
    ['a quoted cookie value', `Cookie: theme=dark; session="${plantedSecret}"`],
    [
      'a quoted set-cookie value before its attributes',
      `set-cookie: session="${plantedSecret}"; Path=/`,
    ],
    [
      'a cookie after a cookie name with an apostrophe',
      `Cookie: o'brien=1; session=${plantedSecret}`,
    ],
    [
      'a cookie after a cookie value with a backtick',
      `Cookie: theme=\`dark; session=${plantedSecret}`,
    ],
    [
      'a cookie after a contraction and a cookie name with an apostrophe',
      `couldn't fetch: Cookie: name=O'Brien; _gh_sess=${plantedSecret}`,
    ],
    [
      'a set-cookie after a contraction and a cookie value with an apostrophe',
      `won't store set-cookie: pref=O'K; __Host-id=${plantedSecret}; Path=/`,
    ],
    [
      'a cookie after an escaped quote and a cookie name with an apostrophe',
      String.raw`path \' Cookie: n=O'B; _gh_sess=${plantedSecret}`,
    ],
    [
      'a cookie after a contraction and quoted cookie values',
      `user's request had Cookie: a="b"; c='d'; session=${plantedSecret}`,
    ],
    [
      'a cookie after a contraction that a colon follows',
      `It's: Cookie: a=it's; sid=${plantedSecret}`,
    ],
    [
      'a cookie after a leading apostrophe and a cookie name with an apostrophe',
      `'twas: Cookie: name=O'Brien; sid=${plantedSecret}`,
    ],
    [
      'a cookie after a lone quote and a cookie value with an apostrophe',
      `x ' y Cookie: a=b'; sid=${plantedSecret}`,
    ],
    ['a cookie key a left double quotation mark precedes', `“Cookie: a=1; sid=${plantedSecret}`],
    ['a cookie key a guillemet precedes', `«Cookie: a=1; sid=${plantedSecret}`],
    ['a cookie key an em dash precedes', `—Cookie: a=1; sid=${plantedSecret}`],
    ['a cookie key an ideographic comma precedes', `、Cookie: a=1; sid=${plantedSecret}`],
    [
      'a cookie after an accented contraction',
      `café's fetch: Cookie: name=O'Brien; sid=${plantedSecret}`,
    ],
    [
      'a cookie after a contraction whose letter carries a combining accent',
      `café's Cookie: n=O'B; sid=${plantedSecret}`,
    ],
    [
      'a cookie after a quote that follows a Cyrillic word',
      `Привет' Cookie: n=O'B; sid=${plantedSecret}`,
    ],
    [
      'a cookie key a quote after an ideographic word precedes',
      `東京'Cookie: n=O'B; sid=${plantedSecret}`,
    ],
    [
      'a cookie key a quote after an Arabic-indic digit precedes',
      `٣'Cookie: n=O'B; sid=${plantedSecret}`,
    ],
    [
      'a cookie after a contraction that a zero-width space splits',
      `don​'t Cookie: n=O'B; sid=${plantedSecret}`,
    ],
    [
      'a cookie key a quote after a no-break space precedes',
      `x 'Cookie: n=O'B; sid=${plantedSecret}`,
    ],
    ['a cookie key a quote after a hyphen precedes', `x-'Cookie: n=O'B; sid=${plantedSecret}`],
    [
      'a cookie after a decade written with a leading apostrophe',
      `the '90s Cookie: a=it's; sid=${plantedSecret}`,
    ],
    [
      'a cookie after a contraction that a closing parenthesis precedes',
      `(it)'s Cookie: a=O'B; sid=${plantedSecret}`,
    ],
    [
      'a cookie value with an apostrophe inside a quoted header',
      `header:'Cookie: a=O'B; s=${plantedSecret}'`,
    ],
    [
      'a cookie value with an apostrophe inside a quoted member of an inspected object',
      `{ header: "Cookie: a=O'B; s=${plantedSecret}", x: 1 }`,
    ],
    [
      'a cookie line whose own quotes hold the header name and whose value holds that quote',
      `'Cookie': a=b' ; sid=${plantedSecret}`,
    ],
    [
      'a cookie line whose own double quotes hold the header name and whose value holds that quote',
      `"Cookie": a=b" ; sid=${plantedSecret}`,
    ],
    [
      'a cookie value with an apostrophe inside a quoted header that a semicolon follows',
      `header:'Cookie: a=b'; s=${plantedSecret}`,
    ],
    [
      'a cookie value with a double quote inside a quoted header that a semicolon follows',
      `header:"Cookie: a=b"; s=${plantedSecret}`,
    ],
    [
      'a cookie value with an apostrophe inside a header a lone quote opens',
      `x 'Cookie: a=b'; s=${plantedSecret}`,
    ],
    [
      'a cookie value with an apostrophe inside a quoted cookie line',
      `'Cookie: a=it'; sid=${plantedSecret}'`,
    ],
    ['a password flag after a non-ASCII letter', `é--password ${plantedSecret}`],
    ['an api-key flag after an ideographic character', `東--api-key ${plantedSecret}`],
    ['a password flag after a combining accent', `á--password ${plantedSecret}`],
    ['a cookie key after a non-ASCII letter', `éCookie: a=1; sid=${plantedSecret}`],
    ['a cookie key after an Arabic-indic digit', `٣Cookie: a=1; sid=${plantedSecret}`],
    ['a cookie key after a combining accent', `áCookie: a=1; sid=${plantedSecret}`],
    [
      'a flag value that starts with the two slashes of a comment',
      `--api-secret //${plantedSecret}`,
    ],
    ['an assigned value that starts with two slashes', `apiSecret=//${plantedSecret}`],
    ['a token value that starts with two slashes after a colon', `token: //${plantedSecret}`],
    ['a cookie value that starts with two slashes', `Cookie: //${plantedSecret}`],
    [
      'an authorization header value that starts with two slashes',
      `authorization: //${plantedSecret}`,
    ],
    ['a Coinbase legacy key header', `CB-ACCESS-KEY: ${plantedSecret}`],
    ['a Coinbase legacy signature header', `CB-ACCESS-SIGN: ${plantedSecret}`],
    ['the plural tokens key', JSON.stringify({ tokens: [plantedSecret] })],
    [
      'the private member of a JSON web key',
      JSON.stringify({ kty: 'EC', crv: 'P-256', x: 'x0', y: 'y0', d: plantedSecret }),
    ],
    ['the private member of an inspected JSON web key', inspect({ kty: 'OKP', d: plantedSecret })],
    [
      'the private member of the second key in a JSON web key set',
      JSON.stringify({
        keys: [
          { kty: 'EC', x: 'x0' },
          { kty: 'RSA', n: 'n0', d: plantedSecret },
        ],
      }),
    ],
    [
      'the private member of a JSON web key in escaped JSON',
      JSON.stringify(JSON.stringify({ kty: 'OKP', crv: 'Ed25519', x: 'x0', d: plantedSecret })),
    ],
    [
      'the private member of a JSON web key whose type member follows an accented letter',
      `{ \u00e9kty: 'oct', k: '${plantedSecret}' }`,
    ],
    [
      'the private member of a JSON web key whose type member follows an ideograph',
      `{ \u6771kty: 'oct', k: '${plantedSecret}' }`,
    ],
    ['a key that a digit leads', `3token=${plantedSecret}`],
    ['a key that follows a dollar sign inside a name', `x$client_secret=${plantedSecret}`],
    [
      'a key that a digit leads after a word list',
      `mnemonic: alpha bravo 3token = ${plantedSecret}`,
    ],
    [
      'a JSON web key member after a word list',
      `{ kty: 'oct', seed: alpha, k : ${plantedSecret} }`,
    ],
    ['a flag that a digit runs into', `3--token ${plantedSecret}`],
    ['every pair of a cookie environment name', `HTTP_COOKIE=sid=a1; csrf=${plantedSecret}`],
    ['every pair under a cookies key', `cookies: a=1; b=${plantedSecret}`],
    ['every pair under a session cookie key', `sessionCookie: sid=a1; csrf=${plantedSecret}`],
    ['every pair under a snake case cookie key', `session_cookie=sid=a1; csrf=${plantedSecret}`],
    [
      'a header name and value pair that util.inspect writes in backticks',
      `[ 'Proxy-Authorization', \`Basic ${plantedSecret}'\` ]`,
    ],
    ['a key that an underscore leads', `{"_password":"${plantedSecret}"}`],
    ['a key that a dollar sign leads', `{"$apiToken":"${plantedSecret}"}`],
    ['a key that a dollar sign and an underscore lead inside a name', `x$_token=${plantedSecret}`],
    ['a key that a dollar sign and a digit lead inside a name', `x$1token=${plantedSecret}`],
    ['a group after a usage placeholder under a flag', `--token <name> {${plantedSecret}}`],
    ['a quoted value that a dash and a key word open', `{"password":"-Secret#${plantedSecret}"}`],
    [
      'an unquoted value that a dash and a key word open',
      `client_secret: -Secret#${plantedSecret}`,
    ],
    ['a quoted value that a flag runs into', `password: "--token{${plantedSecret}}"`],
    ['a credential after a scheme that a flag runs into', `auth: Bearer --token.${plantedSecret}`],
    [
      'every word of a quoted value that opens with a key',
      `{"password":"Secret: correct ${plantedSecret} battery"}`,
    ],
    ['every word of a quoted value that opens with a flag', `secret: "--token a ${plantedSecret}"`],
    [
      'a group after a usage placeholder under a key',
      `client_secret: <name> {"v":"${plantedSecret}"}`,
    ],
    ['a list after a usage placeholder under a header', `x-api-secret: <name> [${plantedSecret}]`],
    [
      'a quoted value under a key that is the value of another key',
      `x$_token=$1password: "${plantedSecret}"`,
    ],
    [
      'a quoted value under a key that a dollar sign and a dot lead inside a name',
      `x$.token="${plantedSecret}"`,
    ],
    ['a dotted flag key', `--providers.coinbase.apiSecret=${plantedSecret}`],
    ['a dotted key that an underscore leads', `_env.GITHUB_TOKEN=${plantedSecret}`],
    ['a dotted key that a digit leads', `1x.botToken: ${plantedSecret}`],
    ['a GitHub token environment name', `GITHUB_TOKEN=${plantedSecret}`],
    ['an npm token environment name', `NPM_TOKEN=${plantedSecret}`],
    ['an AWS secret key environment name', `AWS_SECRET_ACCESS_KEY=${plantedSecret}`],
    ['an apiToken key', `apiToken: '${plantedSecret}'`],
    ['an AWS security token header', `x-amz-security-token: ${plantedSecret}`],
    ['a proxy authorization header', `Proxy-Authorization: Basic ${plantedSecret}`],
  ])('removes %s', (_name, line) => {
    expect(sanitizeErrorText(line)).not.toContain(plantedSecret);
  });
});

const namedRows = (lines: readonly string[]): readonly (readonly [string, string])[] =>
  lines.map((line) => [JSON.stringify(line.replaceAll(plantedSecret, 'S')), line] as const);
const pairQuotes = ['"', "'", String.raw`\"`] as const;
const keysThatEndAString = ['password:', 'token=', 'apiKey: ', 'x-api-key=>'] as const;
const stringsEndingInKeys = pairQuotes.flatMap((quote) =>
  keysThatEndAString.flatMap((ending) => [
    `{${quote}label${quote}:${quote}${ending}${quote},${quote}secret${quote}:${quote}${plantedSecret}${quote}}`,
    `{${quote}password${quote}:${quote}${ending}${quote},${quote}secret${quote}:${quote}${plantedSecret}${quote}}`,
    `${quote}${ending}${quote} apikey=${quote}${plantedSecret}`,
    `${quote}${ending}${quote} authorization: ${quote}Basic ${plantedSecret}${quote}`,
    `${quote}${ending}${quote} token=>\n${plantedSecret}`,
  ]),
);
const keyOperators = [':', '::', ':=', '=:', '='] as const;
const valuesEndingInKeys = keyOperators.flatMap((operator) =>
  ['token', 'password'].flatMap((key) =>
    [`"${plantedSecret}"`, `\n"${plantedSecret}"`, `\n${plantedSecret}`, plantedSecret].flatMap(
      (follow) => [
        `${key}${operator} " credential=${follow}`,
        `${key}${operator} "x credential${operator}${follow}`,
        `${key}${operator} 'x apikey:${follow}`,
      ],
    ),
  ),
);
const credentialsThatReadAsKeys = ['Basic', 'Bearer', 'Digest', 'Negotiate', 'Token'].flatMap(
  (scheme) =>
    ['-apikey=', 'credential:', '.token=>', '_password: '].flatMap((suffix) => [
      `Authorization: ${scheme} x${plantedSecret}${suffix}`,
      `secret=${scheme} x${plantedSecret}${suffix}`,
    ]),
);

const openingQuotes = ['`', '"', "'", String.raw`\"`] as const;
const valuesTakingTheNextOpener = openingQuotes.flatMap((quote) =>
  ['tokens=', 'auth\uff1a', 'mnemonic: ', 'PASSWORD='].flatMap((assigned) => [
    `${assigned}${quote} ${quote}password${quote}=${plantedSecret}`,
    `${assigned}${quote}${quote}+ ${quote}apiKey${quote}=${plantedSecret}`,
    `${assigned}${quote}\t${quote}secret${quote}: ${plantedSecret}`,
  ]),
);
const valuesTakingTheNextBracket = ['[', '{'].flatMap((bracket) =>
  ['"apikey=a', 'apikey=a', '--token a', 'PASSWORD :: --x-api-keya'].flatMap((lead) => [
    `${lead}${bracket}secret =${plantedSecret}`,
    `${lead}${bracket}\\"password\\"=${plantedSecret}`,
    `${lead}${bracket}private_key \uff1a ${plantedSecret}`,
  ]),
);

describe('sanitizeErrorText on a secret after a string or value that ends in a key', () => {
  it.each(namedRows(stringsEndingInKeys))(
    'removes the secret after a string that a key ends and its closing quote: %s',
    (_name, line) => {
      expect(sanitizeErrorText(line)).not.toContain(plantedSecret);
    },
  );

  it.each(namedRows(valuesEndingInKeys))(
    'removes the secret under a key and operator that end a quoted value: %s',
    (_name, line) => {
      expect(sanitizeErrorText(line)).not.toContain(plantedSecret);
    },
  );

  it.each(namedRows(valuesTakingTheNextOpener))(
    'removes the secret under a quoted key whose opening quote closes the value before it: %s',
    (_name, line) => {
      expect(sanitizeErrorText(line)).not.toContain(plantedSecret);
    },
  );

  it.each(namedRows(valuesTakingTheNextBracket))(
    'removes the secret under a key that a bracket inside the value before it opens: %s',
    (_name, line) => {
      expect(sanitizeErrorText(line)).not.toContain(plantedSecret);
    },
  );

  it.each(
    namedRows([
      `client_secret=(${plantedSecret}apiKey: more`,
      `client_secret=x(-password${plantedSecret} more`,
      `client_secret=x[apiKey${plantedSecret}: more`,
      `--token x(--password ${plantedSecret}`,
      `-secret (-mnemonic\t${plantedSecret}`,
      `token=a{apiKey=a, pin=${plantedSecret}}`,
      `seed=a[-secret a ${plantedSecret}`,
      `token = "abc" + "${plantedSecret}" === input`,
      `token = "abc" + "${plantedSecret}" => input`,
      `{"password": "x" + "${plantedSecret}": 1}`,
      String.raw`"auth=Bearer password=\"-token x ${plantedSecret}`,
      String.raw`"auth=Token password=\"-token x ${plantedSecret}\"`,
      `x-api-key:\\"a\\\n ${plantedSecret}`,
    ]),
  )('removes the secret that a key inside the value before it leaves open: %s', (_name, line) => {
    expect(sanitizeErrorText(line)).not.toContain(plantedSecret);
  });

  it.each(namedRows(credentialsThatReadAsKeys))(
    'removes a credential after a scheme that reads as a key and operator: %s',
    (_name, line) => {
      expect(sanitizeErrorText(line)).not.toContain(plantedSecret);
    },
  );
});

describe('sanitizeErrorText on keys that name no secret', () => {
  it('leaves a quoted list of field names unchanged', () => {
    const text = "missing fields: [ 'password', 'email', 'token', 'name' ]";
    expect(sanitizeErrorText(text)).toBe(text);
  });

  it('leaves token metadata, URLs, and times unchanged', () => {
    const text = "inputToken: 'USDC' tokenMint=So111 at https://api.example/ 12:30 Error: x";

    expect(sanitizeErrorText(text)).toBe(text);
  });

  it('leaves the value of a public key or idempotency key environment name', () => {
    const text = 'COINBASE_PUBLIC_KEY=pk-value ORDER_IDEMPOTENCY_KEY=idem-value';

    expect(sanitizeErrorText(text)).toBe(text);
  });

  it('removes a word list under a key that is the value of another key', () => {
    expect(sanitizeErrorText('password: mnemonic: abandon ability zoo')).not.toMatch(/ability|zoo/);
  });

  it('leaves a usage placeholder after a sensitive flag', () => {
    expect(sanitizeErrorText('--credential <name> is required')).toBe(
      '--credential <name> is required',
    );
  });

  it('removes a secret in angle brackets that is not a usage placeholder', () => {
    expect(sanitizeErrorText(`--token <${plantedSecret}>`)).not.toContain(plantedSecret);
  });

  it('leaves the value of a name that a letter runs into before the key', () => {
    expect(sanitizeErrorText('xtoken=short')).toBe('xtoken=short');
  });

  it('leaves members of an object beside a JSON web key that share names with its private members', () => {
    const text = JSON.stringify({
      key: { kty: 'EC', crv: 'P-256', x: 'x0', y: 'y0' },
      page: { p: '2', q: 'search', d: 'day' },
    });

    expect(sanitizeErrorText(text)).toBe(text);
  });
});

describe('sanitizeErrorText on a value a quote or a word count bounds', () => {
  it.each([
    [
      'the next element of an inspected argument list after a cookie flag',
      `[ '--cookie=a=1; sid=${plantedSecret}', '--retries=2' ]`,
      `[ '--cookie=[REDACTED]', '--retries=2' ]`,
    ],
    [
      'the member after the quoted string that holds a cookie header line',
      inspect({ header: 'Cookie: session=short', requestId: 'req_1' }),
      "{ header: 'Cookie: [REDACTED]', requestId: 'req_1' }",
    ],
    [
      'the member after a cookie header line in JSON',
      '{"Cookie":"a=1; s=short","path":"/x"}',
      '{"Cookie":"[REDACTED]","path":"/x"}',
    ],
    [
      'the word count that follows a mnemonic',
      'mnemonic: abandon ability able (12 words)',
      'mnemonic: [REDACTED] (12 words)',
    ],
    [
      'nothing of a mnemonic whose twenty-four words each follow a bare number',
      `mnemonic: ${Array.from({ length: 24 }, (_, index) => `${String(index + 1)} abandon`).join(' ')}; retrying`,
      'mnemonic: [REDACTED]; retrying',
    ],
    [
      'the members after an inspected cookies member that holds no value',
      'HeadersList { cookies: null, [Symbol(headers map)]: Map(1) {} } status=502 orderId=ord_1',
      'HeadersList { cookies: [REDACTED], [Symbol(headers map)]: Map(1) {} } status=502 orderId=ord_1',
    ],
    [
      'the members after a JSON member whose name ends in cookies',
      '{"acceptCookies":true,"orderId":"ord_123","status":"FILLED"}',
      '{"acceptCookies":[REDACTED],"orderId":"ord_123","status":"FILLED"}',
    ],
    [
      'the words after flags that name where a secret is read from',
      '--bot-token-fd and --secret-fd must name different descriptors.',
      '--bot-token-fd and --secret-fd must name different descriptors.',
    ],
    [
      'nothing of a mnemonic whose last word a spaced separator follows',
      'mnemonic: alpha bravo charlie delta : bad checksum',
      'mnemonic: [REDACTED] : bad checksum',
    ],
    [
      'the words after a key name that a digit and a hyphen lead',
      'bip39-seed derivation failed for wallet main',
      'bip39-seed derivation failed for wallet main',
    ],
    [
      'the sentence after a numeric seed',
      'seed: 7 retrying order ord_abc123 in 5 s',
      'seed: [REDACTED] retrying order ord_abc123 in 5 s',
    ],
    [
      'an identifier that follows the words of a mnemonic',
      'mnemonic: abandon ability able for order ord_abc123',
      'mnemonic: [REDACTED] ord_abc123',
    ],
    [
      'nothing of a thirty-three word share',
      `mnemonic: ${Array.from({ length: 32 }, () => 'abandon').join(' ')} zoo; retrying`,
      'mnemonic: [REDACTED]; retrying',
    ],
    [
      'the words after the thirty-third word of a mnemonic',
      `seed: ${Array.from({ length: 33 }, () => 'abandon').join(' ')} then retried order 7`,
      'seed: [REDACTED] then retried order 7',
    ],
  ])('keeps %s', (_name, line, expected) => {
    expect(sanitizeErrorText(line)).toBe(expected);
  });
});

describe('sanitizeErrorText on a word list that a bullet leads', () => {
  it.each(['-', '*', '\u2022', '\u2014', '#'])(
    'keeps nothing of the mnemonic after a %s bullet',
    (bullet) => {
      expect(sanitizeErrorText(`mnemonic=${bullet} abandon ability able about; retrying`)).toBe(
        'mnemonic=[REDACTED]; retrying',
      );
    },
  );
});

describe('isSensitiveContextKey', () => {
  it('matches compound credential keys without matching token metadata', () => {
    expect(isSensitiveContextKey('walletPrivateKey')).toBe(true);
    expect(isSensitiveContextKey('x-api-key')).toBe(true);
    expect(isSensitiveContextKey('inputToken')).toBe(false);
    expect(isSensitiveContextKey('tokenMint')).toBe(false);
  });

  it('matches no public key or idempotency key environment name and still matches another key name', () => {
    expect(isSensitiveContextKey('COINBASE_PUBLIC_KEY')).toBe(false);
    expect(isSensitiveContextKey('PUBLIC_KEY')).toBe(false);
    expect(isSensitiveContextKey('IDEMPOTENCY_KEY')).toBe(false);
    expect(isSensitiveContextKey('COINBASE_SIGNING_KEY')).toBe(true);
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

describe('sanitizeErrorText on a secret in an element attribute', () => {
  it.each([
    [
      'a self-closing element named for a secret',
      '<token value="S"/>',
      '<token value="[REDACTED]"/>',
    ],
    [
      'a spaced self-closing element',
      '<credential value="S" />',
      '<credential value="[REDACTED]" />',
    ],
    ['an opening tag', "<password value='S'>", "<password value='[REDACTED]'>"],
    ['an unquoted value', '<apiKey value=S/> at step 2', '<apiKey value=[REDACTED]/> at step 2'],
    ['a namespaced element', '<ns:token value="S"/>', '<ns:token value="[REDACTED]"/>'],
    [
      'an element inside a JSON string',
      String.raw`{"msg":"<token value=\"S\"/>"}`,
      String.raw`{"msg":"<token value=\"[REDACTED]\"/>"}`,
    ],
    [
      'an attribute on a later line',
      '<token\n  kind="bot"\n  value="S"\n/>',
      '<token\n  kind="[REDACTED]"\n  value="[REDACTED]"\n/>',
    ],
    [
      'a value whose quote never closes',
      '<token value="S\nnext=1',
      '<token value="[REDACTED]\nnext=1',
    ],
    [
      'an element with an attribute that describes the value',
      '<token type="bot" value="S"/>',
      '<token type="bot" value="[REDACTED]"/>',
    ],
    [
      'a key attribute that names a secret',
      '<add key="ApiKey" value="S"/>',
      '<add key="ApiKey" value="[REDACTED]"/>',
    ],
    [
      'a name attribute that names a secret',
      '<input name="password" value="S">',
      '<input name="password" value="[REDACTED]">',
    ],
    [
      'a prefixed key attribute that names a secret',
      '<add x:Key="password" value="S"/>',
      '<add x:Key="password" value="[REDACTED]"/>',
    ],
    [
      'the content of an element whose key attribute names a secret',
      '<entry key="db.password">S</entry>',
      '<entry key="db.password">[REDACTED]</entry>',
    ],
    [
      'the content of an element whose key attribute names a secret in two words',
      '<entry key="api key">S</entry>',
      '<entry key="api key">[REDACTED]</entry>',
    ],
    [
      'the content of an element whose key attribute names a secret after a slash',
      '<entry key="db/password">S</entry>',
      '<entry key="db/password">[REDACTED]</entry>',
    ],
    [
      'the content of an element whose key attribute follows a value holding a closing angle bracket',
      '<entry note="a>b" key="password">S</entry>',
      '<entry note="[REDACTED]" key="password">[REDACTED]</entry>',
    ],
    [
      'the content of an element whose key attribute follows a value holding an opening angle bracket',
      '<entry note="a<b" key="password">S</entry>',
      '<entry note="[REDACTED]" key="password">[REDACTED]</entry>',
    ],
    [
      'the content of an element whose key attribute follows a value holding a self-closing mark',
      '<entry note="a/>" key="password">S</entry>',
      '<entry note="[REDACTED]" key="password">[REDACTED]</entry>',
    ],
    [
      'the content of an element that starts inside an unclosed attribute value',
      '<a note="un <entry key="password">S</entry>',
      '<a note="un <entry key="password">[REDACTED]</entry>',
    ],
    [
      'the content of an element inside a quoted attribute value',
      `<a note='<entry key="password">S</entry>'>`,
      `<a note='<entry key="password">[REDACTED]</entry>'>`,
    ],
    [
      'the content of an element inside an unclosed attribute value whose own earlier value holds a closing angle bracket',
      '<a note="un <entry note="x>y" key="password">S</entry>',
      '<a note="un <entry note="[REDACTED]" key="password">[REDACTED]</entry>',
    ],
    [
      'the content of an element inside a quoted attribute value whose own earlier value holds an opening angle bracket',
      `<a note='<entry note="x<y" key="password">S</entry>'>`,
      `<a note='<entry note="[REDACTED]" key="password">[REDACTED]</entry>'>`,
    ],
    [
      'the content of an element two tag values deep whose own earlier value holds a closing angle bracket',
      `<a note="u <b note='v <entry note="x>y" key="password">S</entry>`,
      `<a note="u <b note='v <entry note="[REDACTED]" key="password">[REDACTED]</entry>`,
    ],
    [
      'the content of an element whose name attribute names a secret',
      '<property name="jdbc.password">S</property>',
      '<property name="jdbc.password">[REDACTED]</property>',
    ],
  ])('removes the value in %s and keeps the tag', (_name, text, expected) => {
    expect(sanitizeErrorText(text)).toBe(expected);
  });

  it.each([
    ['an element that names no secret', '<venue id="v1" kind="spot"/>'],
    ['a key attribute that names no secret', '<add key="timeout" value="30"/>'],
    [
      'the content of an element whose key attribute names no secret',
      '<entry key="timeout">30</entry>',
    ],
    ['a generic type with a union', 'Promise<Token | null> failed at step 3'],
  ])('leaves %s unchanged', (_name, text) => {
    expect(sanitizeErrorText(text)).toBe(text);
  });

  it('removes the rest of the tag after an earlier value that holds a closing angle bracket', () => {
    expect(sanitizeErrorText('<token title="a>b" value="S"/>')).toBe('<token title="[REDACTED]');
  });
});

describe('sanitizeErrorText on a hash-rocket pair after a call named for a secret', () => {
  it.each([
    ['auth :token => "S"', 'auth :[REDACTED] "[REDACTED]"'],
    ['seed :token => "S"', 'seed :[REDACTED] "[REDACTED]"'],
    ['token :x => "S"', 'token :[REDACTED] => "[REDACTED]"'],
    ['password :api_key => "S"', 'password :[REDACTED] "[REDACTED]"'],
    ['token :x=>"S" at step 2', 'token :[REDACTED]"[REDACTED]" at step 2'],
    ['token :x => S at step 2', 'token :[REDACTED] => [REDACTED] at step 2'],
    ['token :x => "S", :retries => 3', 'token :[REDACTED] => "[REDACTED]", :retries => 3'],
    ['token :"x" => "S"', 'token :"[REDACTED]" => "[REDACTED]"'],
    ['token(:x => "S")', 'token(:x => "[REDACTED]")'],
    ['token "x" => "S"', 'token "x" => "[REDACTED]"'],
    ['token :x, :y => "S"', 'token :[REDACTED], :y => "[REDACTED]"'],
    ['token "abc", :x => "S"', 'token "abc", :x => "[REDACTED]"'],
    ['token (:x => "S")', 'token (:x => "[REDACTED]")'],
    ['token! :x => "S"', 'token! :x => "[REDACTED]"'],
    ['token @x => "S"', 'token @x => "[REDACTED]"'],
    ['token X::Y => "S"', 'token X::Y => "[REDACTED]"'],
    ['token 10 => "S"', 'token 10 => "[REDACTED]"'],
    ['token {:x => "S"}', 'token {:x => "[REDACTED]"}'],
  ])('removes the value of %s', (text, expected) => {
    expect(sanitizeErrorText(text)).toBe(expected);
  });

  it.each([
    ['a call that names no secret', 'config :timeout => 30'],
    ['a symbol argument with no pair', 'retry :later at step 2'],
  ])('leaves %s unchanged', (_name, text) => {
    expect(sanitizeErrorText(text)).toBe(text);
  });
});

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
const nameSpacings = [' ', '\t', '\u00a0'] as const;
const nameCasings = [
  (name: string) => name,
  (name: string) => name.toUpperCase(),
  (name: string) => name.replace(/\b[a-z]/g, (letter) => letter.toUpperCase()),
] as const;

describe.each(spacedNameForms)(
  'sanitizeErrorText on a two-word secret name in $form',
  ({ line }) => {
    it.each(spacedSecretNames)(
      'removes the value under %s in any case and spacing and keeps the name',
      (secretName) => {
        const leakedPattern = secretName.endsWith('phrase')
          ? /abandon|ability|able|about/i
          : /abandon/i;
        const results = nameSpacings.flatMap((spacing) =>
          nameCasings.map((casing) => {
            const name = casing(secretName).replace(' ', spacing);
            const sanitized = sanitizeErrorText(line(name));
            return {
              name,
              leaked: leakedPattern.test(sanitized),
              keptName: sanitized.includes(name),
            };
          }),
        );

        expect(results.filter(({ leaked, keptName }) => leaked || !keptName)).toEqual([]);
      },
    );
  },
);

describe('sanitizeErrorText on two words that name no secret', () => {
  it.each([
    'order status: filled at step 3',
    '{"order status": "filled"}',
    'password length: 12',
    'mnemonic length: 24',
    '{"password length": 12}',
    'bypass word: hello',
    'max_tokens: 4096 prompt_tokens=12',
  ])('leaves %s unchanged', (text) => {
    expect(sanitizeErrorText(text)).toBe(text);
  });
});
