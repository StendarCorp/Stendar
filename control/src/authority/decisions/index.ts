import { Buffer } from 'node:buffer';
import { z } from 'zod';
import {
  DECISION_PROMPT_ENVELOPE_REVISION,
  DECISION_PROMPT_V2_ENVELOPE_REVISION,
  DecisionPromptSchema,
  DecisionPromptV2Schema,
  type DecisionPrompt,
  type DecisionPromptV2,
} from '../../contracts/domain-envelopes.js';
import {
  capabilityControlsDecisionNotes,
  type CapabilityControlsDocument,
} from '../capability-controls/index.js';
import type {
  ControlChangeDecisionMaterial,
  ControlChangeRequest,
  ControlChangeRequestV2,
} from '../control-changes/index.js';

export const DECISION_BEGIN_OPERATION = 'authority.decision.begin' as const;
export const DECISION_DECLINE_OPERATION = 'authority.decision.decline' as const;

export const CONTROL_CHANGE_DECIDE_OPERATION = 'authority.control-change.decide' as const;

export const CONTROL_CHANGE_ACCEPT_OPERATION = 'authority.decision.accept' as const;

export const HexDecisionChallengeSchema = z.string().regex(/^[0-9a-f]{64}$/u);

export const hexDecisionChallenge = (challenge: Uint8Array): string =>
  Buffer.from(challenge).toString('hex');

export const decisionChallengeFromHex = (encoded: string): Uint8Array =>
  new Uint8Array(Buffer.from(encoded, 'hex'));

export const decisionChallengeBytes = (encoded: string): Uint8Array =>
  HexDecisionChallengeSchema.safeParse(encoded).success
    ? decisionChallengeFromHex(encoded)
    : new Uint8Array(Buffer.from(encoded, 'base64url'));

type DecisionChallengeAssignmentSource = Pick<
  NonNullable<ControlChangeRequest['assignment']>,
  'version' | 'humanAuthorityEpoch'
>;

export type DecisionChallengeMaterialSource = Pick<
  ControlChangeRequest,
  'id' | 'revisionDigest' | 'recordVersion' | 'decisionEpoch'
> & {
  readonly assignment: DecisionChallengeAssignmentSource | null;
};

const consequencesFor = (request: ControlChangeRequestV2): string => {
  switch (request.proposal.kind) {
    case 'issue_credential':
      return 'Accepting creates one non-human principal and credential. The secret is available once to this session through the issuance reveal operation. Rejecting records rejection and creates nothing.';
    case 'change_credential_scopes':
      return 'Accepting replaces the named credential scopes when the expected credential version matches. Rejecting leaves credentials unchanged.';
    case 'change_route_management_grant':
      return 'Accepting applies the named grant change when the expected grant version matches. Rejecting leaves grants unchanged.';
    case 'create_standing_authorization':
      return 'Accepting creates the standing authorization exactly as shown. It applies only to proposals made after acceptance. Rejecting creates nothing.';
    case 'change_policy':
      return 'Accepting replaces the active policy with the shown revision when the expected revision still matches. Rejecting leaves policy unchanged.';
    case 'grant_emergency_authority':
      return 'Accepting grants the requesting human the shown emergency capability at the shown scope. Rejecting grants nothing.';
    case 'change_valuation_settings':
      return 'Accepting turns the USDC parity valuation rule for Coinbase back on when the expected version still matches. Rejecting leaves the rule off.';
    case 'change_capability_controls':
      return 'Accepting stores the shown capability controls for the binding when the expected version still matches. Rejecting leaves them unchanged.';
    default: {
      const unreachable: never = request.proposal;
      throw new TypeError(`unknown control-change kind ${String(unreachable)}`);
    }
  }
};

export const decisionChallengeMaterial = (
  request: DecisionChallengeMaterialSource,
): Readonly<Record<string, number>> => {
  if (request.assignment === null) throw new TypeError('decision material requires an assignment');
  const digest = Buffer.from(request.revisionDigest, 'hex');
  const requestBytes = Buffer.from(request.id.slice('ccr_'.length), 'hex');
  if (digest.byteLength !== 32 || requestBytes.byteLength !== 16) {
    throw new TypeError('invalid decision challenge material');
  }
  const material: Record<string, number> = {
    recordVersion: request.recordVersion,
    assignmentVersion: request.assignment.version,
    decisionEpoch: request.decisionEpoch,
    authorityEpoch: request.assignment.humanAuthorityEpoch,
  };
  for (let index = 0; index < 8; index += 1) {
    material[`d${index}`] = digest.readUInt32BE(index * 4);
  }
  for (let index = 0; index < 4; index += 1) {
    material[`r${index}`] = requestBytes.readUInt32BE(index * 4);
  }
  return material;
};

const decisionMaterial = (
  request: ControlChangeRequestV2,
  capabilityControlsBaseline: CapabilityControlsDocument | null,
): ControlChangeDecisionMaterial =>
  request.proposal.kind === 'change_capability_controls'
    ? {
        ...request.proposal,
        ...capabilityControlsDecisionNotes({
          document: request.proposal.document,
          baseline: capabilityControlsBaseline,
        }),
      }
    : request.proposal;

const decisionPromptFacts = (
  request: ControlChangeRequestV2,
  capabilityControlsBaseline: CapabilityControlsDocument | null,
) => {
  if (request.assignment === null) throw new TypeError('decision prompt requires an assignment');
  return {
    kind: 'decision-prompt',
    requestId: request.id,
    requestKind: request.proposal.kind,
    requestVersion: request.recordVersion,
    actor: { kind: request.requester.kind, id: request.requester.id },
    route: {
      selectorKey: request.assignment.selectorKey,
      routeRevision: request.assignment.routeRevision,
      assignedHumanId: request.assignment.assignedHumanId,
      assignmentVersion: request.assignment.version,
    },
    expiresAt: request.expiresAt,
    disclosureDigest: request.disclosureDigest,
    revisionDigest: request.revisionDigest,
    consequences: consequencesFor(request),
    authorityRequested: request.category,
    allowedDecisions: ['accepted', 'rejected'],
    material: decisionMaterial(request, capabilityControlsBaseline),
  };
};

export const controlChangeDecisionPrompt = (
  request: ControlChangeRequestV2,
  challengeExpiresAt: string,
  capabilityControlsBaseline: CapabilityControlsDocument | null,
): DecisionPrompt =>
  DecisionPromptSchema.parse({
    ...decisionPromptFacts(request, capabilityControlsBaseline),
    revision: DECISION_PROMPT_ENVELOPE_REVISION,
    challengeExpiresAt,
  });

export const controlChangeReadPrompt = (
  request: ControlChangeRequestV2,
  capabilityControlsBaseline: CapabilityControlsDocument | null,
): DecisionPromptV2 =>
  DecisionPromptV2Schema.parse({
    ...decisionPromptFacts(request, capabilityControlsBaseline),
    revision: DECISION_PROMPT_V2_ENVELOPE_REVISION,
    challengeExpiresAt: null,
  });
