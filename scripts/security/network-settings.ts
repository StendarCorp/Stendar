import { readFileSync } from 'node:fs';
import { setGlobalProxyFromEnv } from 'node:http';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';

const proxyFor = (env: NodeJS.ProcessEnv, scheme: 'http' | 'https'): string | undefined => {
  const names = [`${scheme}_proxy`, `${scheme.toUpperCase()}_PROXY`, 'all_proxy', 'ALL_PROXY'];
  const name = names.find((candidate) => env[candidate]);
  if (name === undefined) return undefined;
  const value = String(env[name]);
  const proxy = (value.includes('://') ? value : `http://${value}`).replace(
    /^socks5h:/iu,
    'socks5:',
  );
  if (!/^(?:https?|socks5):/iu.test(proxy) || !URL.canParse(proxy)) {
    throw new Error(
      `${name} names a proxy that cannot be used here. Set it to an http://, https:// or socks5:// address`,
    );
  }
  return proxy;
};

export const useNetworkSettings = (env: NodeJS.ProcessEnv = process.env): void => {
  setGlobalProxyFromEnv({
    http_proxy: proxyFor(env, 'http'),
    https_proxy: proxyFor(env, 'https'),
    no_proxy: env.no_proxy || env.NO_PROXY,
  });
  setDefaultCACertificates([
    ...new Set([...getCACertificates('default'), ...getCACertificates('system')]),
    ...(env.CURL_CA_BUNDLE ? [readFileSync(env.CURL_CA_BUNDLE, 'utf8')] : []),
  ]);
};
