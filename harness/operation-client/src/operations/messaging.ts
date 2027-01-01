import {
  messagingChannelCancelContract,
  messagingChannelConfirmContract,
  messagingChannelConnectContract,
  messagingChannelCredentialReplaceContract,
  messagingChannelDisconnectContract,
  messagingChannelsReadContract,
  messagingDecisionSettingsChangeContract,
  messagingDecisionSettingsReduceContract,
  relayDeviceRenameContract,
  relayDeviceRevokeContract,
  relayDisableContract,
  relayEnableContract,
  relayPairingCancelContract,
  relayPairingReadContract,
  relayPairingStartContract,
  relayStatusReadContract,
} from '@stendar/control/authority/messaging/operations';
import { clientOperation } from '../operation.js';

const aboutChannel = (
  asked: { readonly channelId: string },
  output: { readonly channelId: string },
): boolean => output.channelId === asked.channelId;

const aboutPairing = (
  asked: { readonly pairingId: string },
  output: { readonly pairingId: string },
): boolean => output.pairingId === asked.pairingId;

const settingsAnswers = {
  changed: aboutChannel,
  unknown: 'names-no-subject',
  not_active: 'names-no-subject',
  channel_changed: 'names-no-subject',
  weakness_revision_stale: 'names-no-subject',
  not_a_reduction: 'names-no-subject',
  authentication_required: 'names-no-subject',
  clock_uncertain: 'names-no-subject',
} as const;

const deviceAnswers = {
  changed: aboutChannel,
  not_active: 'names-no-subject',
  unknown: 'names-no-subject',
} as const;

export const messagingOperations = {
  connect: clientOperation(messagingChannelConnectContract, {
    started: 'asks-about-no-subject',
    channel_exists: 'asks-about-no-subject',
    token_rejected: 'asks-about-no-subject',
    webhook_set: 'asks-about-no-subject',
    telegram_unavailable: 'asks-about-no-subject',
    custody_unavailable: 'asks-about-no-subject',
    start_code_unavailable: 'asks-about-no-subject',
    clock_uncertain: 'asks-about-no-subject',
  }),
  confirm: clientOperation(messagingChannelConfirmContract, {
    confirmed: aboutChannel,
    account_mismatch: 'names-no-subject',
    not_awaiting_confirmation: 'names-no-subject',
    unknown: 'names-no-subject',
  }),
  cancel: clientOperation(messagingChannelCancelContract, {
    cancelled: aboutChannel,
    not_pending: 'names-no-subject',
    unknown: 'names-no-subject',
  }),
  replaceCredential: clientOperation(messagingChannelCredentialReplaceContract, {
    replaced: aboutChannel,
    unknown: 'names-no-subject',
    not_active: 'names-no-subject',
    bot_mismatch: 'names-no-subject',
    token_rejected: 'names-no-subject',
    webhook_set: 'names-no-subject',
    telegram_unavailable: 'names-no-subject',
    custody_unavailable: 'names-no-subject',
  }),
  disconnect: clientOperation(messagingChannelDisconnectContract, {
    disconnected: aboutChannel,
    not_active: 'names-no-subject',
    unknown: 'names-no-subject',
  }),
  readChannels: clientOperation(messagingChannelsReadContract, {
    channels: (asked, { channels }) =>
      channels.every(
        ({ channelId }) => asked.channelId === undefined || channelId === asked.channelId,
      ),
  }),
  changeSettings: clientOperation(messagingDecisionSettingsChangeContract, settingsAnswers),
  reduceSettings: clientOperation(messagingDecisionSettingsReduceContract, settingsAnswers),
} as const;

export const relayOperations = {
  enable: clientOperation(relayEnableContract, {
    enabled: (asked, { relay }) =>
      relay.kind === asked.relay.kind &&
      (asked.relay.kind === 'stendar-operated' || relay.url === asked.relay.url),
    custody_unavailable: 'asks-about-no-subject',
    relay_url_invalid: 'asks-about-no-subject',
  }),
  disable: clientOperation(relayDisableContract, {
    disabled: 'asks-about-no-subject',
    already_disabled: 'asks-about-no-subject',
  }),
  readStatus: clientOperation(relayStatusReadContract, { status: 'asks-about-no-subject' }),
  startPairing: clientOperation(relayPairingStartContract, {
    started: 'asks-about-no-subject',
    relay_disabled: 'asks-about-no-subject',
    too_many_phones: 'asks-about-no-subject',
    custody_unavailable: 'asks-about-no-subject',
  }),
  readPairing: clientOperation(relayPairingReadContract, {
    waiting: aboutPairing,
    finishing: aboutPairing,
    awaiting_code: aboutPairing,
    paired: aboutPairing,
    ended: aboutPairing,
    unknown: 'names-no-subject',
  }),
  cancelPairing: clientOperation(relayPairingCancelContract, {
    cancelled: 'names-no-subject',
    not_open: 'names-no-subject',
    unknown: 'names-no-subject',
  }),
  renameDevice: clientOperation(relayDeviceRenameContract, deviceAnswers),
  revokeDevice: clientOperation(relayDeviceRevokeContract, deviceAnswers),
} as const;
