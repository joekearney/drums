import { useCallback, useEffect, useRef, useState } from 'react';
import {
  MidiMessageParser,
  WebMidiTransport,
  findPreferredDrumPort,
  formatHexBytes,
  midiNoteName,
  type MidiConnectionState,
  type MidiEvent,
  type MidiPortInfo,
  type MidiTransport,
  type NoteHitEvent,
} from '../core/midi';

const MAX_RECENT_EVENTS = 50;
const CLOCK_IDLE_MS = 300;

export interface LiveHitSummary {
  readonly hitSeq: number;
  readonly channel: number;
  readonly note: number;
  readonly noteName: string;
  readonly velocity7: number;
  readonly velocity14: number;
  readonly hasHiResVelocity: boolean;
  readonly hiHatCc4: number | null;
  readonly portName: string;
  readonly timestampMs: number;
}

export interface ObservedNoteRow {
  readonly key: string;
  readonly channel: number;
  readonly note: number;
  readonly noteName: string;
  readonly count: number;
  readonly minVel: number;
  readonly maxVel: number;
  readonly lastVel: number;
  readonly lastVel14: number;
  readonly lastHasHiRes: boolean;
}

export interface LogEventEntry {
  readonly seq: number;
  readonly kind: MidiEvent['type'];
  readonly relTimeMs: number;
  readonly portName: string;
  readonly channel: number | null;
  readonly hex: string;
  readonly summary: string;
}

export interface MidiMonitorState {
  readonly connectionState: MidiConnectionState;
  readonly error: string | null;
  readonly inputs: readonly MidiPortInfo[];
  readonly outputs: readonly MidiPortInfo[];
  readonly selectedInputId: string;
  readonly setSelectedInputId: (portId: string) => void;
  readonly lastHit: LiveHitSummary | null;
  readonly totalHits: number;
  readonly hiHatCc4: number | null;
  readonly clockActive: boolean;
  readonly clockTickCount: number;
  readonly observedNotes: readonly ObservedNoteRow[];
  readonly recentEvents: readonly LogEventEntry[];
  readonly reconnect: () => void;
  readonly clear: () => void;
  readonly simulateSampleHit: () => void;
}

const SAMPLE_HITS: ReadonlyArray<{ note: number; vel7: number; lsb: number }> = [
  { note: 36, vel7: 92, lsb: 48 }, // Kick
  { note: 38, vel7: 108, lsb: 64 }, // Snare Head
  { note: 26, vel7: 74, lsb: 21 }, // Hi-Hat Edge
  { note: 48, vel7: 101, lsb: 15 }, // Tom 1
  { note: 40, vel7: 114, lsb: 90 }, // Snare Rim
  { note: 46, vel7: 61, lsb: 33 }, // Hi-Hat Bow
  { note: 51, vel7: 77, lsb: 12 }, // Ride Bow
];

function summarizeEvent(event: MidiEvent): { channel: number | null; summary: string } {
  switch (event.type) {
    case 'note-hit':
      return {
        channel: event.channel,
        summary: `NoteOn ${event.note} (${midiNoteName(event.note)}) vel=${event.velocity7}${
          event.hasHiResVelocity ? ` (14-bit: ${event.velocity14})` : ''
        }${event.hiHatCc4 !== null ? ` hhCC4=${event.hiHatCc4}` : ''}`,
      };
    case 'note-off':
      return {
        channel: event.channel,
        summary: `NoteOff ${event.note} (${midiNoteName(event.note)}) vel=${event.velocity7}`,
      };
    case 'cc':
      return {
        channel: event.channel,
        summary: `CC#${event.controller} = ${event.value}${
          event.controller === 4
            ? ' (Hi-Hat Pedal)'
            : event.controller === 88
              ? ' (Hi-Res Vel LSB)'
              : ''
        }`,
      };
    case 'poly-aftertouch':
      return {
        channel: event.channel,
        summary: `PolyAT ${event.note} (${midiNoteName(event.note)}) pressure=${event.pressure}`,
      };
    case 'clock-tick':
      return { channel: null, summary: 'Clock Tick (0xF8)' };
    case 'transport':
      return { channel: null, summary: `Transport: ${event.action.toUpperCase()}` };
    case 'other':
      return { channel: null, summary: `Other (0x${event.status.toString(16).toUpperCase()})` };
  }
}

export function useMidiMonitor(injectedTransport?: MidiTransport): MidiMonitorState {
  const transportRef = useRef<MidiTransport | null>(injectedTransport ?? null);
  const ownedTransport = injectedTransport === undefined;
  const userSelectedPortRef = useRef(false);
  const epochRef = useRef<number>(typeof performance !== 'undefined' ? performance.now() : 0);
  const hitSeqRef = useRef(0);
  const logSeqRef = useRef(0);
  const simIndexRef = useRef(0);
  const simParserRef = useRef(new MidiMessageParser());
  const lastClockTsRef = useRef<number | null>(null);
  const notesMapRef = useRef<Map<string, ObservedNoteRow>>(new Map());

  const [connectionState, setConnectionState] = useState<MidiConnectionState>('idle');
  const [error, setError] = useState<string | null>(null);
  const [inputs, setInputs] = useState<readonly MidiPortInfo[]>([]);
  const [outputs, setOutputs] = useState<readonly MidiPortInfo[]>([]);
  const [selectedInputId, setSelectedInputIdState] = useState<string>('all');
  const [lastHit, setLastHit] = useState<LiveHitSummary | null>(null);
  const [totalHits, setTotalHits] = useState(0);
  const [hiHatCc4, setHiHatCc4] = useState<number | null>(null);
  const [clockActive, setClockActive] = useState(false);
  const [clockTickCount, setClockTickCount] = useState(0);
  const [observedNotes, setObservedNotes] = useState<readonly ObservedNoteRow[]>([]);
  const [recentEvents, setRecentEvents] = useState<readonly LogEventEntry[]>([]);

  const applySelectedInput = useCallback((transport: MidiTransport, portId: string) => {
    transport.setEnabledInputIds(portId === 'all' ? null : new Set([portId]));
  }, []);

  const setSelectedInputId = useCallback(
    (portId: string) => {
      userSelectedPortRef.current = true;
      setSelectedInputIdState(portId);
      const transport = transportRef.current;
      if (transport) {
        applySelectedInput(transport, portId);
      }
    },
    [applySelectedInput],
  );

  const handleMidiEvent = useCallback((event: MidiEvent) => {
    if (event.type === 'clock-tick') {
      lastClockTsRef.current = performance.now();
      setClockActive(true);
      setClockTickCount((prev) => prev + 1);
      return;
    }

    if (event.type === 'cc' && event.controller === 4) {
      setHiHatCc4(event.value);
    }

    if (event.type === 'note-hit') {
      recordNoteHit(event);
    }

    const { channel, summary } = summarizeEvent(event);
    logSeqRef.current += 1;
    const entry: LogEventEntry = {
      seq: logSeqRef.current,
      kind: event.type,
      relTimeMs: Math.max(0, event.timestampMs - epochRef.current),
      portName: event.portName,
      channel,
      hex: formatHexBytes(event.raw),
      summary,
    };

    setRecentEvents((prev) => {
      const next = [...prev, entry];
      return next.length > MAX_RECENT_EVENTS ? next.slice(next.length - MAX_RECENT_EVENTS) : next;
    });

    function recordNoteHit(hit: NoteHitEvent) {
      hitSeqRef.current += 1;
      setTotalHits((prev) => prev + 1);
      setLastHit({
        hitSeq: hitSeqRef.current,
        channel: hit.channel,
        note: hit.note,
        noteName: midiNoteName(hit.note),
        velocity7: hit.velocity7,
        velocity14: hit.velocity14,
        hasHiResVelocity: hit.hasHiResVelocity,
        hiHatCc4: hit.hiHatCc4,
        portName: hit.portName,
        timestampMs: hit.timestampMs,
      });

      const key = `${hit.channel}:${hit.note}`;
      const existing = notesMapRef.current.get(key);
      const updated: ObservedNoteRow = existing
        ? {
            ...existing,
            count: existing.count + 1,
            minVel: Math.min(existing.minVel, hit.velocity7),
            maxVel: Math.max(existing.maxVel, hit.velocity7),
            lastVel: hit.velocity7,
            lastVel14: hit.velocity14,
            lastHasHiRes: hit.hasHiResVelocity,
          }
        : {
            key,
            channel: hit.channel,
            note: hit.note,
            noteName: midiNoteName(hit.note),
            count: 1,
            minVel: hit.velocity7,
            maxVel: hit.velocity7,
            lastVel: hit.velocity7,
            lastVel14: hit.velocity14,
            lastHasHiRes: hit.hasHiResVelocity,
          };

      notesMapRef.current.set(key, updated);
      const sorted = Array.from(notesMapRef.current.values()).sort(
        (a, b) => a.channel - b.channel || a.note - b.note,
      );
      setObservedNotes(sorted);
    }
  }, []);

  useEffect(() => {
    if (!transportRef.current) {
      transportRef.current = new WebMidiTransport();
    }
    const transport = transportRef.current;

    const syncFromTransport = () => {
      const nextInputs = transport.getInputs();
      const nextOutputs = transport.getOutputs();
      setConnectionState(transport.getState());
      setError(transport.getError());
      setInputs(nextInputs);
      setOutputs(nextOutputs);

      if (!userSelectedPortRef.current) {
        const preferred = findPreferredDrumPort(nextInputs);
        const nextPortId = preferred ? preferred.id : 'all';
        setSelectedInputIdState(nextPortId);
        applySelectedInput(transport, nextPortId);
      }
    };

    const unsubState = transport.subscribeState(syncFromTransport);
    const unsubEvents = transport.subscribeEvents(handleMidiEvent);

    syncFromTransport();
    void transport.connect();

    return () => {
      unsubState();
      unsubEvents();
      if (ownedTransport) {
        transport.disconnect();
      }
    };
  }, [applySelectedInput, handleMidiEvent, ownedTransport]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (lastClockTsRef.current !== null && performance.now() - lastClockTsRef.current > CLOCK_IDLE_MS) {
        setClockActive(false);
      }
    }, 150);
    return () => window.clearInterval(timer);
  }, []);

  const reconnect = useCallback(() => {
    const transport = transportRef.current;
    if (transport) {
      void transport.connect();
    }
  }, []);

  const clear = useCallback(() => {
    notesMapRef.current.clear();
    setObservedNotes([]);
    setRecentEvents([]);
    setLastHit(null);
    setTotalHits(0);
    setClockTickCount(0);
    setHiHatCc4(null);
    lastClockTsRef.current = null;
    setClockActive(false);
    simParserRef.current.reset();
    epochRef.current = performance.now();
  }, []);

  const simulateSampleHit = useCallback(() => {
    const sample = SAMPLE_HITS[simIndexRef.current % SAMPLE_HITS.length];
    if (!sample) {
      return;
    }
    simIndexRef.current += 1;
    const now = performance.now();
    const parser = simParserRef.current;

    const ccEv = parser.parse({
      portId: 'sim',
      portName: 'Simulated V51',
      timestampMs: now - 0.5,
      data: new Uint8Array([0xb9, 88, sample.lsb]),
    });
    if (ccEv) {
      handleMidiEvent(ccEv);
    }

    const hitEv = parser.parse({
      portId: 'sim',
      portName: 'Simulated V51',
      timestampMs: now,
      data: new Uint8Array([0x99, sample.note, sample.vel7]),
    });
    if (hitEv) {
      handleMidiEvent(hitEv);
    }
  }, [handleMidiEvent]);

  return {
    connectionState,
    error,
    inputs,
    outputs,
    selectedInputId,
    setSelectedInputId,
    lastHit,
    totalHits,
    hiHatCc4,
    clockActive,
    clockTickCount,
    observedNotes,
    recentEvents,
    reconnect,
    clear,
    simulateSampleHit,
  };
}
