import {
  emergencyScopeKey,
  type EmergencyPrincipal,
  type StoredEmergencyScope,
} from '@stendar/control/authority/emergency';
import type { VerifiedPrincipalContext } from '@stendar/control/contracts/domain-envelopes';
import type { AttemptedRead } from '@stendar/control/resources';
import type { DoctorCauseRow, DoctorPartSource, DoctorStep } from '@stendar/control/doctor';
import { Effect } from 'effect';

export type EmergencyStopsReader = (principal: VerifiedPrincipalContext) => Effect.Effect<
  {
    readonly restrictions: readonly {
      readonly scopeKey: string;
      readonly record: AttemptedRead<{ readonly actor: Pick<EmergencyPrincipal, 'principalKind'> }>;
    }[];
    readonly unreadableScopes: readonly StoredEmergencyScope[];
  },
  unknown
>;

type PlacedBy = EmergencyPrincipal['principalKind'];

const causes = {
  human: 'stop_by_human',
  agent: 'stop_by_agent',
  automation: 'stop_by_automation',
} as const satisfies Readonly<Record<PlacedBy, string>>;

const resume: DoctorStep = {
  text: 'Run `stendar emergency resume --scope <scope>` when you want work to continue.',
  secret: false,
  reverses: true,
  placeholders: { '<scope>': 'subjectId' },
};

const row = (placedBy: PlacedBy): DoctorCauseRow => ({
  partKind: 'emergency_stop',
  cause: causes[placedBy],
  needsAction: placedBy !== 'human',
  step: resume,
  agent: { kind: 'any' },
});

const unreadable = {
  scope: 'stop_unreadable',
  everything: 'stop_scope_unreadable',
} as const;

const rows: readonly DoctorCauseRow[] = [
  row('human'),
  row('agent'),
  row('automation'),
  {
    partKind: 'emergency_stop',
    cause: unreadable.scope,
    needsAction: true,
    step: {
      text: 'Run `stendar emergency stop --scope <scope>` to record the stop again. Resume it when you want work to continue.',
      secret: false,
      reverses: true,
      placeholders: { '<scope>': 'subjectId' },
    },
    agent: { kind: 'any' },
  },
  {
    partKind: 'emergency_stop',
    cause: unreadable.everything,
    needsAction: true,
    step: null,
    agent: { kind: 'any' },
  },
];

export const makeDoctorEmergencyStopPart = (input: {
  readonly readEmergencyStops: EmergencyStopsReader;
}): DoctorPartSource => ({
  rows,
  notShown: {
    emergency_stop: {
      text: 'Run `stendar emergency list` to see every emergency stop.',
      secret: false,
      reverses: false,
    },
  },
  read: async (principal) => {
    const listed = await Effect.runPromise(input.readEmergencyStops(principal));
    return [
      ...listed.restrictions.map((restriction) => ({
        cause:
          restriction.record.kind === 'read'
            ? causes[restriction.record.fact.actor.principalKind]
            : unreadable.scope,
        state: 'stopped',
        subjectId: restriction.scopeKey,
      })),
      ...listed.unreadableScopes.map((scope) =>
        scope === 'unreadable'
          ? { cause: unreadable.everything, state: 'unreadable' }
          : { cause: unreadable.scope, state: 'unreadable', subjectId: emergencyScopeKey(scope) },
      ),
    ];
  },
});
