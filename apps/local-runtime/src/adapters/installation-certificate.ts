import { createPublicKey } from 'node:crypto';

export const INSTALLATION_CERTIFICATE_DNS_NAME = 'stendar.localhost';
export const INSTALLATION_CERTIFICATE_VALIDITY_MILLISECONDS = 90 * 24 * 60 * 60 * 1000;

const textEncoder = new TextEncoder();

const concatenate = (...parts: readonly Uint8Array[]): Uint8Array => {
  const length = parts.reduce((total, part) => total + part.length, 0);
  const result = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
};

const lengthBytes = (length: number): Uint8Array => {
  if (length < 0x80) {
    return Uint8Array.of(length);
  }
  const bytes: number[] = [];
  for (let remaining = length; remaining > 0; remaining >>>= 8) {
    bytes.unshift(remaining & 0xff);
  }
  return Uint8Array.of(0x80 | bytes.length, ...bytes);
};

const value = (tag: number, contents: Uint8Array): Uint8Array =>
  concatenate(Uint8Array.of(tag), lengthBytes(contents.length), contents);

const sequence = (...parts: readonly Uint8Array[]): Uint8Array =>
  value(0x30, concatenate(...parts));

const objectIdentifier = (...bytes: readonly number[]): Uint8Array =>
  value(0x06, Uint8Array.from(bytes));

const ecdsaWithSha256 = sequence(objectIdentifier(0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02));

const commonName = (installationId: string): Uint8Array => {
  if (
    installationId.length === 0 ||
    installationId.length > 128 ||
    /[\u0000-\u001f\u007f]/u.test(installationId)
  ) {
    throw new TypeError(
      'installation ID must be a nonempty printable value of at most 128 characters',
    );
  }
  return sequence(
    value(
      0x31,
      sequence(
        objectIdentifier(0x55, 0x04, 0x03),
        value(0x0c, textEncoder.encode(`Stendar Installation ${installationId}`)),
      ),
    ),
  );
};

const serialNumber = (serial: Uint8Array): Uint8Array => {
  if (serial.length === 0 || serial.length > 20 || serial.every((byte) => byte === 0)) {
    throw new TypeError('certificate serial must contain 1 through 20 nonzero random bytes');
  }
  let firstNonzero = 0;
  while (firstNonzero < serial.length - 1 && serial[firstNonzero] === 0) {
    firstNonzero += 1;
  }
  const normalized = serial.slice(firstNonzero);
  return value(
    0x02,
    normalized[0]! & 0x80 ? concatenate(Uint8Array.of(0), normalized) : normalized,
  );
};

const utcTime = (date: Date): Uint8Array => {
  if (!Number.isFinite(date.getTime())) {
    throw new TypeError('certificate validity requires a valid date');
  }
  const year = date.getUTCFullYear();
  if (year < 1950 || year > 2049) {
    throw new TypeError('certificate validity must fit X.509 UTC time');
  }
  const digits = (input: number): string => input.toString().padStart(2, '0');
  return value(
    0x17,
    textEncoder.encode(
      `${digits(year % 100)}${digits(date.getUTCMonth() + 1)}${digits(date.getUTCDate())}${digits(date.getUTCHours())}${digits(date.getUTCMinutes())}${digits(date.getUTCSeconds())}Z`,
    ),
  );
};

const extension = (oid: Uint8Array, contents: Uint8Array, critical = false): Uint8Array =>
  sequence(oid, ...(critical ? [value(0x01, Uint8Array.of(0xff))] : []), value(0x04, contents));

const extensions = (): Uint8Array =>
  value(
    0xa3,
    sequence(
      extension(objectIdentifier(0x55, 0x1d, 0x13), sequence(), true),
      extension(objectIdentifier(0x55, 0x1d, 0x0f), value(0x03, Uint8Array.of(0x07, 0x80)), true),
      extension(
        objectIdentifier(0x55, 0x1d, 0x25),
        sequence(objectIdentifier(0x2b, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, 0x01)),
      ),
      extension(
        objectIdentifier(0x55, 0x1d, 0x11),
        sequence(value(0x82, textEncoder.encode(INSTALLATION_CERTIFICATE_DNS_NAME))),
      ),
    ),
  );

export const hasFixedInstallationCertificateExtensions = (certificateDer: Uint8Array): boolean => {
  const readElement = (bytes: Uint8Array, offset: number) => {
    const tag = bytes[offset];
    const firstLength = bytes[offset + 1];
    if (tag === undefined || firstLength === undefined) {
      throw new TypeError('certificate DER is truncated');
    }
    const lengthByteCount = firstLength & 0x80 ? firstLength & 0x7f : 0;
    if (lengthByteCount > 4 || offset + 2 + lengthByteCount > bytes.length) {
      throw new TypeError('certificate DER length is invalid');
    }
    let contentLength = lengthByteCount === 0 ? firstLength : 0;
    for (let index = 0; index < lengthByteCount; index += 1) {
      contentLength = contentLength * 256 + bytes[offset + 2 + index]!;
    }
    const contentOffset = offset + 2 + lengthByteCount;
    const endOffset = contentOffset + contentLength;
    if (endOffset > bytes.length) {
      throw new TypeError('certificate DER content is truncated');
    }
    return { tag, offset, contentOffset, endOffset };
  };
  try {
    const certificate = readElement(certificateDer, 0);
    if (certificate.tag !== 0x30 || certificate.endOffset !== certificateDer.length) {
      return false;
    }
    const tbsCertificate = readElement(certificateDer, certificate.contentOffset);
    if (tbsCertificate.tag !== 0x30) {
      return false;
    }
    const extensionElements: { readonly offset: number; readonly endOffset: number }[] = [];
    for (let offset = tbsCertificate.contentOffset; offset < tbsCertificate.endOffset; ) {
      const element = readElement(certificateDer, offset);
      if (element.tag === 0xa3) {
        extensionElements.push(element);
      }
      offset = element.endOffset;
    }
    if (extensionElements.length !== 1) {
      return false;
    }
    const actual = certificateDer.slice(
      extensionElements[0]!.offset,
      extensionElements[0]!.endOffset,
    );
    return Buffer.from(actual).equals(Buffer.from(extensions()));
  } catch {
    return false;
  }
};

export const encodeInstallationCertificate = async (input: {
  readonly installationId: string;
  readonly publicKeyPem: string;
  readonly notBefore: Date;
  readonly serial: Uint8Array;
  readonly sign: (payload: Uint8Array) => Promise<Uint8Array>;
}): Promise<Uint8Array> => {
  const publicKey = createPublicKey(input.publicKeyPem);
  if (
    publicKey.asymmetricKeyType !== 'ec' ||
    publicKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
  ) {
    throw new TypeError('installation identity requires an ECDSA P-256 public key');
  }
  const subject = commonName(input.installationId);
  const notAfter = new Date(
    input.notBefore.getTime() + INSTALLATION_CERTIFICATE_VALIDITY_MILLISECONDS,
  );
  const tbsCertificate = sequence(
    value(0xa0, value(0x02, Uint8Array.of(2))),
    serialNumber(input.serial),
    ecdsaWithSha256,
    subject,
    sequence(utcTime(input.notBefore), utcTime(notAfter)),
    subject,
    new Uint8Array(publicKey.export({ type: 'spki', format: 'der' })),
    extensions(),
  );
  const signature = await input.sign(tbsCertificate);
  return sequence(
    tbsCertificate,
    ecdsaWithSha256,
    value(0x03, concatenate(Uint8Array.of(0), signature)),
  );
};
