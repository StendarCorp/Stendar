export const CAPABILITIES_TOOL = 'stendar_capabilities';
export const QUERY_TOOL = 'stendar_query';
export const EXCHANGE_PLAN_TOOL = 'stendar_exchange_plan';
export const PLAN_PROPOSE_TOOL = 'stendar_plan_propose';
export const CONTROL_REQUEST_TOOL = 'stendar_control_request_create';
export const CONNECTION_REQUEST_TOOL = 'stendar_connection_request_create';
export const ACTION_CANCEL_TOOL = 'stendar_action_cancel';
export const EMERGENCY_STOP_TOOL = 'stendar_emergency_stop';

export const agentToolSummaries = {
  [CAPABILITIES_TOOL]:
    'Report what this agent can use now: the Stendar protocol facts, its principal, each Stendar tool with its availability, restoring unit, and blocker, and the capability family statuses.',
  [QUERY_TOOL]: 'Read any Stendar state this agent can see.',
  [EXCHANGE_PLAN_TOOL]: 'Creates an inert plan and moves no money.',
  [PLAN_PROPOSE_TOOL]:
    'Creates an action that may execute at once if policy allows it or a standing authorization covers it. Live trading controls still apply.',
  [CONTROL_REQUEST_TOOL]:
    'Creates an inert control-change request, which grants nothing until a human accepts it.',
  [CONNECTION_REQUEST_TOOL]:
    'Creates an inert enrollment request, which holds no secret and grants nothing.',
  [ACTION_CANCEL_TOOL]:
    'Creates a cancellation request. The runtime cancels an action that has not started, and work already sent to a venue may still finish.',
  [EMERGENCY_STOP_TOOL]:
    'Creates an emergency stop that cancels unstarted work and denies new proposals at that scope.',
} as const;
