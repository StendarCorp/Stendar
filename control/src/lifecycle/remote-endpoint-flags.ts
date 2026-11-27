export interface CloudflareAccessTarget {
  readonly team: string;
  readonly audience: string;
}

const CLOUDFLARE_TEAM_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const CLOUDFLARE_AUDIENCE_PATTERN = /^[A-Za-z0-9_-]{1,256}$/u;
const TAILSCALE_LOGIN_PATTERN = /^[^\s,]{1,256}$/u;
const ALLOWED_HOST_PATTERN =
  /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/u;

export const parseCloudflareAccessTarget = (value: string): CloudflareAccessTarget | undefined => {
  const [team, audience, ...rest] = value.split('/');
  if (team === undefined || audience === undefined || rest.length > 0) return undefined;
  if (!CLOUDFLARE_TEAM_PATTERN.test(team) || !CLOUDFLARE_AUDIENCE_PATTERN.test(audience)) {
    return undefined;
  }
  return { team, audience };
};

export const parseTailscaleLogin = (value: string): string | undefined =>
  TAILSCALE_LOGIN_PATTERN.test(value) ? value.toLowerCase() : undefined;

export const parseAllowedHost = (value: string): string | undefined =>
  ALLOWED_HOST_PATTERN.test(value) ? value.toLowerCase() : undefined;
