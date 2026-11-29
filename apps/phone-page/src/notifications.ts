import {
  PhonePushSubscriptionSchema,
  toBase64url,
  type PhonePushSubscription,
} from '@stendar/paired-phone-protocol';

import { PHONE_PAGE_FILES } from '@stendar/control/contracts/relay-wire';

export type NotificationsSupport = 'supported' | 'home-screen-needed' | 'unsupported';

export type SubscribeFailure = 'denied' | 'not-subscribed' | 'push-service-unsupported';

export type Subscribed =
  | { readonly kind: 'subscribed'; readonly subscription: PhonePushSubscription }
  | { readonly kind: 'failed'; readonly reason: SubscribeFailure };

export const inSafariTab = (): boolean =>
  'standalone' in navigator && navigator.standalone === false;

export const notificationsSupport = (): NotificationsSupport => {
  if (inSafariTab()) return 'home-screen-needed';
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
    ? 'supported'
    : 'unsupported';
};

export const prepareNotifications = async (): Promise<void> => {
  await navigator.serviceWorker.register(PHONE_PAGE_FILES.serviceWorker);
};

const sameKey = (held: ArrayBuffer | null, wanted: Uint8Array): boolean =>
  held !== null && toBase64url(new Uint8Array(held)) === toBase64url(wanted);

const keyOf = (subscription: PushSubscription, name: PushEncryptionKeyName): string => {
  const key = subscription.getKey(name);
  return key === null ? '' : toBase64url(new Uint8Array(key));
};

const parsedSubscription = (subscription: PushSubscription) =>
  PhonePushSubscriptionSchema.safeParse({
    endpoint: subscription.endpoint,
    p256dh: keyOf(subscription, 'p256dh'),
    auth: keyOf(subscription, 'auth'),
  });

export type HeldSubscription =
  | { readonly kind: 'held'; readonly subscription: PhonePushSubscription }
  | { readonly kind: 'none' | 'unusable' };

export const heldSubscription = async (
  applicationServerKey: Uint8Array<ArrayBuffer>,
): Promise<HeldSubscription> => {
  const registration = await navigator.serviceWorker.getRegistration();
  const subscription = await registration?.pushManager.getSubscription();
  if (subscription === undefined || subscription === null) return { kind: 'none' };
  if (!sameKey(subscription.options.applicationServerKey, applicationServerKey)) {
    return { kind: 'unusable' };
  }
  const parsed = parsedSubscription(subscription);
  return parsed.success ? { kind: 'held', subscription: parsed.data } : { kind: 'unusable' };
};

const pushSubscription = async (
  manager: PushManager,
  applicationServerKey: Uint8Array<ArrayBuffer>,
): Promise<PushSubscription | null> => {
  const held = await manager.getSubscription();
  if (held !== null && sameKey(held.options.applicationServerKey, applicationServerKey)) {
    return held;
  }
  await held?.unsubscribe();
  try {
    return await manager.subscribe({ userVisibleOnly: true, applicationServerKey });
  } catch (cause) {
    if (cause instanceof DOMException) return null;
    throw cause;
  }
};

export const subscribeToPush = async (
  permission: Promise<NotificationPermission>,
  applicationServerKey: Uint8Array<ArrayBuffer>,
): Promise<Subscribed> => {
  if ((await permission) !== 'granted') return { kind: 'failed', reason: 'denied' };
  await prepareNotifications();
  const registration = await navigator.serviceWorker.ready;
  const subscription = await pushSubscription(registration.pushManager, applicationServerKey);
  if (subscription === null) return { kind: 'failed', reason: 'not-subscribed' };
  const parsed = parsedSubscription(subscription);
  if (parsed.success) return { kind: 'subscribed', subscription: parsed.data };
  await subscription.unsubscribe();
  return { kind: 'failed', reason: 'push-service-unsupported' };
};

export const unsubscribeFromPush = async (): Promise<void> => {
  const registration = await navigator.serviceWorker.getRegistration();
  const subscription = await registration?.pushManager.getSubscription();
  await subscription?.unsubscribe();
};
