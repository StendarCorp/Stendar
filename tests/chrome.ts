import { addAbortListener } from 'node:events';
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { onTestFinished, vi } from 'vitest';
import { startChildGroup, stopChildGroup } from '../control/src/resources/process-signal.js';

const browserExecutables = [
  'google-chrome',
  'google-chrome-stable',
  'chromium',
  'chromium-browser',
];

export const browserPath = (process.env.PATH ?? '')
  .split(delimiter)
  .flatMap((directory) => browserExecutables.map((name) => join(directory, name)))
  .find((candidate) => existsSync(candidate));

export const noBrowser =
  'no google-chrome, google-chrome-stable, chromium, or chromium-browser executable on PATH';

const needsNoSandbox = process.getuid?.() === 0 || process.env.CI === 'true';

const hasField = <Name extends string>(
  value: unknown,
  name: Name,
): value is Readonly<Record<Name, unknown>> =>
  typeof value === 'object' && value !== null && name in value;

export const field = (value: unknown, name: string): unknown =>
  hasField(value, name) ? value[name] : undefined;

export const textField = (value: unknown, name: string): string => {
  const found = field(value, name);
  if (typeof found !== 'string') {
    throw new Error(`expected a string ${name} in ${JSON.stringify(value)}`);
  }
  return found;
};

const hostResolverRules = (resolvedHosts: readonly string[]): string =>
  [
    ...['localhost', ...resolvedHosts].map((host) => `MAP ${host} 127.0.0.1`),
    'MAP * ~NOTFOUND',
    'EXCLUDE 127.0.0.1',
  ].join(', ');

const chromeArguments = (profile: string, resolvedHosts: readonly string[]): readonly string[] => [
  '--headless=new',
  ...(needsNoSandbox ? ['--no-sandbox'] : []),
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-default-apps',
  '--disable-domain-reliability',
  '--disable-extensions',
  '--disable-sync',
  '--metrics-recording-only',
  '--no-pings',
  '--no-proxy-server',
  `--host-resolver-rules=${hostResolverRules(resolvedHosts)}`,
  '--remote-debugging-port=0',
  `--user-data-dir=${profile}`,
  'about:blank',
];

const browserEnvironmentNames = [
  'PATH',
  'HOME',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'TZ',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_RUNTIME_DIR',
] as const;

const browserEnvironment = (): NodeJS.ProcessEnv =>
  Object.fromEntries(
    browserEnvironmentNames.flatMap((name) => {
      const value = process.env[name];
      return value === undefined ? [] : [[name, value]];
    }),
  );

export type SpawnBrowser = (
  file: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

interface BrowserLaunch {
  readonly output: () => string;
  readonly listening: Promise<string>;
  readonly stop: () => Promise<void>;
}

const launchBrowser = (
  spawnProcess: SpawnBrowser,
  executable: string,
  profile: string,
  resolvedHosts: readonly string[],
): BrowserLaunch => {
  const group = startChildGroup((mark) =>
    spawnProcess(executable, chromeArguments(profile, resolvedHosts), {
      stdio: ['ignore', 'ignore', 'pipe'],
      detached: true,
      env: { ...browserEnvironment(), ...mark },
    }),
  );
  const { child: browser } = group;
  let stderr = '';
  const output = (): string => stderr;
  const listening = new Promise<string>((settle, fail) => {
    browser.once('error', (cause) => {
      fail(new Error(`the browser could not start: ${cause.message}`, { cause }));
    });
    browser.once('exit', () => {
      fail(new Error(`the browser exited before it listened for DevTools:\n${output()}`));
    });
    browser.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
      const match = /DevTools listening on ws:\/\/([^/\s]+)\//u.exec(stderr);
      if (match?.[1] !== undefined) settle(match[1]);
    });
  });
  listening.catch(() => undefined);
  return {
    output,
    listening,
    stop: async () => {
      if (browser.pid === undefined) return;
      await stopChildGroup(group, { signal: 'SIGKILL' });
    },
  };
};

const listeningWithin = (launch: BrowserLaunch, deadlineMs: number): Promise<string> => {
  const deadline = AbortSignal.timeout(deadlineMs);
  let stopWaiting: Disposable | undefined;
  const late = new Promise<never>((_, fail) => {
    stopWaiting = addAbortListener(deadline, () => {
      fail(
        new Error(
          `the browser did not listen for DevTools within ${deadlineMs} ms:\n${launch.output()}`,
        ),
      );
    });
  });
  return Promise.race([launch.listening, late]).finally(() => {
    stopWaiting?.[Symbol.dispose]();
  });
};

const messageOf = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

const browserWarmUpDeadlineMs = 60_000;

export const warmUpBrowser = async ({
  executable = browserPath,
  deadlineMs = browserWarmUpDeadlineMs,
  spawnProcess = spawn,
}: {
  readonly executable?: string | undefined;
  readonly deadlineMs?: number;
  readonly spawnProcess?: SpawnBrowser;
} = {}): Promise<string | undefined> => {
  if (executable === undefined) return undefined;
  const failures: string[] = [];
  let profile: string | undefined;
  let launch: BrowserLaunch | undefined;
  try {
    profile = mkdtempSync(join(tmpdir(), 'stendar-browser-warm-up-'));
    launch = launchBrowser(spawnProcess, executable, profile, []);
    await listeningWithin(launch, deadlineMs);
  } catch (cause) {
    failures.push(messageOf(cause));
  }
  await launch?.stop().catch((cause: unknown) => {
    failures.push(`the warm-up browser could not be stopped: ${messageOf(cause)}`);
  });
  try {
    if (profile !== undefined) rmSync(profile, { recursive: true, force: true, maxRetries: 10 });
  } catch (cause) {
    failures.push(`the warm-up profile could not be removed: ${messageOf(cause)}`);
  }
  return failures.length === 0 ? undefined : failures.join('\n');
};

const pageDebuggerUrl = async (endpoint: string, signal: AbortSignal): Promise<string> => {
  const targets: unknown = await (await fetch(`http://${endpoint}/json/list`, { signal })).json();
  const candidates: readonly unknown[] = Array.isArray(targets) ? targets : [];
  const target = candidates.find((candidate) => field(candidate, 'type') === 'page');
  if (target === undefined) throw new Error('the browser has opened no page target yet');
  return textField(target, 'webSocketDebuggerUrl');
};

const recordViolations = `
globalThis.__stendarViolations = [];
addEventListener('securitypolicyviolation', (event) => {
  globalThis.__stendarViolations.push(event.violatedDirective + ' ' + event.blockedURI);
});`;

interface PageResponse {
  readonly url: string;
  readonly headers: Readonly<Record<string, unknown>>;
}

export interface ChromePage {
  readonly navigate: (url: string) => Promise<void>;
  readonly load: (url: string) => Promise<void>;
  readonly evaluate: (expression: string) => Promise<unknown>;
  readonly click: (selector: string) => Promise<void>;
  readonly text: () => Promise<string>;
  readonly waitForText: (expected: string) => Promise<void>;
  readonly requestedUrls: () => readonly string[];
  readonly sentWebSocketFrames: () => readonly string[];
  readonly responses: () => readonly PageResponse[];
  readonly violations: () => Promise<unknown>;
  readonly exceptions: () => readonly string[];
  readonly addPlatformAuthenticator: (options: { readonly verifiesUser: boolean }) => Promise<void>;
  readonly credentialCount: () => Promise<number>;
  readonly clearStorage: (origin: string) => Promise<void>;
  readonly waitingFor: () => readonly string[];
}

interface BrowserWaits {
  readonly during: <Result>(step: string, work: Promise<Result>) => Promise<Result>;
  readonly outstanding: () => readonly string[];
}

const browserWaits = (): BrowserWaits => {
  const steps = new Map<number, string>();
  let lastStep = 0;
  return {
    during: async (step, work) => {
      lastStep += 1;
      const id = lastStep;
      steps.set(id, step);
      try {
        return await work;
      } finally {
        steps.delete(id);
      }
    },
    outstanding: () => [...steps.values()],
  };
};

const openPageSocket = async (url: string, signal: AbortSignal): Promise<WebSocket> => {
  signal.throwIfAborted();
  const socket = new WebSocket(url);
  const listeners = new AbortController();
  const options = { signal: listeners.signal };
  let stopping: Disposable | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve(), options);
      socket.addEventListener(
        'error',
        (event) => {
          reject(
            new Error('the page DevTools connection did not open', {
              cause: field(event, 'error'),
            }),
          );
        },
        options,
      );
      stopping = addAbortListener(signal, () =>
        reject(new Error('the page DevTools connection was cancelled', { cause: signal.reason })),
      );
    });
    return socket;
  } finally {
    stopping?.[Symbol.dispose]();
    listeners.abort();
    if (socket.readyState !== WebSocket.OPEN) socket.close();
  }
};

const waitForPageSocket = async (
  endpoint: string,
  output: () => string,
  waits: BrowserWaits,
  signal: AbortSignal,
): Promise<WebSocket> => {
  const ready = await vi
    .waitFor(
      async () => {
        if (signal.aborted) return undefined;
        const url = await waits.during('a page target', pageDebuggerUrl(endpoint, signal));
        return waits.during('the page DevTools connection to open', openPageSocket(url, signal));
      },
      { timeout: 20_000, interval: 50 },
    )
    .catch((cause: unknown) => {
      const [step] = waits.outstanding();
      const waiting = step === undefined ? '' : ` while waiting for ${step}`;
      throw new Error(
        `the browser did not open a page DevTools connection${waiting}. The browser printed:\n${output()}`,
        { cause },
      );
    });
  if (ready === undefined)
    throw new Error('the test finished before the page DevTools connection opened');
  return ready;
};

const pageFromSocket = async (
  socket: WebSocket,
  output: () => string,
  waits: BrowserWaits,
): Promise<ChromePage> => {
  let lastId = 0;
  const pending = new Map<
    number,
    { readonly settle: (message: unknown) => void; readonly fail: (error: Error) => void }
  >();
  const events = new Map<string, () => void>();
  const requestedUrls: string[] = [];
  const sentWebSocketFrames: string[] = [];
  const responses: PageResponse[] = [];
  const exceptions: string[] = [];
  socket.addEventListener('message', (event) => {
    const message: unknown = JSON.parse(String(event.data));
    const id = field(message, 'id');
    if (typeof id === 'number') pending.get(id)?.settle(message);
    const method = field(message, 'method');
    const params = field(message, 'params');
    if (method === 'Network.requestWillBeSent') {
      const request = field(params, 'request');
      const fragment = field(request, 'urlFragment');
      requestedUrls.push(
        `${textField(request, 'url')}${typeof fragment === 'string' ? fragment : ''}`,
      );
    }
    if (method === 'Network.webSocketCreated') requestedUrls.push(textField(params, 'url'));
    if (method === 'Network.webSocketFrameSent') {
      sentWebSocketFrames.push(textField(field(params, 'response'), 'payloadData'));
    }
    if (method === 'Network.responseReceived') {
      const response = field(params, 'response');
      const headers = field(response, 'headers');
      responses.push({
        url: textField(response, 'url'),
        headers: typeof headers === 'object' && headers !== null ? { ...headers } : {},
      });
    }
    if (method === 'Runtime.exceptionThrown') exceptions.push(JSON.stringify(params));
    if (typeof method === 'string') events.get(method)?.();
  });
  socket.addEventListener('close', () => {
    for (const reply of pending.values()) {
      reply.fail(new Error(`the browser closed the DevTools connection:\n${output()}`));
    }
  });
  const send = async (method: string, params: object = {}): Promise<unknown> => {
    lastId += 1;
    const id = lastId;
    const reply = new Promise<unknown>((settle, fail) => {
      pending.set(id, { settle, fail });
    });
    socket.send(JSON.stringify({ id, method, params }));
    const message = await waits.during(`the answer to ${method}`, reply);
    const error = field(message, 'error');
    if (error !== undefined) throw new Error(`${method} failed: ${JSON.stringify(error)}`);
    return field(message, 'result');
  };
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', { source: recordViolations });
  const evaluate = async (expression: string): Promise<unknown> => {
    const result = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    const exception = field(result, 'exceptionDetails');
    if (exception !== undefined) {
      throw new Error(`the page threw: ${JSON.stringify(exception)}\n${output()}`);
    }
    return field(field(result, 'result'), 'value');
  };
  const pageText = async (): Promise<string> => {
    const shown = await evaluate('document.body.innerText');
    return typeof shown === 'string' ? shown : '';
  };
  const navigate = async (url: string): Promise<void> => {
    const loaded = new Promise<void>((settle) => {
      events.set('Page.loadEventFired', settle);
    });
    const navigated = await send('Page.navigate', { url });
    const failure = field(navigated, 'errorText');
    if (typeof failure === 'string') throw new Error(`${url} did not load: ${failure}`);
    if (field(navigated, 'loaderId') === undefined) return;
    await waits.during(`the load event of ${url}`, loaded);
  };
  let authenticatorId: unknown;
  return {
    navigate,
    load: async (url) => {
      await navigate('about:blank');
      await navigate(url);
    },
    evaluate,
    click: async (selector) => {
      await vi.waitFor(
        async () => {
          const clicked = await evaluate(
            `(() => { const target = document.querySelector(${JSON.stringify(selector)}); if (target === null) return false; target.click(); return true; })()`,
          );
          if (clicked !== true) throw new Error(`no ${selector} on the page:\n${await pageText()}`);
        },
        { timeout: 15_000, interval: 50 },
      );
    },
    text: pageText,
    waitForText: async (expected) => {
      await vi.waitFor(
        async () => {
          const shown = await pageText();
          if (!shown.includes(expected)) {
            throw new Error(`the page does not show ${JSON.stringify(expected)}:\n${shown}`);
          }
        },
        { timeout: 15_000, interval: 50 },
      );
    },
    requestedUrls: () => [...requestedUrls],
    sentWebSocketFrames: () => [...sentWebSocketFrames],
    responses: () => [...responses],
    violations: () => evaluate('globalThis.__stendarViolations'),
    exceptions: () => [...exceptions],
    addPlatformAuthenticator: async ({ verifiesUser }) => {
      await send('WebAuthn.enable', { enableUI: false });
      const added = await send('WebAuthn.addVirtualAuthenticator', {
        options: {
          protocol: 'ctap2',
          transport: 'internal',
          hasResidentKey: true,
          hasUserVerification: true,
          isUserVerified: verifiesUser,
          automaticPresenceSimulation: true,
        },
      });
      authenticatorId = field(added, 'authenticatorId');
    },
    credentialCount: async () => {
      const listed = field(
        await send('WebAuthn.getCredentials', { authenticatorId }),
        'credentials',
      );
      return Array.isArray(listed) ? listed.length : 0;
    },
    clearStorage: async (origin) => {
      await send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' });
    },
    waitingFor: waits.outstanding,
  };
};

export const chromeStartupPhases = {
  spawnRequested: 'browser spawn requested',
  devtoolsListening: 'DevTools listening',
  devtoolsConnected: 'DevTools connected',
  pageReady: 'page ready',
} as const;

type ChromeStartupPhase = (typeof chromeStartupPhases)[keyof typeof chromeStartupPhases];

export const openChromePage = async (options: {
  readonly profilePrefix: string;
  readonly resolvedHosts?: readonly string[];
  readonly onStartupPhase?: (phase: ChromeStartupPhase) => void;
  readonly spawnProcess?: SpawnBrowser;
}): Promise<ChromePage> => {
  const profile = mkdtempSync(join(tmpdir(), options.profilePrefix));
  const waits = browserWaits();
  const readiness = new AbortController();
  let launch: BrowserLaunch | undefined = undefined;
  let pageSocket: WebSocket | undefined;
  onTestFinished(async ({ task }) => {
    const outstanding = waits.outstanding();
    readiness.abort();
    pageSocket?.close();
    await launch?.stop();
    rmSync(profile, { recursive: true, force: true, maxRetries: 10 });
    if (task.result?.state === 'fail' && outstanding.length > 0) {
      throw new Error(
        `the test failed while it waited for ${outstanding.join(' and ')}. The browser printed:\n${launch?.output() ?? ''}`,
      );
    }
  });
  launch = launchBrowser(
    options.spawnProcess ?? spawn,
    browserPath ?? '',
    profile,
    options.resolvedHosts ?? [],
  );
  options.onStartupPhase?.(chromeStartupPhases.spawnRequested);
  const { output } = launch;
  const endpoint = await waits.during('the browser to listen for DevTools', launch.listening);
  options.onStartupPhase?.(chromeStartupPhases.devtoolsListening);
  try {
    pageSocket = await waitForPageSocket(endpoint, output, waits, readiness.signal);
  } finally {
    readiness.abort();
  }
  options.onStartupPhase?.(chromeStartupPhases.devtoolsConnected);
  const page = await pageFromSocket(pageSocket, output, waits);
  options.onStartupPhase?.(chromeStartupPhases.pageReady);
  return page;
};
