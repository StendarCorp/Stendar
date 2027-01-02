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
import { noSubject, signed } from './reasons.js';

const sameChannel = (channelId: string, output: { readonly channelId: string }): boolean =>
  output.channelId === channelId;

const aboutChannel = { asked: { channelId: sameChannel }, itself: 'states-no-fact-twice' } as const;

const aboutPairing = {
  asked: {
    pairingId: (pairingId: string, output: { readonly pairingId: string }) =>
      output.pairingId === pairingId,
  },
  itself: 'states-no-fact-twice',
} as const;

const settingsAnswers = {
  changed: {
    asked: {
      ...signed,
      channelId: sameChannel,
      settings: 'not-repeated',
      expectedVersion: 'guards-the-change',
      weaknessRevision: 'guards-the-change',
    },
    itself: 'states-no-fact-twice',
  },
  unknown: 'names-no-subject',
  not_active: 'names-no-subject',
  channel_changed: 'names-no-subject',
  weakness_revision_stale: 'names-no-subject',
  not_a_reduction: 'names-no-subject',
  authentication_required: 'names-no-subject',
  clock_uncertain: 'names-no-subject',
} as const;

export const messagingOperations = {
  connect: clientOperation(messagingChannelConnectContract, {
    started: { asked: { botToken: 'not-repeated' }, itself: 'states-no-fact-twice' },
    channel_exists: 'names-no-subject',
    token_rejected: 'names-no-subject',
    webhook_set: 'names-no-subject',
    telegram_unavailable: 'names-no-subject',
    custody_unavailable: 'names-no-subject',
    start_code_unavailable: 'names-no-subject',
    clock_uncertain: 'names-no-subject',
  }),
  confirm: clientOperation(messagingChannelConfirmContract, {
    confirmed: {
      asked: { channelId: sameChannel, platformUserId: 'not-repeated' },
      itself: 'states-no-fact-twice',
    },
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
    replaced: {
      asked: {
        channelId: sameChannel,
        botToken: 'not-repeated',
        replaceRequestId: 'not-repeated',
      },
      itself: 'states-no-fact-twice',
    },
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
    channels: {
      asked: {
        channelId: (asked, { channels }) =>
          channels.every(({ channelId }) => asked === undefined || channelId === asked),
      },
      itself: 'states-no-fact-twice',
    },
  }),
  changeSettings: clientOperation(messagingDecisionSettingsChangeContract, settingsAnswers),
  reduceSettings: clientOperation(messagingDecisionSettingsReduceContract, settingsAnswers),
} as const;

export const relayOperations = {
  enable: clientOperation(relayEnableContract, {
    enabled: {
      asked: {
        relay: (asked, { relay }) =>
          relay.kind === asked.kind &&
          (asked.kind === 'stendar-operated' || relay.url === asked.url),
        admission: 'not-repeated',
      },
      itself: 'states-no-fact-twice',
    },
    custody_unavailable: 'names-no-subject',
    relay_url_invalid: 'names-no-subject',
  }),
  disable: clientOperation(relayDisableContract, {
    disabled: noSubject,
    already_disabled: noSubject,
  }),
  readStatus: clientOperation(relayStatusReadContract, { status: noSubject }),
  startPairing: clientOperation(relayPairingStartContract, {
    started: { asked: { name: 'not-repeated' }, itself: 'states-no-fact-twice' },
    relay_disabled: 'names-no-subject',
    too_many_phones: 'names-no-subject',
    custody_unavailable: 'names-no-subject',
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
  renameDevice: clientOperation(relayDeviceRenameContract, {
    changed: {
      asked: { channelId: sameChannel, name: 'not-repeated' },
      itself: 'states-no-fact-twice',
    },
    not_active: 'names-no-subject',
    unknown: 'names-no-subject',
  }),
  revokeDevice: clientOperation(relayDeviceRevokeContract, {
    changed: aboutChannel,
    not_active: 'names-no-subject',
    unknown: 'names-no-subject',
  }),
} as const;
