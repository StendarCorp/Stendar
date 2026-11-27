import { createPublicKey, generateKeyPairSync, sign, X509Certificate } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  INSTALLATION_CERTIFICATE_DNS_NAME,
  encodeInstallationCertificate,
} from '../../src/adapters/installation-certificate.js';
import { installationCertificateV1DerHex } from '../fixtures/redesign/installation-certificate-v1.js';

const fixturePublicKeyPem = `-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE3k5WmK+N6YelJLeCDoQqVHJfGWzo
CU6CA5ICtAF7no39SVzqta5rU8N1y0FSrrB2GDhab4as99Xec47Kz1uD2g==
-----END PUBLIC KEY-----
`;

describe('installation certificate encoder', () => {
  it('produces the fixed Stendar installation profile through the custody signing seam', async () => {
    const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const publicKeyPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const certificateDer = await encodeInstallationCertificate({
      installationId: 'installation-123',
      publicKeyPem,
      notBefore: new Date('2026-09-21T12:00:00.000Z'),
      serial: Uint8Array.from([1, 2, 3, 4]),
      sign: async (payload) => new Uint8Array(sign('sha256', payload, pair.privateKey)),
    });
    const certificate = new X509Certificate(certificateDer);

    expect(certificate.subject).toBe('CN=Stendar Installation installation-123');
    expect(certificate.issuer).toBe(certificate.subject);
    expect(certificate.validFrom).toBe('Sep 21 12:00:00 2026 GMT');
    expect(certificate.validTo).toBe('Dec 20 12:00:00 2026 GMT');
    expect(certificate.ca).toBe(false);
    expect(certificate.subjectAltName).toBe(`DNS:${INSTALLATION_CERTIFICATE_DNS_NAME}`);
    expect(certificate.keyUsage).toEqual(['1.3.6.1.5.5.7.3.1']);
    expect(certificate.publicKey.equals(createPublicKey(publicKeyPem))).toBe(true);
    expect(certificate.verify(pair.publicKey)).toBe(true);
  });

  it('rejects values outside the one fixed certificate profile', async () => {
    const pair = generateKeyPairSync('ed25519');
    const publicKeyPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();

    await expect(
      encodeInstallationCertificate({
        installationId: '',
        publicKeyPem,
        notBefore: new Date('2026-09-21T12:00:00.000Z'),
        serial: new Uint8Array([1]),
        sign: async () => new Uint8Array([1]),
      }),
    ).rejects.toThrow();
  });

  it('matches the named installation certificate v1 DER golden fixture', async () => {
    const certificateDer = await encodeInstallationCertificate({
      installationId: 'fixture-installation',
      publicKeyPem: fixturePublicKeyPem,
      notBefore: new Date('2026-09-21T12:00:00.000Z'),
      serial: Uint8Array.from([1, 35, 69, 103, 137, 171, 205, 239]),
      sign: async () =>
        Uint8Array.from(
          Buffer.from(
            '3045022100f88be081b11571bdccb4ffedefd3033f2982af82abf4b5779eac84f598ab229f0220457173e0713298c47ef542be4a4161c8bfd680e21d196013194f36d9a2ff9eb9',
            'hex',
          ),
        ),
    });

    expect(Buffer.from(certificateDer).toString('hex')).toBe(installationCertificateV1DerHex);
  });
});
