import {
  replaceMessagingCredential,
  type MessagingPersistenceAccess,
} from '@stendar/control/authority/messaging/assembly';
import type {
  MessagingChannel,
  MessagingCredentialHandle,
  MessagingReplaceRequestId,
} from '@stendar/control/authority/messaging';
import type { TransactionContext, Unchanged } from '@stendar/control/resources';

declare const context: TransactionContext;
declare const access: MessagingPersistenceAccess;
declare const channel: MessagingChannel;
declare const credentialHandle: MessagingCredentialHandle;
declare const replaceRequestId: MessagingReplaceRequestId;
const replace = {
  access,
  channel,
  credentialHandle,
  replaceRequestId,
  clearConflict: false,
  recordedAt: '2026-11-23T00:00:00.000Z',
};

declare const other: Unchanged<'connection_open_actions'>;
export const mismatched = replaceMessagingCredential(context, { ...replace, checkedBot: other });
