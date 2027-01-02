export type HistoryAnalysisTab = 'timing' | 'dynamics';

export type AppRoute =
  | { readonly kind: 'live' }
  | { readonly kind: 'simulate'; readonly takeId: string }
  | { readonly kind: 'tracks' }
  | { readonly kind: 'track-click'; readonly trackId: string }
  | { readonly kind: 'history-index' }
  | {
      readonly kind: 'history-take';
      readonly takeId: string;
      readonly tab: HistoryAnalysisTab;
      readonly barIndex: number | null;
    };

function safeDecodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function parseBarQueryParam(search: string): number | null {
  if (!search) return null;
  const params = new URLSearchParams(search);
  const raw = params.get('bar');
  if (raw === null || !/^\d+$/.test(raw)) return null;
  const oneBased = Number(raw);
  if (!Number.isInteger(oneBased) || oneBased < 0 || oneBased > 10000) return null;
  return oneBased - 1;
}

export function parseAppRoute(pathname: string, search = ''): AppRoute {
  const segments = pathname
    .split('/')
    .filter((s) => s.length > 0)
    .map(safeDecodeSegment);

  if (segments.length === 0) {
    return { kind: 'live' };
  }

  const head = segments[0];
  if (head === 'simulate') {
    const takeId = segments[1];
    if (takeId && takeId.length > 0) {
      return { kind: 'simulate', takeId };
    }
    return { kind: 'live' };
  }

  if (head === 'tracks') {
    const trackId = segments[1];
    if (trackId && trackId.length > 0 && segments[2] === 'click') {
      return { kind: 'track-click', trackId };
    }
    return { kind: 'tracks' };
  }

  if (head === 'history') {
    const takeId = segments[1];
    if (!takeId || takeId.length === 0) {
      return { kind: 'history-index' };
    }
    const tab: HistoryAnalysisTab = segments[2] === 'dynamics' ? 'dynamics' : 'timing';
    const barIndex = tab === 'timing' ? parseBarQueryParam(search) : null;
    return { kind: 'history-take', takeId, tab, barIndex };
  }

  return { kind: 'live' };
}

export function formatAppRoute(route: AppRoute): string {
  switch (route.kind) {
    case 'live':
      return '/';
    case 'simulate':
      return `/simulate/${encodeURIComponent(route.takeId)}`;
    case 'tracks':
      return '/tracks';
    case 'track-click':
      return `/tracks/${encodeURIComponent(route.trackId)}/click`;
    case 'history-index':
      return '/history';
    case 'history-take': {
      const base = `/history/${encodeURIComponent(route.takeId)}${
        route.tab === 'dynamics' ? '/dynamics' : ''
      }`;
      if (route.tab === 'timing' && route.barIndex !== null) {
        return `${base}?bar=${route.barIndex + 1}`;
      }
      return base;
    }
  }
}

export function areRoutesEqual(a: AppRoute, b: AppRoute): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case 'live':
    case 'tracks':
    case 'history-index':
      return true;
    case 'simulate':
      return b.kind === 'simulate' && a.takeId === b.takeId;
    case 'track-click':
      return b.kind === 'track-click' && a.trackId === b.trackId;
    case 'history-take':
      return (
        b.kind === 'history-take' &&
        a.takeId === b.takeId &&
        a.tab === b.tab &&
        a.barIndex === b.barIndex
      );
  }
}
