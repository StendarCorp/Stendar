import { describe, expect, it } from 'vitest';
import {
  compareRegistrationSnapshot,
  repositoryPathOfModule,
  type CompositionRegistrationSnapshotEntry,
  type RegistrationInventory,
} from '../../src/composition/daemon.js';

type DeclaredRegistration = RegistrationInventory['registrations'][number];

const comparatorModules = (): RegistrationInventory['modules'] => [
  {
    id: 'control-actions',
    role: 'control',
    testOnly: false,
    tooling: false,
    roots: ['control/src/actions'],
  },
  {
    id: 'feature-transfer',
    role: 'feature',
    testOnly: false,
    tooling: false,
    roots: ['features/transfer/src'],
  },
  {
    id: 'feature-exchange',
    role: 'feature',
    testOnly: false,
    tooling: false,
    roots: ['features/exchange/src'],
  },
  {
    id: 'local-runtime-composition',
    role: 'other',
    testOnly: false,
    tooling: false,
    roots: ['apps/local-runtime/src/composition'],
  },
];

const declaredRegistration = (
  namespace: string,
  ownerModuleId = 'feature-transfer',
  registeredByModuleId = 'local-runtime-composition',
): DeclaredRegistration => {
  const root =
    ownerModuleId === 'control-actions'
      ? 'control/src/actions'
      : `features/${ownerModuleId.replace('feature-', '')}/src`;
  return {
    namespace,
    ownerModuleId,
    sourcePath: `${root}/registration.ts`,
    targetInterface: `${root}/index.ts`,
    registeredByModuleId,
  };
};

const capturedRegistration = (
  namespace: string,
  overrides: Partial<CompositionRegistrationSnapshotEntry> = {},
): CompositionRegistrationSnapshotEntry => ({
  ...declaredRegistration(namespace),
  handler: { kind: 'module', repositoryPath: 'features/transfer/src/handler.ts' },
  registeredByModuleId: 'local-runtime-composition',
  capturedModuleIds: [],
  ...overrides,
});

const failureCodes = (
  registrations: readonly DeclaredRegistration[],
  snapshot: readonly CompositionRegistrationSnapshotEntry[],
): readonly string[] =>
  compareRegistrationSnapshot({
    inventory: { modules: comparatorModules(), registrations: [...registrations], packages: [] },
    snapshot,
  }).map((entry) => entry.code);

describe('boot registration comparison', () => {
  it('accepts a registry snapshot that matches the static registration inventory', () => {
    const inventory: RegistrationInventory = {
      modules: [
        {
          id: 'control-actions',
          role: 'control',
          testOnly: false,
          tooling: false,
          roots: ['control/src/actions'],
        },
        {
          id: 'local-runtime-composition',
          role: 'other',
          testOnly: false,
          tooling: false,
          roots: ['apps/local-runtime/src/composition'],
        },
      ],
      registrations: [
        {
          namespace: 'actions.transfer.propose',
          ownerModuleId: 'control-actions',
          sourcePath: 'control/src/actions/registration.ts',
          targetInterface: 'control/src/actions/index.ts',
          registeredByModuleId: 'local-runtime-composition',
        },
      ],
      packages: [],
    };
    const snapshot: readonly CompositionRegistrationSnapshotEntry[] = [
      {
        namespace: 'actions.transfer.propose',
        ownerModuleId: 'control-actions',
        sourcePath: 'control/src/actions/registration.ts',
        targetInterface: 'control/src/actions/index.ts',
        handler: { kind: 'module', repositoryPath: 'control/src/actions/handler.ts' },
        registeredByModuleId: 'local-runtime-composition',
        capturedModuleIds: [],
      },
    ];

    expect(compareRegistrationSnapshot({ inventory, snapshot })).toEqual([]);
  });

  it('reports duplicate registration ownership', () => {
    expect(
      failureCodes(
        [
          declaredRegistration('actions.duplicate'),
          declaredRegistration('actions.duplicate', 'feature-exchange'),
        ],
        [],
      ),
    ).toEqual(['duplicate-registration-ownership']);
  });

  it('reports duplicate identical registration declarations', () => {
    const registration = declaredRegistration('actions.duplicate');

    expect(failureCodes([registration, registration], [])).toEqual([
      'duplicate-registration-ownership',
    ]);
  });

  it('reports duplicate captured registry entries', () => {
    const captured = capturedRegistration('actions.duplicate');

    expect(failureCodes([declaredRegistration('actions.duplicate')], [captured, captured])).toEqual(
      ['duplicate-registration-ownership'],
    );
  });

  it('reports conflicting captured entries for one namespace as duplicate ownership', () => {
    expect(
      failureCodes(
        [declaredRegistration('actions.duplicate')],
        [
          capturedRegistration('actions.duplicate'),
          capturedRegistration('actions.duplicate', {
            sourcePath: 'features/exchange/src/registration.ts',
          }),
        ],
      ),
    ).toContain('duplicate-registration-ownership');
  });

  it('reports an undeclared registry snapshot entry', () => {
    expect(failureCodes([], [capturedRegistration('actions.undeclared')])).toEqual([
      'undeclared-registration',
    ]);
  });

  it('reports a missing declared registry snapshot entry', () => {
    expect(failureCodes([declaredRegistration('actions.expected')], [])).toEqual([
      'missing-declared-registration',
    ]);
  });

  it('reports feature-to-feature implementation capture', () => {
    expect(
      failureCodes(
        [declaredRegistration('actions.feature-capture')],
        [
          capturedRegistration('actions.feature-capture', {
            capturedModuleIds: ['feature-exchange'],
          }),
        ],
      ),
    ).toEqual(['feature-to-feature-implementation-capture']);
  });

  it('reports a feature handler resolved from another feature root', () => {
    expect(
      failureCodes(
        [declaredRegistration('actions.feature-handler')],
        [
          capturedRegistration('actions.feature-handler', {
            handler: { kind: 'module', repositoryPath: 'features/exchange/src/handler.ts' },
          }),
        ],
      ),
    ).toEqual(['feature-to-feature-implementation-capture']);
  });

  it('reports a handler path outside every declared module root', () => {
    expect(
      failureCodes(
        [declaredRegistration('actions.unowned-handler')],
        [
          capturedRegistration('actions.unowned-handler', {
            handler: { kind: 'module', repositoryPath: 'outside/handler.ts' },
          }),
        ],
      ),
    ).toEqual(['registration-handler-owner-mismatch']);
  });

  it('reports a control-to-feature registration dependency', () => {
    const registration = declaredRegistration('actions.control-capture', 'control-actions');

    expect(
      failureCodes(
        [registration],
        [
          capturedRegistration('actions.control-capture', {
            ...registration,
            handler: { kind: 'module', repositoryPath: 'control/src/actions/handler.ts' },
            capturedModuleIds: ['feature-transfer'],
          }),
        ],
      ),
    ).toEqual(['control-to-feature-registration-dependency']);
  });

  it('reports registration through an unapproved owner', () => {
    expect(
      failureCodes(
        [declaredRegistration('actions.unapproved-owner')],
        [
          capturedRegistration('actions.unapproved-owner', {
            registeredByModuleId: 'feature-exchange',
          }),
        ],
      ),
    ).toEqual(['registration-through-unapproved-owner']);
  });

  it('does not allow captured registration owners to swap between declarations', () => {
    expect(
      failureCodes(
        [
          {
            ...declaredRegistration('actions.first'),
            registeredByModuleId: 'local-runtime-composition',
          },
          { ...declaredRegistration('actions.second'), registeredByModuleId: 'feature-exchange' },
        ],
        [
          capturedRegistration('actions.first', { registeredByModuleId: 'feature-exchange' }),
          capturedRegistration('actions.second', {
            registeredByModuleId: 'local-runtime-composition',
          }),
        ],
      ),
    ).toEqual(['registration-through-unapproved-owner', 'registration-through-unapproved-owner']);
  });

  it('reports captured module IDs that are absent from the static inventory', () => {
    expect(
      failureCodes(
        [declaredRegistration('actions.unknown-capture')],
        [
          capturedRegistration('actions.unknown-capture', {
            capturedModuleIds: ['missing-module'],
          }),
        ],
      ),
    ).toEqual(['unknown-captured-registration-module']);
  });
});

describe('registration origin repository paths', () => {
  const packages = [
    { name: '@stendar/control', directory: 'control' },
    { name: 'local-runtime', directory: 'apps/local-runtime' },
  ];
  const checkoutRuntime = { name: 'local-runtime', root: '/checkout/apps/local-runtime/' };
  const installedRuntime = {
    name: 'local-runtime',
    root: '/install/node_modules/.pnpm/local-runtime@file/node_modules/local-runtime/',
  };

  it('maps a source module inside the checkout to its repository path', () => {
    expect(
      repositoryPathOfModule({
        modulePath: '/checkout/control/src/identity/operations.ts',
        packages,
        runtimePackage: checkoutRuntime,
      }),
    ).toBe('control/src/identity/operations.ts');
  });

  it('maps a built module inside the checkout to its TypeScript source', () => {
    expect(
      repositoryPathOfModule({
        modulePath: '/checkout/control/dist/identity/operations.js',
        packages,
        runtimePackage: checkoutRuntime,
      }),
    ).toBe('control/src/identity/operations.ts');
  });

  it('maps a built module of an installed scoped package to its TypeScript source', () => {
    expect(
      repositoryPathOfModule({
        modulePath:
          '/install/node_modules/.pnpm/@stendar+control@file/node_modules/@stendar/control/dist/identity/operations.js',
        packages,
        runtimePackage: installedRuntime,
      }),
    ).toBe('control/src/identity/operations.ts');
  });

  it('maps a built module of the installed runtime package to its TypeScript source', () => {
    expect(
      repositoryPathOfModule({
        modulePath:
          '/install/node_modules/.pnpm/local-runtime@file/node_modules/local-runtime/dist/composition/daemon.js',
        packages,
        runtimePackage: installedRuntime,
      }),
    ).toBe('apps/local-runtime/src/composition/daemon.ts');
  });

  it('gives no repository path to a module outside the checkout and every declared package', () => {
    expect(
      repositoryPathOfModule({
        modulePath: '/elsewhere/node_modules/undeclared/dist/handler.js',
        packages,
        runtimePackage: installedRuntime,
      }),
    ).toBeUndefined();
  });
});
