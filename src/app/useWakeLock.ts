import { useEffect, useState } from 'react';
import { usePlatform } from '../platform';

export interface WakeLockState {
  readonly supported: boolean;
  readonly active: boolean;
}

/**
 * Keeps tablet and desktop screens awake while a practice session/clock is active.
 * Re-acquires automatically when the document becomes visible again.
 */
export function useWakeLock(shouldLock: boolean): WakeLockState {
  const { wakeLock } = usePlatform();
  const supported = wakeLock.supported;
  const [active, setActive] = useState<boolean>(false);

  useEffect(() => {
    if (!supported || !shouldLock) {
      setActive(false);
      return;
    }

    let cancelled = false;
    let releaseFn: (() => Promise<void>) | null = null;

    const handleRelease = () => {
      releaseFn = null;
      if (!cancelled) {
        setActive(false);
      }
    };

    const requestLock = async () => {
      if (cancelled || releaseFn !== null || document.visibilityState !== 'visible') {
        return;
      }
      try {
        const nextRelease = await wakeLock.acquire(handleRelease);
        if (cancelled) {
          void nextRelease().catch(() => {});
          return;
        }
        releaseFn = nextRelease;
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
      if (releaseFn) {
        const toRelease = releaseFn;
        releaseFn = null;
        void toRelease().catch(() => {});
      }
      setActive(false);
    };
  }, [shouldLock, supported, wakeLock]);

  return { supported, active };
}
