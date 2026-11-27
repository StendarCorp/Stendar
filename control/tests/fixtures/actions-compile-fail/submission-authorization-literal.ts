import type { SubmissionAuthorization } from '@stendar/control/actions/assembly';

declare const authorization: SubmissionAuthorization;

export const literal: SubmissionAuthorization = { actionId: authorization.actionId };
