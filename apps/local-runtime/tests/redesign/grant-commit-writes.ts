import type { ClaimInput, FulfillInput } from '@stendar/connections/assembly';
import type { ActionsOperationDependencies } from '@stendar/control/actions/operations';
import type { runRouteChange } from '@stendar/control/authority/assembly';
import type { createDecisionOwner } from '@stendar/control/authority/decisions/assembly';
import type { FinancialAuthorityOperationDependencies } from '@stendar/control/authority/financial-operations';
import type {
  MessagingOperationPrograms,
  RelayOperationPrograms,
} from '@stendar/control/authority/messaging';
import type { OperationGrantEvidence } from '@stendar/control/contracts';
import type { PairedPhonePrograms } from '@stendar/control/coordination/paired-phone';
import type { IdentityOperationDependencies } from '@stendar/control/identity/operations';
import type { createAssociationOffer } from '@stendar/control/identity/owner/association-offer-programs';
import type { createCredentialAssociation } from '@stendar/control/identity/owner/credential-association-programs';
import type { HumanSessionService } from '@stendar/control/identity/sessions/assembly';

type Input<Program> = Program extends (...parameters: infer Parameters) => unknown
  ? Parameters extends readonly [infer Only]
    ? Only
    : Parameters extends readonly [unknown, infer Second]
      ? Second
      : never
  : never;

type RequiresEvidence<Write> = [Write] extends [never]
  ? false
  : Write extends { readonly grant: infer Grant }
    ? [Grant] extends [OperationGrantEvidence]
      ? [OperationGrantEvidence] extends [Grant]
        ? true
        : false
      : false
    : false;

const committedWith = <Write>(): RequiresEvidence<Write> => true as RequiresEvidence<Write>;

type Decide = ReturnType<typeof createDecisionOwner>['decide'];

export const GRANT_COMMIT_WRITES = {
  'action.restart-hold.clear':
    committedWith<
      Extract<Input<ActionsOperationDependencies['restartHold']['set']>, { readonly held: false }>
    >(),
  'authority.agent-card-approvals.set':
    committedWith<Input<FinancialAuthorityOperationDependencies['setAgentCardApprovals']>>(),
  'authority.approval-settings.set':
    committedWith<Input<FinancialAuthorityOperationDependencies['setApprovalSetting']>>(),
  'authority.card-approval-cap.set':
    committedWith<Input<FinancialAuthorityOperationDependencies['setCardApprovalCap']>>(),
  'authority.decision.accept':
    committedWith<Extract<Input<Decide>, { readonly outcome: 'accepted' }>>(),
  'authority.emergency.resume':
    committedWith<Input<FinancialAuthorityOperationDependencies['resumeScope']>>(),
  'authority.emergency.self-stop.enable':
    committedWith<
      Extract<
        Input<FinancialAuthorityOperationDependencies['configureSelfStop']>,
        { readonly enabled: true }
      >
    >(),
  'authority.routes.replace': committedWith<Input<typeof runRouteChange>>(),
  'connections.enrollment-request.claim': committedWith<ClaimInput>(),
  'connections.enrollment-request.fulfill': committedWith<FulfillInput>(),
  'identity.owner.association.create': committedWith<Input<typeof createCredentialAssociation>>(),
  'identity.owner.association.offer.create': committedWith<Input<typeof createAssociationOffer>>(),
  'identity.recovery-codes.replace':
    committedWith<Input<IdentityOperationDependencies['replaceRecoveryCodes']>>(),
  'identity.session-lifetime.change':
    committedWith<Input<HumanSessionService['changeSessionLifetime']>>(),
  'messaging.channel.confirm': committedWith<Input<MessagingOperationPrograms['confirm']>>(),
  'messaging.channel.connect': committedWith<Input<MessagingOperationPrograms['connect']>>(),
  'messaging.channel.credential.replace':
    committedWith<Input<MessagingOperationPrograms['replaceCredential']>>(),
  'messaging.channel.decision-settings.change':
    committedWith<
      Extract<
        Input<MessagingOperationPrograms['changeDecisionSettings']>,
        { readonly operation: 'messaging.channel.decision-settings.change' }
      >
    >(),
  'relay.enable': committedWith<Input<RelayOperationPrograms['enable']>>(),
  'relay.pairing.start': committedWith<Input<RelayOperationPrograms['startPairing']>>(),
} as const satisfies Readonly<Record<string, true>>;

export const GRANT_SETTLEMENT_WRITES = {
  'relay.pairing.start': committedWith<Input<PairedPhonePrograms['storePairedPhone']>>(),
} as const satisfies Readonly<Record<string, true>>;
