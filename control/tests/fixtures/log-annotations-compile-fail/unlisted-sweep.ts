import { sweepLog } from '@stendar/control/resources';

const OWN_SWEEP_LOG = sweepLog(['secret_effects']);

export const annotated = OWN_SWEEP_LOG.annotate({ sweep: 'enrollment_secrets' });
