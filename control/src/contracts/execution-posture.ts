import { z } from 'zod';

export const EXECUTION_POSTURES = [
  'live_rail',
  'paper_mode',
  'local_simulation',
  'verification_fixture',
] as const;

export const ExecutionPostureSchema = z.enum(EXECUTION_POSTURES);

export type ExecutionPosture = z.infer<typeof ExecutionPostureSchema>;

export const CONTROL_CURRENCY = 'USD' as const;
