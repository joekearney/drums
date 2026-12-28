import { useCallback, useEffect, useState } from 'react';
import { areRoutesEqual, formatAppRoute, parseAppRoute, type AppRoute } from './appRoute';

export interface NavigateOptions {
  readonly replace?: boolean;
}

export interface AppRouteState {
  readonly route: AppRoute;
  readonly navigate: (next: AppRoute, options?: NavigateOptions) => void;
}

function readCurrentRoute(): AppRoute {
  if (typeof window === 'undefined') {
    return { kind: 'live' };
  }
  return parseAppRoute(window.location.pathname, window.location.search);
}

export function useAppRoute(): AppRouteState {
  const [route, setRoute] = useState<AppRoute>(readCurrentRoute);

  useEffect(() => {
    const handlePopState = () => {
      const next = readCurrentRoute();
      setRoute((prev) => (areRoutesEqual(prev, next) ? prev : next));
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  const navigate = useCallback((next: AppRoute, options?: NavigateOptions) => {
    if (typeof window !== 'undefined') {
      const targetUrl = formatAppRoute(next);
      const currentUrl = `${window.location.pathname}${window.location.search}`;
      if (targetUrl !== currentUrl) {
        if (options?.replace) {
          window.history.replaceState(null, '', targetUrl);
        } else {
          window.history.pushState(null, '', targetUrl);
        }
      }
    }
    setRoute((prev) => (areRoutesEqual(prev, next) ? prev : next));
  }, []);

  return { route, navigate };
}
