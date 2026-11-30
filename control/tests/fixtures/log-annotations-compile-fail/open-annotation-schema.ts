import { z } from 'zod';
import { forwardedLogAnnotationSchemas } from '@stendar/control/resources';

export const schemas = forwardedLogAnnotationSchemas({
  actionId: z.enum(['act_1']),
  cancellationRequestId: z.enum(['can_1']),
  connectionId: z.enum(['con_1']),
  secretEffectId: z.enum(['sef_1']),
  channelId: z.enum(['mch_1']),
  requestId: z.enum(['cer_1']),
  error: z.enum(['StorageOpenError']),
  sweep: z.string().regex(/^[a-z][a-z_]{0,63}$/u),
});
