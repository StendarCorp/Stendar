import { Effect } from 'effect';
import { z } from 'zod';
import {
  OperationIdSchema,
  VerifiedPrincipalContextSchema,
} from '../contracts/domain-envelopes.js';
import {
  outcomesByKind,
  DISPATCHER_INVOCATION_REJECTION_CODES,
  defineOperation,
} from '../contracts/operation-contract.js';
import { humanId, type HumanId } from '../identity/index.js';
import type {
  CapabilityControlsNarrowResult,
  CapabilityControlsRead,
} from './capability-controls/assembly.js';
import {
  CapabilityControlsChangeDocumentWireSchema,
  CapabilityControlsDocumentWireSchema,
  type CapabilityControlsChangeDocument,
} from './capability-controls/index.js';
import type { ValuationParityDisableResult } from './valuation-settings/assembly.js';
import { ValuationSettingSchema, type ValuationSetting } from './valuation-settings/index.js';

export const VALUATION_SETTINGS_READ_OPERATION = 'authority.valuation-settings.read' as const;
export const VALUATION_PARITY_DISABLE_OPERATION =
  'authority.valuation-settings.disable-parity' as const;
export const CAPABILITY_CONTROLS_READ_OPERATION = 'authority.capability-controls.read' as const;
export const CAPABILITY_CONTROLS_NARROW_OPERATION = 'authority.capability-controls.narrow' as const;
export const CAPABILITY_CONTROLS_READ_MAXIMUM_BINDINGS = 50;

const outputByteBudget = 65_536;
const token = z.string().min(1).max(256);
const version = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

const accessFor = (operationId: string, audience: 'any' | 'human') => ({
  audience,
  principalClass: audience === 'any' ? ('verified' as const) : ('human-session' as const),
  requiredScopes: [] as string[],
  presence: 'none' as const,
  disclosureProfile: `${operationId}.result`,
  sizeBounds: { inputBytes: 16_384, outputBytes: outputByteBudget },
});

const immediateLifecycle = {
  recovery: { kind: 'not-applicable' as const },
  wait: { kind: 'not-applicable' as const },
  pagination: { kind: 'not-applicable' as const },
  freshness: { kind: 'not-applicable' as const },
  cancellationRequest: { kind: 'not-applicable' as const },
  stableInvocationRejectionCodes: [...DISPATCHER_INVOCATION_REJECTION_CODES],
};

const contractBase = <Input, Output>(
  operationId: string,
  description: string,
  input: z.ZodType<Input>,
  output: z.ZodType<Output>,
) => ({
  operationId: OperationIdSchema.parse(operationId),
  owner: 'control.authority',
  contractVersion: 1,
  description,
  input,
  output,
  sharedEnvelopeRevisions: ['operation-reference.v1'],
  compatibility: { kind: 'exact' as const },
  capabilityFamily: 'authority',
  lifecycle: immediateLifecycle,
});

export const valuationSettingsReadContract = {
  ...contractBase(
    VALUATION_SETTINGS_READ_OPERATION,
    'Read the USDC parity valuation setting for the Coinbase connector, or the built-in enabled setting at version 0',
    z.object({}).strict(),
    z.object({ kind: z.literal('setting'), setting: ValuationSettingSchema }).strict(),
  ),
  execution: { kind: 'immediate' as const },
  resultOutcomes: outcomesByKind({ setting: 'succeeded' as const }),
  stateEffect: { kind: 'read' as const },
  authorityEffect: { kind: 'neither' as const },
  access: accessFor(VALUATION_SETTINGS_READ_OPERATION, 'any'),
};

export const valuationParityDisableContract = {
  ...contractBase(
    VALUATION_PARITY_DISABLE_OPERATION,
    'Turn off USDC parity valuation for the Coinbase connector at its expected version, without waiting for trusted time',
    z.object({ idempotencyKey: token, callerRequestId: token, expectedVersion: version }).strict(),
    z
      .object({
        kind: z.enum(['disabled', 'already_disabled', 'version_conflict']),
        setting: ValuationSettingSchema,
      })
      .strict(),
  ),
  execution: {
    kind: 'durable' as const,
    idempotencyKey: 'required' as const,
    callerRequestId: 'required' as const,
  },
  resultOutcomes: outcomesByKind({
    disabled: 'succeeded' as const,
    already_disabled: 'succeeded' as const,
    version_conflict: 'refused' as const,
  }),
  stateEffect: { kind: 'mutation' as const },
  authorityEffect: { kind: 'reduces' as const },
  access: accessFor(VALUATION_PARITY_DISABLE_OPERATION, 'human'),
};

const bindingIdToken = z.string().min(1).max(128);
const connectionBindingId = z.string().regex(/^con_[0-9a-f]{32}$/u);

const capabilityControlsReadEntry = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('controls'),
      bindingId: bindingIdToken,
      document: CapabilityControlsDocumentWireSchema,
      version,
    })
    .strict(),
  z.object({ kind: z.literal('none'), bindingId: bindingIdToken }).strict(),
]);

export const capabilityControlsReadContract = {
  ...contractBase(
    CAPABILITY_CONTROLS_READ_OPERATION,
    "Read the capability controls of up to 50 bindings in the caller's workspace: each connection binding's stored document and version, or the default document at version 0, and none for any other binding",
    z
      .object({
        bindingIds: z.array(bindingIdToken).min(1).max(CAPABILITY_CONTROLS_READ_MAXIMUM_BINDINGS),
      })
      .strict(),
    z
      .object({ kind: z.literal('controls'), controls: z.array(capabilityControlsReadEntry) })
      .strict(),
  ),
  execution: { kind: 'immediate' as const },
  resultOutcomes: outcomesByKind({ controls: 'succeeded' as const }),
  stateEffect: { kind: 'read' as const },
  authorityEffect: { kind: 'neither' as const },
  access: accessFor(CAPABILITY_CONTROLS_READ_OPERATION, 'any'),
};

export const capabilityControlsNarrowContract = {
  ...contractBase(
    CAPABILITY_CONTROLS_NARROW_OPERATION,
    "Replace a connection binding's capability controls in the caller's workspace with a document that permits no more in any field, at the expected version, without waiting for trusted time",
    z
      .object({
        idempotencyKey: token,
        callerRequestId: token,
        bindingId: connectionBindingId,
        document: CapabilityControlsChangeDocumentWireSchema,
        expectedVersion: version,
      })
      .strict(),
    z
      .object({
        kind: z.enum(['narrowed', 'version_conflict', 'not_narrower']),
        document: CapabilityControlsDocumentWireSchema,
        version,
      })
      .strict(),
  ),
  execution: {
    kind: 'durable' as const,
    idempotencyKey: 'required' as const,
    callerRequestId: 'required' as const,
  },
  resultOutcomes: outcomesByKind({
    narrowed: 'succeeded' as const,
    version_conflict: 'refused' as const,
    not_narrower: 'refused' as const,
  }),
  stateEffect: { kind: 'mutation' as const },
  authorityEffect: { kind: 'reduces' as const },
  access: accessFor(CAPABILITY_CONTROLS_NARROW_OPERATION, 'human'),
};

export const providerAuthorityOperationScopeSources = [
  valuationSettingsReadContract,
  valuationParityDisableContract,
  capabilityControlsReadContract,
  capabilityControlsNarrowContract,
] as const;

type ProgramResult<Result> = Effect.Effect<Result, unknown>;

export interface ProviderAuthorityOperationDependencies {
  readonly readValuationSettings: () => ProgramResult<ValuationSetting>;
  readonly disableValuationParity: (input: {
    readonly humanId: HumanId;
    readonly expectedVersion: number;
  }) => ProgramResult<ValuationParityDisableResult>;
  readonly readCapabilityControls: (input: {
    readonly bindingIds: readonly string[];
    readonly workspaceId: string;
  }) => ProgramResult<readonly CapabilityControlsRead[]>;
  readonly narrowCapabilityControls: (input: {
    readonly bindingId: string;
    readonly workspaceId: string;
    readonly document: CapabilityControlsChangeDocument;
    readonly expectedVersion: number;
    readonly humanId: HumanId;
  }) => ProgramResult<CapabilityControlsNarrowResult>;
}

const humanCallerId = (context: unknown): HumanId => {
  const caller = VerifiedPrincipalContextSchema.parse(context);
  if (caller.kind !== 'human-session') {
    throw new TypeError('disabling valuation parity requires a human session');
  }
  return humanId(caller.humanId);
};

const humanCaller = (
  context: unknown,
): { readonly humanId: HumanId; readonly workspaceId: string } => {
  const caller = VerifiedPrincipalContextSchema.parse(context);
  if (caller.kind !== 'human-session') {
    throw new TypeError('narrowing capability controls requires a human session');
  }
  return { humanId: humanId(caller.humanId), workspaceId: caller.workspaceId };
};

const callerWorkspaceId = (context: unknown): string =>
  VerifiedPrincipalContextSchema.parse(context).workspaceId;

const settingView = (setting: ValuationSetting): ValuationSetting => ({
  asset: setting.asset,
  connectorId: setting.connectorId,
  enabled: setting.enabled,
  version: setting.version,
});

export const createProviderAuthorityOperations = (
  dependencies: ProviderAuthorityOperationDependencies,
) => [
  defineOperation({
    contract: valuationSettingsReadContract,
    handler: async () => ({
      kind: 'setting' as const,
      setting: settingView(await Effect.runPromise(dependencies.readValuationSettings())),
    }),
  }),
  defineOperation({
    contract: valuationParityDisableContract,
    handler: async (input, context) => {
      const result = await Effect.runPromise(
        dependencies.disableValuationParity({
          humanId: humanCallerId(context),
          expectedVersion: input.expectedVersion,
        }),
      );
      return { kind: result.kind, setting: settingView(result.setting) };
    },
  }),
  defineOperation({
    contract: capabilityControlsReadContract,
    handler: async (input, context) => ({
      kind: 'controls' as const,
      controls: [
        ...(await Effect.runPromise(
          dependencies.readCapabilityControls({
            bindingIds: input.bindingIds,
            workspaceId: callerWorkspaceId(context),
          }),
        )),
      ],
    }),
  }),
  defineOperation({
    contract: capabilityControlsNarrowContract,
    handler: async (input, context) => {
      const caller = humanCaller(context);
      const result = await Effect.runPromise(
        dependencies.narrowCapabilityControls({
          bindingId: input.bindingId,
          workspaceId: caller.workspaceId,
          document: input.document,
          expectedVersion: input.expectedVersion,
          humanId: caller.humanId,
        }),
      );
      return { kind: result.kind, document: result.document, version: result.version };
    },
  }),
];
