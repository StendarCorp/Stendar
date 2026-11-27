import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url));

const reportingPackages: readonly RegExp[] = [
  /^@sentry\//u,
  /^raven(?:-js)?$/u,
  /^@bugsnag\//u,
  /^bugsnag(?:-js)?$/u,
  /^rollbar$/u,
  /^@datadog\//u,
  /^dd-trace$/u,
  /^newrelic$/u,
  /^@newrelic\//u,
  /^applicationinsights$/u,
  /^@opentelemetry\/exporter-/u,
  /^@opentelemetry\/sdk-node$/u,
  /^posthog-(?:node|js)$/u,
  /^@segment\//u,
  /^analytics-node$/u,
  /^mixpanel(?:-browser)?$/u,
  /^@amplitude\//u,
  /^amplitude-js$/u,
  /^@honeycombio\//u,
  /^elastic-apm-node$/u,
  /^@elastic\/apm-/u,
  /^logrocket$/u,
  /^@airbrake\//u,
  /^@honeybadger-io\//u,
  /^universal-analytics$/u,
  /^@google-analytics\//u,
  /^@vercel\/analytics$/u,
  /^@astrojs\/telemetry$/u,
  /^update-notifier$/u,
  /^@statsig\//u,
  /^@launchdarkly\//u,
  /^launchdarkly-/u,
  /^@growthbook\//u,
];

interface ListedPackage {
  readonly path?: string;
  readonly deduped?: boolean;
  readonly dependencies?: Readonly<Record<string, ListedPackage>>;
}

const isListedPackage = (value: unknown): value is ListedPackage =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const listedPackageNames = (roots: readonly unknown[]): ReadonlySet<string> => {
  const names = new Set<string>();
  const expanded = new Set<string>();
  const walk = (dependencies: ListedPackage['dependencies']): void => {
    for (const [name, entry] of Object.entries(dependencies ?? {})) {
      names.add(name);
      if (entry.deduped === true) continue;
      const location = entry.path ?? name;
      if (expanded.has(location)) continue;
      expanded.add(location);
      walk(entry.dependencies);
    }
  };
  for (const root of roots) {
    if (isListedPackage(root)) walk(root.dependencies);
  }
  return names;
};

const shippedPackageNames = (): ReadonlySet<string> => {
  const listed: unknown = JSON.parse(
    execFileSync(
      'corepack',
      [
        'pnpm',
        '--filter',
        '@stendar/cli',
        '--filter',
        '@stendar/mcp',
        'list',
        '--prod',
        '--depth',
        'Infinity',
        '--json',
      ],
      { cwd: repositoryRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    ),
  );
  if (!Array.isArray(listed)) throw new Error('pnpm list did not print a JSON array');
  return listedPackageNames(listed);
};

describe('reading the pnpm list tree', () => {
  it('reads the dependencies of a package whose first listing is a deduped copy', () => {
    const names = listedPackageNames([
      {
        dependencies: {
          first: {
            path: '/store/first',
            dependencies: { shared: { path: '/store/shared', deduped: true } },
          },
          second: {
            path: '/store/second',
            dependencies: {
              shared: {
                path: '/store/shared',
                dependencies: { 'posthog-node': { path: '/store/posthog-node' } },
              },
            },
          },
        },
      },
    ]);

    expect(names).toContain('posthog-node');
  });
});

describe('the shipped release sends no data to Stendar Corp', () => {
  it('holds no telemetry, crash-reporting, analytics, feature-flag, or update-check package in the production dependency trees of the CLI and MCP server that the release tarball deploys', () => {
    const names = shippedPackageNames();

    expect(names).toContain('@stendar/control');
    expect(names).toContain('commander');
    expect(
      [...names].filter((name) => reportingPackages.some((pattern) => pattern.test(name))),
    ).toEqual([]);
  });
});
