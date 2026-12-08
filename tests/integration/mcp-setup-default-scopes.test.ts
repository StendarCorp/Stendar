import {
  ACTIONS_READ_SCOPE,
  actionCancelContract,
  actionProposeContract,
} from '@stendar/control/actions/operations';
import {
  STANDING_AUTHORIZATIONS_READ_SCOPE,
  emergencyStopContract,
  proposalCardAnswerContract,
  proposalCardReadContract,
} from '@stendar/control/authority/financial-operations';
import { controlChangeCreateContract } from '@stendar/control/authority/operations';
import { BOOKS_READ_SCOPE } from '@stendar/control/books';
import { exchangePlanContract } from '@stendar/feature-exchange/assembly';
import { describe, expect, it } from 'vitest';

import { AUDIT_READ_SCOPE, AUDIT_VERIFY_SCOPE } from '../../control/src/audit/operations.ts';
import { agentClientDefaultScopes } from '../../interfaces/cli/src/integration/agent-credential-issuance.ts';
import { enrollmentRequestCreateContract } from '../../harness/connections/src/index.ts';
import { CONNECTIONS_READ_SCOPE } from '../../harness/connections/src/operations/shared.ts';

const toolContracts = [
  exchangePlanContract,
  actionProposeContract,
  actionCancelContract,
  controlChangeCreateContract,
  enrollmentRequestCreateContract,
  emergencyStopContract,
  proposalCardReadContract,
  proposalCardAnswerContract,
];

const queryReadScopes = [
  ACTIONS_READ_SCOPE,
  AUDIT_READ_SCOPE,
  AUDIT_VERIFY_SCOPE,
  BOOKS_READ_SCOPE,
  CONNECTIONS_READ_SCOPE,
  STANDING_AUTHORIZATIONS_READ_SCOPE,
];

describe('stendar mcp setup default scopes', () => {
  it('are exactly the scopes the MCP tool operations require plus the common stendar_query read scopes', () => {
    const toolScopes = toolContracts.flatMap((contract) => contract.access.requiredScopes);
    expect([...agentClientDefaultScopes]).toEqual(
      [...new Set([...toolScopes, ...queryReadScopes])].sort(),
    );
  });
});
