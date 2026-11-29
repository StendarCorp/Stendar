import type { VerifiedPrincipalContext } from '../contracts/domain-envelopes.js';

export const DOCTOR_SECRET_STEP_TEXT =
  'Run this yourself in a terminal. Never give the login passphrase, the unlock passphrase, or a key to an agent.';

export const DOCTOR_AGENT_FINAL_LINE =
  'Some parts are visible only to a human. A human runs `stendar doctor` to see them.';

export const DOCTOR_PART_STATE_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
export const DOCTOR_PART_SUBJECT_MAXIMUM_LENGTH = 128;

export type DoctorAgentVisibility =
  | { readonly kind: 'any' }
  | { readonly kind: 'scope'; readonly scope: string }
  | { readonly kind: 'none' };

export interface DoctorPart {
  readonly kind: string;
  readonly subjectId?: string;
  readonly subjectLabel?: string;
  readonly state: string;
  readonly cause: string;
  readonly needsAction: boolean;
  readonly count?: number;
  readonly ageSeconds?: number;
  readonly step?: string;
}

export type DoctorPartObservation = Pick<
  DoctorPart,
  'cause' | 'state' | 'subjectId' | 'subjectLabel' | 'count' | 'ageSeconds'
>;

export type DoctorPlaceholderField = Exclude<keyof DoctorPartObservation, 'cause'>;

export interface DoctorStep {
  readonly text: string;
  readonly secret: boolean;
  readonly reverses: boolean;
  readonly placeholders?: Readonly<Record<string, DoctorPlaceholderField>>;
}

export interface DoctorCauseRow {
  readonly partKind: string;
  readonly cause: string;
  readonly needsAction: boolean;
  readonly step: DoctorStep | null;
  readonly agent: DoctorAgentVisibility;
}

export interface DoctorPartSource {
  readonly rows: readonly DoctorCauseRow[];
  readonly read: (principal: VerifiedPrincipalContext) => Promise<readonly DoctorPartObservation[]>;
}

export type DoctorReport =
  | { readonly view: 'human'; readonly parts: readonly DoctorPart[] }
  | {
      readonly view: 'agent';
      readonly parts: readonly DoctorPart[];
      readonly finalLine: typeof DOCTOR_AGENT_FINAL_LINE;
    };

export const doctorRowsByCause = (
  rows: readonly DoctorCauseRow[],
): ReadonlyMap<string, DoctorCauseRow> => {
  const byCause = new Map<string, DoctorCauseRow>();
  for (const row of rows) {
    if (byCause.has(row.cause)) {
      throw new Error(`doctor cause ${row.cause} is declared by more than one row`);
    }
    byCause.set(row.cause, row);
  }
  return byCause;
};

const escapeForRegExp = (text: string): string => text.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&');

const filledStep = (cause: string, step: DoctorStep, part: DoctorPart): string => {
  const values = new Map(
    Object.entries(step.placeholders ?? {}).map(([token, field]) => {
      const value = part[field];
      if (value === undefined) {
        throw new TypeError(`doctor cause ${cause} has no ${field} for its step`);
      }
      return [token, String(value)];
    }),
  );
  const tokens = [...values.keys()]
    .toSorted((left, right) => right.length - left.length)
    .map(escapeForRegExp);
  const filled =
    tokens.length === 0
      ? step.text
      : step.text.replaceAll(
          new RegExp(tokens.join('|'), 'g'),
          (token) => values.get(token) ?? token,
        );
  return step.secret ? `${filled} ${DOCTOR_SECRET_STEP_TEXT}` : filled;
};

const fitsSubject = (value: unknown): boolean =>
  typeof value !== 'string' ||
  (value.length > 0 && value.length <= DOCTOR_PART_SUBJECT_MAXIMUM_LENGTH);

const checkObservation = (observation: DoctorPartObservation): void => {
  if (typeof observation.state === 'string' && !DOCTOR_PART_STATE_PATTERN.test(observation.state)) {
    throw new TypeError(
      `doctor cause ${observation.cause} reports a state that is not lowercase letters, digits, _ or -`,
    );
  }
  if (!fitsSubject(observation.subjectId) || !fitsSubject(observation.subjectLabel)) {
    throw new TypeError(
      `doctor cause ${observation.cause} reports a subject longer than ${DOCTOR_PART_SUBJECT_MAXIMUM_LENGTH} characters or empty`,
    );
  }
};

export const renderDoctorPart = (
  row: DoctorCauseRow,
  observation: DoctorPartObservation,
  view: DoctorReport['view'],
): DoctorPart => {
  checkObservation(observation);
  const part: DoctorPart = {
    kind: row.partKind,
    ...observation,
    cause: row.cause,
    needsAction: row.needsAction,
  };
  const step = view === 'agent' && row.step?.reverses === true ? null : row.step;
  return step === null ? part : { ...part, step: filledStep(row.cause, step, part) };
};
