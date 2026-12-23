import { readFileSync } from 'node:fs';
import { setGlobalProxyFromEnv } from 'node:http';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';

export const networkSettingNames = [
  'http_proxy',
  'HTTP_PROXY',
  'https_proxy',
  'HTTPS_PROXY',
  'all_proxy',
  'ALL_PROXY',
  'no_proxy',
  'NO_PROXY',
  'CURL_CA_BUNDLE',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
] as const;

type NetworkSettingName = (typeof networkSettingNames)[number];

export type NetworkSettings = Readonly<Partial<Record<NetworkSettingName, string>>>;

export const networkSettingsOf = (env: NodeJS.ProcessEnv): NetworkSettings =>
  Object.fromEntries(
    networkSettingNames.flatMap((name) => (env[name] === undefined ? [] : [[name, env[name]]])),
  );

const proxyFrom = (
  settings: NetworkSettings,
  names: readonly NetworkSettingName[],
): string | undefined => {
  const name = names.find((candidate) => settings[candidate]);
  if (name === undefined) return undefined;
  const value = String(settings[name]);
  const proxy = (value.includes('://') ? value : `http://${value}`).replace(
    /^socks5h:/iu,
    'socks5:',
  );
  try {
    setGlobalProxyFromEnv({ http_proxy: proxy, https_proxy: proxy })();
  } catch {
    throw new Error(
      `${name} names a proxy that cannot be used here. Set it to an http://, https:// or socks5:// address with only a host, a port and an optional login`,
    );
  }
  return proxy;
};

export const useNetworkSettings = (
  settings: NetworkSettings = networkSettingsOf(process.env),
): void => {
  setGlobalProxyFromEnv({
    http_proxy: proxyFrom(settings, ['http_proxy', 'HTTP_PROXY', 'all_proxy', 'ALL_PROXY']),
    https_proxy: proxyFrom(settings, ['https_proxy', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY']),
    no_proxy: settings.no_proxy || settings.NO_PROXY,
  });
  setDefaultCACertificates([
    ...new Set([...getCACertificates('default'), ...getCACertificates('system')]),
    ...(settings.CURL_CA_BUNDLE ? [readFileSync(settings.CURL_CA_BUNDLE, 'utf8')] : []),
  ]);
};
