import { useEffect, useState } from 'react';

export interface WakeLockState {
  readonly supported: boolean;
  readonly active: boolean;
}

function isWakeLockSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    'wakeLock' in navigator &&
    typeof navigator.wakeLock?.request === 'function'
  );
}

/**
 * Keeps tablet and desktop screens awake while a practice session/clock is active.
 * Re-acquires automatically when the document becomes visible again.
 */
export function useWakeLock(shouldLock: boolean): WakeLockState {
  const [supported] = useState<boolean>(isWakeLockSupported);
  const [active, setActive] = useState<boolean>(false);

  useEffect(() => {
    if (!supported || !shouldLock) {
      setActive(false);
      return;
    }

    let cancelled = false;
    let sentinel: WakeLockSentinel | null = null;

    const handleRelease = () => {
      sentinel = null;
      if (!cancelled) {
        setActive(false);
      }
    };

    const requestLock = async () => {
      if (cancelled || sentinel !== null || document.visibilityState !== 'visible') {
        return;
      }
      try {
        const next = await navigator.wakeLock.request('screen');
        if (cancelled) {
          void next.release().catch(() => {});
          return;
        }
        sentinel = next;
        sentinel.addEventListener('release', handleRelease);
        setActive(true);
      } catch {
        // Browsers may reject wake lock under battery saver or non-active tabs.
        if (!cancelled) {
          setActive(false);
        }
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void requestLock();
      }
    };

    void requestLock();
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (sentinel) {
        sentinel.removeEventListener('release', handleRelease);
        void sentinel.release().catch(() => {});
        sentinel = null;
      }
      setActive(false);
    };
  }, [shouldLock, supported]);

  return { supported, active };
}
