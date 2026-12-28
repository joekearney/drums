import type { InstrumentGroupId } from '../../core/kit';
import type { TimingZone } from '../../core/timing';

export interface HitStripPoint {
  readonly id: number;
  readonly timestampMs: number;
  readonly errorMs: number;
  readonly errorPctOfSubdivision: number;
  readonly bpmAtHit: number;
  readonly gridBeatPosition: number;
  readonly velocity7: number;
  readonly groupId: InstrumentGroupId;
  readonly groupLabel: string;
  readonly padLabel: string;
  readonly zone: TimingZone;
  readonly isOutlier: boolean;
}

export interface ResolvedChartPalette {
  readonly bgInset: string;
  readonly borderSubtle: string;
  readonly borderDefault: string;
  readonly borderStrong: string;
  readonly warningBorder: string;
  readonly textMuted: string;
  readonly textFaint: string;
  readonly timingEarly: string;
  readonly timingOnTime: string;
  readonly timingLate: string;
  readonly timingZeroLine: string;
  readonly timingBand: string;
  readonly groups: Readonly<Record<InstrumentGroupId, string>>;
}

function readToken(styles: CSSStyleDeclaration, name: string): string {
  return styles.getPropertyValue(name).trim();
}

export function readChartPalette(element: Element): ResolvedChartPalette {
  const styles = getComputedStyle(element);
  return {
    bgInset: readToken(styles, '--color-bg-inset'),
    borderSubtle: readToken(styles, '--color-border-subtle'),
    borderDefault: readToken(styles, '--color-border-default'),
    borderStrong: readToken(styles, '--color-border-strong'),
    warningBorder: readToken(styles, '--color-warning-border'),
    textMuted: readToken(styles, '--color-text-muted'),
    textFaint: readToken(styles, '--color-text-faint'),
    timingEarly: readToken(styles, '--color-timing-early'),
    timingOnTime: readToken(styles, '--color-timing-on-time'),
    timingLate: readToken(styles, '--color-timing-late'),
    timingZeroLine: readToken(styles, '--color-timing-zero-line'),
    timingBand: readToken(styles, '--color-timing-band'),
    groups: {
      kick: readToken(styles, '--color-group-kick'),
      snare: readToken(styles, '--color-group-snare'),
      'hihat-stick': readToken(styles, '--color-group-hihat-stick'),
      'hihat-foot': readToken(styles, '--color-group-hihat-foot'),
      toms: readToken(styles, '--color-group-toms'),
      cymbals: readToken(styles, '--color-group-cymbals'),
      other: readToken(styles, '--color-group-other'),
    },
  };
}

export function getTimingZoneColor(palette: ResolvedChartPalette, zone: TimingZone): string {
  switch (zone) {
    case 'early':
      return palette.timingEarly;
    case 'on-time':
      return palette.timingOnTime;
    case 'late':
      return palette.timingLate;
  }
}
