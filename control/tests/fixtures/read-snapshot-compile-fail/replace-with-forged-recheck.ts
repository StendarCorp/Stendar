import {
  replaceMessagingCredential,
  type MessagingPersistenceAccess,
} from '@stendar/control/authority/messaging/assembly';
import type {
  MessagingChannel,
  MessagingCredentialHandle,
  MessagingReplaceRequestId,
} from '@stendar/control/authority/messaging';
import type { TransactionContext } from '@stendar/control/resources';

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

export const forged = replaceMessagingCredential(context, {
  ...replace,
  checkedBot: { subject: 'messaging_channel_bot', requireIn: () => undefined },
});
