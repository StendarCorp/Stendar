import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { parseJsonAnySpelling } from '../contracts/index.js';
import { SYSTEM_INSTALLATION } from './system-installation.js';

export { SYSTEM_INSTALLATION };

const optionalPath = (value: string | undefined): string | undefined => {
  const normalized = value?.trim();
  return normalized === '' ? undefined : normalized;
};

export const installationLayoutEnvironmentKeys = [
  'APPDATA',
  'HOME',
  'HOMEDRIVE',
  'HOMEPATH',
  'LOCALAPPDATA',
  'USERPROFILE',
  'XDG_CONFIG_HOME',
  'XDG_STATE_HOME',
] as const;

export type InstallationLayoutEnvironment = {
  readonly [key in (typeof installationLayoutEnvironmentKeys)[number]]?: string;
} & { readonly [key: `STENDAR_${string}`]: string | undefined };

const homeDirectory = (
  platform: NodeJS.Platform,
  env: InstallationLayoutEnvironment,
): string | undefined => {
  if (platform === 'win32') {
    const userProfile = optionalPath(env.USERPROFILE);
    if (userProfile !== undefined) return userProfile;
    const homeDrive = optionalPath(env.HOMEDRIVE);
    const homePath = optionalPath(env.HOMEPATH);
    if (homeDrive !== undefined && homePath !== undefined) return `${homeDrive}${homePath}`;
  }
  const fallback = optionalPath(env.HOME) ?? optionalPath(env.USERPROFILE);
  if (fallback !== undefined) return fallback;
  try {
    return homedir();
  } catch {
    return undefined;
  }
};

export type InstallationProfile = 'same-user' | 'system' | 'agent-computer';

export type RecordedInstallationProfile = Exclude<InstallationProfile, 'system'>;

const installationProfileRecordFile = 'install-profile.json';

const installationProfileRecordVersion = 'install-profile.v1';

export const recordedInstallationProfiles = [
  'same-user',
  'agent-computer',
] as const satisfies readonly RecordedInstallationProfile[];

const InstallationProfileRecordSchema = z
  .object({
    version: z.literal(installationProfileRecordVersion),
    profile: z.enum(recordedInstallationProfiles),
    stateDirectory: z
      .string()
      .refine((value) => path.posix.isAbsolute(value) && path.posix.normalize(value) === value),
  })
  .strict();

export type InstallationProfileRecord =
  | { readonly kind: 'absent' }
  | {
      readonly kind: 'recorded';
      readonly profile: RecordedInstallationProfile;
      readonly stateDirectory: string;
    }
  | { readonly kind: 'unreadable'; readonly path: string };

export const installationProfileRecordPath = (configDirectory: string): string =>
  path.join(configDirectory, installationProfileRecordFile);

export const installationProfileRecordText = (record: {
  readonly profile: RecordedInstallationProfile;
  readonly stateDirectory: string;
}): string =>
  `${JSON.stringify({
    version: installationProfileRecordVersion,
    profile: record.profile,
    stateDirectory: record.stateDirectory,
  })}\n`;

export const installationProfileRecordMaximumBytes = 4096;

export interface MalformedRecord {
  readonly kind: 'malformed';
}

const malformedRecord: MalformedRecord = { kind: 'malformed' };

export const parseInstallationProfileRecord = (
  text: string,
): Extract<InstallationProfileRecord, { readonly kind: 'recorded' }> | MalformedRecord => {
  let parsed: unknown;
  try {
    parsed = parseJsonAnySpelling(text);
  } catch {
    return malformedRecord;
  }
  const record = InstallationProfileRecordSchema.safeParse(parsed);
  return record.success
    ? { kind: 'recorded', profile: record.data.profile, stateDirectory: record.data.stateDirectory }
    : malformedRecord;
};

const setupReleaseRecordFile = 'setup-release.json';

const setupReleaseRecordVersion = 'setup-release.v1';

const SetupReleaseRecordSchema = z
  .object({
    version: z.literal(setupReleaseRecordVersion),
    release: z.string().min(1).max(64),
    stateDirectory: z.string().refine((value) => path.isAbsolute(value)),
  })
  .strict();

export type SetupReleaseRecord =
  | { readonly kind: 'absent' }
  | { readonly kind: 'recorded'; readonly release: string; readonly stateDirectory: string }
  | { readonly kind: 'unreadable'; readonly path: string };

export const setupReleaseRecordPath = (configDirectory: string): string =>
  path.join(configDirectory, setupReleaseRecordFile);

export const setupReleaseRecordText = (record: {
  readonly release: string;
  readonly stateDirectory: string;
}): string =>
  `${JSON.stringify({
    version: setupReleaseRecordVersion,
    release: record.release,
    stateDirectory: record.stateDirectory,
  })}\n`;

export const setupReleaseRecordMaximumBytes = 4096;

export const parseSetupReleaseRecord = (
  text: string,
): Extract<SetupReleaseRecord, { readonly kind: 'recorded' }> | MalformedRecord => {
  let parsed: unknown;
  try {
    parsed = parseJsonAnySpelling(text);
  } catch {
    return malformedRecord;
  }
  const record = SetupReleaseRecordSchema.safeParse(parsed);
  return record.success
    ? { kind: 'recorded', release: record.data.release, stateDirectory: record.data.stateDirectory }
    : malformedRecord;
};

export const productDatabaseFile = 'product.sqlite';

export const daemonLockFile = 'occupancy.sqlite';

const unixSocketPathMaxBytes: Partial<Record<NodeJS.Platform, number>> = {
  darwin: 103,
  linux: 107,
};

const shortSocketRoot = '/tmp';

const runtimeSocketPath = (input: {
  readonly platform: NodeJS.Platform;
  readonly pathApi: typeof path;
  readonly stateDirectory: string;
}): string => {
  const preferred = input.pathApi.join(input.stateDirectory, 'ipc', 'runtime.sock');
  const limit = unixSocketPathMaxBytes[input.platform];
  const uid = process.getuid?.();
  if (limit === undefined || uid === undefined || Buffer.byteLength(preferred) <= limit) {
    return preferred;
  }
  const digest = createHash('sha256')
    .update(input.pathApi.resolve(input.stateDirectory))
    .digest('hex')
    .slice(0, 16);
  return input.pathApi.join(shortSocketRoot, `stendar-${String(uid)}`, `${digest}.sock`);
};

export const runtimeLockMarkerPath = (socketPath: string): string =>
  path.join(
    path.dirname(socketPath),
    `${path.basename(socketPath, path.extname(socketPath))}-locked`,
  );

export type InstallationLayout =
  | {
      readonly kind: 'located';
      readonly profile: InstallationProfile;
      readonly trustRecordPath: string;
      readonly publishedTrustRecordPath: string;
      readonly socketPath: string;
      readonly configDirectory: string;
      readonly stateDirectory: string;
      readonly homeDirectory: string;
    }
  | { readonly kind: 'invalid-override' }
  | { readonly kind: 'unreadable-profile-record'; readonly path: string };

export type InstallationLayoutRefusal = Exclude<InstallationLayout, { readonly kind: 'located' }>;

export const unreadableProfileRecordText = (recordPath: string): string =>
  `The install profile record ${recordPath} could not be read. Repair it, or remove it. Once it is removed, Stendar looks for its state in the default directory, so on the agent's own computer profile run stendar setup --profile agent-computer to record the state folder of that profile again.`;

const systemLayout = (home: string | undefined): InstallationLayout => ({
  kind: 'located',
  profile: 'system',
  trustRecordPath: SYSTEM_INSTALLATION.trustRecordPath,
  publishedTrustRecordPath: SYSTEM_INSTALLATION.publishedTrustRecordPath,
  socketPath: SYSTEM_INSTALLATION.socketPath,
  configDirectory: SYSTEM_INSTALLATION.configDirectory,
  stateDirectory: SYSTEM_INSTALLATION.stateDirectory,
  homeDirectory:
    home !== undefined && path.posix.isAbsolute(home) && home !== path.posix.sep
      ? home
      : SYSTEM_INSTALLATION.stateDirectory,
});

export type InstallationBuild = 'release' | 'source';

const productDirectoryNames = {
  release: { lower: 'stendar', titled: 'Stendar' },
  source: { lower: 'stendar-dev', titled: 'Stendar Dev' },
} as const satisfies Record<InstallationBuild, { readonly lower: string; readonly titled: string }>;

export const agentComputerStateLabel = (build: InstallationBuild): string =>
  path.posix.join('~', productDirectoryNames[build].lower, 'state');

export const agentComputerStateDirectory = (input: {
  readonly home: string;
  readonly build: InstallationBuild;
}): string => path.posix.join(input.home, productDirectoryNames[input.build].lower, 'state');

export const resolveInstallationLayout = (input: {
  readonly platform: NodeJS.Platform;
  readonly build: InstallationBuild;
  readonly systemInstallation: () => boolean;
  readonly profileRecord: (configDirectory: string) => InstallationProfileRecord;
  readonly env: InstallationLayoutEnvironment;
}): InstallationLayout => {
  const pathApi = input.platform === 'win32' ? path.win32 : path.posix;
  const home = homeDirectory(input.platform, input.env);
  if (input.platform === 'linux' && input.systemInstallation()) {
    return systemLayout(home);
  }
  if (home === undefined || !pathApi.isAbsolute(home)) return { kind: 'invalid-override' };
  const product = productDirectoryNames[input.build];
  const defaultConfig = (): string => {
    if (input.platform === 'darwin') {
      return pathApi.join(home, 'Library', 'Application Support', product.titled);
    }
    if (input.platform === 'win32') {
      const configRoot =
        optionalPath(input.env.APPDATA) ?? pathApi.join(home, 'AppData', 'Roaming');
      return pathApi.join(configRoot, product.titled);
    }
    const configRoot = optionalPath(input.env.XDG_CONFIG_HOME) ?? pathApi.join(home, '.config');
    return pathApi.join(configRoot, product.lower);
  };
  const defaultState = (): string => {
    if (input.platform === 'darwin') {
      return pathApi.join(home, 'Library', 'Application Support', product.titled);
    }
    if (input.platform === 'win32') {
      const stateRoot =
        optionalPath(input.env.LOCALAPPDATA) ?? pathApi.join(home, 'AppData', 'Local');
      return pathApi.join(stateRoot, product.titled);
    }
    const stateRoot =
      optionalPath(input.env.XDG_STATE_HOME) ?? pathApi.join(home, '.local', 'state');
    return pathApi.join(stateRoot, product.lower);
  };
  const configOverride = input.env.STENDAR_LOCAL_RUNTIME_CONFIG_DIR;
  const stateOverride = input.env.STENDAR_LOCAL_RUNTIME_STATE_DIR;
  if (
    (configOverride !== undefined && !pathApi.isAbsolute(configOverride)) ||
    (stateOverride !== undefined && !pathApi.isAbsolute(stateOverride))
  ) {
    return { kind: 'invalid-override' };
  }
  const configDirectory = configOverride ?? defaultConfig();
  const record = input.platform === 'linux' ? input.profileRecord(configDirectory) : undefined;
  if (record?.kind === 'unreadable') {
    return { kind: 'unreadable-profile-record', path: record.path };
  }
  const recorded = record?.kind === 'recorded' ? record : undefined;
  const stateDirectory = stateOverride ?? recorded?.stateDirectory ?? defaultState();
  const trustRecordPath = pathApi.join(configDirectory, 'installation-trust.json');
  const socketPath = runtimeSocketPath({
    platform: input.platform,
    pathApi,
    stateDirectory,
  });
  if (!pathApi.isAbsolute(trustRecordPath) || !pathApi.isAbsolute(socketPath)) {
    return { kind: 'invalid-override' };
  }
  return {
    kind: 'located',
    profile: recorded?.profile ?? 'same-user',
    trustRecordPath,
    publishedTrustRecordPath: trustRecordPath,
    socketPath,
    configDirectory,
    stateDirectory,
    homeDirectory: home,
  };
};

export const encryptedCustodyFileVariable = 'STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE';

const defaultEncryptedCustodyFileName = 'secrets.enc.json';

interface EncryptedCustodyFileInput {
  readonly env: NodeJS.ProcessEnv;
  readonly configDirectory: string;
  readonly realStateDirectory: string;
}

interface EncryptedCustodyFile {
  readonly path: string;
  readonly source: 'setting' | 'default';
}

export const encryptedCustodyFile = (input: EncryptedCustodyFileInput): EncryptedCustodyFile => {
  const configured = input.env[encryptedCustodyFileVariable]?.trim();
  return configured !== undefined && configured !== ''
    ? { path: path.resolve(input.realStateDirectory, configured), source: 'setting' }
    : {
        path: path.join(input.configDirectory, defaultEncryptedCustodyFileName),
        source: 'default',
      };
};

export const encryptedCustodyFilePath = (input: EncryptedCustodyFileInput): string =>
  encryptedCustodyFile(input).path;
