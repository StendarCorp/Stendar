export interface ControlChangeTableSet {
  readonly requests: string;
  readonly bindings: string;
  readonly assignments: string;
  readonly decisions: string;
}

export const CONTROL_CHANGE_V2_TABLES = {
  requests: 'stendar_authority_control_change_requests_v2',
  bindings: 'stendar_authority_control_change_bindings_v2',
  assignments: 'stendar_authority_control_change_assignments_v2',
  decisions: 'stendar_authority_decisions_v2',
} as const satisfies ControlChangeTableSet;
