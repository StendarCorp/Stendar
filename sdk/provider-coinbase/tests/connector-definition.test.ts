import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConnectorDefinitionSchema } from '@stendar/control/connectors';
import { COINBASE_CONNECTOR_DEFINITION } from '@stendar/provider-coinbase';
import { describe, expect, it } from 'vitest';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const docsSiteOrigin = 'https://stendar-docs.pages.dev';

describe('Coinbase connector definition', () => {
  it('passes connector governance validation with exactly the revision 1 setup guide, rails, credentials, procedure, and capability evidence', () => {
    const expected = {
      connectorId: 'coinbase-advanced-trade',
      revision: 1,
      displayName: 'Coinbase Advanced Trade',
      setupGuideUrl: 'https://stendar-docs.pages.dev/guides/coinbase/',
      rails: [
        {
          rail: 'live_rail',
          hosts: [
            {
              host: 'api.coinbase.com',
              pathPrefix: '/api/v3/brokerage',
              role: 'brokerage',
              credentials: 'allowed',
            },
            {
              host: 'api.exchange.coinbase.com',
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
              host: 'coinbase.verification.invalid',
              pathPrefix: '',
              role: 'verification_fixture',
              credentials: 'allowed',
            },
          ],
          credentialSlots: [{ slot: 'api_key', kind: 'ecdsa_p256_signing_key' }],
        },
      ],
      enrollmentVerification: { procedureId: 'coinbase_key_permissions_and_accounts' },
      observationCapabilities: ['balance_snapshot'],
      liveCapabilityEvidence: [
        { capability: 'balance_snapshot', status: 'not_validated' },
        { capability: 'spot_market_ioc_order', status: 'not_validated' },
        { capability: 'spot_limit_gtc_order', status: 'not_validated' },
      ],
    };

    expect(ConnectorDefinitionSchema.safeParse(COINBASE_CONNECTOR_DEFINITION).success).toBe(true);
    expect(COINBASE_CONNECTOR_DEFINITION).toStrictEqual(expected);
  });

  it('names as its setup guide a published page of the docs site that the docs source still holds without a draft flag', () => {
    const guide = new URL(COINBASE_CONNECTOR_DEFINITION.setupGuideUrl ?? '');
    const page = guide.pathname.replace(/^\/|\/$/gu, '');
    const source = readFileSync(
      resolve(repositoryRoot, 'docs/src/content/docs', `${page}.md`),
      'utf8',
    );
    const frontmatter = /^---\n([\s\S]*?)\n---\n/u.exec(source)?.[1];

    expect(readFileSync(resolve(repositoryRoot, 'docs/astro.config.ts'), 'utf8')).toContain(
      `site: '${docsSiteOrigin}'`,
    );
    expect(guide.origin).toBe(docsSiteOrigin);
    expect(frontmatter).toContain('title: Connect Coinbase');
    expect(frontmatter).not.toMatch(/^draft:\s*true\s*$/mu);
  });
});
