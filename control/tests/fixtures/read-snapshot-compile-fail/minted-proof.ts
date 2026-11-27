import { Unchanged, type TransactionContext } from '@stendar/control/resources';

declare const context: TransactionContext;

export const minted = new Unchanged(context, 'messaging_channel_bot');
