import { parsePairingCode, relayPageUrl, type PairingCode } from '@stendar/paired-phone-protocol';
import { StaticKey } from '@stendar/relay-channel';

import { openPairedLink, type Answer, type PairedLink } from './paired-link.js';
import { pairWithCode } from './pairing.js';
import { createPasskey, newPasskeyUserId } from './passkey.js';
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
  type LinkOffer,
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
  readonly link: PairedLink;
}

let offered: Offer | null = null;
let current: Paired | null = null;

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

const inSafariTab = (): boolean => 'standalone' in navigator && navigator.standalone === false;

const listProposals = async (paired: Paired): Promise<void> => {
  const answer = await paired.link.ask({ type: 'list-waiting-proposals' });
  if (answer.kind === 'unanswered') return;
  updatePaired(paired, {
    proposals:
      answer.message.type === 'waiting-proposals'
        ? { kind: 'listed', proposals: answer.message.proposals }
        : { kind: 'refused' },
  });
};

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
      if (status === 'connected') void listProposals(opened).catch(broken);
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
      proposals: { kind: 'loading' },
      opened: null,
      offer,
    },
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

const offer = async (codeText: string, loaded: LoadedPairing): Promise<void> => {
  const digest = await sha256Hex(codeText);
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
  digest: string,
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
    digest,
    ...(previous.kind === 'paired' ? previous.pairing.pairingCodeDigests : []),
  ].slice(0, REMEMBERED_PAIRING_LINKS),
  passkeyUserId: previous.kind === 'paired' ? previous.pairing.passkeyUserId : newPasskeyUserId(),
  passkeyCredentialId: null,
});

const pairOffered = async (
  offer: Offer,
  previous: LoadedPairing,
  digits: { shown: boolean },
): Promise<void> => {
  const staticKey = await StaticKey.generate();
  const outcome = await pairWithCode({
    code: offer.code,
    staticKey,
    onProgress: (progress) => {
      if (progress.kind === 'compare-digits') digits.shown = true;
      show({ kind: 'pairing', progress });
    },
  });
  if (outcome.kind === 'failed') {
    show({
      kind: 'pairing-failed',
      reason: outcome.reason,
      digitsShown: digits.shown,
      stored: previous.kind,
    });
    return;
  }
  const pairing = storedPairing(offer.code, offer.digest, outcome, staticKey, previous);
  try {
    await savePairing(pairing);
  } catch (cause) {
    if (!(cause instanceof DOMException)) throw cause;
    show({
      kind: 'pairing-failed',
      reason: 'not-stored',
      digitsShown: true,
      stored: previous.kind,
    });
    return;
  }
  startPaired(pairing, staticKey, null);
};

const pair = async (): Promise<void> => {
  if (offered === null) return;
  const chosen = offered;
  offered = null;
  forgetFragment();
  if ('storage' in navigator) void navigator.storage.persist().catch(broken);
  const previous = await loadPairing();
  const digits = { shown: false };
  try {
    await pairOffered(chosen, previous, digits);
  } catch (error) {
    show(brokenScreen(error, digits.shown));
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

const registerPasskey = (paired: Paired): void => {
  if (paired.view.link !== 'connected' || paired.view.passkey.kind === 'registering') return;
  const creating = createPasskey(paired.pairing.passkeyUserId);
  updatePaired(paired, { passkey: { kind: 'registering' } });
  void creating
    .then(async (created) => {
      if (created.kind === 'failed') {
        updatePaired(paired, { passkey: { kind: 'failed', reason: created.reason } });
        return;
      }
      const answer = await paired.link.ask({
        type: 'register-passkey',
        credentialId: created.credentialId,
        publicKey: created.publicKey,
        algorithm: created.algorithm,
        origin: location.origin,
      });
      if (answer.kind === 'unanswered' || answer.message.type !== 'passkey-registered') {
        updatePaired(paired, { passkey: { kind: 'failed', reason: passkeyRefusal(answer) } });
        return;
      }
      paired.pairing = { ...paired.pairing, passkeyCredentialId: created.credentialId };
      await savePairing(paired.pairing);
      updatePaired(paired, { passkey: { kind: 'registered' } });
    })
    .catch(broken);
};

const openedFrom = (actionId: string, answer: Answer): OpenedProposal => {
  if (answer.kind === 'unanswered') return { kind: 'unanswered', actionId };
  const { message } = answer;
  if (message.type === 'decision-material' && message.actionId === actionId) {
    return { kind: 'shown', actionId, material: message.material };
  }
  if (message.type === 'error' && message.code === 'not-found') return { kind: 'gone', actionId };
  return { kind: 'unreadable', actionId };
};

const openProposal = async (paired: Paired, actionId: string): Promise<void> => {
  updatePaired(paired, { opened: { kind: 'reading', actionId } });
  const answer = await paired.link.ask({ type: 'read-decision-material', actionId });
  if (paired.view.opened?.actionId !== actionId) return;
  updatePaired(paired, { opened: openedFrom(actionId, answer) });
};

const offerFromStorage = async (codeText: string): Promise<void> => {
  await offer(codeText, await loadPairing());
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
  pairNewLink: () => {
    if (offered !== null) showReadyToPair(offered, 'paired');
  },
  resume: () => {
    void resume().catch(broken);
  },
  registerPasskey: () => {
    if (current !== null) registerPasskey(current);
  },
  refresh: () => {
    if (current !== null) void listProposals(current).catch(broken);
  },
  openProposal: (actionId) => {
    if (current !== null) void openProposal(current, actionId).catch(broken);
  },
  closeProposal: () => {
    if (current !== null) updatePaired(current, { opened: null });
  },
};

const start = async (): Promise<void> => {
  render({ kind: 'opening' }, actions);
  const loaded = await loadPairing();
  const fragment = location.hash.slice(1);
  if (fragment !== '') {
    await offer(fragment, loaded);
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
  if (current.view.link === 'connected') void listProposals(current).catch(broken);
});

void start().catch(broken);
