import { describe, expect, it } from 'vitest';
import {
  EmergencyAuthorityProposalSchema,
  EmergencyCapabilitySchema,
  EmergencyScopeSchema,
  derivedSelfStopAllowed,
  emergencyGrantId,
  emergencyRestrictionId,
  emergencyScopeKey,
  grantCovers,
  placeUnderScope,
  scopesOver,
  type EmergencyActionSubject,
  type EmergencyScope,
} from '@stendar/control/authority/emergency';

const agentA = { principalKind: 'agent' as const, principalId: 'nhp_agent_a' };
const agentB = { principalKind: 'agent' as const, principalId: 'nhp_agent_b' };

const selfScope = (principal: {
  readonly principalKind: 'agent' | 'automation';
  readonly principalId: string;
}) => ({ kind: 'self' as const, ...principal });
const workspaceScope = (workspaceId: string) => ({ kind: 'workspace' as const, workspaceId });
const connectorScope = (bindingId: string) => ({ kind: 'connector' as const, bindingId });
const globalScope = { kind: 'global' as const };

const action = (overrides: Partial<EmergencyActionSubject> = {}): EmergencyActionSubject => ({
  workspaceId: 'default',
  bindingId: 'verification-venue',
  ...agentA,
  ...overrides,
});

describe('emergency scopes', () => {
  it('scope keys use the canonical self, workspace, connector, and global strings', () => {
    expect(emergencyScopeKey(selfScope(agentA))).toBe('self:agent:nhp_agent_a');
    expect(
      emergencyScopeKey(selfScope({ principalKind: 'automation', principalId: 'nhp_robot' })),
    ).toBe('self:automation:nhp_robot');
    expect(emergencyScopeKey(workspaceScope('default'))).toBe('workspace:default');
    expect(emergencyScopeKey(connectorScope('verification-venue'))).toBe(
      'connector:verification-venue',
    );
    expect(emergencyScopeKey(globalScope)).toBe('global');
  });

  it('a workspace whose identifier is global keys apart from the global scope', () => {
    expect(emergencyScopeKey(workspaceScope('global'))).not.toBe(emergencyScopeKey(globalScope));
  });

  it('the scope schema accepts exactly the self, workspace, connector, and global variants', () => {
    for (const scope of [
      selfScope(agentA),
      selfScope({ principalKind: 'automation', principalId: 'nhp_robot' }),
      workspaceScope('default'),
      connectorScope('verification-venue'),
      globalScope,
    ]) {
      expect(EmergencyScopeSchema.parse(scope)).toEqual(scope);
    }
    for (const value of [
      { kind: 'pairing', pairingId: 'pair_1' },
      { kind: 'self', principalKind: 'human', principalId: 'human_1' },
      { kind: 'self', principalKind: 'agent' },
      { kind: 'workspace', workspaceId: '' },
      { kind: 'connector', bindingId: 'binding\nwith-newline' },
      { kind: 'global', workspaceId: 'default' },
      'global',
      null,
    ]) {
      expect(EmergencyScopeSchema.safeParse(value).success, JSON.stringify(value)).toBe(false);
    }
  });

  it('the capability schema accepts only stop and resume', () => {
    expect(EmergencyCapabilitySchema.parse('stop')).toBe('stop');
    expect(EmergencyCapabilitySchema.parse('resume')).toBe('resume');
    for (const value of ['kill', 'self_stop', 'STOP', '']) {
      expect(EmergencyCapabilitySchema.safeParse(value).success, value).toBe(false);
    }
  });

  it('restriction and grant identifiers require their generated prefix and 32 lowercase hex digits', () => {
    const hex = '0123456789abcdef0123456789abcdef';
    expect(emergencyRestrictionId(`emr_${hex}`)).toBe(`emr_${hex}`);
    expect(emergencyGrantId(`emg_${hex}`)).toBe(`emg_${hex}`);
    for (const value of [`emg_${hex}`, `emr_${hex.toUpperCase()}`, `emr_${hex}0`, 'emr_']) {
      expect(() => emergencyRestrictionId(value), value).toThrow(TypeError);
    }
    for (const value of [`emr_${hex}`, `emg_${hex.slice(1)}`, ` emg_${hex}`]) {
      expect(() => emergencyGrantId(value), value).toThrow(TypeError);
    }
  });
});

describe('emergency restriction applicability', () => {
  const read = <A>(value: A) => ({ kind: 'read' as const, value });
  const unreadable = { kind: 'unreadable' } as const;
  const stored = (subject: EmergencyActionSubject) => ({
    workspaceId: read(subject.workspaceId),
    principalKind: read(subject.principalKind),
    principalId: read(subject.principalId),
    readBindingId: () => read(subject.bindingId),
  });

  it.each([
    [
      'everything',
      { kind: 'global' },
      { workspaceId: unreadable, principalId: unreadable },
      'inside',
    ],
    ['its workspace', workspaceScope('default'), { workspaceId: unreadable }, 'unknown'],
    ['its workspace', workspaceScope('default'), { principalId: unreadable }, 'inside'],
    ['its agent', selfScope(agentA), { principalId: unreadable }, 'unknown'],
    ['its agent', selfScope(agentA), { workspaceId: unreadable }, 'inside'],
    [
      'its agent',
      selfScope(agentA),
      { principalKind: unreadable, principalId: read('someone-else') },
      'outside',
    ],
    [
      'its connector',
      connectorScope('verification-venue'),
      { readBindingId: () => unreadable },
      'unknown',
    ],
    [
      'its connector',
      connectorScope('verification-venue'),
      { principalId: unreadable, workspaceId: unreadable },
      'inside',
    ],
  ] as const)(
    'places an action under a stop of %s by the facts that can be read',
    (_name, scope, damage, place) => {
      expect(placeUnderScope(scope, { ...stored(action()), ...damage })).toBe(place);
    },
  );

  const restrictionAppliesTo = (scope: EmergencyScope, subject: EmergencyActionSubject) => {
    const isListed = scopesOver(subject).map(emergencyScopeKey).includes(emergencyScopeKey(scope));
    expect(placeUnderScope(scope, stored(subject))).toBe(isListed ? 'inside' : 'outside');
    return isListed;
  };

  it('a global restriction applies to every action', () => {
    expect(restrictionAppliesTo(globalScope, action())).toBe(true);
    expect(
      restrictionAppliesTo(
        globalScope,
        action({ workspaceId: 'other', bindingId: 'other-venue', ...agentB }),
      ),
    ).toBe(true);
  });

  it('a workspace restriction applies only to actions in that workspace', () => {
    expect(restrictionAppliesTo(workspaceScope('default'), action())).toBe(true);
    expect(restrictionAppliesTo(workspaceScope('default'), action({ workspaceId: 'other' }))).toBe(
      false,
    );
  });

  it('a connector restriction applies to actions on its execution binding and not on another binding', () => {
    const restriction = connectorScope('verification-venue');
    expect(restrictionAppliesTo(restriction, action())).toBe(true);
    expect(restrictionAppliesTo(restriction, action({ bindingId: 'other-venue' }))).toBe(false);
  });

  it('a self restriction applies only to actions its own principal proposed', () => {
    const restriction = selfScope(agentA);
    expect(restrictionAppliesTo(restriction, action())).toBe(true);
    expect(restrictionAppliesTo(restriction, action(agentB))).toBe(false);
    expect(
      restrictionAppliesTo(
        restriction,
        action({ principalKind: 'automation', principalId: agentA.principalId }),
      ),
    ).toBe(false);
    expect(
      restrictionAppliesTo(
        restriction,
        action({ principalKind: 'human', principalId: agentA.principalId }),
      ),
    ).toBe(false);
  });
});

describe('emergency grant coverage', () => {
  const targets: readonly EmergencyScope[] = [
    selfScope(agentA),
    workspaceScope('default'),
    connectorScope('verification-venue'),
    globalScope,
  ];
  const covers = (grantScope: EmergencyScope, targetScope: EmergencyScope): boolean =>
    targetScope.kind === 'self'
      ? grantCovers({ grantScope, targetScope, principalWorkspaceId: 'default' })
      : grantCovers({ grantScope, targetScope });

  it('a global grant covers every scope', () => {
    for (const target of targets) {
      expect(covers(globalScope, target), target.kind).toBe(true);
    }
  });

  it('a workspace grant covers that workspace and a self scope in it, and not a connector or global scope', () => {
    const grant = workspaceScope('default');
    expect(covers(grant, workspaceScope('default'))).toBe(true);
    expect(covers(grant, selfScope(agentA))).toBe(true);
    expect(covers(grant, connectorScope('verification-venue'))).toBe(false);
    expect(covers(grant, globalScope)).toBe(false);
  });

  it('a workspace grant covers neither another workspace nor a self scope in another workspace', () => {
    const grant = workspaceScope('default');
    expect(covers(grant, workspaceScope('other'))).toBe(false);
    expect(
      grantCovers({
        grantScope: grant,
        targetScope: selfScope(agentA),
        principalWorkspaceId: 'other',
      }),
    ).toBe(false);
  });

  it('a connector grant covers only its own binding', () => {
    const grant = connectorScope('verification-venue');
    expect(covers(grant, connectorScope('verification-venue'))).toBe(true);
    expect(covers(grant, connectorScope('other-venue'))).toBe(false);
    expect(covers(grant, selfScope(agentA))).toBe(false);
    expect(covers(grant, workspaceScope('default'))).toBe(false);
    expect(covers(grant, globalScope)).toBe(false);
  });

  it('a global or self grant covers a self scope when the principal workspace is unknown, and a workspace or connector grant does not', () => {
    const target = selfScope(agentA);
    expect(grantCovers({ grantScope: globalScope, targetScope: target })).toBe(true);
    expect(grantCovers({ grantScope: selfScope(agentA), targetScope: target })).toBe(true);
    expect(grantCovers({ grantScope: selfScope(agentB), targetScope: target })).toBe(false);
    expect(grantCovers({ grantScope: workspaceScope('default'), targetScope: target })).toBe(false);
    expect(
      grantCovers({ grantScope: connectorScope('verification-venue'), targetScope: target }),
    ).toBe(false);
  });

  it('a self grant covers only the same principal self scope', () => {
    const grant = selfScope(agentA);
    expect(covers(grant, selfScope(agentA))).toBe(true);
    expect(covers(grant, selfScope(agentB))).toBe(false);
    expect(
      covers(grant, selfScope({ principalKind: 'automation', principalId: agentA.principalId })),
    ).toBe(false);
    expect(covers(grant, workspaceScope('default'))).toBe(false);
    expect(covers(grant, globalScope)).toBe(false);
  });
});

describe('derived self-stop', () => {
  it('an agent with self-stop enabled may stop its own self scope', () => {
    expect(
      derivedSelfStopAllowed({
        principal: agentA,
        targetScope: selfScope(agentA),
        selfStopEnabled: true,
      }),
    ).toBe(true);
  });

  it('an automation with self-stop enabled may stop its own self scope', () => {
    const automation = { principalKind: 'automation' as const, principalId: 'nhp_robot' };
    expect(
      derivedSelfStopAllowed({
        principal: automation,
        targetScope: selfScope(automation),
        selfStopEnabled: true,
      }),
    ).toBe(true);
  });

  it('an agent may not stop another principal self scope, the workspace, a connector, or global', () => {
    for (const targetScope of [
      selfScope(agentB),
      selfScope({ principalKind: 'automation', principalId: agentA.principalId }),
      workspaceScope('default'),
      connectorScope('verification-venue'),
      globalScope,
    ]) {
      expect(
        derivedSelfStopAllowed({ principal: agentA, targetScope, selfStopEnabled: true }),
        emergencyScopeKey(targetScope),
      ).toBe(false);
    }
  });

  it('an agent whose self-stop setting is disabled may not stop anything', () => {
    expect(
      derivedSelfStopAllowed({
        principal: agentA,
        targetScope: selfScope(agentA),
        selfStopEnabled: false,
      }),
    ).toBe(false);
  });

  it('a human never gets derived self-stop', () => {
    const human = { principalKind: 'human' as const, principalId: 'human_1' };
    for (const targetScope of [
      selfScope({ principalKind: 'agent', principalId: human.principalId }),
      workspaceScope('default'),
      globalScope,
    ]) {
      expect(
        derivedSelfStopAllowed({ principal: human, targetScope, selfStopEnabled: true }),
        emergencyScopeKey(targetScope),
      ).toBe(false);
    }
  });
});

describe('emergency authority proposal', () => {
  it('accepts a stop or resume grant request at any emergency scope', () => {
    for (const capability of ['stop', 'resume'] as const) {
      for (const scope of [
        selfScope(agentA),
        workspaceScope('default'),
        connectorScope('verification-venue'),
        globalScope,
      ]) {
        const proposal = { kind: 'grant_emergency_authority', capability, scope };
        expect(EmergencyAuthorityProposalSchema.parse(proposal)).toEqual(proposal);
      }
    }
  });

  it('names no holder, because the requesting human is the holder', () => {
    for (const field of [
      { holderId: 'human_2' },
      { holder: { kind: 'human', id: 'human_2' } },
      { principalId: 'nhp_agent_a' },
    ]) {
      expect(
        EmergencyAuthorityProposalSchema.safeParse({
          kind: 'grant_emergency_authority',
          capability: 'stop',
          scope: globalScope,
          ...field,
        }).success,
        JSON.stringify(field),
      ).toBe(false);
    }
  });

  it('rejects another kind, an unknown capability, or a missing or malformed scope', () => {
    for (const value of [
      { kind: 'grant_emergency', capability: 'stop', scope: globalScope },
      { kind: 'grant_emergency_authority', capability: 'pause', scope: globalScope },
      { kind: 'grant_emergency_authority', capability: 'stop' },
      { kind: 'grant_emergency_authority', capability: 'stop', scope: { kind: 'pairing' } },
      { kind: 'grant_emergency_authority', capability: 'stop', scope: 'global' },
    ]) {
      expect(EmergencyAuthorityProposalSchema.safeParse(value).success, JSON.stringify(value)).toBe(
        false,
      );
    }
  });
});
