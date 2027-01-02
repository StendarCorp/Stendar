import {
  invocationOutcome,
  type InvocationOutcome,
  type OperationContract,
} from '@stendar/control/contracts';
import { z } from 'zod';

type StateEffect = OperationContract['stateEffect']['kind'];

export type AnyContract = Omit<OperationContract, 'input' | 'output' | 'stateEffect'> & {
  readonly input: z.ZodType;
  readonly output: z.ZodType;
  readonly stateEffect: { readonly kind: StateEffect };
};

export type ReadContract = AnyContract & { readonly stateEffect: { readonly kind: 'read' } };

export type ChangeContract = AnyContract & {
  readonly stateEffect: { readonly kind: Exclude<StateEffect, 'read'> };
};

export type OutputOf<Contract extends AnyContract> = z.output<Contract['output']>;

type Unbranded<Value> = Value extends string
  ? Value extends { readonly [z.$brand]: unknown }
    ? string
    : Value
  : Value extends number
    ? Value extends { readonly [z.$brand]: unknown }
      ? number
      : Value
    : Value extends readonly (infer Item)[]
      ? readonly Unbranded<Item>[]
      : Value extends object
        ? { readonly [Name in keyof Value]: Unbranded<Value[Name]> }
        : Value;

export const mintedFields = ['idempotencyKey', 'callerRequestId'] as const;

type Unminted<Input> = Input extends unknown ? Omit<Input, (typeof mintedFields)[number]> : never;

export type Asked<Contract extends AnyContract> = Unbranded<Unminted<z.output<Contract['input']>>>;

type FieldReason =
  | 'not-repeated'
  | 'guards-the-change'
  | 'proves-the-caller'
  | 'selects-the-page'
  | 'answered-with-the-current-value'
  | 'counts-from-the-daemon-clock';

type NamesOf<Value> = Value extends unknown
  ? string extends keyof Value
    ? never
    : keyof Value & string
  : never;

type FieldOf<Value, Name extends string> = Value extends unknown
  ? Name extends keyof Value
    ? Value[Name]
    : undefined
  : never;

type Comparison<Contract extends AnyContract, Output, Name extends string> = (
  value: FieldOf<Asked<Contract>, Name>,
  output: Output,
  asked: Asked<Contract>,
) => boolean;

interface FieldChecks<Contract extends AnyContract, Output> {
  readonly asked: {
    readonly [Name in NamesOf<Asked<Contract>>]: Comparison<Contract, Output, Name> | FieldReason;
  };
  readonly itself?: (output: Output) => boolean;
}

type PlainResultField = 'kind' | 'reason' | 'limit' | 'fieldIssues' | 'clock' | 'retryable';

type KindCheck<Contract extends AnyContract, Output> =
  | FieldChecks<Contract, Output>
  | ([NamesOf<Asked<Contract>>] extends [never] ? 'asks-about-no-subject' : never)
  | ([Exclude<NamesOf<Output>, PlainResultField>] extends [never] ? 'names-no-subject' : never);

type KindOf<Output> = Output extends { readonly kind: infer Kind extends string } ? Kind : never;

type ResultOf<Output, Kind extends string> = Output extends { readonly kind: infer Kinds }
  ? Kind extends Kinds
    ? Output
    : never
  : never;

export type AnswerChecks<Contract extends AnyContract> = [KindOf<OutputOf<Contract>>] extends [
  never,
]
  ? { readonly answer: KindCheck<Contract, OutputOf<Contract>> }
  : {
      readonly [Kind in KindOf<OutputOf<Contract>>]: KindCheck<
        Contract,
        ResultOf<OutputOf<Contract>, Kind>
      >;
    };

export type AcceptedAnswer<Output> =
  | { readonly kind: 'accepted'; readonly output: Output; readonly outcome: InvocationOutcome }
  | { readonly kind: 'breaks-contract'; readonly cause: unknown }
  | { readonly kind: 'answers-something-else'; readonly cause?: unknown };

interface AnyComparison {
  compare(value: unknown, output: unknown, asked: unknown): boolean;
  agrees(output: unknown): boolean;
}

interface AnyFieldChecks {
  readonly asked: Readonly<Record<string, AnyComparison['compare'] | string>>;
  readonly itself?: AnyComparison['agrees'];
}

type AnyChecks = Readonly<Record<string, AnyFieldChecks | string>>;

const KindedSchema = z.object({ kind: z.string() });
const FieldsSchema = z.record(z.string(), z.unknown());

const answersTheRequest = (checks: AnyChecks, asked: unknown, output: unknown): boolean => {
  const kind = KindedSchema.safeParse(output).data?.kind ?? 'answer';
  const check = Object.hasOwn(checks, kind) ? checks[kind] : undefined;
  if (check === undefined) throw new TypeError(`no check covers the result kind ${kind}`);
  if (typeof check === 'string') return true;
  const fields = FieldsSchema.parse(asked);
  return (
    (check.itself?.(output) ?? true) &&
    Object.entries(check.asked).every(
      ([name, compare]) => typeof compare === 'string' || compare(fields[name], output, asked),
    )
  );
};

const answersFor = (
  contract: AnyContract,
  checks: AnyChecks,
  asked: unknown,
  answer: unknown,
): AcceptedAnswer<unknown> => {
  const parsed = contract.output.safeParse(answer);
  if (!parsed.success) return { kind: 'breaks-contract', cause: parsed.error };
  try {
    if (!answersTheRequest(checks, asked, parsed.data)) return { kind: 'answers-something-else' };
  } catch (cause) {
    return { kind: 'answers-something-else', cause };
  }
  return {
    kind: 'accepted',
    output: parsed.data,
    outcome: invocationOutcome(contract.resultOutcomes, parsed.data),
  };
};

type Accept<Contract extends AnyContract> = (
  asked: unknown,
  answer: unknown,
) => AcceptedAnswer<OutputOf<Contract>>;

type Ask<Contract extends AnyContract> = (fields: object) => Asked<Contract>;

const mintedLater = Object.fromEntries(
  mintedFields.map((field) => [field, 'minted-by-the-client']),
);

const askedFrom =
  ({ execution, input }: AnyContract) =>
  (fields: object): Asked<AnyContract> => {
    if (execution.kind !== 'durable') return FieldsSchema.parse(input.parse(fields));
    const complete = FieldsSchema.parse(input.parse({ ...fields, ...mintedLater }));
    return Object.fromEntries(
      Object.entries(complete).filter(([field]) => !Object.hasOwn(mintedLater, field)),
    );
  };

export class ClientOperation<Contract extends AnyContract> {
  readonly #accept: Accept<Contract>;
  readonly #ask: Ask<Contract>;
  public readonly contract: Contract;
  public readonly checks: unknown;
  public readonly alwaysSent: boolean;

  public constructor(
    contract: Contract,
    checks: unknown,
    alwaysSent: boolean,
    accept: Accept<Contract>,
    ask: Ask<Contract>,
  ) {
    this.contract = contract;
    this.checks = checks;
    this.alwaysSent = alwaysSent;
    this.#accept = accept;
    this.#ask = ask;
  }

  public ask(fields: object): Asked<Contract> {
    return this.#ask(fields);
  }

  public accept(asked: Asked<Contract>, answer: unknown): AcceptedAnswer<OutputOf<Contract>> {
    return this.#accept(asked, answer);
  }

  public acceptInput(input: unknown, answer: unknown): AcceptedAnswer<OutputOf<Contract>> {
    const asked = this.contract.input.safeParse(input);
    return asked.success
      ? this.#accept(asked.data, answer)
      : { kind: 'breaks-contract', cause: asked.error };
  }
}

export type AnyClientOperation = ClientOperation<AnyContract>;

interface ClientOperationOptions {
  readonly alwaysSent?: boolean;
}

export function clientOperation<const Contract extends ReadContract | ChangeContract>(
  contract: Contract,
  checks: AnswerChecks<Contract>,
  options?: ClientOperationOptions,
): ClientOperation<Contract>;
export function clientOperation(
  contract: AnyContract,
  checks: AnyChecks,
  { alwaysSent = false }: ClientOperationOptions = {},
): AnyClientOperation {
  return new ClientOperation<AnyContract>(
    contract,
    checks,
    alwaysSent,
    (asked, answer) => answersFor(contract, checks, asked, answer),
    askedFrom(contract),
  );
}
