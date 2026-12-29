import { memo, useEffect, useRef, useState } from 'react';
import {
  isWholeBarRest,
  type DrumBar,
  type DrumBeatSlot,
  type DrumNoteHead,
  type DrumRhythmEvent,
  type DrumStemVoice,
} from '../../core/notation';
import { loadVexFlow, type VexFlowCore } from './vexflowLoader';
import styles from './DrumBarSvg.module.css';

export type NotationColorMode = 'timing' | 'monochrome';

export interface BarMeasureGeometry {
  readonly barIndex: number;
  readonly viewBoxWidth: number;
  readonly viewBoxHeight: number;
  readonly noteStartX: number;
  readonly noteEndX: number;
  readonly beatAnchorsX: readonly number[];
  readonly staffTopY: number;
  readonly staffBottomY: number;
}

export interface DrumBarSvgProps {
  readonly bar: DrumBar;
  readonly colorMode?: NotationColorMode;
  readonly showClef?: boolean;
  readonly showTimeSignature?: boolean;
  readonly isSelected?: boolean;
  readonly isActiveBar?: boolean;
  readonly isCountingIn?: boolean;
  readonly compact?: boolean;
  readonly svgWidth?: number;
  readonly showPlayheadLayer?: boolean;
  readonly playheadRef?: (barIndex: number, el: HTMLDivElement | null) => void;
  readonly onGeometry?: (geometry: BarMeasureGeometry) => void;
  readonly onSelectBar?: (barIndex: number) => void;
}

interface BuiltVoiceData {
  readonly tickables: InstanceType<VexFlowCore['StaveNote']>[];
  readonly beamGroups: Map<string, InstanceType<VexFlowCore['StaveNote']>[]>;
  readonly tupletGroups: Map<
    string,
    { notes: InstanceType<VexFlowCore['StaveNote']>[]; numNotes: number; notesOccupied: number }
  >;
  readonly noteHeadMeta: Map<InstanceType<VexFlowCore['StaveNote']>, readonly DrumNoteHead[]>;
  readonly unknownMarkers: Array<{
    note: InstanceType<VexFlowCore['StaveNote']>;
    hitCount: number;
    reason: string;
  }>;
}

const BAR_SVG_W_FULL = 290;
const BAR_SVG_W_COMPACT = 250;
const BAR_SVG_H = 128;

function vexKeyForHead(head: DrumNoteHead): string {
  switch (head.notehead) {
    case 'x':
      return `${head.staffKey}/x2`;
    case 'circle-x':
      return `${head.staffKey}/x3`;
    case 'diamond':
      return `${head.staffKey}/d2`;
    case 'normal':
    default:
      return head.staffKey;
  }
}

function formatSignedMs(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  const safe = rounded === 0 ? 0 : rounded;
  return `${safe > 0 ? '+' : ''}${safe.toFixed(1)} ms`;
}

function formatSignedPct(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  const safe = rounded === 0 ? 0 : rounded;
  return `${safe > 0 ? '+' : ''}${safe.toFixed(1)}%`;
}

function unknownBarReasonLabel(reason: 'wrap-around' | 'high-outliers' | 'unresolvable'): string {
  switch (reason) {
    case 'wrap-around':
      return 'Wrap-around detected';
    case 'high-outliers':
      return 'High outlier density';
    case 'unresolvable':
      return 'Unresolvable collisions';
  }
}

function buildVoiceEvents(
  vf: VexFlowCore,
  slots: readonly DrumBeatSlot[],
  stemVoice: DrumStemVoice,
  singleLineRest = false,
): BuiltVoiceData {
  const tickables: InstanceType<VexFlowCore['StaveNote']>[] = [];
  const beamGroups = new Map<string, InstanceType<VexFlowCore['StaveNote']>[]>();
  const tupletGroups = new Map<
    string,
    { notes: InstanceType<VexFlowCore['StaveNote']>[]; numNotes: number; notesOccupied: number }
  >();
  const noteHeadMeta = new Map<InstanceType<VexFlowCore['StaveNote']>, readonly DrumNoteHead[]>();
  const unknownMarkers: Array<{
    note: InstanceType<VexFlowCore['StaveNote']>;
    hitCount: number;
    reason: string;
  }> = [];

  const stemDir = stemVoice === 'hands' ? vf.Stem.UP : vf.Stem.DOWN;
  const restKey = singleLineRest ? 'b/4' : stemVoice === 'hands' ? 'd/5' : 'g/4';
  const alignSingleRest =
    singleLineRest &&
    slots.length === 1 &&
    slots[0]?.kind === 'spelled' &&
    slots[0].events.length === 1;

  const pushEvent = (event: DrumRhythmEvent) => {
    const durationStr = event.kind === 'rest' ? `${event.duration}r` : event.duration;
    // SMuFL whole rests hang below their anchor line (standard 4th line = D5);
    // half/quarter/dotted rests sit on the middle line (B4).
    const eventRestKey =
      singleLineRest && event.kind === 'rest' && event.duration === 'w' ? 'd/5' : restKey;
    const keys =
      event.kind === 'rest' || event.heads.length === 0
        ? [eventRestKey]
        : event.heads.map(vexKeyForHead);

    const note = new vf.StaveNote({
      keys,
      duration: durationStr,
      dots: event.dots,
      clef: 'percussion',
      stemDirection: stemDir,
      ...(alignSingleRest && event.kind === 'rest' ? { alignCenter: true } : {}),
    });

    if (event.dots > 0) {
      vf.Dot.buildAndAttach([note], { all: true });
    }

    if (event.kind === 'note' && event.heads.length > 0) {
      noteHeadMeta.set(note, event.heads);

      if (event.heads.some((h) => h.isAccent)) {
        const accent = new vf.Articulation('a>');
        accent.setPosition(
          stemVoice === 'hands' ? vf.Modifier.Position.ABOVE : vf.Modifier.Position.BELOW,
        );
        note.addModifier(accent, event.heads.length - 1);
      }

      if (event.heads.some((h) => h.openHiHat)) {
        const openMark = new vf.Annotation('o');
        openMark.setFont('sans-serif', 10, 'bold');
        openMark.setVerticalJustification(vf.AnnotationVerticalJustify.TOP);
        note.addModifier(openMark, event.heads.length - 1);
      }

      if (event.heads.some((h) => h.isFlam)) {
        const flamMark = new vf.Annotation('fl.');
        flamMark.setFont('sans-serif', 8, 'normal');
        flamMark.setVerticalJustification(vf.AnnotationVerticalJustify.TOP);
        note.addModifier(flamMark, 0);
      }

      if (event.beamGroupId) {
        const list = beamGroups.get(event.beamGroupId);
        if (list) list.push(note);
        else beamGroups.set(event.beamGroupId, [note]);
      }
    }

    if (event.tupletGroupId && event.tuplet) {
      const existing = tupletGroups.get(event.tupletGroupId);
      if (existing) existing.notes.push(note);
      else {
        tupletGroups.set(event.tupletGroupId, {
          notes: [note],
          numNotes: event.tuplet.numNotes,
          notesOccupied: event.tuplet.notesOccupied,
        });
      }
    }

    tickables.push(note);
  };

  for (const slot of slots) {
    if (slot.kind === 'unknown-beat') {
      const duration = slot.ticks >= 18 ? 'q' : '8';
      const dots = slot.ticks >= 18 ? 1 : 0;
      const placeholder = new vf.StaveNote({
        keys: [restKey],
        duration: `${duration}r`,
        dots,
        clef: 'percussion',
        stemDirection: stemDir,
      });
      if (dots > 0) {
        vf.Dot.buildAndAttach([placeholder], { all: true });
      }
      if (stemVoice === 'hands') {
        const badge = new vf.Annotation('[?]');
        badge.setFont('sans-serif', 10, 'bold');
        badge.setVerticalJustification(vf.AnnotationVerticalJustify.TOP);
        placeholder.addModifier(badge, 0);
      }
      unknownMarkers.push({ note: placeholder, hitCount: slot.hitCount, reason: slot.reason });
      tickables.push(placeholder);
      continue;
    }

    for (const event of slot.events) {
      pushEvent(event);
    }
  }

  return { tickables, beamGroups, tupletGroups, noteHeadMeta, unknownMarkers };
}

function appendGhostParens(svgNs: string, headEl: Element, parentGroup: Element): void {
  const bbox = (headEl as SVGGraphicsElement).getBBox?.();
  if (!bbox || bbox.width === 0) return;

  const cy = bbox.y + bbox.height / 2 + 3;
  const left = document.createElementNS(svgNs, 'text');
  left.setAttribute('x', String(bbox.x - 2));
  left.setAttribute('y', String(cy));
  left.setAttribute('text-anchor', 'end');
  left.setAttribute('data-ghost-paren', 'true');
  left.textContent = '(';

  const right = document.createElementNS(svgNs, 'text');
  right.setAttribute('x', String(bbox.x + bbox.width + 2));
  right.setAttribute('y', String(cy));
  right.setAttribute('text-anchor', 'start');
  right.setAttribute('data-ghost-paren', 'true');
  right.textContent = ')';

  parentGroup.appendChild(left);
  parentGroup.appendChild(right);
}

function appendOutlierRing(svgNs: string, headEl: Element, parentGroup: Element): void {
  const bbox = (headEl as SVGGraphicsElement).getBBox?.();
  if (!bbox || bbox.width === 0) return;

  const ring = document.createElementNS(svgNs, 'ellipse');
  ring.setAttribute('cx', String(bbox.x + bbox.width / 2));
  ring.setAttribute('cy', String(bbox.y + bbox.height / 2));
  ring.setAttribute('rx', String(Math.max(5.5, bbox.width / 2 + 3)));
  ring.setAttribute('ry', String(Math.max(5, bbox.height / 2 + 2.5)));
  ring.setAttribute('data-outlier-ring', 'true');
  parentGroup.insertBefore(ring, headEl);
}

function tagRenderedNotes(data: BuiltVoiceData, headLookup: Map<string, DrumNoteHead>): void {
  const svgNs = 'http://www.w3.org/2000/svg';

  for (const [note, heads] of data.noteHeadMeta.entries()) {
    const noteEl = note.getSVGElement();
    if (!noteEl) continue;

    const headEls = noteEl.querySelectorAll('.vf-notehead');
    for (let i = 0; i < heads.length; i += 1) {
      const head = heads[i];
      if (!head) continue;
      headLookup.set(head.id, head);

      const headEl = headEls[i] ?? headEls[0];
      if (!headEl) continue;

      headEl.setAttribute('data-note-id', head.id);
      headEl.setAttribute('data-zone', head.zone);
      headEl.setAttribute('data-outlier', head.isOutlier ? 'true' : 'false');
      headEl.setAttribute('data-ghost', head.isGhost ? 'true' : 'false');
      headEl.setAttribute('data-hit-target', 'true');
      headEl.setAttribute('tabindex', '0');

      const nativeTitle = document.createElementNS(svgNs, 'title');
      nativeTitle.textContent = `${head.padLabel} · ${formatSignedMs(head.errorMs)} (${formatSignedPct(
        head.errorPctOfSubdivision,
      )}) · vel ${head.velocity7}${head.hiHatCc4 !== null ? ` · cc4 ${head.hiHatCc4}` : ''}`;
      headEl.appendChild(nativeTitle);

      if (head.isGhost) {
        appendGhostParens(svgNs, headEl, noteEl);
      }
      if (head.isOutlier) {
        appendOutlierRing(svgNs, headEl, noteEl);
      }
    }
  }

  for (const marker of data.unknownMarkers) {
    const el = marker.note.getSVGElement();
    if (!el) continue;
    el.setAttribute('data-unknown-beat', 'true');
    const title = document.createElementNS(svgNs, 'title');
    title.textContent = `Untranscribed beat (${marker.hitCount} hits · ${marker.reason})`;
    el.appendChild(title);
  }
}

function computeBeatAnchorsX(
  bar: Extract<DrumBar, { kind: 'transcribed' }>,
  handsData: BuiltVoiceData,
  feetData: BuiltVoiceData,
  noteStartX: number,
  noteEndX: number,
): number[] {
  const beatsPerBar = bar.timeSignature.numerator;
  const ticksPerBeat = bar.timeSignature.denominator === 8 ? 6 : 12;
  const known = new Array<number | null>(beatsPerBar + 1).fill(null);
  known[0] = noteStartX;
  known[beatsPerBar] = noteEndX;

  const collectFromVoice = (slots: readonly DrumBeatSlot[], data: BuiltVoiceData) => {
    let tickCursor = 0;
    let tickableIdx = 0;
    for (const slot of slots) {
      if (slot.kind === 'unknown-beat') {
        const beat = Math.round(tickCursor / ticksPerBeat);
        const note = data.tickables[tickableIdx];
        if (note && tickCursor % ticksPerBeat === 0 && beat >= 0 && beat < beatsPerBar) {
          const x = note.getAbsoluteX();
          if (Number.isFinite(x) && known[beat] === null) known[beat] = x;
        }
        tickCursor += slot.ticks;
        tickableIdx += 1;
        continue;
      }

      for (const ev of slot.events) {
        const beat = Math.round(tickCursor / ticksPerBeat);
        const note = data.tickables[tickableIdx];
        if (note && tickCursor % ticksPerBeat === 0 && beat >= 0 && beat < beatsPerBar) {
          const x = note.getAbsoluteX();
          if (Number.isFinite(x) && known[beat] === null) known[beat] = x;
        }
        tickCursor += ev.ticks;
        tickableIdx += 1;
      }
    }
  };

  collectFromVoice(bar.hands, handsData);
  collectFromVoice(bar.feet, feetData);

  // Linearly interpolate any missing interior beat anchors between nearest known neighbors.
  const result = new Array<number>(beatsPerBar + 1).fill(noteStartX);
  for (let b = 0; b <= beatsPerBar; b += 1) {
    const val = known[b];
    if (val !== null && val !== undefined) {
      result[b] = val;
      continue;
    }
    let left = b - 1;
    while (left >= 0 && known[left] === null) left -= 1;
    let right = b + 1;
    while (right <= beatsPerBar && known[right] === null) right += 1;
    const leftX = left >= 0 ? (known[left] ?? noteStartX) : noteStartX;
    const rightX = right <= beatsPerBar ? (known[right] ?? noteEndX) : noteEndX;
    const span = Math.max(1, right - left);
    const frac = (b - left) / span;
    result[b] = leftX + (rightX - leftX) * frac;
  }

  // Guarantee non-decreasing order.
  for (let b = 1; b <= beatsPerBar; b += 1) {
    const prev = result[b - 1] ?? noteStartX;
    const curr = result[b] ?? prev;
    if (curr < prev) result[b] = prev;
  }
  return result;
}

export const DrumBarSvg = memo(function DrumBarSvg({
  bar,
  colorMode = 'timing',
  showClef = true,
  showTimeSignature = false,
  isSelected = false,
  isActiveBar = false,
  isCountingIn = false,
  compact = false,
  svgWidth,
  showPlayheadLayer = false,
  playheadRef,
  onGeometry,
  onSelectBar,
}: DrumBarSvgProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const headLookupRef = useRef<Map<string, DrumNoteHead>>(new Map());
  const onGeometryRef = useRef(onGeometry);
  onGeometryRef.current = onGeometry;
  const [hoveredHead, setHoveredHead] = useState<DrumNoteHead | null>(null);
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [playheadBounds, setPlayheadBounds] = useState<{ topPct: number; heightPct: number }>({
    topPct: 14,
    heightPct: 72,
  });

  useEffect(() => {
    if (bar.kind !== 'transcribed') return;

    let cancelled = false;
    setHoveredHead(null);
    setLoadState('loading');

    loadVexFlow()
      .then((vf) => {
        if (cancelled) return;
        const host = hostRef.current;
        if (!host) return;
        host.innerHTML = '';

        const width = svgWidth ?? (compact ? BAR_SVG_W_COMPACT : BAR_SVG_W_FULL);
        const renderer = new vf.Renderer(host, vf.Renderer.Backends.SVG);
        renderer.resize(width, BAR_SVG_H);
        const context = renderer.getContext();

        const stave = new vf.Stave(0, 18, width);
        if (showClef) {
          stave.addClef('percussion');
        } else {
          stave.setBegBarType(vf.BarlineType.NONE);
        }
        if (showTimeSignature) {
          stave.addTimeSignature(`${bar.timeSignature.numerator}/${bar.timeSignature.denominator}`);
        }
        stave.setContext(context).draw();

        const wholeBarRest = isWholeBarRest(bar);
        const handsData = buildVoiceEvents(vf, bar.hands, 'hands', wholeBarRest);
        const feetData: BuiltVoiceData = wholeBarRest
          ? {
              tickables: [],
              beamGroups: new Map(),
              tupletGroups: new Map(),
              noteHeadMeta: new Map(),
              unknownMarkers: [],
            }
          : buildVoiceEvents(vf, bar.feet, 'feet');

        const voiceConfig = {
          numBeats: bar.timeSignature.numerator,
          beatValue: bar.timeSignature.denominator,
        };
        const handsVoice = new vf.Voice(voiceConfig).setMode(vf.Voice.Mode.SOFT);
        handsVoice.addTickables(handsData.tickables);

        const formatWidth = Math.max(80, stave.getNoteEndX() - stave.getNoteStartX() - 10);
        const feetVoice = wholeBarRest
          ? null
          : new vf.Voice(voiceConfig).setMode(vf.Voice.Mode.SOFT).addTickables(feetData.tickables);

        if (feetVoice) {
          new vf.Formatter()
            .joinVoices([handsVoice])
            .joinVoices([feetVoice])
            .format([handsVoice, feetVoice], formatWidth);
        } else {
          new vf.Formatter().joinVoices([handsVoice]).format([handsVoice], formatWidth);
        }

        const allBeams: InstanceType<VexFlowCore['Beam']>[] = [];
        for (const group of handsData.beamGroups.values()) {
          if (group.length >= 2) {
            allBeams.push(new vf.Beam(group, false));
          }
        }
        for (const group of feetData.beamGroups.values()) {
          if (group.length >= 2) {
            allBeams.push(new vf.Beam(group, false));
          }
        }

        const allTuplets: InstanceType<VexFlowCore['Tuplet']>[] = [];
        for (const tg of handsData.tupletGroups.values()) {
          if (tg.notes.length >= 2) {
            allTuplets.push(
              new vf.Tuplet(tg.notes, {
                numNotes: tg.numNotes,
                notesOccupied: tg.notesOccupied,
                location: vf.Tuplet.LOCATION_TOP,
              }),
            );
          }
        }
        for (const tg of feetData.tupletGroups.values()) {
          if (tg.notes.length >= 2) {
            allTuplets.push(
              new vf.Tuplet(tg.notes, {
                numNotes: tg.numNotes,
                notesOccupied: tg.notesOccupied,
                location: vf.Tuplet.LOCATION_BOTTOM,
              }),
            );
          }
        }

        handsVoice.draw(context, stave);
        if (feetVoice) feetVoice.draw(context, stave);
        for (const beam of allBeams) beam.setContext(context).draw();
        for (const tuplet of allTuplets) tuplet.setContext(context).draw();

        const svgEl = host.querySelector('svg');
        // Clear inline pixel dimensions written by VexFlow's SVGContext.resize()
        // so the host div and SVG scale to fill 100% of each grid column seamlessly.
        host.style.width = '';
        host.style.height = '';
        if (svgEl) {
          svgEl.setAttribute('viewBox', `0 0 ${width} ${BAR_SVG_H}`);
          svgEl.removeAttribute('width');
          svgEl.removeAttribute('height');
          svgEl.style.width = '';
          svgEl.style.height = '';
          svgEl.setAttribute('role', 'img');
          svgEl.setAttribute('aria-label', `Drum notation for bar ${bar.barIndex + 1}`);

          const nextLookup = new Map<string, DrumNoteHead>();
          tagRenderedNotes(handsData, nextLookup);
          tagRenderedNotes(feetData, nextLookup);
          headLookupRef.current = nextLookup;
        }

        const noteStartX = stave.getNoteStartX();
        const noteEndX = Math.max(noteStartX + 10, stave.getNoteEndX());
        const staffTopY = Math.max(4, stave.getYForLine(0) - 8);
        const staffBottomY = Math.min(BAR_SVG_H - 4, stave.getYForLine(4) + 8);
        setPlayheadBounds({
          topPct: (staffTopY / BAR_SVG_H) * 100,
          heightPct: ((staffBottomY - staffTopY) / BAR_SVG_H) * 100,
        });
        if (onGeometryRef.current) {
          onGeometryRef.current({
            barIndex: bar.barIndex,
            viewBoxWidth: width,
            viewBoxHeight: BAR_SVG_H,
            noteStartX,
            noteEndX,
            beatAnchorsX: computeBeatAnchorsX(bar, handsData, feetData, noteStartX, noteEndX),
            staffTopY,
            staffBottomY,
          });
        }

        setLoadState('ready');
      })
      .catch(() => {
        if (!cancelled) setLoadState('error');
      });

    return () => {
      cancelled = true;
    };
  }, [bar, compact, showClef, showTimeSignature, svgWidth]);

  const handlePointerInspect = (target: EventTarget | null) => {
    if (!(target instanceof Element)) {
      setHoveredHead(null);
      return;
    }
    const noteEl = target.closest('[data-note-id]');
    const id = noteEl?.getAttribute('data-note-id') ?? null;
    if (!id) {
      setHoveredHead(null);
      return;
    }
    setHoveredHead(headLookupRef.current.get(id) ?? null);
  };

  if (bar.kind === 'unknown-bar') {
    const content = (
      <>
        <div className={styles.cardHeader}>
          <span className={styles.barNumber}>Bar {bar.barIndex + 1}</span>
          <span className={styles.unknownBadge}>[untranscribed · {bar.hitCount} hits]</span>
        </div>
        <div className={styles.unknownBody}>
          <span className={styles.unknownReason}>{unknownBarReasonLabel(bar.reason)}</span>
          <span className={styles.unknownHint}>
            {onSelectBar ? 'Click to inspect raw hits' : 'Raw hits shown below'}
          </span>
        </div>
      </>
    );

    if (onSelectBar) {
      return (
        <button
          type="button"
          onClick={() => onSelectBar(bar.barIndex)}
          className={`${styles.card} ${styles.unknownCard} ${styles.unknownCardInteractive} ${
            isSelected ? styles.cardSelected : ''
          }`}
        >
          {content}
        </button>
      );
    }

    return (
      <div
        className={`${styles.card} ${styles.unknownCard} ${isSelected ? styles.cardSelected : ''}`}
      >
        {content}
      </div>
    );
  }

  return (
    <div
      role={onSelectBar ? 'button' : undefined}
      tabIndex={onSelectBar ? 0 : undefined}
      onClick={(e) => {
        handlePointerInspect(e.target);
        onSelectBar?.(bar.barIndex);
      }}
      onKeyDown={(e) => {
        if (onSelectBar && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault();
          onSelectBar(bar.barIndex);
        }
      }}
      onMouseMove={(e) => handlePointerInspect(e.target)}
      onMouseLeave={() => setHoveredHead(null)}
      data-color-mode={colorMode}
      className={`${styles.card} ${isSelected ? styles.cardSelected : ''} ${
        isActiveBar ? styles.cardActive : ''
      } ${onSelectBar ? styles.cardClickable : ''}`}
    >
      <div className={styles.cardHeader}>
        <span className={styles.barNumber}>
          {bar.barIndex + 1}
          {isCountingIn && bar.barIndex === 0 ? ' · count-in' : ''}
        </span>
        {bar.isWrapFlagged && <span className={styles.wrapBadge}>Wrap</span>}
      </div>

      <div className={styles.svgStage}>
        {loadState === 'loading' && <div className={styles.skeleton}>Loading notation…</div>}
        {loadState === 'error' && (
          <div className={styles.skeleton}>Could not load notation renderer.</div>
        )}
        <div className={`${styles.vexFrame} ${loadState !== 'ready' ? styles.vexHostHidden : ''}`}>
          <div ref={hostRef} className={styles.vexHost} />
          {showPlayheadLayer && (
            <div
              ref={(el) => playheadRef?.(bar.barIndex, el)}
              className={styles.playhead}
              style={{
                top: `${playheadBounds.topPct.toFixed(2)}%`,
                height: `${playheadBounds.heightPct.toFixed(2)}%`,
              }}
              aria-hidden="true"
            />
          )}
        </div>
      </div>

      {hoveredHead && (
        <div className={styles.tooltip} role="status">
          <strong>{hoveredHead.padLabel}</strong>
          <span>
            {formatSignedMs(hoveredHead.errorMs)} (
            {formatSignedPct(hoveredHead.errorPctOfSubdivision)})
          </span>
          <span>vel {hoveredHead.velocity7}</span>
          {hoveredHead.hiHatCc4 !== null && <span>CC#4 {hoveredHead.hiHatCc4}</span>}
          {hoveredHead.isGhost && <span>ghost</span>}
          {hoveredHead.isAccent && <span>accent</span>}
          {hoveredHead.isFlam && <span>flam</span>}
          {hoveredHead.isOutlier && <span className={styles.tooltipOutlier}>outlier</span>}
        </div>
      )}
    </div>
  );
});
