import { approvalCardScenario } from './approval-card.js';
import { auditEvidenceScenario } from './audit-evidence.js';
import { coinbaseExchangeLifecycleScenario } from './coinbase-exchange-lifecycle.js';
import { coinbaseMarketOrderScenario } from './coinbase-market-order.js';
import { connectionEnrollmentObservationScenario } from './connection-enrollment-observation.js';
import { credentialRevocationScenario } from './credential-revocation.js';
import { daemonAndDoctorScenario } from './daemon-and-doctor.js';
import { emergencyStopScenario } from './emergency-stop.js';
import { exchangeLifecycleScenario } from './exchange-lifecycle.js';
import { mcpRemoteScenario } from './mcp-remote.js';
import { mcpSetupScenario } from './mcp-setup.js';
import { mcpStdioSliceScenario } from './mcp-stdio-slice.js';
import { messagingDecisionScenario } from './messaging-decision.js';
import { pairedPhoneScenario } from './paired-phone.js';
import { performanceBudgetsScenario } from './performance-budgets.js';
import { principalOwnerAssociationScenario } from './principal-owner-association.js';
import { principalOwnerDecisionsScenario } from './principal-owner-decisions.js';
import { principalOwnerEnrollmentScenario } from './principal-owner-enrollment.js';
import { principalOwnerUnrestrictedScenario } from './principal-owner-unrestricted.js';
import { principalOwnerUpgradeScenario } from './principal-owner-upgrade.js';
import { proposalDecisionScenario } from './proposal-decision.js';
import { quickStartScenario } from './quick-start.js';
import { releaseInstallScenario } from './release-install.js';
import { requestDecisionScenario } from './request-decision.js';
import { standingAuthorizationScenario } from './standing-authorization.js';
import { supportBundleScenario } from './support-bundle.js';
import { terminalRuleScenario } from './terminal-rule.js';
import { unavailableCapabilitiesScenario } from './unavailable-capabilities.js';
import type { ScenarioModule } from '../types.js';

export const productionScenarios: readonly ScenarioModule[] = [
  daemonAndDoctorScenario,
  credentialRevocationScenario,
  principalOwnerEnrollmentScenario,
  principalOwnerUpgradeScenario,
  principalOwnerAssociationScenario,
  principalOwnerUnrestrictedScenario,
  principalOwnerDecisionsScenario,
  requestDecisionScenario,
  unavailableCapabilitiesScenario,
  pairedPhoneScenario,
  messagingDecisionScenario,
  releaseInstallScenario,
  mcpSetupScenario,
  mcpRemoteScenario,
  quickStartScenario,
  terminalRuleScenario,
  supportBundleScenario,
  auditEvidenceScenario,
  exchangeLifecycleScenario,
  standingAuthorizationScenario,
  emergencyStopScenario,
  proposalDecisionScenario,
  mcpStdioSliceScenario,
  approvalCardScenario,
  connectionEnrollmentObservationScenario,
  coinbaseMarketOrderScenario,
  coinbaseExchangeLifecycleScenario,
];

export const performanceScenarios: readonly ScenarioModule[] = [performanceBudgetsScenario];
