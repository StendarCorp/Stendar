import { validateHeaderValue } from 'node:http';
import { isIP } from 'node:net';

export type RelayAdmission =
  | { readonly kind: 'open' }
  | { readonly kind: 'shared-secret'; readonly secret: string }
  | { readonly kind: 'token' };

export interface RelayLimits {
  readonly maxFrameBytes: number;
  readonly maxFramesPerSecond: number;
  readonly maxConnectionsPerAddress: number;
  readonly maxNewConnectionsPerAddressPerMinute: number;
  readonly maxConnections: number;
  readonly registrationTimeoutMilliseconds: number;
  readonly httpTimeoutMilliseconds: number;
  readonly idleTimeoutMilliseconds: number;
  readonly maxBufferedBytes: number;
}

export interface TrustedProxyRange {
  readonly address: string;
  readonly family: 'ipv4' | 'ipv6';
  readonly prefixLength: number;
}

export interface RelayConfig {
  readonly host: string;
  readonly port: number;
  readonly edgeSecret: string;
  readonly admission: RelayAdmission;
  readonly pageDirectory: string | undefined;
  readonly trustedProxies: readonly TrustedProxyRange[];
  readonly limits: RelayLimits;
}

export class RelayConfigError extends Error {
  public override readonly name = 'RelayConfigError';
}

export const RELAY_EDGE_HEADER = 'x-relay-edge-secret';
const EDGE_SECRET_MAXIMUM_BYTES = 1_024;

export const requireRelayEdgeSecret = (secret: unknown): string => {
  if (typeof secret !== 'string' || secret.trim() === '') {
    throw new RelayConfigError('RELAY_EDGE_SECRET must be configured.');
  }
  if (/^[ \t]|[ \t]$/u.test(secret)) {
    throw new RelayConfigError('RELAY_EDGE_SECRET must not start or end with HTTP whitespace.');
  }
  try {
    validateHeaderValue(RELAY_EDGE_HEADER, secret);
  } catch {
    throw new RelayConfigError('RELAY_EDGE_SECRET must be a valid HTTP header value.');
  }
  if (Buffer.byteLength(secret, 'latin1') > EDGE_SECRET_MAXIMUM_BYTES) {
    throw new RelayConfigError(
      `RELAY_EDGE_SECRET must hold at most ${String(EDGE_SECRET_MAXIMUM_BYTES)} bytes.`,
    );
  }
  return secret;
};

type Environment = Readonly<Record<string, string | undefined>>;

const SHARED_SECRET_MINIMUM_BYTES = 32;
const SHARED_SECRET_MAXIMUM_BYTES = 1_024;
const MEMORY_LIMIT_MAXIMUM_BYTES = 8_388_608;

const setting = (environment: Environment, name: string): string | undefined => {
  const raw = environment[name];
  return raw === '' ? undefined : raw;
};

const integerSetting = (
  environment: Environment,
  name: string,
  range: { readonly fallback: number; readonly minimum: number; readonly maximum: number },
): number => {
  const raw = setting(environment, name);
  if (raw === undefined) return range.fallback;
  const value = /^\d{1,16}$/u.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < range.minimum || value > range.maximum) {
    throw new RelayConfigError(
      `${name} must be a whole number from ${String(range.minimum)} to ${String(range.maximum)}.`,
    );
  }
  return value;
};

const admissionSetting = (environment: Environment): RelayAdmission => {
  const mode = setting(environment, 'STENDAR_RELAY_ADMISSION') ?? 'open';
  const secret = setting(environment, 'STENDAR_RELAY_SHARED_SECRET');
  if (mode === 'shared-secret') {
    const bytes = secret === undefined ? 0 : new TextEncoder().encode(secret).length;
    if (
      secret === undefined ||
      bytes < SHARED_SECRET_MINIMUM_BYTES ||
      bytes > SHARED_SECRET_MAXIMUM_BYTES
    ) {
      throw new RelayConfigError(
        `STENDAR_RELAY_SHARED_SECRET must hold ${String(SHARED_SECRET_MINIMUM_BYTES)} to ${String(SHARED_SECRET_MAXIMUM_BYTES)} bytes when STENDAR_RELAY_ADMISSION is shared-secret.`,
      );
    }
    return { kind: 'shared-secret', secret };
  }
  if (mode !== 'open' && mode !== 'token') {
    throw new RelayConfigError('STENDAR_RELAY_ADMISSION must be open, shared-secret, or token.');
  }
  if (secret !== undefined) {
    throw new RelayConfigError(
      'STENDAR_RELAY_SHARED_SECRET is set, but STENDAR_RELAY_ADMISSION is not shared-secret. Set both, or unset the secret.',
    );
  }
  return { kind: mode };
};

const trustedProxyRange = (entry: string): TrustedProxyRange | undefined => {
  const match = /^([^/]+)(?:\/(0|[1-9]\d{0,2}))?$/u.exec(entry);
  if (match === null) return undefined;
  const [, address = '', prefix] = match;
  const version = isIP(address);
  if (version === 0) return undefined;
  const width = version === 6 ? 128 : 32;
  const prefixLength = prefix === undefined ? width : Number(prefix);
  if (prefixLength > width) return undefined;
  return { address, family: version === 6 ? 'ipv6' : 'ipv4', prefixLength };
};

const trustedProxiesSetting = (environment: Environment): readonly TrustedProxyRange[] => {
  const ranges = (setting(environment, 'STENDAR_RELAY_TRUSTED_PROXIES') ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
    .map(trustedProxyRange);
  if (ranges.some((range) => range === undefined)) {
    throw new RelayConfigError(
      'STENDAR_RELAY_TRUSTED_PROXIES must list IP addresses or address ranges such as 10.0.0.0/8, separated by commas.',
    );
  }
  return ranges.filter((range) => range !== undefined);
};

export const parseRelayConfig = (environment: Environment): RelayConfig => {
  const maxFrameBytes = integerSetting(environment, 'STENDAR_RELAY_MAX_FRAME_BYTES', {
    fallback: 65_536,
    minimum: 1_024,
    maximum: MEMORY_LIMIT_MAXIMUM_BYTES,
  });
  const registrationTimeoutMilliseconds = integerSetting(
    environment,
    'STENDAR_RELAY_REGISTRATION_TIMEOUT_MS',
    { fallback: 10_000, minimum: 1, maximum: 600_000 },
  );
  return {
    host: setting(environment, 'STENDAR_RELAY_HOST') ?? '127.0.0.1',
    port: integerSetting(environment, 'STENDAR_RELAY_PORT', {
      fallback: 8_080,
      minimum: 0,
      maximum: 65_535,
    }),
    admission: admissionSetting(environment),
    pageDirectory: setting(environment, 'STENDAR_RELAY_PAGE_DIRECTORY'),
    trustedProxies: trustedProxiesSetting(environment),
    limits: {
      maxFrameBytes,
      maxFramesPerSecond: integerSetting(environment, 'STENDAR_RELAY_MAX_FRAMES_PER_SECOND', {
        fallback: 50,
        minimum: 1,
        maximum: 100_000,
      }),
      maxConnectionsPerAddress: integerSetting(
        environment,
        'STENDAR_RELAY_MAX_CONNECTIONS_PER_ADDRESS',
        { fallback: 16, minimum: 1, maximum: 1_000_000 },
      ),
      maxNewConnectionsPerAddressPerMinute: integerSetting(
        environment,
        'STENDAR_RELAY_MAX_NEW_CONNECTIONS_PER_ADDRESS_PER_MINUTE',
        { fallback: 60, minimum: 1, maximum: 1_000_000 },
      ),
      maxConnections: integerSetting(environment, 'STENDAR_RELAY_MAX_CONNECTIONS', {
        fallback: 1_024,
        minimum: 1,
        maximum: 1_000_000,
      }),
      registrationTimeoutMilliseconds,
      httpTimeoutMilliseconds: registrationTimeoutMilliseconds,
      idleTimeoutMilliseconds: integerSetting(environment, 'STENDAR_RELAY_IDLE_TIMEOUT_MS', {
        fallback: 300_000,
        minimum: 1,
        maximum: 86_400_000,
      }),
      maxBufferedBytes: integerSetting(environment, 'STENDAR_RELAY_MAX_BUFFERED_BYTES', {
        fallback: Math.max(262_144, maxFrameBytes),
        minimum: maxFrameBytes,
        maximum: MEMORY_LIMIT_MAXIMUM_BYTES,
      }),
    },
    edgeSecret: requireRelayEdgeSecret(setting(environment, 'RELAY_EDGE_SECRET')),
  };
};
