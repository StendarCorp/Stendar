import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  type ConnectorDefinition,
  ConnectorDefinitionSchema,
  connectorDefinitionDescriptor,
  connectorDefinitionDigest,
  connectorRailFor,
} from '@stendar/control/connectors';

const sampleDefinitionInput = {
  connectorId: 'sample-exchange',
  revision: 3,
  displayName: 'Sample Exchange',
  rails: [
    {
      rail: 'live_rail',
      hosts: [
        {
          host: 'api.sample-exchange.test',
          pathPrefix: '/api/v1',
          role: 'brokerage',
          credentials: 'allowed',
        },
        {
          host: 'market.sample-exchange.test',
          pathPrefix: '',
          role: 'public_market_data',
          credentials: 'forbidden',
        },
      ],
      credentialSlots: [{ slot: 'api_key', kind: 'ecdsa_p256_signing_key' }],
    },
    {
      rail: 'verification_fixture',
      hosts: [
        {
          host: 'sample-exchange.verification.invalid',
          pathPrefix: '',
          role: 'verification_fixture',
          credentials: 'allowed',
        },
      ],
      credentialSlots: [{ slot: 'api_key', kind: 'ecdsa_p256_signing_key' }],
    },
  ],
  enrollmentVerification: { procedureId: 'key_permissions_check' },
  observationCapabilities: ['balance_snapshot'],
  liveCapabilityEvidence: [
    { capability: 'spot_order', status: 'not_validated' },
    { capability: 'balance_snapshot', status: 'tiny_live_validated' },
  ],
};

const sampleDefinitionCanonicalJson =
  '{"connectorId":"sample-exchange","displayName":"Sample Exchange",' +
  '"enrollmentVerification":{"procedureId":"key_permissions_check"},' +
  '"liveCapabilityEvidence":[{"capability":"spot_order","status":"not_validated"},' +
  '{"capability":"balance_snapshot","status":"tiny_live_validated"}],' +
  '"observationCapabilities":["balance_snapshot"],' +
  '"rails":[{"credentialSlots":[{"kind":"ecdsa_p256_signing_key","slot":"api_key"}],"hosts":[' +
  '{"credentials":"allowed","host":"api.sample-exchange.test","pathPrefix":"/api/v1","role":"brokerage"},' +
  '{"credentials":"forbidden","host":"market.sample-exchange.test","pathPrefix":"","role":"public_market_data"}],' +
  '"rail":"live_rail"},{"credentialSlots":[{"kind":"ecdsa_p256_signing_key","slot":"api_key"}],"hosts":[' +
  '{"credentials":"allowed","host":"sample-exchange.verification.invalid","pathPrefix":"","role":"verification_fixture"}],' +
  '"rail":"verification_fixture"}],"revision":3}';

type SampleDefinitionInput = typeof sampleDefinitionInput;

const withChange = (change: (input: SampleDefinitionInput) => void): SampleDefinitionInput => {
  const input = structuredClone(sampleDefinitionInput);
  change(input);
  return input;
};

const rejectedDefinitions: readonly (readonly [string, unknown])[] = [
  [
    'a connector ID outside lowercase kebab case',
    withChange((input) => {
      input.connectorId = 'Sample_Exchange';
    }),
  ],
  [
    'a connector ID with an empty kebab segment',
    withChange((input) => {
      input.connectorId = 'sample--exchange';
    }),
  ],
  [
    'a connector ID shorter than 3 characters',
    withChange((input) => {
      input.connectorId = 'ab';
    }),
  ],
  [
    'a connector ID longer than 64 characters',
    withChange((input) => {
      input.connectorId = 'a'.repeat(65);
    }),
  ],
  [
    'a zero revision',
    withChange((input) => {
      input.revision = 0;
    }),
  ],
  [
    'a fractional revision',
    withChange((input) => {
      input.revision = 1.5;
    }),
  ],
  [
    'an empty display name',
    withChange((input) => {
      input.displayName = '';
    }),
  ],
  [
    'a display name longer than 80 characters',
    withChange((input) => {
      input.displayName = 'S'.repeat(81);
    }),
  ],
  [
    'a host with a scheme',
    withChange((input) => {
      input.rails[0]!.hosts[0]!.host = 'https://api.sample-exchange.test';
    }),
  ],
  [
    'a host with a port',
    withChange((input) => {
      input.rails[0]!.hosts[0]!.host = 'api.sample-exchange.test:443';
    }),
  ],
  [
    'a host with a path',
    withChange((input) => {
      input.rails[0]!.hosts[0]!.host = 'api.sample-exchange.test/api';
    }),
  ],
  [
    'a host with uppercase letters',
    withChange((input) => {
      input.rails[0]!.hosts[0]!.host = 'API.sample-exchange.test';
    }),
  ],
  [
    'a host label that starts with a hyphen',
    withChange((input) => {
      input.rails[0]!.hosts[0]!.host = '-api.sample-exchange.test';
    }),
  ],
  [
    'a host label longer than 63 characters',
    withChange((input) => {
      input.rails[0]!.hosts[0]!.host = `${'a'.repeat(64)}.test`;
    }),
  ],
  [
    'an IPv4 literal host',
    withChange((input) => {
      input.rails[0]!.hosts[0]!.host = '127.0.0.1';
    }),
  ],
  [
    'an empty host',
    withChange((input) => {
      input.rails[0]!.hosts[0]!.host = '';
    }),
  ],
  [
    'a host longer than 253 characters',
    withChange((input) => {
      input.rails[0]!.hosts[0]!.host = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(62)}`;
    }),
  ],
  [
    'a path prefix with a trailing slash',
    withChange((input) => {
      input.rails[0]!.hosts[0]!.pathPrefix = '/api/v1/';
    }),
  ],
  [
    'a path prefix without a leading slash',
    withChange((input) => {
      input.rails[0]!.hosts[0]!.pathPrefix = 'api/v1';
    }),
  ],
  [
    'a path prefix with an empty segment',
    withChange((input) => {
      input.rails[0]!.hosts[0]!.pathPrefix = '/api//v1';
    }),
  ],
  [
    'a path prefix with a character outside the segment set',
    withChange((input) => {
      input.rails[0]!.hosts[0]!.pathPrefix = '/api?v=1';
    }),
  ],
  [
    'the fixture role on the live rail',
    withChange((input) => {
      input.rails[0]!.hosts[1]!.role = 'verification_fixture';
    }),
  ],
  [
    'the brokerage role on the fixture rail',
    withChange((input) => {
      input.rails[1]!.hosts[0]!.role = 'brokerage';
    }),
  ],
  [
    'credentials allowed on a market-data host',
    withChange((input) => {
      input.rails[0]!.hosts[1]!.credentials = 'allowed';
    }),
  ],
  [
    'no rails',
    withChange((input) => {
      input.rails = [];
    }),
  ],
  [
    'a duplicate rail',
    withChange((input) => {
      input.rails[1]!.rail = 'live_rail';
      input.rails[1]!.hosts[0]!.role = 'brokerage';
    }),
  ],
  [
    'a local simulation rail',
    withChange((input) => {
      input.rails[1]!.rail = 'local_simulation';
      input.rails[1]!.hosts[0]!.role = 'brokerage';
    }),
  ],
  [
    'a procedure ID outside lowercase snake case',
    withChange((input) => {
      input.enrollmentVerification.procedureId = 'Key-Permissions';
    }),
  ],
  [
    'a duplicate observation capability',
    withChange((input) => {
      input.observationCapabilities = ['balance_snapshot', 'balance_snapshot'];
    }),
  ],
  [
    'a duplicate live capability',
    withChange((input) => {
      input.liveCapabilityEvidence[1]!.capability = 'spot_order';
    }),
  ],
  [
    'a live capability outside lowercase snake case',
    withChange((input) => {
      input.liveCapabilityEvidence[0]!.capability = 'spot-order';
    }),
  ],
  [
    'an unknown evidence status',
    withChange((input) => {
      input.liveCapabilityEvidence[0]!.status = 'verified';
    }),
  ],
  [
    'a rail without a credential slot',
    withChange((input) => {
      input.rails[0]!.credentialSlots = [];
    }),
  ],
  [
    'two credential slots with the same name on one rail',
    withChange((input) => {
      Object.assign(input.rails[0]!, {
        credentialSlots: [
          { slot: 'api_key', kind: 'ecdsa_p256_signing_key' },
          { slot: 'api_key', kind: 'ed25519_wallet_key' },
        ],
      });
    }),
  ],
  [
    'a credential slot name outside lowercase snake case',
    withChange((input) => {
      input.rails[0]!.credentialSlots[0]!.slot = 'Api-Key';
    }),
  ],
  [
    'an unknown credential kind',
    withChange((input) => {
      input.rails[0]!.credentialSlots[0]!.kind = 'rsa_signing_key';
    }),
  ],
  [
    'an opaque bearer slot that declares no insertion',
    withChange((input) => {
      Object.assign(input.rails[0]!, {
        credentialSlots: [{ slot: 'api_key', kind: 'opaque_bearer' }],
      });
    }),
  ],
  [
    'an opaque bearer slot whose header name is not a lowercase HTTP token',
    withChange((input) => {
      Object.assign(input.rails[0]!, {
        credentialSlots: [
          {
            slot: 'api_key',
            kind: 'opaque_bearer',
            insertion: { kind: 'header', name: 'X Api Key' },
          },
        ],
      });
    }),
  ],
  [
    'an opaque bearer slot with an insertion kind other than a header',
    withChange((input) => {
      Object.assign(input.rails[0]!, {
        credentialSlots: [
          { slot: 'api_key', kind: 'opaque_bearer', insertion: { kind: 'query', name: 'key' } },
        ],
      });
    }),
  ],
  [
    'a signing key slot that declares an insertion',
    withChange((input) => {
      Object.assign(input.rails[0]!.credentialSlots[0]!, {
        insertion: { kind: 'header', name: 'x-api-key' },
      });
    }),
  ],
  [
    'credentials allowed on a chain RPC host',
    withChange((input) => {
      input.rails[0]!.hosts[1]!.role = 'chain_rpc';
      input.rails[0]!.hosts[1]!.credentials = 'allowed';
    }),
  ],
  [
    'a zero host response bound',
    withChange((input) => {
      Object.assign(input.rails[0]!.hosts[0]!, { maximumResponseBytes: 0 });
    }),
  ],
  [
    'a fractional host response bound',
    withChange((input) => {
      Object.assign(input.rails[0]!.hosts[0]!, { maximumResponseBytes: 2_097_152.5 });
    }),
  ],
  ['an unknown definition field', { ...sampleDefinitionInput, catalogUrl: 'https://example.test' }],
  [
    'an unknown host field',
    withChange((input) => {
      Object.assign(input.rails[0]!.hosts[0]!, { port: 443 });
    }),
  ],
];

const singleFieldChanges: readonly (readonly [string, SampleDefinitionInput])[] = [
  [
    'connector ID',
    withChange((input) => {
      input.connectorId = 'sample-exchange-two';
    }),
  ],
  [
    'revision',
    withChange((input) => {
      input.revision = 4;
    }),
  ],
  [
    'display name',
    withChange((input) => {
      input.displayName = 'Sample Exchange Two';
    }),
  ],
  [
    'rail',
    withChange((input) => {
      input.rails[0]!.rail = 'paper_mode';
    }),
  ],
  [
    'host',
    withChange((input) => {
      input.rails[0]!.hosts[0]!.host = 'api2.sample-exchange.test';
    }),
  ],
  [
    'path prefix',
    withChange((input) => {
      input.rails[0]!.hosts[0]!.pathPrefix = '/api/v2';
    }),
  ],
  [
    'host role',
    withChange((input) => {
      input.rails[0]!.hosts[1]!.role = 'brokerage';
    }),
  ],
  [
    'host credentials',
    withChange((input) => {
      input.rails[0]!.hosts[0]!.credentials = 'forbidden';
    }),
  ],
  [
    'host order',
    withChange((input) => {
      input.rails[0]!.hosts.reverse();
    }),
  ],
  [
    'credential slot name',
    withChange((input) => {
      input.rails[0]!.credentialSlots[0]!.slot = 'signing_key';
    }),
  ],
  [
    'credential kind',
    withChange((input) => {
      input.rails[0]!.credentialSlots[0]!.kind = 'ed25519_wallet_key';
    }),
  ],
  [
    'opaque bearer slot',
    withChange((input) => {
      Object.assign(input.rails[0]!, {
        credentialSlots: [
          {
            slot: 'api_key',
            kind: 'opaque_bearer',
            insertion: { kind: 'header', name: 'x-api-key' },
          },
        ],
      });
    }),
  ],
  [
    'opaque bearer header name',
    withChange((input) => {
      Object.assign(input.rails[0]!, {
        credentialSlots: [
          {
            slot: 'api_key',
            kind: 'opaque_bearer',
            insertion: { kind: 'header', name: 'x-swap-key' },
          },
        ],
      });
    }),
  ],
  [
    'host response bound',
    withChange((input) => {
      Object.assign(input.rails[0]!.hosts[0]!, { maximumResponseBytes: 4_194_304 });
    }),
  ],
  [
    'procedure ID',
    withChange((input) => {
      input.enrollmentVerification.procedureId = 'accounts_check';
    }),
  ],
  [
    'observation capabilities',
    withChange((input) => {
      input.observationCapabilities = [];
    }),
  ],
  [
    'live capability',
    withChange((input) => {
      input.liveCapabilityEvidence[0]!.capability = 'limit_order';
    }),
  ],
  [
    'evidence status',
    withChange((input) => {
      input.liveCapabilityEvidence[0]!.status = 'sandbox_validated';
    }),
  ],
];

const sampleDefinitionWithReorderedKeys: ConnectorDefinition = {
  liveCapabilityEvidence: [
    { status: 'not_validated', capability: 'spot_order' },
    { status: 'tiny_live_validated', capability: 'balance_snapshot' },
  ],
  observationCapabilities: ['balance_snapshot'],
  enrollmentVerification: { procedureId: 'key_permissions_check' },
  rails: [
    {
      credentialSlots: [{ kind: 'ecdsa_p256_signing_key', slot: 'api_key' }],
      hosts: [
        {
          role: 'brokerage',
          pathPrefix: '/api/v1',
          host: 'api.sample-exchange.test',
          credentials: 'allowed',
        },
        {
          role: 'public_market_data',
          pathPrefix: '',
          host: 'market.sample-exchange.test',
          credentials: 'forbidden',
        },
      ],
      rail: 'live_rail',
    },
    {
      credentialSlots: [{ kind: 'ecdsa_p256_signing_key', slot: 'api_key' }],
      hosts: [
        {
          role: 'verification_fixture',
          pathPrefix: '',
          host: 'sample-exchange.verification.invalid',
          credentials: 'allowed',
        },
      ],
      rail: 'verification_fixture',
    },
  ],
  displayName: 'Sample Exchange',
  revision: 3,
  connectorId: 'sample-exchange',
};

describe('connector definitions', () => {
  it.each(rejectedDefinitions)('reject a definition with %s', (_rule, input) => {
    expect(ConnectorDefinitionSchema.safeParse(input).success).toBe(false);
  });

  it('report each field and cross-field violation at its path without echoing the rejected value', () => {
    const marker = 'leakedmarker7f3a';
    const fieldViolations = ConnectorDefinitionSchema.safeParse(
      withChange((input) => {
        input.connectorId = `${marker.toUpperCase()}-id`;
        input.displayName = marker.repeat(6);
        input.rails[0]!.hosts[0]!.host = `https://${marker}.test`;
        input.rails[0]!.hosts[0]!.pathPrefix = `/${marker}/`;
        input.rails[0]!.hosts[1]!.credentials = 'allowed';
        input.rails[1]!.hosts[0]!.role = 'brokerage';
        input.enrollmentVerification.procedureId = `${marker}-procedure`;
      }),
    );
    const repeatedValues = ConnectorDefinitionSchema.safeParse(
      withChange((input) => {
        input.observationCapabilities = ['balance_snapshot', 'balance_snapshot'];
        input.liveCapabilityEvidence = [
          { capability: marker, status: 'not_validated' },
          { capability: marker, status: 'sandbox_validated' },
        ];
      }),
    );

    const issues = [
      ...(fieldViolations.error?.issues ?? []),
      ...(repeatedValues.error?.issues ?? []),
    ];
    expect(issues.map((issue) => issue.path.join('.')).sort()).toEqual(
      [
        'connectorId',
        'displayName',
        'rails.0.hosts.0.host',
        'rails.0.hosts.0.pathPrefix',
        'rails.0.hosts.1.credentials',
        'rails.1.hosts.0.role',
        'enrollmentVerification.procedureId',
        'observationCapabilities.1',
        'liveCapabilityEvidence.1.capability',
      ].sort(),
    );
    for (const issue of issues) {
      expect(issue.message.toLowerCase()).not.toContain(marker);
    }
  });

  it('reject an IPv4 host spelling and report the host path without echoing the rejected host', () => {
    const hosts = ['0x7f000001', '0xa9fea9fe', '0x7f.0x0.0x0.0x1'] as const;

    for (const host of hosts) {
      const result = ConnectorDefinitionSchema.safeParse(
        withChange((input) => {
          input.rails[0]!.hosts[0]!.host = host;
        }),
      );

      expect(result.success).toBe(false);
      if (result.success) {
        continue;
      }
      expect(result.error.issues.map((issue) => issue.path.join('.'))).toEqual([
        'rails.0.hosts.0.host',
      ]);
      for (const issue of result.error.issues) {
        expect(issue.message.toLowerCase()).not.toContain(host);
      }
    }
  });

  it('accept a lowercase DNS name, including a hexadecimal label', () => {
    const hosts = ['api.example.test', '0x7f000001.example.test', 'example.0x7f'] as const;

    for (const host of hosts) {
      const definition = ConnectorDefinitionSchema.parse(
        withChange((input) => {
          input.rails[0]!.hosts[0]!.host = host;
        }),
      );

      expect(definition.rails[0]!.hosts[0]!.host).toBe(host);
    }
  });

  it('accept a definition with credentialed brokerage and credential-free market-data live hosts and a fixture rail, and describe it by ID, revision, and canonical JSON SHA-256 digest', () => {
    const definition = ConnectorDefinitionSchema.parse(sampleDefinitionInput);

    expect(definition).toEqual(sampleDefinitionInput);
    expect(connectorDefinitionDescriptor(definition)).toEqual({
      connectorId: 'sample-exchange',
      revision: 3,
      definitionDigest: createHash('sha256').update(sampleDefinitionCanonicalJson).digest('hex'),
    });
  });

  it('accept a rail with a wallet key slot and a header-inserted bearer slot, a credential-free chain RPC host, and declared host response bounds', () => {
    const chainRail = {
      rail: 'live_rail',
      hosts: [
        {
          host: 'api.sample-swap.test',
          pathPrefix: '/swap/v2/build',
          role: 'brokerage',
          credentials: 'allowed',
          maximumResponseBytes: 4_194_304,
        },
        {
          host: 'api.sample-swap.test',
          pathPrefix: '/price/v3',
          role: 'brokerage',
          credentials: 'allowed',
        },
        {
          host: 'rpc.sample-chain.test',
          pathPrefix: '',
          role: 'chain_rpc',
          credentials: 'forbidden',
          maximumResponseBytes: 1_048_577,
        },
      ],
      credentialSlots: [
        { slot: 'wallet', kind: 'ed25519_wallet_key' },
        {
          slot: 'swap_api_key',
          kind: 'opaque_bearer',
          insertion: { kind: 'header', name: 'x-api-key' },
        },
      ],
    };
    const input = withChange((definition) => {
      Object.assign(definition, { rails: [chainRail] });
    });

    const definition = ConnectorDefinitionSchema.parse(input);

    expect(definition.rails).toEqual([chainRail]);
  });

  it('report a repeated credential slot name at the second slot without echoing it', () => {
    const marker = 'leakedslot7f3a';
    const result = ConnectorDefinitionSchema.safeParse(
      withChange((input) => {
        Object.assign(input.rails[1]!, {
          credentialSlots: [
            { slot: marker, kind: 'ecdsa_p256_signing_key' },
            { slot: marker, kind: 'ed25519_wallet_key' },
          ],
        });
      }),
    );

    expect(result.error?.issues.map((issue) => issue.path.join('.'))).toEqual([
      'rails.1.credentialSlots.1.slot',
    ]);
    for (const issue of result.error?.issues ?? []) {
      expect(issue.message.toLowerCase()).not.toContain(marker);
    }
  });

  it('give every single-field change, including an evidence status, its own digest', () => {
    const digests = [sampleDefinitionInput, ...singleFieldChanges.map(([, input]) => input)].map(
      (input) => connectorDefinitionDigest(ConnectorDefinitionSchema.parse(input)),
    );

    expect(new Set(digests).size).toBe(singleFieldChanges.length + 1);
  });

  it('keep the digest when only object key order differs', () => {
    expect(connectorDefinitionDigest(sampleDefinitionWithReorderedKeys)).toBe(
      connectorDefinitionDigest(ConnectorDefinitionSchema.parse(sampleDefinitionInput)),
    );
  });

  it('find the declared rail for a posture and no rail for a posture the definition does not declare', () => {
    const definition = ConnectorDefinitionSchema.parse(sampleDefinitionInput);

    expect(connectorRailFor(definition, 'live_rail')).toEqual(sampleDefinitionInput.rails[0]);
    expect(connectorRailFor(definition, 'verification_fixture')).toEqual(
      sampleDefinitionInput.rails[1],
    );
    expect(connectorRailFor(definition, 'paper_mode')).toBeNull();
    expect(connectorRailFor(definition, 'local_simulation')).toBeNull();
  });

  it('accept an https setup guide URL, keep it in the parsed definition, and give the definition its own digest', () => {
    const setupGuideUrl = 'https://docs.sample-exchange.test/guides/connect/';
    const withGuide = ConnectorDefinitionSchema.parse({ ...sampleDefinitionInput, setupGuideUrl });

    expect(withGuide.setupGuideUrl).toBe(setupGuideUrl);
    expect(connectorDefinitionDigest(withGuide)).not.toBe(
      connectorDefinitionDigest(ConnectorDefinitionSchema.parse(sampleDefinitionInput)),
    );
  });

  it.each([
    ['an http URL', 'http://docs.sample-exchange.test/guides/connect/'],
    ['a relative path', 'guides/connect.md'],
    ['a URL with user credentials', 'https://reader:hunter2@docs.sample-exchange.test/guides/'],
    ['a URL longer than 512 characters', `https://docs.sample-exchange.test/${'a'.repeat(512)}`],
  ])(
    'reject a setup guide URL that is %s and report the field path without echoing the value',
    (_rule, setupGuideUrl) => {
      const result = ConnectorDefinitionSchema.safeParse({
        ...sampleDefinitionInput,
        setupGuideUrl,
      });

      expect(result.success).toBe(false);
      expect([...new Set(result.error?.issues.map((issue) => issue.path.join('.')))]).toEqual([
        'setupGuideUrl',
      ]);
      for (const issue of result.error?.issues ?? []) {
        expect(issue.message).not.toContain(setupGuideUrl);
      }
    },
  );

  it('refuse to describe a definition that skipped parsing and carries a field or value the schema rejects', () => {
    const parsed = ConnectorDefinitionSchema.parse(sampleDefinitionInput);
    const withUnknownField = { ...parsed, catalogUrl: 'https://example.test' };
    const unparsedWithUnknownField: ConnectorDefinition = withUnknownField;
    const unparsedWithBadId: ConnectorDefinition = { ...parsed, connectorId: 'Sample_Exchange' };

    expect(() => connectorDefinitionDescriptor(unparsedWithUnknownField)).toThrow();
    expect(() => connectorDefinitionDigest(unparsedWithBadId)).toThrow();
  });
});
