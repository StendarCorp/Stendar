export const scryptAesGcmPayloadV1 = {
  passphrase: 'released-encoder-golden-passphrase',
  plaintext:
    '{"installation-golden/protected-secret-custody:evidence-signing":"released-encoder-golden-plaintext"}',
  payload: {
    version: 1,
    salt: 'WJOdRqFV00W9nQAnAZaJJw==',
    iv: 'Bg2MrMjxiH/3F5pq',
    authTag: 'dL+oEgNGmauUxXmjwPey2w==',
    ciphertext:
      'OgLbuhKbJQCR/OD1reG8H/ZJ3OkbEfvWDv0uoSftGTfjxDzXGAYcwUdnPjojF9n6x0M9ExIfcElCpBv/QyXPFYKk3vyTfgfKYum1nzoX1BkxlrypGdzAcqtbXZTBgg53XUTnBMc=',
  },
} as const;
