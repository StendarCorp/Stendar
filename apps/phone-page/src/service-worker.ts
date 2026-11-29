const NOTIFICATION_TITLE = 'Stendar';
const NOTIFICATION_BODY = 'A proposal is waiting for your decision.';
const NOTIFICATION_TAG = 'proposal-waiting';

interface ExtendableEvent extends Event {
  readonly waitUntil: (work: Promise<unknown>) => void;
}

interface WindowClient {
  readonly focus: () => Promise<unknown>;
}

interface WorkerClients {
  readonly matchAll: (options: {
    readonly type: 'window';
    readonly includeUncontrolled: boolean;
  }) => Promise<readonly unknown[]>;
  readonly openWindow: (url: string) => Promise<unknown>;
}

const isExtendable = (event: Event): event is ExtendableEvent =>
  'waitUntil' in event && typeof event.waitUntil === 'function';

const isWindowClient = (value: unknown): value is WindowClient =>
  typeof value === 'object' &&
  value !== null &&
  'focus' in value &&
  typeof value.focus === 'function';

const isWorkerClients = (value: unknown): value is WorkerClients =>
  typeof value === 'object' &&
  value !== null &&
  'matchAll' in value &&
  typeof value.matchAll === 'function' &&
  'openWindow' in value &&
  typeof value.openWindow === 'function';

const workerScope: object = self;

const workerRegistration = (): ServiceWorkerRegistration | null =>
  'registration' in workerScope && workerScope.registration instanceof ServiceWorkerRegistration
    ? workerScope.registration
    : null;

addEventListener('push', (event) => {
  const registration = workerRegistration();
  if (!isExtendable(event) || registration === null) return;
  event.waitUntil(
    registration.showNotification(NOTIFICATION_TITLE, {
      body: NOTIFICATION_BODY,
      tag: NOTIFICATION_TAG,
    }),
  );
});

addEventListener('notificationclick', (event) => {
  if ('notification' in event && event.notification instanceof Notification) {
    event.notification.close();
  }
  const registration = workerRegistration();
  const clients = 'clients' in workerScope ? workerScope.clients : null;
  if (!isExtendable(event) || registration === null || !isWorkerClients(clients)) return;
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((open) => {
      const shown = open.find(isWindowClient);
      return shown === undefined ? clients.openWindow(registration.scope) : shown.focus();
    }),
  );
});
