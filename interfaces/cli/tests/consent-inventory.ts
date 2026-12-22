export interface ConsentRouteStep {
  readonly file: string;
  readonly scope: string;
  readonly when?: string;
}

export interface ConsentSite {
  readonly site: string;
  readonly row: string;
  readonly asks: string;
  readonly proposalKind?: string;
  readonly route: readonly ConsentRouteStep[];
  readonly coveredInProcessBy?: string;
}

const requestsDecide: ConsentRouteStep = {
  file: 'integration/curated.ts',
  scope: 'requestsDecide',
};

const acceptanceTerms: ConsentRouteStep = {
  file: 'integration/curated.ts',
  scope: 'confirmAcceptanceTerms',
};

const requestAcceptance: readonly ConsentRouteStep[] = [
  { file: 'integration/terms-confirmation.ts', scope: 'confirmRequestAcceptance' },
  { file: 'integration/terms-confirmation.ts', scope: 'confirmTerms' },
  { file: 'integration/terms-confirmation.ts', scope: 'askTerms' },
];

const requestTermsSite = (site: string, row: string, proposalKind: string): ConsentSite => ({
  site,
  row,
  asks: `requests decide --accept on a ${proposalKind} request`,
  proposalKind,
  route: [
    requestsDecide,
    acceptanceTerms,
    {
      file: 'integration/curated-request-terms.ts',
      scope: 'confirmRequestTermsAcceptance',
      when: proposalKind,
    },
    ...requestAcceptance,
  ],
});

const standingAuthorizationInterrupt: ConsentRouteStep = {
  file: 'integration/standing-authorization-interrupt.ts',
  scope: 'standingAuthorizationPermissionInterrupt',
};

const confirmStepsAtTerminal: readonly ConsentRouteStep[] = [
  { file: 'integration/curated.ts', scope: 'confirmSteps' },
  { file: 'integration/curated.ts', scope: 'confirmedAtTerminal' },
];

const decisionSettingsConsent: readonly ConsentRouteStep[] = [
  { file: 'integration/decision-settings.ts', scope: 'changeDecisionSettings' },
  { file: 'integration/decision-settings.ts', scope: 'weaknessAccepted' },
  ...confirmStepsAtTerminal,
];

const setupChoice = (site: string, asks: string, when: string): ConsentSite => ({
  site,
  row: 'A14',
  asks,
  route: [
    { file: 'integration/ceremony.ts', scope: 'executeSetup' },
    { file: 'integration/ceremony.ts', scope: 'promptChoices' },
    { file: 'integration/ceremony.ts', scope: 'readChoice', when },
  ],
});

const setupProfileRoute: readonly ConsentRouteStep[] = [
  { file: 'integration/ceremony.ts', scope: 'executeSetupForProfile' },
  { file: 'integration/ceremony.ts', scope: 'executeSameAccountSetup' },
  { file: 'integration/ceremony.ts', scope: 'chooseInstallProfile' },
];

export const consentSites: readonly ConsentSite[] = [
  requestTermsSite('emergency', 'A1', 'grant_emergency_authority'),
  requestTermsSite('policy', 'A2', 'change_policy'),
  requestTermsSite('credential-issue', 'A3', 'issue_credential'),
  requestTermsSite('credential-scopes', 'A4', 'change_credential_scopes'),
  requestTermsSite('route-management', 'A5', 'change_route_management_grant'),
  {
    site: 'capability-controls-accept',
    row: 'A6',
    asks: 'requests decide --accept on a change_capability_controls request',
    proposalKind: 'change_capability_controls',
    route: [
      requestsDecide,
      acceptanceTerms,
      {
        file: 'integration/curated-capability-controls.ts',
        scope: 'confirmCapabilityControlsAcceptance',
        when: 'change_capability_controls',
      },
      ...requestAcceptance,
    ],
  },
  {
    site: 'capability-controls-enable-live',
    row: 'A7',
    asks: 'capability-controls enable-live',
    route: [
      { file: 'integration/curated-capability-controls.ts', scope: 'enableLive' },
      { file: 'integration/curated-capability-controls.ts', scope: 'confirm' },
      { file: 'integration/terms-confirmation.ts', scope: 'confirmTerms' },
      { file: 'integration/terms-confirmation.ts', scope: 'askTerms' },
    ],
  },
  {
    site: 'valuation',
    row: 'A8',
    asks: 'requests decide --accept on a change_valuation_settings request',
    proposalKind: 'change_valuation_settings',
    route: [
      requestsDecide,
      acceptanceTerms,
      {
        file: 'integration/curated-valuation.ts',
        scope: 'confirmValuationAcceptance',
        when: 'change_valuation_settings',
      },
      ...requestAcceptance,
    ],
  },
  {
    site: 'standing-authorization-accept',
    row: 'A9',
    asks: 'requests decide --accept on a create_standing_authorization request',
    proposalKind: 'create_standing_authorization',
    route: [
      requestsDecide,
      acceptanceTerms,
      {
        file: 'integration/terms-confirmation.ts',
        scope: 'confirmStandingAuthorizationAcceptance',
        when: 'create_standing_authorization',
      },
      standingAuthorizationInterrupt,
    ],
  },
  {
    site: 'standing-authorization-request',
    row: 'A10',
    asks: 'standing-authorizations request',
    route: [
      {
        file: 'integration/curated-standing-authorizations.ts',
        scope: 'requestStandingAuthorization',
      },
      {
        file: 'integration/curated-standing-authorizations.ts',
        scope: 'confirmStandingAuthorizationCreation',
      },
      standingAuthorizationInterrupt,
    ],
  },
  {
    site: 'telegram-connect',
    row: 'A11',
    asks: 'messaging telegram connect',
    route: [
      { file: 'integration/curated-messaging.ts', scope: 'connect' },
      { file: 'integration/curated-messaging.ts', scope: 'accountConfirmed' },
      ...confirmStepsAtTerminal,
    ],
  },
  {
    site: 'telegram-decisions',
    row: 'A12',
    asks: 'messaging telegram decisions',
    route: [
      { file: 'integration/curated-messaging.ts', scope: 'decisions' },
      ...decisionSettingsConsent,
    ],
  },
  {
    site: 'relay-decisions',
    row: 'A12',
    asks: 'relay devices decisions',
    route: [
      { file: 'integration/curated-relay.ts', scope: 'phoneDecisions' },
      ...decisionSettingsConsent,
    ],
  },
  {
    site: 'login-marker',
    row: 'A13',
    asks: 'the AI client marker confirmation before a login or unlock passphrase read from a descriptor or a pipe',
    route: [
      { file: 'integration/login-passphrase.ts', scope: 'terminalRuleClearance' },
      { file: 'integration/login-passphrase.ts', scope: 'confirm' },
      { file: 'integration/login-passphrase.ts', scope: 'confirmMarker' },
      { file: 'integration/login-passphrase.ts', scope: 'typedConfirmation' },
    ],
  },
  setupChoice(
    'setup-route',
    'the setup approval route choice',
    'Route otherwise unmatched approvals to this human?',
  ),
  setupChoice('setup-recovery-codes', 'the setup recovery-code choice', 'Create recovery codes?'),
  {
    site: 'setup-unlock-source',
    row: 'A14',
    asks: 'the system setup unlock source choice',
    route: [
      { file: 'integration/ceremony.ts', scope: 'executeSetupForProfile' },
      { file: 'integration/ceremony.ts', scope: 'chooseUnlockSource' },
      {
        file: 'integration/ceremony.ts',
        scope: 'readChoice',
        when: 'After a restart, start Stendar unattended',
      },
    ],
    coveredInProcessBy: 'asks for the unlock source on a system install',
  },
  {
    site: 'setup-agent-computer-question',
    row: 'A18',
    asks: 'whether an AI agent controls this computer, when setup sees an AI client marker',
    route: [
      ...setupProfileRoute,
      { file: 'integration/ceremony.ts', scope: 'profileToEnroll' },
      { file: 'integration/ceremony.ts', scope: 'askedProfile' },
      {
        file: 'integration/ceremony.ts',
        scope: 'readChoice',
        when: 'agentComputerMarkerQuestion',
      },
    ],
    coveredInProcessBy: 'asks whether an AI agent controls this computer when a marker is set',
  },
  {
    site: 'setup-agent-computer-statements',
    row: 'A18',
    asks: "the typed yes after the agent's own computer profile statements",
    route: [
      ...setupProfileRoute,
      { file: 'integration/ceremony.ts', scope: 'confirmProfileChange' },
      { file: 'integration/ceremony.ts', scope: 'confirmAgentComputer' },
    ],
    coveredInProcessBy:
      'records the agent computer profile once the person types yes to its four statements',
  },
  {
    site: 'setup-leave-agent-computer',
    row: 'A18',
    asks: "the typed yes before setup leaves the agent's own computer profile",
    route: [
      ...setupProfileRoute,
      { file: 'integration/ceremony.ts', scope: 'confirmProfileChange' },
      { file: 'integration/ceremony.ts', scope: 'confirmLeavingAgentComputer' },
    ],
    coveredInProcessBy:
      'switches an enrolled install between profiles in one step and keeps its state directory',
  },
  {
    site: 'mcp-setup-attendance',
    row: 'A17',
    asks: 'whether a person watches the client that sudo stendar mcp setup sets up on a system install',
    route: [
      { file: 'integration/mcp-setup.ts', scope: 'runMcpSetupCommand' },
      { file: 'integration/mcp-setup.ts', scope: 'resolveAttendance' },
      { file: 'integration/mcp-setup.ts', scope: 'askedAttendance' },
      { file: 'integration/ceremony.ts', scope: 'readChoice', when: 'Does a person watch' },
    ],
  },
  {
    site: 'coinbase-settlement',
    row: 'A15',
    asks: 'the settlement asset for USD markets, and its confirmation, that connections add coinbase and connections fulfill ask at the terminal',
    route: [
      { file: 'integration/curated-connections.ts', scope: 'answersFor' },
      { file: 'integration/curated-connections.ts', scope: 'promptedSettlement' },
      { file: 'integration/curated-connections.ts', scope: 'settlementAnswer' },
    ],
  },
  {
    site: 'owner-association-offer',
    row: 'A19',
    asks: 'owner associations add --unrestricted',
    route: [
      { file: 'integration/curated-owner-associations.ts', scope: 'runOwnerAssociationsCommand' },
      { file: 'integration/curated-owner-associations.ts', scope: 'offerAssociation' },
      { file: 'integration/terms-confirmation.ts', scope: 'confirmTerms', when: 'offerPrompt' },
      { file: 'integration/terms-confirmation.ts', scope: 'askTerms' },
    ],
  },
  {
    site: 'owner-association-no-expiry',
    row: 'A19',
    asks: 'owner associations add --unrestricted --no-expiry, after the offer is confirmed',
    route: [
      { file: 'integration/curated-owner-associations.ts', scope: 'runOwnerAssociationsCommand' },
      { file: 'integration/curated-owner-associations.ts', scope: 'offerAssociation' },
      { file: 'integration/terms-confirmation.ts', scope: 'confirmTerms', when: 'noExpiryPrompt' },
      { file: 'integration/terms-confirmation.ts', scope: 'askTerms' },
    ],
  },
  {
    site: 'owner-confirmation-confirm',
    row: 'A20',
    asks: 'owner confirmations confirm, for an ask a linked credential made',
    route: [
      { file: 'integration/curated-owner-associations.ts', scope: 'runOwnerAssociationsCommand' },
      { file: 'integration/curated-owner-associations.ts', scope: 'confirmWaitingAsk' },
      {
        file: 'integration/terms-confirmation.ts',
        scope: 'confirmTerms',
        when: 'ownerConfirmationPrompt',
      },
      { file: 'integration/terms-confirmation.ts', scope: 'askTerms' },
    ],
  },
  {
    site: 'proposal-review',
    row: 'A16',
    asks: 'proposals review, once for each waiting proposal',
    route: [
      { file: 'integration/curated-proposals.ts', scope: 'reviewProposals' },
      { file: 'integration/curated-proposals.ts', scope: 'reviewOne' },
      { file: 'integration/terms-confirmation.ts', scope: 'answerProposal' },
      { file: 'integration/terms-confirmation.ts', scope: 'askTerms' },
    ],
  },
  {
    site: 'proposal-approve',
    row: 'A16',
    asks: 'proposals decide --approve',
    route: [
      { file: 'integration/curated-proposals.ts', scope: 'decideProposal' },
      { file: 'integration/curated-proposals.ts', scope: 'verdictOf' },
      { file: 'integration/terms-confirmation.ts', scope: 'confirmProposalApproval' },
      { file: 'integration/terms-confirmation.ts', scope: 'confirmTerms' },
      { file: 'integration/terms-confirmation.ts', scope: 'askTerms' },
    ],
  },
];

export const preparatoryCalls: Readonly<Record<string, string>> = {
  'authority.control-change.read': 'reads the request whose terms the prompt shows',
  'authority.control-change.same-terms':
    'reads which grants and requests already have the proposed terms, before the prompt and before any request exists',
  'authority.capability-controls.read': 'reads the current controls the prompt compares against',
  'authority.routing.retry':
    'routes an unassigned request to a human before the prompt, which decides nothing about it',
  'messaging.channels.read': 'reads the channels before the prompt',
  'messaging.channel.connect': 'opens a pending connection that a refusal cancels',
  'messaging.channel.cancel': 'cancels that pending connection after a refusal',
  'authority.proposal-assignments.list': 'finds the proposal and its decision material',
  'identity.owner.association.offer.preview':
    'reads the terms of the association the prompt shows; it offers nothing',
  'identity.owner.confirmations.list':
    'reads the waiting ask whose operation and input the prompt shows; it confirms nothing',
  'authority.proposal-decision.begin':
    'begins the decision challenge whose prompt carries the terms the CLI shows; it decides nothing',
};
