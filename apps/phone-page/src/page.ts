import {
  TerminalCodeSchema,
  parsePairingCode,
  relayPageUrl,
  type PairedPhoneErrorCode,
  type PairingCode,
  type TerminalCode,
} from '@stendar/paired-phone-protocol';
import { StaticKey } from '@stendar/relay-channel';

import {
  heldSubscription,
  inSafariTab,
  notificationsSupport,
  subscribeToPush,
  unsubscribeFromPush,
  type NotificationsSupport,
} from './notifications.js';
import { openPairedLink, type Answer, type PairedLink } from './paired-link.js';
import { pairWithCode } from './pairing.js';
import { confirmWithPasskey, createPasskey, newPasskeyUserId, newPhoneStopId } from './passkey.js';
import {
  REMEMBERED_PAIRING_LINKS,
  loadPairing,
  savePairing,
  type LoadedPairing,
  type StoredPairing,
} from './stored-pairing.js';
import {
  render,
  type Actions,
  type DecisionFailure,
  type DecisionOutcome,
  type LinkOffer,
  type NotificationsView,
  type OpenedProposal,
  type PairedView,
  type PasskeyFailure,
  type Screen,
} from './view.js';

interface Offer {
  readonly code: PairingCode;
  readonly digest: string;
  readonly relayHost: string;
}

interface Paired {
  pairing: StoredPairing;
  view: PairedView;
  pushServerKey: Uint8Array<ArrayBuffer> | null;
  readonly link: PairedLink;
}

let offered: Offer | null = null;
let current: Paired | null = null;
let codeEntry: ((code: TerminalCode) => void) | null = null;
let launchLink: { readonly digest: string; tried: boolean } | null = null;

const show = (screen: Screen): void => {
  if (screen.kind !== 'paired' && current !== null) {
    current.link.stop();
    current = null;
  }
  render(screen, actions);
};

const brokenScreen = (error: unknown, revoke: boolean): Screen => ({
  kind: 'broken',
  message: error instanceof Error ? error.message : String(error),
  revoke,
});

const broken = (error: unknown): void => {
  show(brokenScreen(error, false));
};

const updatePaired = (paired: Paired, change: Partial<PairedView>): void => {
  if (current !== paired) return;
  paired.view = { ...paired.view, ...change };
  show({ kind: 'paired', view: paired.view });
};

const sha256Hex = async (text: string): Promise<string> =>
  Array.from(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))),
    (byte) => byte.toString(16).padStart(2, '0'),
  ).join('');

const forgetFragment = (): void => {
  history.replaceState(null, '', `${location.pathname}${location.search}`);
};

const listProposals = async (paired: Paired): Promise<void> => {
  const answer = await paired.link.ask({ type: 'list-waiting-proposals' });
  if (answer.kind === 'unanswered') return;
  updatePaired(paired, {
    proposals:
      answer.message.type === 'waiting-proposals'
        ? {
            kind: 'listed',
            proposals: answer.message.proposals,
            unreadable: answer.message.unreadable ?? 0,
          }
        : { kind: 'refused' },
  });
};

const notificationsReadable = (paired: Paired): boolean =>
  paired.view.notifications.kind !== 'unavailable' && paired.view.notifications.kind !== 'changing';

const syncNotifications = async (paired: Paired): Promise<void> => {
  if (!notificationsReadable(paired)) return;
  const answer = await paired.link.ask({ type: 'read-notifications' });
  if (answer.kind === 'unanswered' || answer.message.type !== 'notifications') return;
  if (!notificationsReadable(paired)) return;
  paired.pushServerKey = answer.message.applicationServerKey;
  updatePaired(paired, {
    notifications: { kind: answer.message.enabled ? 'on' : 'off', problem: null },
  });
  const held = await heldSubscription(answer.message.applicationServerKey);
  if (held.kind !== 'held' || !notificationsReadable(paired)) return;
  if (answer.message.enabled) {
    await paired.link.ask({ type: 'turn-on-notifications', subscription: held.subscription });
  } else await unsubscribeFromPush();
};

const refreshPaired = async (paired: Paired): Promise<void> => {
  await Promise.all([listProposals(paired), syncNotifications(paired)]);
};

const notificationsView = (support: NotificationsSupport): NotificationsView =>
  support === 'supported' ? { kind: 'reading' } : { kind: 'unavailable', reason: support };

const startPaired = (
  pairing: StoredPairing,
  staticKey: StaticKey,
  offer: LinkOffer | null,
): void => {
  current?.link.stop();
  let opened: Paired | null = null;
  const link = openPairedLink({
    target: pairing,
    staticKey,
    onStatus: (status) => {
      if (opened === null) return;
      updatePaired(opened, { link: status });
      if (status === 'connected') void refreshPaired(opened).catch(broken);
    },
    onFailure: (error) => {
      if (opened !== null && current === opened) broken(error);
    },
  });
  const paired: Paired = {
    pairing,
    view: {
      link: 'connecting',
      storageKept: null,
      passkey: { kind: pairing.passkeyCredentialId === null ? 'missing' : 'registered' },
      notifications: notificationsView(notificationsSupport()),
      proposals: { kind: 'loading' },
      opened: null,
      decision: { kind: 'none' },
      stop: { kind: 'none' },
      offer,
    },
    pushServerKey: null,
    link,
  };
  opened = paired;
  current = paired;
  show({ kind: 'paired', view: paired.view });
  if ('storage' in navigator) {
    void navigator.storage
      .persisted()
      .then((kept) => {
        updatePaired(paired, { storageKept: kept });
      })
      .catch(broken);
  }
};

const showReadyToPair = (offer: Offer, stored: LoadedPairing['kind']): void => {
  show({
    kind: 'ready-to-pair',
    relayHost: offer.relayHost,
    stored,
    separateHomeScreenStorage: inSafariTab(),
  });
};

const offer = (codeText: string, digest: string, loaded: LoadedPairing): void => {
  if (loaded.kind === 'paired' && loaded.pairing.pairingCodeDigests.includes(digest)) {
    forgetFragment();
    startPaired(loaded.pairing, loaded.staticKey, null);
    return;
  }
  const parsed = parsePairingCode(codeText);
  if (parsed.kind !== 'pairing-code') {
    forgetFragment();
    if (loaded.kind === 'paired') startPaired(loaded.pairing, loaded.staticKey, null);
    else {
      show({
        kind: 'unpaired',
        stored: loaded.kind,
        link: parsed.kind === 'unsupported-version' ? 'unsupported' : 'invalid',
      });
    }
    return;
  }
  const relayPage = new URL(relayPageUrl(parsed.code.relayUrl));
  if (relayPage.origin !== location.origin) {
    offered = null;
    forgetFragment();
    if (loaded.kind === 'paired') {
      startPaired(loaded.pairing, loaded.staticKey, {
        kind: 'other-relay',
        relayHost: relayPage.host,
      });
    } else show({ kind: 'other-relay', relayHost: relayPage.host });
    return;
  }
  offered = { code: parsed.code, digest, relayHost: relayPage.host };
  if (loaded.kind === 'paired') {
    forgetFragment();
    startPaired(loaded.pairing, loaded.staticKey, { kind: 'new-pairing' });
    return;
  }
  showReadyToPair(offered, loaded.kind);
};

const storedPairing = (
  code: PairingCode,
  digests: readonly string[],
  outcome: Pick<StoredPairing, 'deviceToken' | 'runtimeTokenHash'>,
  staticKey: StaticKey,
  previous: LoadedPairing,
): StoredPairing => ({
  version: 1,
  relayUrl: code.relayUrl,
  responderKey: Uint8Array.from(code.responderKey),
  deviceToken: outcome.deviceToken,
  runtimeTokenHash: outcome.runtimeTokenHash,
  privateKey: staticKey.privateKey,
  pairingCodeDigests: [
    ...new Set([
      ...digests,
      ...(previous.kind === 'paired' ? previous.pairing.pairingCodeDigests : []),
    ]),
  ].slice(0, REMEMBERED_PAIRING_LINKS),
  passkeyUserId: previous.kind === 'paired' ? previous.pairing.passkeyUserId : newPasskeyUserId(),
  passkeyCredentialId: null,
});

const pairOffered = async (
  offer: Offer,
  previous: LoadedPairing,
  sent: { code: boolean },
): Promise<void> => {
  const staticKey = await StaticKey.generate();
  const pairing = pairWithCode({
    code: offer.code,
    staticKey,
    onProgress: (progress) => {
      if (progress.kind === 'enter-code' && progress.entry === 'checking') sent.code = true;
      show({ kind: 'pairing', progress });
    },
  });
  codeEntry = pairing.enterCode;
  const outcome = await pairing.outcome.finally(() => {
    codeEntry = null;
  });
  if (outcome.kind === 'failed') {
    show({
      kind: 'pairing-failed',
      reason: outcome.reason,
      codeSent: sent.code,
      stored: previous.kind,
    });
    return;
  }
  const digests = [offer.digest, ...(launchLink?.tried === true ? [launchLink.digest] : [])];
  const stored = storedPairing(offer.code, digests, outcome, staticKey, previous);
  try {
    await savePairing(stored);
  } catch (cause) {
    if (!(cause instanceof DOMException)) throw cause;
    show({
      kind: 'pairing-failed',
      reason: 'not-stored',
      codeSent: true,
      stored: previous.kind,
    });
    return;
  }
  startPaired(stored, staticKey, null);
};

const pair = async (): Promise<void> => {
  if (offered === null) return;
  const chosen = offered;
  offered = null;
  if (launchLink?.digest === chosen.digest) launchLink.tried = true;
  forgetFragment();
  if ('storage' in navigator) void navigator.storage.persist().catch(broken);
  const previous = await loadPairing();
  const sent = { code: false };
  try {
    await pairOffered(chosen, previous, sent);
  } catch (error) {
    show(brokenScreen(error, sent.code));
  }
};

const resume = async (): Promise<void> => {
  const loaded = await loadPairing();
  if (loaded.kind === 'paired') startPaired(loaded.pairing, loaded.staticKey, null);
  else show({ kind: 'unpaired', stored: loaded.kind, link: 'none' });
};

const passkeyRefusal = (answer: Answer): PasskeyFailure => {
  if (answer.kind === 'unanswered') return 'unanswered';
  const { message } = answer;
  return message.type === 'error' && message.code === 'passkey-already-registered'
    ? 'already-registered'
    : 'refused';
};

const decisionFailureOf = (code: PairedPhoneErrorCode): DecisionFailure => {
  switch (code) {
    case 'passkey-missing':
      return 'passkey-missing';
    case 'not-allowed':
      return 'not-allowed-here';
    case 'emergency-stop':
      return 'emergency-stop';
    case 'stale':
    case 'not-found':
      return 'stale';
    case 'challenge-rejected':
      return 'challenge-rejected';
    case 'assertion-rejected':
      return 'assertion-rejected';
    case 'clock-uncertain':
      return 'clock-uncertain';
    case 'invalid-request':
    case 'unsupported-version':
    case 'unsupported-request':
    case 'passkey-already-registered':
    case 'unavailable':
      return 'refused';
  }
};

const decisionRefusal = (answer: Answer): DecisionFailure => {
  if (answer.kind === 'unanswered') return 'unanswered';
  const { message } = answer;
  return message.type === 'error' ? decisionFailureOf(message.code) : 'refused';
};

const registerPasskey = (paired: Paired): void => {
  if (paired.view.link !== 'connected' || paired.view.passkey.kind === 'registering') return;
  updatePaired(paired, { passkey: { kind: 'registering' } });
  void (async () => {
    const begun = await paired.link.ask({ type: 'begin-passkey-registration' });
    if (begun.kind === 'unanswered' || begun.message.type !== 'passkey-registration-challenge') {
      updatePaired(paired, {
        passkey: {
          kind: 'failed',
          reason:
            begun.kind === 'unanswered'
              ? 'unanswered'
              : begun.message.type === 'error' &&
                  begun.message.code === 'passkey-already-registered'
                ? 'already-registered'
                : 'challenge-refused',
        },
      });
      return;
    }
    const challenge = begun.message;
    const created = await createPasskey({
      userId: paired.pairing.passkeyUserId,
      challenge: challenge.challenge,
      relyingPartyId: challenge.relyingPartyId,
      algorithm: challenge.algorithm,
    });
    if (created.kind === 'failed') {
      updatePaired(paired, { passkey: { kind: 'failed', reason: created.reason } });
      return;
    }
    const answer = await paired.link.ask({
      type: 'register-passkey',
      challengeId: challenge.challengeId,
      credentialId: created.credentialId,
      clientDataJSON: created.clientDataJSON,
      attestationObject: created.attestationObject,
    });
    if (answer.kind === 'unanswered' || answer.message.type !== 'passkey-registered') {
      updatePaired(paired, { passkey: { kind: 'failed', reason: passkeyRefusal(answer) } });
      return;
    }
    paired.pairing = { ...paired.pairing, passkeyCredentialId: created.credentialId };
    await savePairing(paired.pairing);
    updatePaired(paired, { passkey: { kind: 'registered' } });
  })().catch(broken);
};

const turnOnNotifications = (paired: Paired): void => {
  const key = paired.pushServerKey;
  if (
    paired.view.link !== 'connected' ||
    paired.view.notifications.kind !== 'off' ||
    key === null
  ) {
    return;
  }
  const permission = Notification.requestPermission();
  updatePaired(paired, { notifications: { kind: 'changing' } });
  void (async () => {
    const subscribed = await subscribeToPush(permission, key);
    if (subscribed.kind === 'failed') {
      updatePaired(paired, { notifications: { kind: 'off', problem: subscribed.reason } });
      return;
    }
    const answer = await paired.link.ask({
      type: 'turn-on-notifications',
      subscription: subscribed.subscription,
    });
    if (answer.kind === 'unanswered') {
      updatePaired(paired, { notifications: { kind: 'off', problem: 'unanswered' } });
      return;
    }
    if (answer.message.type !== 'notifications' || !answer.message.enabled) {
      await unsubscribeFromPush();
      updatePaired(paired, { notifications: { kind: 'off', problem: 'refused' } });
      return;
    }
    updatePaired(paired, { notifications: { kind: 'on', problem: null } });
  })().catch(broken);
};

const turnOffNotifications = (paired: Paired): void => {
  if (paired.view.link !== 'connected' || paired.view.notifications.kind !== 'on') return;
  updatePaired(paired, { notifications: { kind: 'changing' } });
  void (async () => {
    const answer = await paired.link.ask({ type: 'turn-off-notifications' });
    if (answer.kind === 'unanswered') {
      updatePaired(paired, { notifications: { kind: 'on', problem: 'unanswered' } });
      return;
    }
    if (answer.message.type !== 'notifications' || answer.message.enabled) {
      updatePaired(paired, { notifications: { kind: 'on', problem: 'refused' } });
      return;
    }
    await unsubscribeFromPush();
    updatePaired(paired, { notifications: { kind: 'off', problem: null } });
  })().catch(broken);
};

const decide = (paired: Paired, actionId: string, outcome: DecisionOutcome): void => {
  if (paired.view.link !== 'connected' || paired.view.decision.kind === 'deciding') return;
  const failed = (reason: DecisionFailure): void => {
    updatePaired(paired, { decision: { kind: 'failed', actionId, outcome, reason } });
  };
  const refused = (answer: Answer): void => {
    const reason = decisionRefusal(answer);
    failed(reason);
    if (reason !== 'unanswered') void readOpenedAgain(paired, actionId).catch(broken);
  };
  updatePaired(paired, { decision: { kind: 'deciding', actionId, outcome } });
  void (async () => {
    const begun = await paired.link.ask({ type: 'begin-decision', actionId, outcome });
    if (begun.kind === 'unanswered' || begun.message.type !== 'decision-challenge') {
      refused(begun);
      return;
    }
    const challenge = begun.message;
    const credentialId = challenge.credentialId;
    const confirmed =
      credentialId === null
        ? null
        : await confirmWithPasskey({
            credentialId,
            challenge: challenge.challenge,
            relyingPartyId: challenge.relyingPartyId,
          });
    if (confirmed !== null && confirmed.kind === 'failed') {
      failed(confirmed.reason);
      return;
    }
    const answer = await paired.link.ask({
      type: 'decide',
      challengeId: challenge.challengeId,
      ...(confirmed === null
        ? {}
        : {
            assertion: {
              credentialId: confirmed.credentialId,
              clientDataJSON: confirmed.clientDataJSON,
              authenticatorData: confirmed.authenticatorData,
              signature: confirmed.signature,
            },
          }),
    });
    if (answer.kind === 'unanswered' || answer.message.type !== 'decided') {
      refused(answer);
      return;
    }
    const { message } = answer;
    updatePaired(paired, {
      decision: {
        kind: 'decided',
        actionId: message.actionId,
        outcome: message.outcome,
        title: message.title,
      },
    });
    await listProposals(paired);
  })().catch(broken);
};

const stopEverything = (paired: Paired): void => {
  if (paired.view.link !== 'connected' || paired.view.stop.kind === 'stopping') return;
  updatePaired(paired, { stop: { kind: 'stopping' } });
  const { opened } = paired.view;
  if (opened !== null) updatePaired(paired, { opened: readingAgain(paired, opened.actionId) });
  const stopId = newPhoneStopId();
  void (async () => {
    const answer = await paired.link.ask({ type: 'emergency-stop', stopId });
    if (answer.kind === 'unanswered') {
      updatePaired(paired, { stop: { kind: 'failed', reason: 'unanswered' } });
      await readOpenedAgain(paired);
      return;
    }
    const { message } = answer;
    if (message.type === 'error' && message.code === 'stale') {
      updatePaired(paired, { stop: { kind: 'lifted' } });
      await Promise.all([listProposals(paired), readOpenedAgain(paired)]);
      return;
    }
    if (message.type !== 'stopped' && message.type !== 'already-stopped') {
      const isUnsure = message.type === 'error' && message.code === 'unavailable';
      updatePaired(paired, {
        stop: { kind: 'failed', reason: isUnsure ? 'unanswered' : 'refused' },
      });
      await readOpenedAgain(paired);
      return;
    }
    updatePaired(paired, {
      stop: {
        kind: 'stopped',
        cancelled: message.type === 'stopped' ? message.cancelled : null,
      },
    });
    await Promise.all([listProposals(paired), readOpenedAgain(paired)]);
  })().catch(broken);
};

const readingAgain = (
  { view: { opened } }: Paired,
  actionId: string,
): Extract<OpenedProposal, { readonly kind: 'reading' | 'unanswered' }> => ({
  kind: 'reading',
  actionId,
  canReject:
    opened?.actionId === actionId &&
    (opened.kind === 'shown'
      ? opened.outcomes.includes('reject')
      : 'canReject' in opened && opened.canReject),
});

const openedFrom = (
  { actionId, canReject }: { readonly actionId: string; readonly canReject: boolean },
  answer: Answer,
): OpenedProposal => {
  if (answer.kind === 'unanswered') return { kind: 'unanswered', actionId, canReject };
  const { message } = answer;
  if (message.type === 'decision-material' && message.actionId === actionId) {
    const { material, outcomes, approval = null } = message;
    return { kind: 'shown', actionId, material, outcomes, withheld: approval };
  }
  if (message.type === 'error' && message.code === 'not-found') return { kind: 'gone', actionId };
  if (message.type === 'error' && message.code === 'emergency-stop') {
    return { kind: 'stopped', actionId };
  }
  return { kind: 'unreadable', actionId };
};

const openProposal = async (paired: Paired, actionId: string): Promise<void> => {
  const reading = readingAgain(paired, actionId);
  updatePaired(paired, { opened: reading });
  const answer = await paired.link.ask({ type: 'read-decision-material', actionId });
  if (paired.view.opened === reading) {
    updatePaired(paired, { opened: openedFrom(reading, answer) });
  }
};

const readOpenedAgain = async (
  paired: Paired,
  actionId = paired.view.opened?.actionId,
): Promise<void> => {
  if (actionId !== undefined && paired.view.opened?.actionId === actionId) {
    await openProposal(paired, actionId);
  }
};

const offerFromStorage = async (codeText: string): Promise<void> => {
  offer(codeText, await sha256Hex(codeText), await loadPairing());
};

const actions: Actions = {
  useLink: (text) => {
    const trimmed = text.trim();
    const codeText = URL.canParse(trimmed) ? new URL(trimmed).hash.slice(1) : trimmed;
    void offerFromStorage(codeText).catch(broken);
  },
  pair: () => {
    void pair().catch(broken);
  },
  enterCode: (text) => {
    const parsed = TerminalCodeSchema.safeParse(text.replace(/\s/gu, ''));
    if (parsed.success) codeEntry?.(parsed.data);
  },
  pairNewLink: () => {
    if (offered !== null) showReadyToPair(offered, 'paired');
  },
  resume: () => {
    void resume().catch(broken);
  },
  registerPasskey: () => {
    if (current !== null) registerPasskey(current);
  },
  turnOnNotifications: () => {
    if (current !== null) turnOnNotifications(current);
  },
  turnOffNotifications: () => {
    if (current !== null) turnOffNotifications(current);
  },
  refresh: () => {
    if (current !== null) void listProposals(current).catch(broken);
  },
  openProposal: (actionId) => {
    if (current !== null) void openProposal(current, actionId).catch(broken);
  },
  closeProposal: () => {
    if (current !== null) updatePaired(current, { opened: null, decision: { kind: 'none' } });
  },
  decide: (actionId, outcome) => {
    if (current !== null) decide(current, actionId, outcome);
  },
  askStop: () => {
    if (current !== null) updatePaired(current, { stop: { kind: 'asking' } });
  },
  cancelStop: () => {
    if (current !== null) updatePaired(current, { stop: { kind: 'none' } });
  },
  stopEverything: () => {
    if (current !== null) stopEverything(current);
  },
};

const start = async (): Promise<void> => {
  render({ kind: 'opening' }, actions);
  const loaded = await loadPairing();
  const fragment = location.hash.slice(1);
  if (fragment !== '') {
    launchLink = { digest: await sha256Hex(fragment), tried: false };
    offer(fragment, launchLink.digest, loaded);
    return;
  }
  if (loaded.kind === 'paired') {
    startPaired(loaded.pairing, loaded.staticKey, null);
    return;
  }
  show({ kind: 'unpaired', stored: loaded.kind, link: 'none' });
};

addEventListener('hashchange', () => {
  const fragment = location.hash.slice(1);
  if (fragment !== '') void offerFromStorage(fragment).catch(broken);
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || current === null) return;
  current.link.wake();
  if (current.view.link === 'connected') void refreshPaired(current).catch(broken);
});

void start().catch(broken);
