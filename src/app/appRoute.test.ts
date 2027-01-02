import { describe, expect, it } from 'vitest';
import { areRoutesEqual, formatAppRoute, parseAppRoute, type AppRoute } from './appRoute';

describe('appRoute', () => {
  it('parses live, simulate, history-index, and history-take routes', () => {
    expect(parseAppRoute('/')).toEqual({ kind: 'live' });
    expect(parseAppRoute('///')).toEqual({ kind: 'live' });
    expect(parseAppRoute('/simulate/demo-semiquaver-100-bpm')).toEqual({
      kind: 'simulate',
      takeId: 'demo-semiquaver-100-bpm',
    });
    expect(parseAppRoute('/simulate/take%20with%20spaces')).toEqual({
      kind: 'simulate',
      takeId: 'take with spaces',
    });
    expect(parseAppRoute('/simulate')).toEqual({ kind: 'live' });
    expect(parseAppRoute('/history')).toEqual({ kind: 'history-index' });
    expect(parseAppRoute('/history/')).toEqual({ kind: 'history-index' });
    expect(parseAppRoute('/history/abc-123')).toEqual({
      kind: 'history-take',
      takeId: 'abc-123',
      tab: 'timing',
      barIndex: null,
    });
    expect(parseAppRoute('/history/abc-123/dynamics')).toEqual({
      kind: 'history-take',
      takeId: 'abc-123',
      tab: 'dynamics',
      barIndex: null,
    });
    expect(parseAppRoute('/history/abc-123/unknown-tab')).toEqual({
      kind: 'history-take',
      takeId: 'abc-123',
      tab: 'timing',
      barIndex: null,
    });
    expect(parseAppRoute('/tracks')).toEqual({ kind: 'tracks' });
    expect(parseAppRoute('/tracks/')).toEqual({ kind: 'tracks' });
    expect(parseAppRoute('/tracks/trk-0123456789abcdef/click')).toEqual({
      kind: 'track-click',
      trackId: 'trk-0123456789abcdef',
    });
    expect(parseAppRoute('/tracks/trk%20with%20space/click')).toEqual({
      kind: 'track-click',
      trackId: 'trk with space',
    });
    expect(parseAppRoute('/tracks/trk-0123/other')).toEqual({ kind: 'tracks' });
  });

  it('parses 1-based ?bar= query parameter on timing tab only', () => {
    expect(parseAppRoute('/history/abc-123', '?bar=5')).toEqual({
      kind: 'history-take',
      takeId: 'abc-123',
      tab: 'timing',
      barIndex: 4,
    });
    expect(parseAppRoute('/history/abc-123', '?bar=0')).toEqual({
      kind: 'history-take',
      takeId: 'abc-123',
      tab: 'timing',
      barIndex: -1,
    });
    expect(parseAppRoute('/history/abc-123', '?bar=xyz')).toEqual({
      kind: 'history-take',
      takeId: 'abc-123',
      tab: 'timing',
      barIndex: null,
    });
    expect(parseAppRoute('/history/abc-123', '?bar=-2')).toEqual({
      kind: 'history-take',
      takeId: 'abc-123',
      tab: 'timing',
      barIndex: null,
    });
    expect(parseAppRoute('/history/abc-123/dynamics', '?bar=5')).toEqual({
      kind: 'history-take',
      takeId: 'abc-123',
      tab: 'dynamics',
      barIndex: null,
    });
  });

  it('falls back to live for unknown paths', () => {
    expect(parseAppRoute('/foo/bar')).toEqual({ kind: 'live' });
  });

  it('round-trips every route variant via formatAppRoute and parseAppRoute', () => {
    const routes: readonly AppRoute[] = [
      { kind: 'live' },
      { kind: 'simulate', takeId: 'demo-semiquaver-100-bpm' },
      { kind: 'simulate', takeId: 'take/with spaces' },
      { kind: 'tracks' },
      { kind: 'track-click', trackId: 'trk-0123456789abcdef' },
      { kind: 'track-click', trackId: 'trk/with spaces' },
      { kind: 'history-index' },
      { kind: 'history-take', takeId: 'abc-123', tab: 'timing', barIndex: null },
      { kind: 'history-take', takeId: 'abc-123', tab: 'timing', barIndex: 4 },
      { kind: 'history-take', takeId: 'abc-123', tab: 'timing', barIndex: -1 },
      { kind: 'history-take', takeId: 'abc-123', tab: 'dynamics', barIndex: null },
    ];

    for (const route of routes) {
      const formatted = formatAppRoute(route);
      const url = new URL(formatted, 'http://localhost');
      const reparsed = parseAppRoute(url.pathname, url.search);
      expect(areRoutesEqual(route, reparsed)).toBe(true);
    }
  });
});
