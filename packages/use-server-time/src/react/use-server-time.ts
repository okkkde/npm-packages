import { useSyncExternalStore } from 'react';
import { defaultBrowserPlatform, isBrowserRuntime, serverTime } from '../web/shared.js';
import type { ServerTimeSnapshot } from '../web/shared.js';

const SERVER_PLACEHOLDER_SNAPSHOT: ServerTimeSnapshot = Object.freeze({
  time: 0,
  isRelativeAccurate: false,
});

function getServerSnapshot(): ServerTimeSnapshot {
  return SERVER_PLACEHOLDER_SNAPSHOT;
}

function getClientSnapshot(): ServerTimeSnapshot {
  if (!isBrowserRuntime()) {
    return SERVER_PLACEHOLDER_SNAPSHOT;
  }
  return serverTime.getSnapshot();
}

function subscribeClientStore(onStoreChange: () => void): () => void {
  if (!isBrowserRuntime()) {
    return () => {};
  }

  const snapshotBeforeAcquire = serverTime.getSnapshot();
  const releasePlatform = defaultBrowserPlatform.acquire();
  let notified = false;
  const wrappedListener = (): void => {
    notified = true;
    onStoreChange();
  };

  let unsubscribeClock: (() => void) | undefined = undefined;
  try {
    unsubscribeClock = serverTime.subscribe(wrappedListener);
  } catch (error) {
    releasePlatform();
    throw error;
  }

  const snapshotAfterSubscribe = serverTime.getSnapshot();
  if (!notified && snapshotAfterSubscribe !== snapshotBeforeAcquire) {
    onStoreChange();
  }

  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    if (unsubscribeClock !== undefined) {
      unsubscribeClock();
    }
    releasePlatform();
  };
}

export function useServerTime(): ServerTimeSnapshot {
  return useSyncExternalStore(subscribeClientStore, getClientSnapshot, getServerSnapshot);
}
