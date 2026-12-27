/**
 * Cook Mode helpers: Screen Wake Lock API.
 *
 * The browser drops the lock whenever the page is hidden (app switch, manual
 * screen lock), so we remember that it is wanted and take it again on return.
 */

let wakeLockSentinel = null;
let pendingRequest = null;
let isWanted = false;
let notify = null;
let listenersBound = false;

export function isWakeLockSupported() {
  return 'wakeLock' in navigator;
}

export function isWakeLockActive() {
  return Boolean(wakeLockSentinel);
}

async function requestLock() {
  try {
    const sentinel = await navigator.wakeLock.request('screen');
    if (!isWanted) {
      // Turned off while the request was in flight.
      await sentinel.release().catch(() => {});
      return false;
    }
    wakeLockSentinel = sentinel;
    sentinel.addEventListener('release', () => {
      if (wakeLockSentinel !== sentinel) return;
      wakeLockSentinel = null;
      notify?.(false, 'Screen wake lock released.');
    });
    notify?.(true, 'Screen will stay awake while the app is open.');
    return true;
  } catch (err) {
    if (isWanted) notify?.(false, `Could not enable Wake Lock: ${err.message}`);
    return false;
  }
}

function acquireLock() {
  if (wakeLockSentinel) return Promise.resolve(true);
  pendingRequest ??= requestLock().finally(() => {
    pendingRequest = null;
  });
  return pendingRequest;
}

function reacquireIfWanted() {
  if (isWanted && document.visibilityState === 'visible') acquireLock();
}

function bindReacquireListeners() {
  if (listenersBound) return;
  listenersBound = true;
  document.addEventListener('visibilitychange', reacquireIfWanted);
  // Some browsers refuse the lock until the user taps, or while the battery is low.
  document.addEventListener('click', reacquireIfWanted);
}

export async function setWakeLockEnabled(enabled, onChange) {
  if (onChange) notify = onChange;

  if (!isWakeLockSupported()) {
    notify?.(false, 'Wake Lock not supported in this browser.');
    return false;
  }

  isWanted = enabled;
  if (enabled) {
    bindReacquireListeners();
    return acquireLock();
  }

  const sentinel = wakeLockSentinel;
  wakeLockSentinel = null;
  await sentinel?.release().catch(() => {});
  notify?.(false, 'Wake Lock off.');
  return false;
}
