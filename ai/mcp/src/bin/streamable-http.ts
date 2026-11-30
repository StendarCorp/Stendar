#!/usr/bin/env node

import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { parseArgs } from 'node:util';
import {
  AGENT_REMOTE_DEFAULT_HOST,
  AGENT_REMOTE_DEFAULT_PORT,
  parseAllowedHost,
  parseCloudflareAccessTarget,
  parseTailscaleLogin,
} from '@stendar/control/lifecycle';

import { holdTermination } from '@stendar/control/resources/termination';

import { parseCredentialName } from '../credential.js';
import { remoteTokenChecker } from '../remote-token.js';
import { cloudflareAccessLock, tailscaleLoginLock, type SecondLock } from '../second-lock.js';
import {
  createHttpEndpoint,
  DEFAULT_MAX_TOOL_INPUT_ELEMENTS,
  MCP_HTTP_PATH,
  type HttpRefusal,
} from '../transports/streamable-http.js';
import { describeError, logger } from './logger.js';

const DEFAULT_HOST = AGENT_REMOTE_DEFAULT_HOST;
const DEFAULT_PORT = AGENT_REMOTE_DEFAULT_PORT;
const USAGE =
  'Usage: stendar-mcp-http --credential <name> [--listen <host:port>] [--allowed-host <name>]... [--allow-origin <hostname>]... [--allow-non-loopback] [--max-tool-input-elements <count>] [--cloudflare-access <team>/<aud> | --tailscale-login <login>...]';

const isLoopback = (host: string): boolean =>
  host === 'localhost' || host === '::1' || (isIP(host) === 4 && host.split('.')[0] === '127');

const parseListen = (value: string): { readonly host: string; readonly port: number } => {
  const match = /^(?:\[(?<v6>[^\]]+)\]|(?<host>[^:]+)):(?<port>\d{1,5})$/u.exec(value);
  const host = match?.groups?.v6 ?? match?.groups?.host;
  const port = Number(match?.groups?.port);
  if (host === undefined || !Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error(
      `--listen must be <host:port>, for example ${DEFAULT_HOST}:${String(DEFAULT_PORT)}.`,
    );
  }
  return { host, port };
};

const LOG_INTERVAL_MS = 60_000;

const oncePerMinute = (write: (line: string) => void) => {
  const lastLogged = new Map<string, number>();
  const suppressed = new Map<string, number>();
  return (key: string, line: string): void => {
    const at = Date.now();
    const previous = lastLogged.get(key);
    if (previous !== undefined && at - previous < LOG_INTERVAL_MS) {
      suppressed.set(key, (suppressed.get(key) ?? 0) + 1);
      return;
    }
    const skipped = suppressed.get(key) ?? 0;
    lastLogged.set(key, at);
    suppressed.delete(key);
    write(skipped === 0 ? line : `${line} (and ${String(skipped)} more in the last minute)`);
  };
};

const fail = (message: string): never => {
  logger.error(message);
  process.exit(2);
};

const parseMaxToolInputElements = (value: string | undefined): number | undefined => {
  if (value === undefined) return undefined;
  const limit = Number(value);
  if (!/^\d+$/u.test(value) || !Number.isSafeInteger(limit) || limit < 1) {
    return fail('--max-tool-input-elements must be a positive safe integer written in decimal.');
  }
  return limit;
};

interface ChosenLock {
  readonly lock: SecondLock;
  readonly description: string;
}

const chooseSecondLock = (
  values: {
    readonly 'cloudflare-access'?: string;
    readonly 'tailscale-login'?: string[];
  },
  loopback: boolean,
): ChosenLock | undefined => {
  const cloudflare = values['cloudflare-access'];
  const tailscale = values['tailscale-login'];
  if (cloudflare !== undefined && tailscale !== undefined) {
    return fail(
      'Pick one second lock: --cloudflare-access or --tailscale-login. A request comes through one tunnel, so it carries only one of the identities.',
    );
  }
  if (cloudflare !== undefined) {
    const target = parseCloudflareAccessTarget(cloudflare);
    if (target === undefined) {
      return fail(
        "--cloudflare-access must be <team>/<aud>: your Cloudflare team name, a slash, and the Access application's AUD tag.",
      );
    }
    const logKeysFailure = oncePerMinute((line) => {
      logger.error(line);
    });
    return {
      lock: cloudflareAccessLock({
        target,
        onKeysUnavailable: (error) => {
          logKeysFailure(
            'keys',
            `Could not fetch the Cloudflare Access signing keys, so requests are refused: ${describeError(error)}`,
          );
        },
      }),
      description: `Cloudflare Access for team ${target.team}`,
    };
  }
  if (tailscale !== undefined) {
    if (!loopback) {
      return fail(
        '--tailscale-login needs a loopback --listen address. Tailscale Serve proxies to loopback, and any caller that reaches another address could set the identity header itself.',
      );
    }
    const logins = tailscale.map((value) => {
      const login = parseTailscaleLogin(value);
      return (
        login ??
        fail(`--tailscale-login ${value} is not a Tailscale login, such as alice@example.com.`)
      );
    });
    return {
      lock: tailscaleLoginLock(logins),
      description: `Tailscale login ${logins.join(', ')}`,
    };
  }
  return undefined;
};

function main(): void {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    strict: true,
    allowPositionals: false,
    options: {
      credential: { type: 'string' },
      listen: { type: 'string' },
      'allowed-host': { type: 'string', multiple: true },
      'allow-origin': { type: 'string', multiple: true },
      'allow-non-loopback': { type: 'boolean' },
      'max-tool-input-elements': { type: 'string' },
      'cloudflare-access': { type: 'string' },
      'tailscale-login': { type: 'string', multiple: true },
    },
  });
  const credentialName =
    values.credential === undefined ? undefined : parseCredentialName(values.credential);
  if (credentialName === undefined) {
    fail(
      `--credential <name> is required: 1 to 64 lowercase letters, digits, and hyphens.\n${USAGE}`,
    );
    return;
  }
  const maxToolInputElements = parseMaxToolInputElements(values['max-tool-input-elements']);
  const listen =
    values.listen === undefined
      ? { host: DEFAULT_HOST, port: DEFAULT_PORT }
      : parseListen(values.listen);
  if (!isLoopback(listen.host)) {
    if (values['allow-non-loopback'] !== true) {
      fail(
        `Refusing to listen on ${listen.host}, which is not a loopback address. Put your own tunnel in front of ${DEFAULT_HOST} instead, or add --allow-non-loopback to accept the risk.`,
      );
      return;
    }
    logger.warn(
      `Listening on ${listen.host}, which is not a loopback address. Anyone who can reach it can try the token, and without TLS in front the token crosses the network in plain text.`,
    );
  }

  const secondLock = chooseSecondLock(values, isLoopback(listen.host));
  const allowedHosts = (values['allowed-host'] ?? []).map(
    (value) =>
      parseAllowedHost(value) ??
      fail(`--allowed-host ${value} is not a host name, such as agent.example.com.`),
  );

  if (
    maxToolInputElements !== undefined &&
    maxToolInputElements > DEFAULT_MAX_TOOL_INPUT_ELEMENTS
  ) {
    logger.warn(
      '--max-tool-input-elements is above the default. A higher limit lets one request use more memory and can make the server stop responding.',
    );
  }

  const logRefusal = oncePerMinute((line) => {
    logger.warn(line);
  });
  const logFailure = oncePerMinute((line) => {
    logger.error(line);
  });
  const endpoint = createHttpEndpoint({
    serverConfig: { credentialName, platform: process.platform, env: process.env },
    ...(maxToolInputElements === undefined ? {} : { maxToolInputElements }),
    checkBearer: remoteTokenChecker({
      credentialName,
      platform: process.platform,
      env: process.env,
    }),
    ...(secondLock === undefined ? {} : { secondLock: secondLock.lock }),
    allowedHosts,
    allowedOrigins: values['allow-origin'] ?? [],
    listeningPort: () => {
      const address = server.address();
      return typeof address === 'object' && address !== null ? address.port : undefined;
    },
    onRefused: (refusal: HttpRefusal) => {
      logRefusal(refusal, `Refused an MCP HTTP request: ${refusal}`);
    },
    onError: (error) => {
      logFailure(
        error instanceof Error
          ? `${error.name}:${'code' in error ? String(error.code) : ''}`
          : 'unknown',
        `MCP HTTP request failed: ${describeError(error)}`,
      );
    },
  });
  const server = createServer(endpoint.handle);
  server.requestTimeout = 300_000;
  server.headersTimeout = 30_000;

  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    logger.info('Shutting down MCP HTTP server');
    server.close();
    server.closeAllConnections();
    void endpoint
      .close()
      .catch((error: unknown) => {
        logger.error(`Error while shutting down MCP HTTP server: ${describeError(error)}`);
      })
      .finally(() => {
        hold.release(0);
        process.exit(0);
      });
  };
  const hold = holdTermination(shutdown);

  server.on('error', (error) => {
    logger.error(`MCP HTTP server failed: ${describeError(error)}`);
    process.exit(1);
  });
  server.listen(listen.port, listen.host, () => {
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : listen.port;
    const shownHost = listen.host.includes(':') ? `[${listen.host}]` : listen.host;
    logger.info(
      `Stendar MCP HTTP server listening on http://${shownHost}:${String(port)}${MCP_HTTP_PATH}`,
    );
    if (secondLock !== undefined) logger.info(`Second lock: ${secondLock.description}`);
  });
}

try {
  main();
} catch (error) {
  logger.error(`Fatal error: ${describeError(error)}`);
  process.exit(1);
}
