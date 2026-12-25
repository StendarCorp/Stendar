import { z } from 'zod';
import { closedLogAnnotations, listedLogAnnotation } from '@stendar/control/resources';

export const schemas = closedLogAnnotations({
  actionId: listedLogAnnotation(['act_1']),
  cancellationRequestId: listedLogAnnotation(['acr_1']),
  connectionId: listedLogAnnotation(['con_1']),
  secretEffectId: listedLogAnnotation(['sef_1']),
  channelId: listedLogAnnotation(['mch_1']),
  referenceId: listedLogAnnotation(['mrf_1']),
  requestId: listedLogAnnotation(['cer_1']),
  error: listedLogAnnotation(['StorageOpenError']),
  sweep: z.string().regex(/^[a-z][a-z_]{0,63}$/u),
});
