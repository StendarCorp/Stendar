import type { ControlChangeActiveGrantReaders } from '@stendar/control/authority/control-changes/assembly';

export const noActiveGrants: ControlChangeActiveGrantReaders = {
  create_standing_authorization: () => [],
  grant_emergency_authority: () => [],
  issue_credential: () => [],
};
