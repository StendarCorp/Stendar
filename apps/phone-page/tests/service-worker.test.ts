import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

const builtWorker = readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'page', 'service-worker.js'),
  'utf8',
);

const scope = 'https://relay.test/';

interface Shown {
  readonly title: string;
  readonly options: unknown;
}

const startWorker = (windows: readonly { readonly focus: () => Promise<void> }[]) => {
  const shown: Shown[] = [];
  const opened: string[] = [];
  const listeners = new Map<string, (event: object) => void>();
  class ServiceWorkerRegistration {
    readonly scope = scope;
    showNotification(title: string, options: unknown): Promise<void> {
      shown.push({ title, options });
      return Promise.resolve();
    }
  }
  class Notification {
    closed = false;
    close(): void {
      this.closed = true;
    }
  }
  const workerGlobal: Record<string, unknown> = {
    ServiceWorkerRegistration,
    Notification,
    registration: new ServiceWorkerRegistration(),
    clients: {
      matchAll: () => Promise.resolve(windows),
      openWindow: (url: string) => {
        opened.push(url);
        return Promise.resolve(null);
      },
    },
    addEventListener: (type: string, listener: (event: object) => void) => {
      listeners.set(type, listener);
    },
  };
  workerGlobal.self = workerGlobal;
  runInNewContext(builtWorker, workerGlobal);
  const dispatch = async (type: string, fields: object): Promise<void> => {
    const work: Promise<unknown>[] = [];
    listeners.get(type)?.({
      ...fields,
      waitUntil: (promise: Promise<unknown>) => work.push(promise),
    });
    await Promise.all(work);
  };
  return { shown, opened, dispatch, notification: () => new Notification() };
};

describe('the phone page service worker', () => {
  it('shows the same fixed notification for every push and never shows what the push carries', async () => {
    const worker = startWorker([]);

    await worker.dispatch('push', { data: { text: () => 'Approve act_1 for 1,000 USD' } });
    await worker.dispatch('push', { data: null });

    const fixed = {
      title: 'Stendar',
      options: { body: 'A proposal is waiting for your decision.', tag: 'proposal-waiting' },
    };
    expect(worker.shown).toEqual([fixed, fixed]);
  });

  it('closes a tapped notification and brings an open page forward rather than opening another', async () => {
    let focused = 0;
    const worker = startWorker([
      {
        focus: () => {
          focused += 1;
          return Promise.resolve();
        },
      },
    ]);
    const notification = worker.notification();

    await worker.dispatch('notificationclick', { notification });

    expect({ closed: notification.closed, focused, opened: worker.opened }).toEqual({
      closed: true,
      focused: 1,
      opened: [],
    });
  });

  it('opens the page at its scope when a notification is tapped and no page is open', async () => {
    const worker = startWorker([]);

    await worker.dispatch('notificationclick', { notification: worker.notification() });

    expect(worker.opened).toEqual([scope]);
  });
});
