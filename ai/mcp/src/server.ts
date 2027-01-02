import { randomUUID } from 'node:crypto';
import { release } from 'node:os';

import { inputRequired, McpServer, type ServerContext } from '@modelcontextprotocol/server';
import {
  CapabilitiesSchema,
  ClientProtocolError,
  ClientProtocolTransportNotSent,
  ClientProtocolTransportUncertain,
  RecoveryRequestSchema,
  ScopedOperationSchema,
  WaitRequestSchema,
  type Capabilities,
  type RecoveryResult,
} from '@stendar/client-protocol';
import {
  daemonRunStates,
  isWsl,
  ownRuntimeLockMarker,
  readDaemonRunRecord,
  readHostBootIdentity,
  readProcessStartTime,
  reportDaemonRun,
  runtimeLockMarkerPath,
  type DaemonRunHost,
  type DaemonRunState,
  systemRuntimeLocked,
  resolveRunningInstallationLayout,
} from '@stendar/client-protocol/installation';
import { enrollmentRequestCreateContract } from '@stendar/connections';
import { actionCancelContract, actionProposeContract } from '@stendar/control/actions/operations';
import {
  emergencyListContract,
  emergencyStopContract,
  proposalCardAnswerContract,
} from '@stendar/control/authority/financial-operations';
import { controlChangeCreateContract } from '@stendar/control/authority/operations';
import { ownerAssociationOfferAcceptContract } from '@stendar/control/identity/owner/operations';
import type {
  KeyRecoveryLifecycle,
  OperationContract as ControlOperationContract,
  OperationLifecycle,
} from '@stendar/control/contracts';
import { posixCommand } from '@stendar/control/contracts/shell-words';
import {
  BlockerSchema,
  DURABLE_RECORD_REFERENCE_ENVELOPE_REVISION,
  DurableRecordReferenceSchema,
  FIELD_ISSUE_ENVELOPE_REVISION,
  RECORD_VERSION_ENVELOPE_REVISION,
  InvocationRejectedSchema,
  OperationIdSchema,
  RecordVersionSchema,
  SafePrincipalSummarySchema,
  type DisclosureFailure,
  type InvocationRejected,
  type OperationReference,
} from '@stendar/control/contracts/domain-envelopes';
import { DOCTOR_SECRET_STEP_TEXT } from '@stendar/control/doctor';
import { agentConfigDirectory } from '@stendar/control/lifecycle';
import { lifecycleStatusContract } from '@stendar/control/lifecycle/operations';
import { ResourceUnavailable } from '@stendar/control/resources';
import { exchangePlanContract } from '@stendar/feature-exchange/assembly';
import {
  mismatchOf,
  openOperationClient,
  OperationDescriptions,
  type AnyContract,
  type Asked,
  type ChangeContract,
  type ClientOperation,
  type InstallationOperationClientOptions,
  type OperationClient,
  type OutcomeUnknown,
  type OutputOf,
  type ReadContract,
  type ReadResult,
  type StoppedBeforeSend,
  type UnacceptedAnswer,
} from '@stendar/operation-client';
import { queryByName } from '@stendar/operation-client/by-name';
import { operations } from '@stendar/operation-client/operations';
import { z } from 'zod';

import { ownAccountHome } from './account-home.js';
import { APP_CARD_HTML } from './approval-card-app.js';
import { APP_CARD_URI, registerApprovalCard } from './approval-card-resource.js';
import {
  APP_CARD_ANSWER_TOOL,
  type AppCardAnswer,
  AppCardAnswerSchema,
  appCardMeta,
  appCardState,
  CARD_INPUT_KEY,
  cardChoice,
  type CardChoice,
  cardHost,
  type CardOutcome,
  CardOutcomeSchema,
  cardRequest,
  type CardShown,
  type CardState,
  createCardVerifier,
  canBeDecided,
  currentProposal,
  decideCommand,
  isHeld,
  readCard,
  relayCardAnswer,
  returnedCard,
  showsApps,
} from './approval-card.js';
import {
  CredentialFileReasonSchema,
  readAgentCredential,
  type CredentialName,
} from './credential.js';
import { retryableProtocolCode } from './lost-answer.js';
import {
  EMERGENCY_STOP_EFFECT,
  EMERGENCY_STOP_TOOL,
  GLOBAL_STOP_FROM_A_TERMINAL,
  SENT_WORK_MAY_FINISH,
  serverIdentity,
  serverOptions,
} from './server-options.js';
import { defineTool, type ToolDefinition } from './tool-definition.js';
import type { MaxToolInputElements } from './tool-input-limit.js';
import type { ToolListing } from './tool-listing.js';
import { registerTools } from './tool-registration.js';

export type InstallationConnector = (input: InstallationOperationClientOptions) => OperationClient;

interface MCPServerHost extends DaemonRunHost {
  readonly kernelRelease: () => string;
}

export interface MCPServerConfig {
  readonly credentialName: CredentialName | undefined;
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly connect?: InstallationConnector;
  readonly systemInstallation?: () => boolean;
  readonly runtimeLocked?: () => boolean;
  readonly accountHome?: () => string;
  readonly host?: MCPServerHost;
  readonly now?: () => Date;
  readonly name?: string;
  readonly version?: string;
  readonly maxToolInputElements?: MaxToolInputElements;
}

const SERVER_INSTRUCTIONS = [
  `To stop trading or everything, call ${EMERGENCY_STOP_TOOL} for your own work (self). Say stopped only for the scope it answers stopped. To stop more, ${GLOBAL_STOP_FROM_A_TERMINAL}.`,
  'Plan before proposing.',
  'Plans are inert.',
  'A proposal may execute at once.',
  'Only local-runtime approves, executes, and writes audit.',
  'A proposal that waits for a human may ask the human on an approval card in this app. Only the human answers the card, never the agent.',
  'stendar_query handles state, recovery, and waits.',
  'Follow the continuation timing.',
].join('\n');

const CAPABILITIES_TOOL = 'stendar_capabilities';
const CAPABILITIES_FACILITY = 'capabilities';
const QUERY_TOOL = 'stendar_query';
const QUERY_FACILITY = 'query';
const EXCHANGE_PLAN_TOOL = 'stendar_exchange_plan';
const PLAN_PROPOSE_TOOL = 'stendar_plan_propose';
const CONTROL_REQUEST_TOOL = 'stendar_control_request_create';
const CONNECTION_REQUEST_TOOL = 'stendar_connection_request_create';
const ACTION_CANCEL_TOOL = 'stendar_action_cancel';
const OWNER_OFFER_ACCEPT_TOOL = 'stendar_owner_association_accept';
const TRUST_FAILURE_CODES: readonly unknown[] = [
  'INSTALLATION_TRUST_UNAVAILABLE',
  'INSTALLATION_IDENTITY_MISMATCH',
];

const ToolNameSchema = z.enum([
  CAPABILITIES_TOOL,
  QUERY_TOOL,
  EXCHANGE_PLAN_TOOL,
  PLAN_PROPOSE_TOOL,
  CONTROL_REQUEST_TOOL,
  CONNECTION_REQUEST_TOOL,
  ACTION_CANCEL_TOOL,
  EMERGENCY_STOP_TOOL,
  OWNER_OFFER_ACCEPT_TOOL,
]);

type ToolName = z.infer<typeof ToolNameSchema>;

const SecretGuidanceSchema = z.literal(DOCTOR_SECRET_STEP_TEXT).optional();

const NextStepSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('human-command'),
      command: z.string().min(1).max(256),
      secretGuidance: SecretGuidanceSchema,
    })
    .strict(),
  z.object({ kind: z.literal('refresh-contract'), tool: ToolNameSchema }).strict(),
  z
    .object({
      kind: z.literal('human-step'),
      command: z.string().min(1).max(256),
      guidance: z.string().min(1).max(1024),
    })
    .strict(),
  z
    .object({
      kind: z.literal('human-steps'),
      commands: z.array(z.string().min(1).max(512)).length(2),
      guidance: z.string().min(1).max(1024),
      secretGuidance: SecretGuidanceSchema,
    })
    .strict(),
]);

const ToolEntrySchema = ScopedOperationSchema.omit({ operationId: true })
  .extend({
    tool: ToolNameSchema,
    operation: z.union([z.enum([CAPABILITIES_FACILITY, QUERY_FACILITY]), OperationIdSchema]),
  })
  .strict();

const CapabilitiesResultSchema = z
  .object({
    protocol: z
      .object({
        major: CapabilitiesSchema.shape.selectedMajor,
        catalogRevision: CapabilitiesSchema.shape.catalogRevision,
        maximumWaitMs: CapabilitiesSchema.shape.limits.shape.maximumWaitMs,
      })
      .strict(),
    principal: SafePrincipalSummarySchema,
    tools: z.array(ToolEntrySchema),
    families: lifecycleStatusContract.output.shape.families,
  })
  .strict();

const BlockerErrorSchema = z.union([
  z
    .object({
      code: z.literal('credential_file_invalid'),
      reason: CredentialFileReasonSchema,
      retryable: z.literal(false),
    })
    .strict(),
  z
    .object({
      code: z.literal('runtime_unreachable'),
      runState: z.enum(daemonRunStates).optional(),
      retryable: z.literal(false),
    })
    .strict(),
  z
    .object({
      code: z.enum(['credential_not_configured', 'runtime_trust_invalid', 'runtime_locked']),
      retryable: z.literal(false),
    })
    .strict(),
]);

const mismatchFields = { message: z.string().optional() };

const RejectionErrorSchema = z
  .object({
    code: InvocationRejectedSchema.shape.code,
    retryable: z.boolean(),
    fieldIssues: InvocationRejectedSchema.shape.fieldIssues,
    ...mismatchFields,
  })
  .strict();

const BlockedSchema = z
  .object({ outcome: z.literal('blocked'), error: BlockerErrorSchema, next: NextStepSchema })
  .strict();

const RejectedSchema = z
  .object({
    outcome: z.literal('rejected'),
    error: RejectionErrorSchema,
    next: NextStepSchema.nullable(),
  })
  .strict();

const UnavailableSchema = z
  .object({
    outcome: z.literal('unavailable'),
    error: z
      .object({
        code: BlockerSchema.shape.code,
        retryable: BlockerSchema.shape.retryable,
        message: BlockerSchema.shape.message,
        restoringUnit: ScopedOperationSchema.shape.restoringUnit,
      })
      .strict(),
    next: z.null(),
  })
  .strict();

const capabilitiesIdentity = {
  tool: z.literal(CAPABILITIES_TOOL),
  operation: z.literal(CAPABILITIES_FACILITY),
};

const CapabilitiesSucceededSchema = z
  .object({
    outcome: z.literal('succeeded'),
    result: CapabilitiesResultSchema,
    next: NextStepSchema.nullable(),
  })
  .strict();

const CapabilitiesEnvelopeSchema = z.discriminatedUnion('outcome', [
  CapabilitiesSucceededSchema.extend(capabilitiesIdentity),
  BlockedSchema.extend(capabilitiesIdentity),
  RejectedSchema.extend(capabilitiesIdentity),
]);

const recordFields = {
  recordType: DurableRecordReferenceSchema.shape.recordType,
  recordId: DurableRecordReferenceSchema.shape.recordId,
};

const QueryWaitSchema = z
  .object({
    ...recordFields,
    lastObservedVersion: RecordVersionSchema.shape.value,
    durationMs: WaitRequestSchema.shape.durationMs.min(1),
  })
  .strict();

const QueryRecoverSchema = z
  .object({ idempotencyKey: RecoveryRequestSchema.shape.idempotencyKey })
  .strict();

const QueryArgumentsSchema = z.record(z.string(), z.unknown());

const QueryInputSchema = z
  .object({
    kind: OperationIdSchema,
    arguments: QueryArgumentsSchema.default({}),
    wait: QueryWaitSchema.optional(),
    recover: QueryRecoverSchema.optional(),
  })
  .strict()
  .refine((input) => input.wait === undefined || input.recover === undefined, {
    path: ['recover'],
    message: 'recover reads one record by key and cannot also wait',
  })
  .refine((input) => input.recover === undefined || Object.keys(input.arguments).length === 0, {
    path: ['arguments'],
    message: 'recover names its record by key and takes no arguments',
  });

type NewKeyRepeat =
  | { readonly kind: 'new-call' }
  | { readonly kind: 'can-record-second'; readonly record: 'request' | 'stop' };

interface KeyAdvice {
  readonly lost?: readonly string[];
  readonly sameKey: readonly string[];
  readonly newKey: NewKeyRepeat;
}

const newKeySentence = (repeat: NewKeyRepeat): string => {
  const opening = 'A repeat under a new idempotencyKey starts a new call';
  switch (repeat.kind) {
    case 'new-call':
      return `${opening}.`;
    case 'can-record-second':
      return `${opening}, which can record a second ${repeat.record}.`;
  }
};

const SAME_KEY_RECORD = [
  "A repeat with the same arguments and the same idempotencyKey returns the first call's record when that call took effect, and makes no second change.",
];

const STARTS_NEW_CALL: KeyAdvice = { sameKey: SAME_KEY_RECORD, newKey: { kind: 'new-call' } };

const CAN_RECORD_SECOND_REQUEST: KeyAdvice = {
  sameKey: SAME_KEY_RECORD,
  newKey: { kind: 'can-record-second', record: 'request' },
};

const keyAdvice = (advice: KeyAdvice): readonly string[] => [
  ...advice.sameKey,
  newKeySentence(advice.newKey),
];

const LOST_CHECK_SENTENCES = [
  'The call was sent and its answer was lost, so it may have taken effect.',
  'Check it with stendar_query and these arguments before anything else.',
];

const lostCheckGuidance = (advice: KeyAdvice): string =>
  [...(advice.lost ?? LOST_CHECK_SENTENCES), ...keyAdvice(advice)].join(' ');

const LOST_STOP_SENTENCES = [
  'The call was sent, and Stendar does not know whether it recorded this stop, so it may be in force.',
  'Check with stendar_query and these arguments.',
  'If that fails too, a human runs `stendar daemon stop`, then `stendar daemon start`, and you check again.',
  'If the stop is not listed, send the stop again.',
  'Approved work can start before that.',
];

const NOTHING_RECORDED_GUIDANCE = [
  'Stendar could not record this stop, so this call stopped nothing.',
  'A stop that was already in force still holds, and an earlier call with the same idempotencyKey can have recorded one.',
  'Check with stendar_query and these arguments.',
  'Try again with the same arguments and the same idempotencyKey.',
  'If it keeps failing, a human runs `stendar daemon stop` to keep everything from starting, and cancels open orders at the exchange.',
].join(' ');

const LostCheckArgumentsSchema = z.union([
  z.object({ kind: OperationIdSchema, recover: QueryRecoverSchema }).strict(),
  z.object({ kind: OperationIdSchema, arguments: QueryArgumentsSchema }).strict(),
]);

type LostCheckArguments = z.infer<typeof LostCheckArgumentsSchema>;

interface KeyedCall extends KeyAdvice {
  readonly contract: DurableContract;
  readonly check: LostCheckArguments | null;
}

const keyedCall = <Contract extends DurableContract>(
  contract: Contract,
  advice: KeyAdvice,
  ...afterLoss: Contract['lifecycle'] extends KeyRecoveryLifecycle
    ? []
    : [check: LostCheckArguments]
): KeyedCall => {
  const [check] = afterLoss;
  return { ...advice, contract, check: check ?? null };
};

const LIST_STOPS = {
  kind: emergencyListContract.operationId,
  arguments: {},
} satisfies LostCheckArguments;

const KEYED_CALLS = {
  [PLAN_PROPOSE_TOOL]: keyedCall(actionProposeContract, STARTS_NEW_CALL),
  [CONTROL_REQUEST_TOOL]: keyedCall(controlChangeCreateContract, CAN_RECORD_SECOND_REQUEST),
  [CONNECTION_REQUEST_TOOL]: keyedCall(enrollmentRequestCreateContract, CAN_RECORD_SECOND_REQUEST),
  [ACTION_CANCEL_TOOL]: keyedCall(actionCancelContract, STARTS_NEW_CALL),
  [EMERGENCY_STOP_TOOL]: keyedCall(
    emergencyStopContract,
    {
      lost: LOST_STOP_SENTENCES,
      sameKey: [
        'Once a stop is recorded, a repeat with the same arguments and the same idempotencyKey changes nothing and returns the stop in force now.',
        'If a human lifted it and no newer stop is in force at that scope, a repeat with the same idempotencyKey returns needs_new_stop, and only a new key stops the scope again.',
      ],
      newKey: { kind: 'can-record-second', record: 'stop' },
    },
    LIST_STOPS,
  ),
};

const keyedCallOf = (operationId: OperationReference['operationId']): KeyedCall | undefined =>
  Object.values(KEYED_CALLS).find((call) => call.contract.operationId === operationId);

const checkSchema = (guidance: z.ZodType<string>) =>
  z
    .object({
      kind: z.literal('check'),
      tool: z.literal(QUERY_TOOL),
      arguments: LostCheckArgumentsSchema,
      guidance,
    })
    .strict();

type CheckStep = z.infer<ReturnType<typeof checkSchema>>;

const sentRequestField = { requestId: RecoveryRequestSchema.shape.requestId };

const keyedLostSchema = (call: KeyedCall) => {
  const check = checkSchema(z.literal(lostCheckGuidance(call)));
  return z
    .object({
      outcome: z.literal('lost'),
      error: z
        .object({
          code: z.literal('response_lost'),
          retryable: call.check === null ? z.boolean() : z.literal(true),
          ...sentRequestField,
          idempotencyKey: RecoveryRequestSchema.shape.idempotencyKey,
          ...mismatchFields,
        })
        .strict(),
      next: call.check === null ? check.nullable() : check,
    })
    .strict();
};

const UnkeyedLostSchema = z
  .object({
    outcome: z.literal('lost'),
    error: z
      .object({
        code: z.literal('response_lost'),
        retryable: z.literal(false),
        ...sentRequestField,
        ...mismatchFields,
      })
      .strict(),
    next: z.null(),
  })
  .strict();

const RepeatableLostSchema = z
  .object({
    outcome: z.literal('lost'),
    error: z
      .object({
        code: z.literal('response_lost'),
        retryable: z.literal(true),
        ...sentRequestField,
        ...mismatchFields,
      })
      .strict(),
    next: z.null(),
  })
  .strict();

const WaitOutcomeSchema = z
  .object({
    kind: z.enum(['record-changed', 'record-unchanged']),
    ...recordFields,
    version: RecordVersionSchema.shape.value,
  })
  .strict();

const maximumWaitMs = CapabilitiesSchema.shape.limits.shape.maximumWaitMs;

const QueryContinuationSchema = z
  .object({
    notBefore: z.iso.datetime(),
    suggestedWaitMs: maximumWaitMs,
    maximumWaitMs,
    wait: QueryWaitSchema,
  })
  .strict();

const QueryOutputSchema = z.record(z.string(), z.unknown());

const QuerySucceededSchema = z
  .object({
    outcome: z.literal('succeeded'),
    result: QueryOutputSchema,
    wait: WaitOutcomeSchema.nullable(),
    continuation: QueryContinuationSchema.nullable(),
    next: NextStepSchema.nullable(),
  })
  .strict();

const queryIdentity = { tool: z.literal(QUERY_TOOL), operation: OperationIdSchema };

const QueryEnvelopeSchema = z.discriminatedUnion('outcome', [
  QuerySucceededSchema.extend(queryIdentity),
  BlockedSchema.extend(queryIdentity),
  RejectedSchema.extend(queryIdentity),
]);

const QUERY_DESCRIPTION = [
  'Read any Stendar state this agent can see.',
  'Pass a read operation ID as kind and its arguments.',
  "To read the next page, call stendar_query again with the same kind and arguments and pass the result's nextCursor as arguments.cursor.",
  'Common kinds: action.read, action.list, connections.list, exchange.quote.read, authority.control-change.read, connections.enrollment-request.read, authority.standing-authorization.list, authority.policy.read, authority.emergency.list, books.orders.list, books.fills.list, audit.read, audit.verify, and doctor.read.',
  "For a pair's current price, query exchange.quote.read with bindingId set to a connections.list entry's connectionId, that entry's accountId, and the pair's baseAsset and quoteAsset: it returns the venue's bid and ask.",
  'With wait, it first waits up to the runtime maximum for one durable record to change after lastObservedVersion, then reads.',
  "With recover, it runs the check that a lost call's next names: pass that call's operation ID as kind and its idempotencyKey, and the result is record-recovered with the record to follow, or not-found-yet.",
  'Creates no state.',
  'To keep following a record, call stendar_query again with continuation.wait no earlier than continuation.notBefore.',
].join(' ');

const operationIdentity = <Tool extends ToolName>(
  tool: Tool,
  operation: OperationReference['operationId'],
) => ({ tool: z.literal(tool), operation: z.literal(operation) });

type Outcome = 'succeeded' | 'refused';

interface OperationContract<Output> {
  readonly operationId: OperationReference['operationId'];
  readonly output: z.ZodType<Output>;
  readonly resultOutcomes: ControlOperationContract['resultOutcomes'];
}

type KindedOutput = { readonly kind: string };

const optionKinds = (option: unknown): readonly unknown[] => {
  if (!(option instanceof z.ZodObject)) return [];
  const kind: unknown = option.shape.kind;
  if (kind instanceof z.ZodLiteral) return [...kind.values];
  if (kind instanceof z.ZodEnum) return kind.options;
  return [];
};

const outcomeResult = <Output extends KindedOutput>(
  contract: OperationContract<Output>,
  outcome: Outcome,
) => {
  const { operationId, output, resultOutcomes } = contract;
  if (!(output instanceof z.ZodUnion) || resultOutcomes.kind !== 'by-result-kind') {
    throw new TypeError(`${operationId} output must be a union of result kinds`);
  }
  const table = new Map<unknown, Outcome>(Object.entries<Outcome>(resultOutcomes.outcomes));
  const kept = output.options.filter((option) => {
    const classes = new Set(optionKinds(option).map((kind) => table.get(kind)));
    const [only] = classes;
    if (classes.size !== 1 || only === undefined) {
      throw new TypeError(`${operationId} output option must have kinds of one outcome`);
    }
    return only === outcome;
  });
  return z.union(kept);
};

const operationVariants = <Identity extends z.ZodRawShape, Output extends KindedOutput>(
  identity: Identity,
  contract: OperationContract<Output>,
) =>
  [
    z
      .object({
        outcome: z.literal('succeeded'),
        result: outcomeResult(contract, 'succeeded'),
        next: NextStepSchema.nullable(),
      })
      .strict()
      .extend(identity),
    z
      .object({
        outcome: z.literal('refused'),
        result: outcomeResult(contract, 'refused'),
        next: z.null(),
      })
      .strict()
      .extend(identity),
    UnavailableSchema.extend(identity),
    BlockedSchema.extend(identity),
    RejectedSchema.extend(identity),
  ] as const;

const exchangePlanIdentity = operationIdentity(
  EXCHANGE_PLAN_TOOL,
  exchangePlanContract.operationId,
);

const ExchangePlanEnvelopeSchema = z.discriminatedUnion('outcome', [
  ...operationVariants(exchangePlanIdentity, exchangePlanContract),
  UnkeyedLostSchema.extend(exchangePlanIdentity),
]);

const ownerOfferAcceptIdentity = operationIdentity(
  OWNER_OFFER_ACCEPT_TOOL,
  ownerAssociationOfferAcceptContract.operationId,
);

const OwnerOfferAcceptEnvelopeSchema = z.discriminatedUnion('outcome', [
  ...operationVariants(ownerOfferAcceptIdentity, ownerAssociationOfferAcceptContract),
  RepeatableLostSchema.extend(ownerOfferAcceptIdentity),
]);

const planProposeIdentity = operationIdentity(PLAN_PROPOSE_TOOL, actionProposeContract.operationId);

const [planProposeSucceeded, ...planProposeOtherVariants] = operationVariants(
  planProposeIdentity,
  actionProposeContract,
);

const PlanProposeEnvelopeSchema = z.discriminatedUnion('outcome', [
  planProposeSucceeded.extend({ card: CardOutcomeSchema.optional() }),
  ...planProposeOtherVariants,
  keyedLostSchema(KEYED_CALLS[PLAN_PROPOSE_TOOL]).extend(planProposeIdentity),
]);

const controlRequestIdentity = operationIdentity(
  CONTROL_REQUEST_TOOL,
  controlChangeCreateContract.operationId,
);

const ControlRequestEnvelopeSchema = z.discriminatedUnion('outcome', [
  ...operationVariants(controlRequestIdentity, controlChangeCreateContract),
  keyedLostSchema(KEYED_CALLS[CONTROL_REQUEST_TOOL]).extend(controlRequestIdentity),
]);

const connectionRequestIdentity = operationIdentity(
  CONNECTION_REQUEST_TOOL,
  enrollmentRequestCreateContract.operationId,
);

const ConnectionRequestEnvelopeSchema = z.discriminatedUnion('outcome', [
  ...operationVariants(connectionRequestIdentity, enrollmentRequestCreateContract),
  keyedLostSchema(KEYED_CALLS[CONNECTION_REQUEST_TOOL]).extend(connectionRequestIdentity),
]);

const actionCancelIdentity = operationIdentity(
  ACTION_CANCEL_TOOL,
  actionCancelContract.operationId,
);

const ActionCancelEnvelopeSchema = z.discriminatedUnion('outcome', [
  ...operationVariants(actionCancelIdentity, actionCancelContract),
  keyedLostSchema(KEYED_CALLS[ACTION_CANCEL_TOOL]).extend(actionCancelIdentity),
]);

const emergencyStopIdentity = operationIdentity(
  EMERGENCY_STOP_TOOL,
  emergencyStopContract.operationId,
);

const [emergencyStopSucceeded, emergencyStopRefused, ...emergencyStopOtherVariants] =
  operationVariants(emergencyStopIdentity, emergencyStopContract);

const EmergencyStopEnvelopeSchema = z.discriminatedUnion('outcome', [
  emergencyStopSucceeded,
  emergencyStopRefused.extend({
    next: checkSchema(z.literal(NOTHING_RECORDED_GUIDANCE)).nullable(),
  }),
  ...emergencyStopOtherVariants,
  keyedLostSchema(KEYED_CALLS[EMERGENCY_STOP_TOOL]).extend(emergencyStopIdentity),
]);

const recoverableKey = (operationId: OperationReference['operationId'], input: z.ZodObject) => {
  const key: unknown = input.shape.idempotencyKey;
  if (!(key instanceof z.ZodType)) {
    throw new TypeError(`${operationId} input must take an idempotencyKey`);
  }
  return input.extend({
    idempotencyKey: key.and(RecoveryRequestSchema.shape.idempotencyKey),
  });
};

const withoutCallerRequestId = (contract: {
  readonly operationId: OperationReference['operationId'];
  readonly input: z.ZodType;
}) => {
  if (!(contract.input instanceof z.ZodObject)) {
    throw new TypeError(`${contract.operationId} input must be an object schema`);
  }
  return recoverableKey(contract.operationId, contract.input.omit({ callerRequestId: true }));
};

const variantsWithoutCallerRequestId = (contract: {
  readonly operationId: OperationReference['operationId'];
  readonly input: z.ZodType;
}) => {
  const { input } = contract;
  if (!(input instanceof z.ZodDiscriminatedUnion)) {
    throw new TypeError(`${contract.operationId} input must be a discriminated union`);
  }
  const [first, ...rest] = input.options.map((option) => {
    if (!(option instanceof z.ZodObject)) {
      throw new TypeError(`${contract.operationId} input variants must be object schemas`);
    }
    return recoverableKey(contract.operationId, option.omit({ callerRequestId: true }));
  });
  if (first === undefined) {
    throw new TypeError(`${contract.operationId} input must have at least one variant`);
  }
  return z.discriminatedUnion(input.def.discriminator, [first, ...rest]);
};

const PlanProposeInputSchema = withoutCallerRequestId(actionProposeContract);
const ControlRequestInputSchema = withoutCallerRequestId(controlChangeCreateContract);
const ConnectionRequestInputSchema = variantsWithoutCallerRequestId(
  enrollmentRequestCreateContract,
);
const ActionCancelInputSchema = withoutCallerRequestId(actionCancelContract);
const EmergencyStopInputSchema = withoutCallerRequestId(emergencyStopContract);

const ALWAYS_CHECKED_SENTENCES = [
  'If the answer is lost after the call was sent, the result is outcome lost, and next names the stendar_query check to run.',
];

const CHECKED_BY_KEY_SENTENCES = [
  'If the answer is lost after the call was sent, the result is outcome lost.',
  'When its next names a stendar_query check, run it.',
];

const UNCHECKED_SENTENCE =
  'When its next is null, nothing shows that a repeat is safe, so check its effect before another call.';

const keyedCallAdvice = (call: KeyedCall): readonly string[] => [
  'Give each new change a new idempotencyKey of your own.',
  ...(call.check === null ? CHECKED_BY_KEY_SENTENCES : ALWAYS_CHECKED_SENTENCES),
  ...keyAdvice(call),
  ...(call.check === null ? [UNCHECKED_SENTENCE] : []),
];

const EXCHANGE_PLAN_DESCRIPTION = [
  'Plan an exchange order on an execution binding.',
  'Take bindingId and accountId from a connections.list query: the connectionId is the bindingId.',
  "A market order may leave out worstPrice, and Stendar sets it from the live quote plus the owner's margin; the preview says so.",
  "To see the price first, or to choose a limit price or worstPrice from it, query exchange.quote.read with the same bindingId, accountId, baseAsset and quoteAsset: it returns the venue's bid and ask.",
  'Returns an inert plan with its planId, planDigest, preview, validity, and the informative policy expectation.',
  'Creates an inert plan and moves no money.',
  'Show the user the preview, then call stendar_plan_propose with the planId and planDigest.',
  'If the answer is lost after the request was sent, the result is outcome lost with retryable false, because the runtime may have stored a plan.',
  'That plan stays inert and moves no money, and another call stores another plan, so propose only a planId you received.',
].join(' ');

const APP_CARD_ANSWER_DESCRIPTION = [
  "Stendar's approval card app calls this tool when the human presses Approve or Reject on the card.",
  'An agent never calls it. It decides nothing without the card that Stendar showed in this app.',
].join(' ');

const AppCardAnswerEnvelopeSchema = z
  .object({
    tool: z.literal(APP_CARD_ANSWER_TOOL),
    operation: z.literal(proposalCardAnswerContract.operationId),
    outcome: z.literal('succeeded'),
    card: CardOutcomeSchema,
    next: NextStepSchema.nullable(),
  })
  .strict();

const APP_CARD_TOOL_UI = { resourceUri: APP_CARD_URI };

const PLAN_PROPOSE_DESCRIPTION = [
  'Propose one stored plan, named by its planId and planDigest, as an action.',
  'Creates an action that may execute at once if policy allows it or a standing authorization covers it. Live trading controls still apply.',
  'One plan makes one action: proposing the same plan again under a new idempotencyKey returns that action with replayed true and places no second order.',
  'To trade again, store a new plan with stendar_exchange_plan.',
  ...keyedCallAdvice(KEYED_CALLS[PLAN_PROPOSE_TOOL]),
  'When the action waits for a human and this app shows approval cards, the human may be asked on a card here, and card reports the answer.',
  'Otherwise next names where the human decides.',
  'Follow the action with stendar_query.',
].join(' ');

const CONTROL_REQUEST_DESCRIPTION = [
  'Ask a human for a control change, such as a standing authorization or a policy change.',
  'Creates an inert control-change request, which grants nothing until a human accepts it.',
  ...keyedCallAdvice(KEYED_CALLS[CONTROL_REQUEST_TOOL]),
  'While the request is pending, next names where the human decides.',
  'Follow the request with stendar_query.',
].join(' ');

const CONNECTION_REQUEST_DESCRIPTION = [
  'Ask a human to connect a provider account, such as Coinbase, for a connector and rail.',
  'Creates an inert enrollment request, which holds no secret and grants nothing.',
  'A human enters the key in the Stendar CLI. Never ask for, receive, or relay the key.',
  ...keyedCallAdvice(KEYED_CALLS[CONNECTION_REQUEST_TOOL]),
  'While the request is pending, next names the CLI command the human runs and the setup guide when the connector has one.',
  'Follow the request with stendar_query of connections.enrollment-request.read.',
].join(' ');

const ACTION_CANCEL_DESCRIPTION = [
  'Request cancellation of one action this agent can see, named by its actionId, including an action that waits for approval.',
  `Creates a cancellation request. The runtime cancels an action that has not started, and ${SENT_WORK_MAY_FINISH}.`,
  ...keyedCallAdvice(KEYED_CALLS[ACTION_CANCEL_TOOL]),
  'Follow the action with stendar_query.',
].join(' ');

const EMERGENCY_STOP_DESCRIPTION = [
  'Stop new and unstarted financial work at an emergency scope this agent may stop, such as its own self scope built from the principal that stendar_capabilities reports.',
  `Creates an emergency stop that ${EMERGENCY_STOP_EFFECT} at that scope.`,
  'Only a human lifts the stop, in the CLI, and next names the commands the human runs.',
  ...keyedCallAdvice(KEYED_CALLS[EMERGENCY_STOP_TOOL]),
  'Follow the stop with stendar_query of authority.emergency.list.',
].join(' ');

const OWNER_OFFER_ACCEPT_DESCRIPTION = [
  "Accept the owner's pending offer of an unrestricted owner association for this agent's credential, named by its offerId and the termsDigest of the exact terms.",
  'Read the offer first with stendar_query of identity.owner.association.offer.inspect, and accept only terms you were told to expect.',
  'The association takes effect when this call succeeds and lets this credential use every owner view the terms list. The owner can narrow or revoke it at any time.',
  'An offer lasts ten minutes. A refusal names its reason and says whether it is retryable.',
  'clock-uncertain is the one retryable refusal: it changed nothing and the offer still waits.',
  'terms-digest-mismatch leaves the offer waiting: read it again with inspect before accepting.',
  'Every other refusal is final for this offer, and the owner offers again.',
  'Repeating the same call after it succeeded returns the same association while it is active, so after a lost response, which is retryable, repeat it unchanged.',
].join(' ');

type NextStep = z.infer<typeof NextStepSchema>;
type BlockerError = z.infer<typeof BlockerErrorSchema>;
type RejectionError = z.infer<typeof RejectionErrorSchema>;
type Failure = z.infer<typeof BlockedSchema> | z.infer<typeof RejectedSchema>;

const CAPABILITIES_IDENTITY = {
  tool: CAPABILITIES_TOOL,
  operation: CAPABILITIES_FACILITY,
} as const;

const humanCommand = (command: string): NextStep => ({ kind: 'human-command', command });
const secretHumanCommand = (command: string): NextStep => ({
  kind: 'human-command',
  command,
  secretGuidance: DOCTOR_SECRET_STEP_TEXT,
});
const SETUP_STEP = humanCommand('stendar mcp setup <client>');
const DAEMON_START_STEP = secretHumanCommand('stendar daemon start');
const DOCTOR_STEP = secretHumanCommand('stendar doctor');
const SYSTEM_DAEMON_UNLOCK_STEP = secretHumanCommand('sudo stendar daemon unlock');
const DAEMON_UNLOCK_STEP = secretHumanCommand('stendar daemon unlock');
const SETUP_OR_DAEMON_START_STEP: NextStep = {
  kind: 'human-steps',
  commands: ['stendar setup', 'stendar daemon start'],
  guidance: 'Run `stendar setup` before enrollment, or `stendar daemon start` after it.',
  secretGuidance: DOCTOR_SECRET_STEP_TEXT,
};

const defaultHost: MCPServerHost = {
  kernelRelease: release,
  bootIdentity: readHostBootIdentity,
  processStartTime: readProcessStartTime,
};

const queryAvailability = (
  facilities: Capabilities['facilities'],
): z.infer<typeof ToolEntrySchema>['availability'] => {
  if (!facilities.includes('describe') || !facilities.includes(QUERY_FACILITY)) {
    return 'unavailable';
  }
  return facilities.includes('wait') ? 'available' : 'limited';
};

const scopedOperation = (
  capabilities: Capabilities,
  operationId: OperationReference['operationId'],
) => capabilities.operations.find((entry) => entry.operationId === operationId);

export const operationToolEntries = [
  [EXCHANGE_PLAN_TOOL, exchangePlanContract.operationId],
  [PLAN_PROPOSE_TOOL, actionProposeContract.operationId],
  [CONTROL_REQUEST_TOOL, controlChangeCreateContract.operationId],
  [CONNECTION_REQUEST_TOOL, enrollmentRequestCreateContract.operationId],
  [ACTION_CANCEL_TOOL, actionCancelContract.operationId],
  [EMERGENCY_STOP_TOOL, emergencyStopContract.operationId],
  [OWNER_OFFER_ACCEPT_TOOL, ownerAssociationOfferAcceptContract.operationId],
] as const;

const operationEntry = (
  capabilities: Capabilities,
  tool: ToolName,
  operation: OperationReference['operationId'],
): z.infer<typeof ToolEntrySchema> => {
  const scoped = scopedOperation(capabilities, operation);
  return {
    tool,
    operation,
    availability: scoped?.availability ?? 'unavailable',
    restoringUnit: scoped?.restoringUnit ?? null,
    blocker: scoped?.blocker ?? null,
  };
};

const blocked = (error: BlockerError, next: NextStep): Failure => ({
  outcome: 'blocked',
  error,
  next,
});

const rejected = (error: RejectionError, next: NextStep | null): Failure => ({
  outcome: 'rejected',
  error,
  next,
});

const untrustedRuntimeUnreachable = blocked(
  { code: 'runtime_unreachable', retryable: false },
  DOCTOR_STEP,
);
const runtimeTrustInvalid = blocked(
  { code: 'runtime_trust_invalid', retryable: false },
  DOCTOR_STEP,
);

const errorCode = (error: unknown): unknown =>
  typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;

const isUnpublishedTrustRecord = (error: ClientProtocolError): boolean =>
  error.code === 'INSTALLATION_TRUST_UNAVAILABLE' &&
  error.cause instanceof ResourceUnavailable &&
  errorCode(error.cause.cause) === 'ENOENT';

const unreachableStep = (runState: DaemonRunState): NextStep => {
  switch (runState) {
    case 'never_started':
      return SETUP_OR_DAEMON_START_STEP;
    case 'not_started_since_restart':
    case 'stopped':
      return DAEMON_START_STEP;
    case 'locked':
      return DAEMON_UNLOCK_STEP;
    case 'running':
    case 'exited_unexpectedly':
    case 'failed_to_start':
    case 'not_responding':
    case 'record_unreadable':
      return DOCTOR_STEP;
  }
};

interface UnreachableRuntime {
  readonly stateDirectory: string;
  readonly socketPath: string;
  readonly platform: NodeJS.Platform;
  readonly host: MCPServerHost;
}

const unansweredRunState = (runtime: UnreachableRuntime): DaemonRunState =>
  reportDaemonRun({
    record: readDaemonRunRecord(runtime.stateDirectory),
    live: false,
    host: runtime.host,
    runtimeLocked: () => ownRuntimeLockMarker(runtimeLockMarkerPath(runtime.socketPath)),
  }).runState;

const runtimeUnreachable = (runtime: UnreachableRuntime): Failure => {
  const runState = unansweredRunState(runtime);
  const wsl = isWsl({ platform: runtime.platform, kernelRelease: runtime.host.kernelRelease() });
  return blocked(
    { code: 'runtime_unreachable', runState, retryable: false },
    wsl ? DOCTOR_STEP : unreachableStep(runState),
  );
};

const notSentFailure = (
  error: ClientProtocolTransportNotSent,
  runtime: UnreachableRuntime,
): Failure => {
  switch (error.reason) {
    case 'tls':
      return runtimeTrustInvalid;
    case 'connect':
      return runtimeUnreachable(runtime);
    case 'request_invalid':
      throw error;
  }
};

const uncertainFailure = (
  error: ClientProtocolTransportUncertain,
  runtime: UnreachableRuntime,
): Failure => {
  switch (error.reason) {
    case 'reset':
    case 'response_invalid':
      return runtimeUnreachable(runtime);
  }
};

const transportFailure = (error: unknown, runtime: UnreachableRuntime): Failure => {
  if (error instanceof ClientProtocolError) {
    if (isUnpublishedTrustRecord(error)) return untrustedRuntimeUnreachable;
    if (TRUST_FAILURE_CODES.includes(error.code)) return runtimeTrustInvalid;
    const authentication =
      error.code === 'AUTHENTICATION_REJECTED' || error.code === 'AUTHENTICATION_REQUIRED';
    return rejected(
      {
        code: error.code,
        retryable: retryableProtocolCode(error.code),
        fieldIssues: [],
      },
      authentication ? SETUP_STEP : null,
    );
  }
  if (error instanceof ClientProtocolTransportNotSent) return notSentFailure(error, runtime);
  if (error instanceof ClientProtocolTransportUncertain) return uncertainFailure(error, runtime);
  throw error;
};

type Read<T> =
  | { readonly kind: 'read'; readonly value: T }
  | { readonly kind: 'stopped'; readonly failure: Failure };

interface ReadSession {
  readonly tool: ToolName;
  readonly client: OperationClient;
}

const stopped = (failure: Failure) => ({ kind: 'stopped', failure }) as const;

const rejectionError = (rejection: InvocationRejected): RejectionError => ({
  code: rejection.code,
  retryable: rejection.retryable,
  fieldIssues: rejection.fieldIssues,
});

const invocationFailure = (
  tool: ToolName,
  rejection: InvocationRejected | DisclosureFailure,
): Failure => {
  if (rejection.kind === 'disclosure-failure') {
    return rejected({ code: rejection.code, retryable: false, fieldIssues: [] }, null);
  }
  const refresh = rejection.nextActions.some((action) => action.kind === 'refresh-contract');
  return rejected(rejectionError(rejection), refresh ? { kind: 'refresh-contract', tool } : null);
};

const operationUnavailable = rejected(
  { code: 'OPERATION_UNAVAILABLE', retryable: false, fieldIssues: [] },
  null,
);

const versionsDiffer = (message: string | undefined): Failure =>
  rejected({ code: 'VERSIONS_DIFFER', retryable: false, fieldIssues: [], message }, null);

const unreadableAnswer = (operationId: string, answer: UnacceptedAnswer): Failure => {
  const { fault, mismatch } = answer;
  const message = mismatchOf(operationId, answer);
  if (fault.kind === 'lost') {
    const { cause } = fault;
    if (mismatch === undefined || !(cause instanceof ClientProtocolError)) throw cause;
    const retryable = retryableProtocolCode(cause.code);
    return rejected({ code: cause.code, retryable, fieldIssues: [], message }, null);
  }
  return mismatch === undefined
    ? rejected({ code: 'ANSWER_UNREADABLE', retryable: false, fieldIssues: [] }, null)
    : versionsDiffer(message);
};

type Unanswered = Exclude<
  ReadResult<AnyContract>,
  { readonly kind: 'succeeded' | 'refused' | 'unavailable' | 'unreadable' }
>;

const unansweredCall = (tool: ToolName, result: Unanswered): Failure => {
  switch (result.kind) {
    case 'rejected':
      return invocationFailure(tool, result.rejection);
    case 'denied':
      throw result.refusal;
    case 'not-sent':
      if (result.because.kind === 'versions-differ') {
        return versionsDiffer(mismatchOf(result.operationId, { mismatch: result.because }));
      }
      throw result.because.cause;
  }
};

const readOperation = async <Contract extends ReadContract>(
  session: ReadSession,
  operation: ClientOperation<Contract>,
  asked: Asked<Contract>,
): Promise<Read<OutputOf<Contract>>> => {
  const result = await session.client.read(operation, asked);
  switch (result.kind) {
    case 'succeeded':
    case 'refused':
      return { kind: 'read', value: result.answer.output };
    case 'unavailable':
      return stopped(operationUnavailable);
    case 'unreadable':
      return stopped(unreadableAnswer(result.operationId, result));
    case 'rejected':
    case 'denied':
    case 'not-sent':
      return stopped(unansweredCall(session.tool, result));
  }
};

const reportCapabilities = async (
  client: OperationClient,
): Promise<z.infer<typeof CapabilitiesSucceededSchema> | Failure> => {
  const session = { tool: CAPABILITIES_TOOL, client } as const;
  const capabilities = await client.capabilities();
  const self = await readOperation(session, operations.identity.readSelf, {});
  if (self.kind === 'stopped') return self.failure;
  const status = await readOperation(session, operations.lifecycle.readStatus, {});
  if (status.kind === 'stopped') return status.failure;
  return {
    outcome: 'succeeded',
    result: {
      protocol: {
        major: capabilities.selectedMajor,
        catalogRevision: capabilities.catalogRevision,
        maximumWaitMs: capabilities.limits.maximumWaitMs,
      },
      principal: SafePrincipalSummarySchema.parse(self.value.principal),
      tools: [
        {
          ...CAPABILITIES_IDENTITY,
          availability: 'available',
          restoringUnit: null,
          blocker: null,
        },
        {
          tool: QUERY_TOOL,
          operation: QUERY_FACILITY,
          availability: queryAvailability(capabilities.facilities),
          restoringUnit: null,
          blocker: null,
        },
        ...operationToolEntries.map(([tool, operation]) =>
          operationEntry(capabilities, tool, operation),
        ),
      ],
      families: status.value.families,
    },
    next: null,
  };
};

type QueryInput = z.infer<typeof QueryInputSchema>;

const unknownQueryKind = rejected(
  {
    code: 'OPERATION_UNKNOWN',
    retryable: false,
    fieldIssues: [
      {
        revision: FIELD_ISSUE_ENVELOPE_REVISION,
        kind: 'field-issue',
        path: ['kind'],
        code: 'OPERATION_UNKNOWN',
        message: 'query kind is not available',
      },
    ],
  },
  null,
);

const LOST_WITHOUT_A_CHECK =
  'Stendar could not confirm that the daemon can look this call up by idempotencyKey, so nothing shows whether a repeat makes a second change. Check its effect before another call.';

const NOT_RECOVERABLE = 'This operation cannot be looked up by idempotencyKey.';

const unrecoverableMessage = (operationId: OperationReference['operationId']): string => {
  const check = keyedCallOf(operationId)?.check ?? null;
  return check === null
    ? NOT_RECOVERABLE
    : `${NOT_RECOVERABLE} Check it with ${QUERY_TOOL} of ${check.kind}.`;
};

const unrecoverableKind = (operationId: OperationReference['operationId']): Failure =>
  rejected(
    {
      code: 'INPUT_INVALID',
      retryable: false,
      fieldIssues: [
        {
          revision: FIELD_ISSUE_ENVELOPE_REVISION,
          kind: 'field-issue',
          path: ['recover'],
          code: 'INPUT_INVALID',
          message: unrecoverableMessage(operationId),
        },
      ],
    },
    null,
  );

const renameQueryKindIssues = (rejection: InvocationRejected): InvocationRejected => ({
  ...rejection,
  fieldIssues: rejection.fieldIssues.map((issue) =>
    issue.path[0] === 'queryKind' ? { ...issue, path: ['kind', ...issue.path.slice(1)] } : issue,
  ),
});

type QuerySucceeded = z.infer<typeof QuerySucceededSchema>;

const awaitRecord = async (input: {
  readonly client: OperationClient;
  readonly wait: NonNullable<QueryInput['wait']>;
  readonly maximumWaitMs: number;
  readonly requestId: string;
  readonly now: () => Date;
}): Promise<
  | InvocationRejected
  | ({ readonly kind: 'observed' } & Pick<QuerySucceeded, 'wait' | 'continuation'>)
> => {
  const { recordType, recordId } = input.wait;
  const waited = await input.client.wait({
    record: {
      revision: DURABLE_RECORD_REFERENCE_ENVELOPE_REVISION,
      kind: 'durable-record-reference',
      recordType,
      recordId,
    },
    lastObservedVersion: {
      revision: RECORD_VERSION_ENVELOPE_REVISION,
      kind: 'record-version',
      value: input.wait.lastObservedVersion,
    },
    durationMs: Math.min(input.wait.durationMs, input.maximumWaitMs),
    requestId: input.requestId,
  });
  if (waited.kind === 'invocation-rejected') return waited;
  const delayMs = waited.kind === 'record-unchanged' ? waited.continuationAfterMs : 0;
  const record = { recordType, recordId };
  const { maximumWaitMs } = input;
  return {
    kind: 'observed',
    wait: { kind: waited.kind, ...record, version: waited.version.value },
    continuation: {
      notBefore: new Date(input.now().getTime() + delayMs).toISOString(),
      suggestedWaitMs: maximumWaitMs,
      maximumWaitMs,
      wait: { ...record, lastObservedVersion: waited.version.value, durationMs: maximumWaitMs },
    },
  };
};

const notFoundYet = (operationId: OperationReference['operationId']): string =>
  [
    'No record for this idempotencyKey is found yet.',
    'The call may still be running, so this does not show that it never took effect.',
    ...keyAdvice(keyedCallOf(operationId) ?? STARTS_NEW_CALL),
  ].join(' ');

const recoveredByKey = (input: {
  readonly operationId: OperationReference['operationId'];
  readonly recovered: RecoveryResult;
  readonly maximumWaitMs: number;
  readonly now: () => Date;
}): QuerySucceeded => {
  if (input.recovered.kind === 'record-unknown') {
    return {
      outcome: 'succeeded',
      result: { kind: 'not-found-yet', guidance: notFoundYet(input.operationId) },
      wait: null,
      continuation: null,
      next: null,
    };
  }
  const record = {
    recordType: input.recovered.record.recordType,
    recordId: input.recovered.record.recordId,
  };
  const version = input.recovered.version.value;
  const { maximumWaitMs } = input;
  return {
    outcome: 'succeeded',
    result: { kind: 'record-recovered', ...record, version },
    wait: null,
    continuation: {
      notBefore: input.now().toISOString(),
      suggestedWaitMs: maximumWaitMs,
      maximumWaitMs,
      wait: { ...record, lastObservedVersion: version, durationMs: maximumWaitMs },
    },
    next: null,
  };
};

const describedKind = async (client: OperationClient, operationId: string) => {
  const description = await client.describe(operationId);
  switch (description.kind) {
    case 'described':
      return description;
    case 'unavailable':
      return stopped(unknownQueryKind);
    case 'not-sent':
      return stopped(unansweredCall(QUERY_TOOL, description));
  }
};

const malformedRecovery = (operationId: string): ClientProtocolError =>
  new ClientProtocolError({
    status: 200,
    code: 'MALFORMED_RESPONSE',
    message: `the daemon described no readable recovery for ${operationId}`,
  });

const runQuery = async (
  client: OperationClient,
  input: QueryInput,
  now: () => Date,
): Promise<QuerySucceeded | Failure> => {
  const capabilities = await client.capabilities();
  const description = await describedKind(client, input.kind);
  if (description.kind === 'stopped') return description.failure;
  const requestId = randomUUID();
  if (input.recover !== undefined) {
    if (description.recovery === 'unreadable') throw malformedRecovery(input.kind);
    if (description.recovery === 'none') return unrecoverableKind(input.kind);
    if (!capabilities.facilities.includes('recover')) {
      return operationUnavailable;
    }
    return recoveredByKey({
      operationId: input.kind,
      recovered: await client.recover({
        operationId: input.kind,
        idempotencyKey: input.recover.idempotencyKey,
        requestId,
      }),
      maximumWaitMs: capabilities.limits.maximumWaitMs,
      now,
    });
  }
  const observed =
    input.wait === undefined
      ? ({ kind: 'observed', wait: null, continuation: null } as const)
      : await awaitRecord({
          client,
          wait: input.wait,
          maximumWaitMs: capabilities.limits.maximumWaitMs,
          requestId,
          now,
        });
  if (observed.kind === 'invocation-rejected') return rejected(rejectionError(observed), null);
  const { contractVersion, contractDigest } = description.reference;
  const result = await queryByName(client, {
    queryKind: input.kind,
    contractVersion,
    contractDigest,
    arguments: input.arguments,
    requestId,
  });
  switch (result.kind) {
    case 'succeeded':
    case 'refused':
      return {
        outcome: 'succeeded',
        result: QueryOutputSchema.parse(result.answer.output),
        wait: observed.wait,
        continuation: observed.continuation,
        next: null,
      };
    case 'rejected':
      return invocationFailure(
        QUERY_TOOL,
        result.rejection.kind === 'invocation-rejected'
          ? renameQueryKindIssues(result.rejection)
          : result.rejection,
      );
    case 'unavailable':
      return unknownQueryKind;
    case 'unreadable':
      return unreadableAnswer(result.operationId, result);
    case 'denied':
    case 'not-sent':
      return unansweredCall(QUERY_TOOL, result);
  }
};

type Lost = z.infer<ReturnType<typeof keyedLostSchema>>;
type UnkeyedLost = z.infer<typeof UnkeyedLostSchema>;
type RepeatableLost = z.infer<typeof RepeatableLostSchema>;
type Unavailable = z.infer<typeof UnavailableSchema>;
type Blocked = NonNullable<
  Extract<StoppedBeforeSend, { readonly kind: 'unavailable' }>['described']
>;
type LostReason = Pick<Lost['error'], 'requestId' | 'message'>;

const unavailableUntil = ({ restoringUnit, blocker }: Blocked): Unavailable | null => {
  if (blocker === null) return null;
  const { code, retryable, message } = blocker;
  return {
    outcome: 'unavailable',
    error: { code, retryable, message, restoringUnit },
    next: null,
  };
};

const unavailableOperation = (
  capabilities: Capabilities,
  operationId: OperationReference['operationId'],
): Unavailable | null => {
  const scoped = scopedOperation(capabilities, operationId);
  return scoped?.availability === 'unavailable' ? unavailableUntil(scoped) : null;
};

const unkeyedResponseLost = (reason: LostReason): UnkeyedLost => ({
  outcome: 'lost',
  error: { code: 'response_lost', retryable: false, ...reason },
  next: null,
});

const repeatableResponseLost = (reason: LostReason): RepeatableLost => ({
  outcome: 'lost',
  error: { code: 'response_lost', retryable: true, ...reason },
  next: null,
});

interface LostCheck {
  readonly arguments: LostCheckArguments;
  readonly guidance: string;
}

const responseLost = (input: {
  readonly idempotencyKey: string;
  readonly check: LostCheck | null;
  readonly reason: LostReason;
}): Lost => ({
  outcome: 'lost',
  error: {
    code: 'response_lost',
    retryable: input.check !== null,
    idempotencyKey: input.idempotencyKey,
    ...input.reason,
  },
  next: input.check === null ? null : { kind: 'check', tool: QUERY_TOOL, ...input.check },
});

const humanStep = (command: string, guidance: string): NextStep => ({
  kind: 'human-step',
  command,
  guidance,
});

const proposalNext = (
  proposal: z.infer<typeof actionProposeContract.output>,
  shownInApp = false,
): NextStep | null => {
  if (!canBeDecided(proposal)) return null;
  const actionId = proposal.action.id;
  switch (proposal.action.pendingReason) {
    case null: {
      const command = decideCommand(actionId);
      return humanStep(
        command,
        shownInApp
          ? `A human decides on the approval card shown in this app, with \`${command}\`, or in a messaging channel if one offers this decision.`
          : `A human decides with \`${command}\`, or in a messaging channel if one offers this decision.`,
      );
    }
    case 'approval_destination_unavailable':
    case 'approval_route_conflict': {
      const command = posixCommand(['stendar', 'proposals', 'retry-routing', actionId]);
      return humanStep(command, `A human sets a route, then runs \`${command}\`.`);
    }
  }
};

const controlRequestNext = (
  created: z.infer<typeof controlChangeCreateContract.output>,
): NextStep | null => {
  if (created.kind !== 'accepted' || created.request.state !== 'pending') return null;
  const command = posixCommand(['stendar', 'requests', 'decide', created.request.id]);
  return humanStep(command, `A human decides with \`${command}\`.`);
};

const connectionRequestNext = (
  created: z.infer<typeof enrollmentRequestCreateContract.output>,
): NextStep | null => {
  if (created.kind !== 'accepted' || created.request.state !== 'pending') return null;
  const command = posixCommand(['stendar', 'connections', 'fulfill', created.request.requestId]);
  const guide =
    created.setupGuideUrl === null
      ? []
      : [`The setup guide at ${created.setupGuideUrl} shows how to create the key.`];
  return humanStep(
    command,
    [
      `A human claims and fulfills it with \`${command}\` and enters the key only at that command's protected prompt, never in chat.`,
      ...guide,
    ].join(' '),
  );
};

const emergencyStopNext = (stop: z.infer<typeof emergencyStopContract.output>): NextStep | null => {
  if (stop.kind !== 'stopped') return null;
  const authorityCommand = posixCommand([
    'stendar',
    'emergency',
    'authority',
    '--capability',
    'resume',
    '--scope',
    stop.scopeKey,
  ]);
  const resumeCommand = posixCommand(['stendar', 'emergency', 'resume', '--scope', stop.scopeKey]);
  return {
    kind: 'human-steps',
    commands: [authorityCommand, resumeCommand],
    guidance: `A human obtains resume authority with \`${authorityCommand}\` if needed, then runs \`${resumeCommand}\`.`,
  };
};

const emergencyStopRefusedNext = (
  stop: z.infer<typeof emergencyStopContract.output>,
): CheckStep | null => {
  switch (stop.kind) {
    case 'nothing_recorded':
      return {
        kind: 'check',
        tool: QUERY_TOOL,
        arguments: LIST_STOPS,
        guidance: NOTHING_RECORDED_GUIDANCE,
      };
    case 'stopped':
    case 'needs_new_stop':
    case 'forbidden':
    case 'unknown':
    case 'rejected':
      return null;
  }
};

interface DurableContract {
  readonly operationId: OperationReference['operationId'];
  readonly lifecycle: Pick<OperationLifecycle, 'recovery'>;
}

type OperationRun<Output> =
  | { readonly outcome: 'succeeded'; readonly result: Output; readonly next: NextStep | null }
  | { readonly outcome: 'refused'; readonly result: Output; readonly next: CheckStep | null }
  | Failure
  | Unavailable
  | Lost
  | UnkeyedLost
  | RepeatableLost;

type LostAnswer = Lost | UnkeyedLost | RepeatableLost;

const keyedLost =
  (call: KeyedCall) =>
  ({ idempotencyKey, operationId, recoverable }: OutcomeUnknown, reason: LostReason): Lost => {
    if (idempotencyKey === undefined) throw new TypeError(`${operationId} was sent without a key`);
    if (call.check === null && !recoverable) {
      const message = [reason.message, LOST_WITHOUT_A_CHECK]
        .filter((part) => part !== undefined)
        .join(' ');
      return responseLost({ idempotencyKey, check: null, reason: { ...reason, message } });
    }
    return responseLost({
      idempotencyKey,
      check: {
        arguments: call.check ?? { kind: call.contract.operationId, recover: { idempotencyKey } },
        guidance: lostCheckGuidance(call),
      },
      reason,
    });
  };

const CallerKeySchema = z.object({ idempotencyKey: z.string().min(1).max(256) }).loose();

const keyedChange = <Contract extends ChangeContract>(
  operation: ClientOperation<Contract>,
  call: KeyedCall,
  input: object,
) => ({
  operation,
  asked: operation.ask(input),
  idempotencyKey: CallerKeySchema.parse(input).idempotencyKey,
  lost: keyedLost(call),
});

const runOperation = async <Contract extends ChangeContract>(request: {
  readonly tool: ToolName;
  readonly client: OperationClient;
  readonly operation: ClientOperation<Contract>;
  readonly asked: Asked<Contract>;
  readonly idempotencyKey?: string;
  readonly lost: (sent: OutcomeUnknown, reason: LostReason) => LostAnswer;
  readonly next: (output: OutputOf<Contract>) => NextStep | null;
  readonly refusedNext?: (output: OutputOf<Contract>) => CheckStep | null;
}): Promise<OperationRun<OutputOf<Contract>>> => {
  const { tool, client, operation, asked, idempotencyKey } = request;
  if (!operation.alwaysSent) {
    const capabilities = await client.capabilities();
    const unavailable = unavailableOperation(capabilities, operation.contract.operationId);
    if (unavailable !== null) return unavailable;
  }
  const result = await client.change(
    operation,
    asked,
    idempotencyKey === undefined ? {} : { idempotencyKey },
  );
  switch (result.kind) {
    case 'succeeded': {
      const { output } = result.answer;
      return { outcome: 'succeeded', result: output, next: request.next(output) };
    }
    case 'refused': {
      const { output } = result.answer;
      return { outcome: 'refused', result: output, next: request.refusedNext?.(output) ?? null };
    }
    case 'unavailable':
      return (
        (result.described === undefined ? null : unavailableUntil(result.described)) ??
        operationUnavailable
      );
    case 'outcome-unknown': {
      const { operationId, requestId } = result;
      const message = mismatchOf(operationId, result);
      return request.lost(result, { requestId, ...(message === undefined ? {} : { message }) });
    }
    case 'rejected':
    case 'denied':
    case 'not-sent':
      return unansweredCall(tool, result);
  }
};

const withRuntime = async <T>(
  config: MCPServerConfig,
  descriptions: OperationDescriptions,
  signal: AbortSignal,
  call: (client: OperationClient) => Promise<T | Failure>,
): Promise<T | Failure> => {
  if (config.credentialName === undefined) {
    return blocked({ code: 'credential_not_configured', retryable: false }, SETUP_STEP);
  }
  const layout = resolveRunningInstallationLayout({
    platform: config.platform,
    env: config.env,
    systemInstallation: config.systemInstallation,
  });
  if (layout.kind !== 'located') return runtimeTrustInvalid;
  if (layout.profile === 'system' && (config.runtimeLocked ?? systemRuntimeLocked)()) {
    return blocked({ code: 'runtime_locked', retryable: false }, SYSTEM_DAEMON_UNLOCK_STEP);
  }
  const runtime: UnreachableRuntime = {
    stateDirectory: layout.stateDirectory,
    socketPath: layout.socketPath,
    platform: config.platform,
    host: config.host ?? defaultHost,
  };
  if (layout.profile !== 'system' && unansweredRunState(runtime) === 'locked') {
    return blocked({ code: 'runtime_locked', retryable: false }, DAEMON_UNLOCK_STEP);
  }
  const credential = await readAgentCredential({
    configDirectory: agentConfigDirectory({
      profile: layout.profile,
      configDirectory: layout.configDirectory,
      accountHome: config.accountHome ?? ownAccountHome,
    }),
    name: config.credentialName,
  });
  if (credential.kind === 'invalid') {
    return blocked(
      { code: 'credential_file_invalid', reason: credential.reason, retryable: false },
      SETUP_STEP,
    );
  }
  const connect = config.connect ?? openOperationClient;
  const client = connect({
    socketPath: layout.socketPath,
    trustRecordPath: layout.trustRecordPath,
    credentialFor: () => ({ kind: 'non-human-credential', secret: credential.secret }),
    descriptions,
    signal,
  });
  try {
    return await call(client);
  } catch (error) {
    return transportFailure(error, runtime);
  }
};

const DEEPEST_SUMMARIZED_LEVEL = 1;
const REASON_FIELDS: readonly string[] = ['code', 'reason'];

const isEmptyContainer = (value: object): boolean => Object.keys(value).length === 0;

const projectValue = (value: unknown, level: number, keepScalar: boolean): readonly unknown[] => {
  if (typeof value !== 'object' || value === null) return keepScalar ? [value] : [];
  const projected = projectContainer(value, level);
  return level <= DEEPEST_SUMMARIZED_LEVEL || !isEmptyContainer(projected) ? [projected] : [];
};

const projectContainer = (value: object, level: number): object => {
  const summarized = level <= DEEPEST_SUMMARIZED_LEVEL;
  if (Array.isArray(value)) {
    return value.flatMap((item: unknown) => projectValue(item, level, summarized));
  }
  return Object.fromEntries(
    Object.entries(value).flatMap(([name, item]) =>
      REASON_FIELDS.includes(name)
        ? [[name, item]]
        : projectValue(item, level + 1, summarized).map((kept) => [name, kept]),
    ),
  );
};

type QueryEnvelope = z.infer<typeof QueryEnvelopeSchema>;

const queryText = (envelope: QueryEnvelope): unknown => {
  if (envelope.outcome !== 'succeeded') return envelope;
  if (envelope.wait?.kind === 'record-unchanged') {
    const { result: _result, ...unchanged } = envelope;
    return unchanged;
  }
  return { ...envelope, result: projectContainer(envelope.result, 0) };
};

const operationText = (envelope: {
  readonly outcome: string;
  readonly result?: unknown;
}): unknown =>
  (envelope.outcome === 'succeeded' || envelope.outcome === 'refused') &&
  typeof envelope.result === 'object' &&
  envelope.result !== null
    ? { ...envelope, result: projectContainer(envelope.result, 0) }
    : envelope;

const toolResult = <E extends { readonly outcome: string }>(structured: E, text: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(text) }],
  structuredContent: structured,
  ...(structured.outcome === 'succeeded' ? {} : { isError: true }),
});

export interface ToolSet {
  readonly tools: readonly ToolDefinition[];
  readonly definition: (name: string) => ToolDefinition;
  readonly verifyRequestState: (state: string, context: ServerContext) => Promise<unknown>;
}

export function createToolSet(server: McpServer, config: MCPServerConfig): ToolSet {
  const cardStates = createCardVerifier();
  const descriptions = new OperationDescriptions();
  const relayedCard = async (
    state: CardState,
    choice: CardChoice,
    signal: AbortSignal,
    shownInApp = false,
  ): Promise<{ readonly card: CardOutcome; readonly next: NextStep | null }> => {
    const relayed = await withRuntime(config, descriptions, signal, async (client) => {
      const card = await relayCardAnswer({ client, state, choice });
      if (card.kind === 'decided') return { card, next: null };
      const current = await currentProposal(client, state.proposal);
      if (current.kind === 'unreadable') return { card, next: null };
      const held = card.kind === 'not_decided' && isHeld(current.proposal);
      return {
        card: held ? { ...card, reason: 'emergency_stop' as const } : card,
        next: proposalNext(current.proposal, shownInApp),
      };
    });
    return 'card' in relayed
      ? relayed
      : { card: { kind: 'not_decided', reason: 'not_sent' }, next: null };
  };
  const answeredCard = async (state: CardState, context: ServerContext) => ({
    outcome: 'succeeded' as const,
    result: state.proposal,
    ...(await relayedCard(state, cardChoice(context.mcpReq.inputResponses), context.mcpReq.signal)),
  });
  const answeredAppCard = async (answer: AppCardAnswer, context: ServerContext) => {
    const identity = {
      tool: APP_CARD_ANSWER_TOOL,
      operation: proposalCardAnswerContract.operationId,
      outcome: 'succeeded' as const,
    };
    const read = showsApps(server, context)
      ? appCardState(await cardStates.verify(answer.card, context), answer)
      : null;
    if (read?.kind !== 'card') {
      return {
        ...identity,
        card: { kind: 'not_decided' as const, reason: 'not_shown' as const },
        next: null,
      };
    }
    const choice = { kind: 'answer', answer: answer.decision } as const;
    return {
      ...identity,
      ...(await relayedCard(read.state, choice, context.mcpReq.signal, true)),
    };
  };
  const tools: readonly ToolDefinition[] = [
    defineTool(
      CAPABILITIES_TOOL,
      {
        description:
          'Report what this agent can use now: the Stendar protocol facts, its principal, each Stendar tool with its availability, restoring unit, and blocker, and the capability family statuses. Creates no state. Call it first, then use the tools it reports as available.',
        inputSchema: z.object({}).strict(),
        outputSchema: CapabilitiesEnvelopeSchema,
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async (_input, context) => {
        const outcome = await withRuntime(config, descriptions, context.mcpReq.signal, (client) =>
          reportCapabilities(client),
        );
        const envelope = { ...CAPABILITIES_IDENTITY, ...outcome };
        return toolResult(envelope, envelope);
      },
    ),
    defineTool(
      QUERY_TOOL,
      {
        description: QUERY_DESCRIPTION,
        inputSchema: QueryInputSchema,
        outputSchema: QueryEnvelopeSchema,
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async (input, context) => {
        const outcome = await withRuntime(config, descriptions, context.mcpReq.signal, (client) =>
          runQuery(client, input, config.now ?? (() => new Date())),
        );
        const envelope: QueryEnvelope = { tool: QUERY_TOOL, operation: input.kind, ...outcome };
        return toolResult(envelope, queryText(envelope));
      },
    ),
    defineTool(
      EXCHANGE_PLAN_TOOL,
      {
        description: EXCHANGE_PLAN_DESCRIPTION,
        inputSchema: exchangePlanContract.input,
        outputSchema: ExchangePlanEnvelopeSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async (input, context) => {
        const outcome = await withRuntime(config, descriptions, context.mcpReq.signal, (client) =>
          runOperation({
            tool: EXCHANGE_PLAN_TOOL,
            client,
            operation: operations.exchange.plan,
            asked: input,
            lost: (_sent, reason) => unkeyedResponseLost(reason),
            next: () => null,
          }),
        );
        const envelope = {
          tool: EXCHANGE_PLAN_TOOL,
          operation: exchangePlanContract.operationId,
          ...outcome,
        };
        return toolResult(envelope, operationText(envelope));
      },
    ),
    defineTool(
      PLAN_PROPOSE_TOOL,
      {
        description: PLAN_PROPOSE_DESCRIPTION,
        inputSchema: PlanProposeInputSchema,
        outputSchema: PlanProposeEnvelopeSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: true,
        },
        _meta: { ui: APP_CARD_TOOL_UI },
      },
      async (input, context) => {
        const identity = { tool: PLAN_PROPOSE_TOOL, operation: actionProposeContract.operationId };
        const { idempotencyKey } = CallerKeySchema.parse(input);
        const returned = returnedCard(context, idempotencyKey);
        if (returned.kind === 'card') {
          const envelope = { ...identity, ...(await answeredCard(returned.state, context)) };
          return toolResult(envelope, operationText(envelope));
        }
        const hostRead = cardHost(server, context);
        const shown = hostRead.kind === 'host' ? hostRead.host : null;
        const asked: { card: CardShown | null } = { card: null };
        const outcome = await withRuntime(
          config,
          descriptions,
          context.mcpReq.signal,
          async (client) => {
            const proposed = await runOperation({
              tool: PLAN_PROPOSE_TOOL,
              client,
              ...keyedChange(operations.actions.propose, KEYED_CALLS[PLAN_PROPOSE_TOOL], input),
              next: proposalNext,
            });
            if (shown === null || proposed.outcome !== 'succeeded') return proposed;
            const card = await readCard({
              client,
              proposal: proposed.result,
              idempotencyKey,
              host: shown.host,
            });
            if (card.kind === 'ask') asked.card = card.card;
            return card.kind === 'no-longer-asking' ? { ...proposed, next: null } : proposed;
          },
        );
        if (asked.card !== null && shown?.surface === 'form') {
          return inputRequired({
            inputRequests: { [CARD_INPUT_KEY]: cardRequest(asked.card) },
            requestState: await cardStates.mint(asked.card.state),
          });
        }
        if (asked.card !== null && outcome.outcome === 'succeeded') {
          const envelope = {
            ...identity,
            ...outcome,
            next: proposalNext(outcome.result, true),
          };
          return {
            ...toolResult(envelope, operationText(envelope)),
            _meta: appCardMeta(asked.card, await cardStates.mint(asked.card.state)),
          };
        }
        const envelope = { ...identity, ...outcome };
        return toolResult(envelope, operationText(envelope));
      },
    ),
    defineTool(
      CONTROL_REQUEST_TOOL,
      {
        description: CONTROL_REQUEST_DESCRIPTION,
        inputSchema: ControlRequestInputSchema,
        outputSchema: ControlRequestEnvelopeSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async (input, context) => {
        const outcome = await withRuntime(config, descriptions, context.mcpReq.signal, (client) =>
          runOperation({
            tool: CONTROL_REQUEST_TOOL,
            client,
            ...keyedChange(
              operations.controlChanges.create,
              KEYED_CALLS[CONTROL_REQUEST_TOOL],
              input,
            ),
            next: controlRequestNext,
          }),
        );
        const envelope = {
          tool: CONTROL_REQUEST_TOOL,
          operation: controlChangeCreateContract.operationId,
          ...outcome,
        };
        return toolResult(envelope, operationText(envelope));
      },
    ),
    defineTool(
      CONNECTION_REQUEST_TOOL,
      {
        description: CONNECTION_REQUEST_DESCRIPTION,
        inputSchema: ConnectionRequestInputSchema,
        outputSchema: ConnectionRequestEnvelopeSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async (input, context) => {
        const outcome = await withRuntime(config, descriptions, context.mcpReq.signal, (client) =>
          runOperation({
            tool: CONNECTION_REQUEST_TOOL,
            client,
            ...keyedChange(
              operations.connections.createRequest,
              KEYED_CALLS[CONNECTION_REQUEST_TOOL],
              input,
            ),
            next: connectionRequestNext,
          }),
        );
        const envelope = {
          tool: CONNECTION_REQUEST_TOOL,
          operation: enrollmentRequestCreateContract.operationId,
          ...outcome,
        };
        return toolResult(envelope, operationText(envelope));
      },
    ),
    defineTool(
      ACTION_CANCEL_TOOL,
      {
        description: ACTION_CANCEL_DESCRIPTION,
        inputSchema: ActionCancelInputSchema,
        outputSchema: ActionCancelEnvelopeSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async (input, context) => {
        const outcome = await withRuntime(config, descriptions, context.mcpReq.signal, (client) =>
          runOperation({
            tool: ACTION_CANCEL_TOOL,
            client,
            ...keyedChange(operations.actions.cancel, KEYED_CALLS[ACTION_CANCEL_TOOL], input),
            next: () => null,
          }),
        );
        const envelope = {
          tool: ACTION_CANCEL_TOOL,
          operation: actionCancelContract.operationId,
          ...outcome,
        };
        return toolResult(envelope, operationText(envelope));
      },
    ),
    defineTool(
      EMERGENCY_STOP_TOOL,
      {
        description: EMERGENCY_STOP_DESCRIPTION,
        inputSchema: EmergencyStopInputSchema,
        outputSchema: EmergencyStopEnvelopeSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async (input, context) => {
        const outcome = await withRuntime(config, descriptions, context.mcpReq.signal, (client) =>
          runOperation({
            tool: EMERGENCY_STOP_TOOL,
            client,
            ...keyedChange(operations.emergency.stop, KEYED_CALLS[EMERGENCY_STOP_TOOL], input),
            next: emergencyStopNext,
            refusedNext: emergencyStopRefusedNext,
          }),
        );
        const envelope = {
          tool: EMERGENCY_STOP_TOOL,
          operation: emergencyStopContract.operationId,
          ...outcome,
        };
        return toolResult(envelope, operationText(envelope));
      },
    ),
    defineTool(
      OWNER_OFFER_ACCEPT_TOOL,
      {
        description: OWNER_OFFER_ACCEPT_DESCRIPTION,
        inputSchema: ownerAssociationOfferAcceptContract.input,
        outputSchema: OwnerOfferAcceptEnvelopeSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async (input, context) => {
        const outcome = await withRuntime(config, descriptions, context.mcpReq.signal, (client) =>
          runOperation({
            tool: OWNER_OFFER_ACCEPT_TOOL,
            client,
            operation: operations.owner.acceptOffer,
            asked: input,
            lost: (_sent, reason) => repeatableResponseLost(reason),
            next: () => null,
          }),
        );
        const envelope = {
          tool: OWNER_OFFER_ACCEPT_TOOL,
          operation: ownerAssociationOfferAcceptContract.operationId,
          ...outcome,
        };
        return toolResult(envelope, operationText(envelope));
      },
    ),
    defineTool(
      APP_CARD_ANSWER_TOOL,
      {
        description: APP_CARD_ANSWER_DESCRIPTION,
        inputSchema: AppCardAnswerSchema,
        outputSchema: AppCardAnswerEnvelopeSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: true,
        },
        _meta: { ui: { ...APP_CARD_TOOL_UI, visibility: ['app'] } },
      },
      async (input, context) => {
        const envelope = await answeredAppCard(input, context);
        return toolResult(envelope, envelope);
      },
    ),
  ];
  return {
    tools,
    definition: (name) => {
      const found = tools.find((tool) => tool.description.name === name);
      if (found === undefined) throw new Error(`Stendar's MCP server defines no tool ${name}.`);
      return found;
    },
    verifyRequestState: (state, context) => cardStates.verify(state, context),
  };
}

export function createMCPServer(config: MCPServerConfig): McpServer {
  const { maxToolInputElements } = config;
  const server: McpServer = new McpServer(serverIdentity(config), {
    ...serverOptions,
    ...(maxToolInputElements === undefined ? {} : { maxToolInputElements }),
    instructions: SERVER_INSTRUCTIONS,
    requestState: { verify: (state, context) => toolSet.verifyRequestState(state, context) },
  });
  const toolSet = createToolSet(server, config);
  registerTools(server, toolSet.tools, (name) => Promise.resolve(toolSet.definition(name)));
  registerApprovalCard(server, () => APP_CARD_HTML);
  return server;
}

export const toolListing = (): ToolListing => {
  const server = new McpServer(serverIdentity({}), serverOptions);
  const { tools } = createToolSet(server, {
    credentialName: undefined,
    platform: process.platform,
    env: {},
  });
  return {
    instructions: SERVER_INSTRUCTIONS,
    tools: tools.map(({ description, inputSchema, outputSchema }) => ({
      ...description,
      inputSchema: inputSchema(),
      outputSchema: outputSchema(),
    })),
  };
};
