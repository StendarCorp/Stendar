import type { recordSubmissionAttempt } from '@stendar/control/actions/assembly';

type SubmissionInput = Parameters<typeof recordSubmissionAttempt>[1];

declare const input: SubmissionInput;
const { authorization: _authorization, ...unchecked } = input;

export const withoutAuthorization: SubmissionInput = unchecked;
