import type { DoctorPartSource } from '@stendar/control/doctor';
import { makeDoctorActionsPart } from './doctor-actions-part.js';
import { makeDoctorAuthorityParts } from './doctor-authority-parts.js';
import { makeDoctorAgentCardApprovalsPart } from './doctor-agent-card-approvals-part.js';
import { makeDoctorApprovalRoutePart } from './doctor-approval-route-part.js';
import { makeDoctorCapabilityParts } from './doctor-capability-parts.js';
import { makeDoctorClockPart } from './doctor-clock-part.js';
import { makeDoctorConnectionParts } from './doctor-connection-parts.js';
import { makeDoctorEmergencyStopPart } from './doctor-emergency-stop-part.js';
import { makeDoctorEnrollmentPart } from './doctor-enrollment-part.js';
import { makeDoctorLimitRecordsPart } from './doctor-limit-records-part.js';
import { makeDoctorMessagingPart } from './doctor-messaging-part.js';
import { makeDoctorOwnerPart } from './doctor-owner-part.js';
import { makeDoctorRelayPart } from './doctor-relay-part.js';
import { makeDoctorRestartHoldPart } from './doctor-restart-hold-part.js';

export const makeDoctorPartSources = (
  input: Parameters<typeof makeDoctorEnrollmentPart>[0] &
    Parameters<typeof makeDoctorOwnerPart>[0] &
    Parameters<typeof makeDoctorCapabilityParts>[0] &
    Parameters<typeof makeDoctorConnectionParts>[0] &
    Parameters<typeof makeDoctorMessagingPart>[0] &
    Parameters<typeof makeDoctorRelayPart>[0] &
    Parameters<typeof makeDoctorApprovalRoutePart>[0] &
    Parameters<typeof makeDoctorAgentCardApprovalsPart>[0] &
    Parameters<typeof makeDoctorEmergencyStopPart>[0] &
    Parameters<typeof makeDoctorRestartHoldPart>[0] &
    Parameters<typeof makeDoctorActionsPart>[0] &
    Parameters<typeof makeDoctorLimitRecordsPart>[0] &
    Parameters<typeof makeDoctorAuthorityParts>[0],
): readonly DoctorPartSource[] => [
  makeDoctorClockPart(),
  makeDoctorEnrollmentPart(input),
  makeDoctorOwnerPart(input),
  makeDoctorCapabilityParts(input),
  makeDoctorConnectionParts(input),
  makeDoctorMessagingPart(input),
  makeDoctorRelayPart(input),
  makeDoctorApprovalRoutePart(input),
  makeDoctorAgentCardApprovalsPart(input),
  makeDoctorEmergencyStopPart(input),
  makeDoctorRestartHoldPart(input),
  makeDoctorActionsPart(input),
  makeDoctorLimitRecordsPart(input),
  makeDoctorAuthorityParts(input),
];
