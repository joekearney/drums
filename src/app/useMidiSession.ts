import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BUILTIN_KIT_PROFILES,
  INSTRUMENT_GROUPS,
  MidiLearnController,
  ROLAND_V51_TD516_PROFILE,
  V51KitReader,
  findNotesForArticulation,
  isGroupIncluded,
  resolveKitNote,
  type GroupInclusionOverrides,
  type InstrumentGroupId,
  type KitOverrideMap,
  type KitProfile,
  type PadArticulation,
} from '../core/kit';
import {
  MidiMessageParser,
  SIMULATED_MIDI_PORT_ID,
  findPreferredDrumPort,
  formatHexBytes,
  midiNoteName,
  type MidiConnectionState,
  type MidiEvent,
  type MidiPortInfo,
  type MidiTransport,
  type NoteHitEvent,
} from '../core/midi';
import { usePlatform } from '../platform';

const MAX_RECENT_EVENTS = 60;
const MAX_RECENT_HITS = 200;
const CLOCK_IDLE_MS = 300;

export interface LiveHitSummary {
  readonly hitSeq: number;
  readonly channel: number;
  readonly note: number;
  readonly noteName: string;
  readonly padLabel: string;
  readonly groupId: InstrumentGroupId;
  readonly groupLabel: string;
  readonly isMapped: boolean;
  readonly isIncluded: boolean;
  readonly isOverride: boolean;
  readonly velocity7: number;
  readonly velocity14: number;
  readonly hasHiResVelocity: boolean;
  readonly hiHatCc4: number | null;
  readonly portName: string;
  readonly timestampMs: number;
}

export interface PlayedHitLogEntry extends LiveHitSummary {
  readonly relTimeMs: number;
}

interface RawHitRecord {
  readonly hitSeq: number;
  readonly channel: number;
  readonly note: number;
  readonly velocity7: number;
  readonly velocity14: number;
  readonly hasHiResVelocity: boolean;
  readonly hiHatCc4: number | null;
  readonly portName: string;
  readonly timestampMs: number;
  readonly relTimeMs: number;
}

export interface ObservedNoteRow {
  readonly key: string;
  readonly channel: number;
  readonly note: number;
  readonly noteName: string;
  readonly padLabel: string;
  readonly groupId: InstrumentGroupId;
  readonly groupLabel: string;
  readonly isIncluded: boolean;
  readonly isOverride: boolean;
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

export interface GroupToggleState {
  readonly id: InstrumentGroupId;
  readonly label: string;
  readonly shortLabel: string;
  readonly included: boolean;
}

export type HardwareSyncStatus = 'idle' | 'syncing' | 'success' | 'error';

export interface MidiSessionState {
  readonly transport: MidiTransport;
  readonly connectionState: MidiConnectionState;
  readonly sysexEnabled: boolean;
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
  readonly recentHits: readonly PlayedHitLogEntry[];
  readonly recentEvents: readonly LogEventEntry[];
  readonly availableProfiles: readonly KitProfile[];
  readonly activeProfile: KitProfile;
  readonly selectProfile: (profileId: string) => void;
  readonly activeOverrides: KitOverrideMap;
  readonly overrideCount: number;
  readonly groupInclusionOverrides: GroupInclusionOverrides;
  readonly groupToggles: readonly GroupToggleState[];
  readonly toggleGroupInclusion: (groupId: InstrumentGroupId) => void;
  readonly subscribeNoteHits: (listener: (hit: LiveHitSummary) => void) => () => void;
  readonly learningTarget: PadArticulation | null;
  readonly startLearning: (target: PadArticulation) => void;
  readonly cancelLearning: () => void;
  readonly lastLearnMessage: string | null;
  readonly resetNoteOverride: (note: number) => void;
  readonly resetArticulationOverrides: (articulationId: string) => void;
  readonly resetAllOverrides: () => void;
  readonly getNotesForArticulation: (articulationId: string) => number[];
  readonly canSyncV51: boolean;
  readonly syncStatus: HardwareSyncStatus;
  readonly syncMessage: string | null;
  readonly syncFromV51: () => Promise<void>;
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
  { note: 44, vel7: 55, lsb: 10 }, // Hi-Hat Pedal (excluded by default)
  { note: 51, vel7: 77, lsb: 12 }, // Ride Bow
];

function summarizeEvent(
  event: MidiEvent,
  padLabel?: string,
): { channel: number | null; summary: string } {
  switch (event.type) {
    case 'note-hit':
      return {
        channel: event.channel,
        summary: `${padLabel ? `${padLabel} · ` : ''}NoteOn ${event.note} (${midiNoteName(event.note)}) vel=${event.velocity7}${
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
    case 'sysex':
      return { channel: null, summary: `SysEx (${event.raw.length} bytes)` };
    case 'other':
      return { channel: null, summary: `Other (0x${event.status.toString(16).toUpperCase()})` };
  }
}

export function useMidiSession(injectedTransport?: MidiTransport): MidiSessionState {
  const platform = usePlatform();
  const initialPrefs = useMemo(() => platform.settings.loadKitPreferences(), [platform.settings]);
  const transportRef = useRef<MidiTransport | null>(null);
  if (!transportRef.current) {
    transportRef.current = injectedTransport ?? platform.createMidiTransport();
  }
  const ownedTransport = injectedTransport === undefined;
  const learnRef = useRef(new MidiLearnController());
  const readerRef = useRef(new V51KitReader());
  const userSelectedPortRef = useRef(false);
  const preSimSelectedInputIdRef = useRef<string | null>(null);
  const epochRef = useRef<number>(typeof performance !== 'undefined' ? performance.now() : 0);
  const hitSeqRef = useRef(0);
  const logSeqRef = useRef(0);
  const simIndexRef = useRef(0);
  const simParserRef = useRef(new MidiMessageParser());
  const lastClockTsRef = useRef<number | null>(null);
  const hitListenersRef = useRef<Set<(hit: LiveHitSummary) => void>>(new Set());
  const rawNotesMapRef = useRef<
    Map<
      string,
      {
        key: string;
        channel: number;
        note: number;
        count: number;
        minVel: number;
        maxVel: number;
        lastVel: number;
        lastVel14: number;
        lastHasHiRes: boolean;
      }
    >
  >(new Map());

  const [prefs, setPrefs] = useState(initialPrefs);
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;

  const [connectionState, setConnectionState] = useState<MidiConnectionState>('idle');
  const [sysexEnabled, setSysexEnabled] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [inputs, setInputs] = useState<readonly MidiPortInfo[]>([]);
  const [outputs, setOutputs] = useState<readonly MidiPortInfo[]>([]);
  const [selectedInputId, setSelectedInputIdState] = useState<string>('all');
  const selectedInputIdRef = useRef(selectedInputId);
  selectedInputIdRef.current = selectedInputId;
  const [lastRawHit, setLastRawHit] = useState<RawHitRecord | null>(null);
  const [recentRawHits, setRecentRawHits] = useState<readonly RawHitRecord[]>([]);
  const [totalHits, setTotalHits] = useState(0);
  const [hiHatCc4, setHiHatCc4] = useState<number | null>(null);
  const [clockActive, setClockActive] = useState(false);
  const [clockTickCount, setClockTickCount] = useState(0);
  const [notesVersion, setNotesVersion] = useState(0);
  const [recentEvents, setRecentEvents] = useState<readonly LogEventEntry[]>([]);
  const [learningTarget, setLearningTarget] = useState<PadArticulation | null>(null);
  const [lastLearnMessage, setLastLearnMessage] = useState<string | null>(null);
  const [syncStatus, setSyncStatus] = useState<HardwareSyncStatus>('idle');
  const [syncMessage, setSyncMessage] = useState<string | null>(null);

  const availableProfiles = useMemo<readonly KitProfile[]>(() => {
    if (prefs.syncedHardwareProfile) {
      return [prefs.syncedHardwareProfile, ...BUILTIN_KIT_PROFILES];
    }
    return BUILTIN_KIT_PROFILES;
  }, [prefs.syncedHardwareProfile]);

  const activeProfile = useMemo<KitProfile>(() => {
    return (
      availableProfiles.find((p) => p.id === prefs.activeProfileId) ?? ROLAND_V51_TD516_PROFILE
    );
  }, [availableProfiles, prefs.activeProfileId]);

  const activeOverrides = useMemo<KitOverrideMap>(() => {
    return prefs.noteOverrides[activeProfile.id] ?? {};
  }, [prefs.noteOverrides, activeProfile.id]);

  const activeProfileRef = useRef(activeProfile);
  activeProfileRef.current = activeProfile;
  const activeOverridesRef = useRef(activeOverrides);
  activeOverridesRef.current = activeOverrides;
  const groupOverridesRef = useRef<GroupInclusionOverrides>(prefs.groupInclusionOverrides);
  groupOverridesRef.current = prefs.groupInclusionOverrides;

  useEffect(() => {
    platform.settings.saveKitPreferences(prefs);
  }, [platform.settings, prefs]);

  useEffect(() => {
    const controller = learnRef.current;
    return controller.subscribe(() => {
      setLearningTarget(controller.getTarget());
    });
  }, []);

  const applySelectedInput = useCallback((transport: MidiTransport, portId: string) => {
    transport.setEnabledInputIds(portId === 'all' ? null : new Set([portId]));
  }, []);

  const setSelectedInputId = useCallback(
    (portId: string) => {
      userSelectedPortRef.current = true;
      selectedInputIdRef.current = portId;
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

    // Intercept next note-hit if MIDI Learn is active.
    const learned = learnRef.current.handleEvent(event);
    if (learned) {
      const profileId = activeProfileRef.current.id;
      setPrefs((prev) => {
        const currentMap = prev.noteOverrides[profileId] ?? {};
        return {
          ...prev,
          noteOverrides: {
            ...prev.noteOverrides,
            [profileId]: {
              ...currentMap,
              [learned.note]: learned.articulation,
            },
          },
        };
      });
      setLastLearnMessage(
        `Mapped note ${learned.note} (${midiNoteName(learned.note)}) → ${learned.articulation.label}`,
      );
    }

    let padLabel: string | undefined;
    if (event.type === 'note-hit') {
      const resolved = resolveKitNote(
        activeProfileRef.current,
        event.note,
        activeOverridesRef.current,
        groupOverridesRef.current,
      );
      padLabel = resolved.articulation.label;
      recordNoteHit(event);
    }

    const { channel, summary } = summarizeEvent(event, padLabel);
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
      const rawRecord: RawHitRecord = {
        hitSeq: hitSeqRef.current,
        channel: hit.channel,
        note: hit.note,
        velocity7: hit.velocity7,
        velocity14: hit.velocity14,
        hasHiResVelocity: hit.hasHiResVelocity,
        hiHatCc4: hit.hiHatCc4,
        portName: hit.portName,
        timestampMs: hit.timestampMs,
        relTimeMs: Math.max(0, hit.timestampMs - epochRef.current),
      };
      setTotalHits((prev) => prev + 1);
      setLastRawHit(rawRecord);
      setRecentRawHits((prev) => {
        const next = [...prev, rawRecord];
        return next.length > MAX_RECENT_HITS ? next.slice(next.length - MAX_RECENT_HITS) : next;
      });

      const key = `${hit.channel}:${hit.note}`;
      const existing = rawNotesMapRef.current.get(key);
      rawNotesMapRef.current.set(
        key,
        existing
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
              count: 1,
              minVel: hit.velocity7,
              maxVel: hit.velocity7,
              lastVel: hit.velocity7,
              lastVel14: hit.velocity14,
              lastHasHiRes: hit.hasHiResVelocity,
            },
      );
      setNotesVersion((v) => v + 1);

      if (hitListenersRef.current.size > 0) {
        const resolved = resolveKitNote(
          activeProfileRef.current,
          hit.note,
          activeOverridesRef.current,
          groupOverridesRef.current,
        );
        const summary: LiveHitSummary = {
          ...rawRecord,
          noteName: midiNoteName(hit.note),
          padLabel: resolved.articulation.label,
          groupId: resolved.group.id,
          groupLabel: resolved.group.label,
          isMapped: resolved.isMapped,
          isIncluded: resolved.isIncluded,
          isOverride: resolved.isOverride,
        };
        for (const listener of hitListenersRef.current) {
          listener(summary);
        }
      }
    }
  }, []);

  useEffect(() => {
    if (!transportRef.current) {
      transportRef.current = platform.createMidiTransport();
    }
    const transport = transportRef.current;

    const syncFromTransport = () => {
      const nextInputs = transport.getInputs();
      const nextOutputs = transport.getOutputs();
      setConnectionState(transport.getState());
      setSysexEnabled(transport.isSysexEnabled());
      setError(transport.getError());
      setInputs(nextInputs);
      setOutputs(nextOutputs);

      const simPort = nextInputs.find(
        (p) => p.id === SIMULATED_MIDI_PORT_ID && p.state === 'connected',
      );
      if (simPort) {
        if (
          preSimSelectedInputIdRef.current === null &&
          selectedInputIdRef.current !== SIMULATED_MIDI_PORT_ID
        ) {
          preSimSelectedInputIdRef.current = selectedInputIdRef.current;
        }
        selectedInputIdRef.current = SIMULATED_MIDI_PORT_ID;
        setSelectedInputIdState(SIMULATED_MIDI_PORT_ID);
        applySelectedInput(transport, SIMULATED_MIDI_PORT_ID);
      } else if (preSimSelectedInputIdRef.current !== null) {
        const restored = preSimSelectedInputIdRef.current;
        preSimSelectedInputIdRef.current = null;
        const stillValid = restored === 'all' || nextInputs.some((p) => p.id === restored);
        const preferred = findPreferredDrumPort(nextInputs);
        const nextPortId = stillValid ? restored : preferred ? preferred.id : 'all';
        selectedInputIdRef.current = nextPortId;
        setSelectedInputIdState(nextPortId);
        applySelectedInput(transport, nextPortId);
      } else if (!userSelectedPortRef.current) {
        const preferred = findPreferredDrumPort(nextInputs);
        const nextPortId = preferred ? preferred.id : 'all';
        selectedInputIdRef.current = nextPortId;
        setSelectedInputIdState(nextPortId);
        applySelectedInput(transport, nextPortId);
      }
    };

    const unsubState = transport.subscribeState(syncFromTransport);
    const unsubEvents = transport.subscribeEvents(handleMidiEvent);

    syncFromTransport();
    void transport.connect({ sysex: false });

    return () => {
      unsubState();
      unsubEvents();
      if (ownedTransport) {
        transport.disconnect();
      }
    };
  }, [applySelectedInput, handleMidiEvent, ownedTransport, platform]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (
        lastClockTsRef.current !== null &&
        performance.now() - lastClockTsRef.current > CLOCK_IDLE_MS
      ) {
        setClockActive(false);
      }
    }, 150);
    return () => window.clearInterval(timer);
  }, []);

  const lastHit = useMemo<LiveHitSummary | null>(() => {
    if (!lastRawHit) return null;
    const resolved = resolveKitNote(
      activeProfile,
      lastRawHit.note,
      activeOverrides,
      prefs.groupInclusionOverrides,
    );
    return {
      ...lastRawHit,
      noteName: midiNoteName(lastRawHit.note),
      padLabel: resolved.articulation.label,
      groupId: resolved.group.id,
      groupLabel: resolved.group.label,
      isMapped: resolved.isMapped,
      isIncluded: resolved.isIncluded,
      isOverride: resolved.isOverride,
    };
  }, [lastRawHit, activeProfile, activeOverrides, prefs.groupInclusionOverrides]);

  const recentHits = useMemo<readonly PlayedHitLogEntry[]>(() => {
    return recentRawHits.map((raw) => {
      const resolved = resolveKitNote(
        activeProfile,
        raw.note,
        activeOverrides,
        prefs.groupInclusionOverrides,
      );
      return {
        ...raw,
        noteName: midiNoteName(raw.note),
        padLabel: resolved.articulation.label,
        groupId: resolved.group.id,
        groupLabel: resolved.group.label,
        isMapped: resolved.isMapped,
        isIncluded: resolved.isIncluded,
        isOverride: resolved.isOverride,
      };
    });
  }, [recentRawHits, activeProfile, activeOverrides, prefs.groupInclusionOverrides]);

  const observedNotes = useMemo<readonly ObservedNoteRow[]>(() => {
    // notesVersion triggers recomputation when mutable map updates.
    void notesVersion;
    return Array.from(rawNotesMapRef.current.values())
      .map((row) => {
        const resolved = resolveKitNote(
          activeProfile,
          row.note,
          activeOverrides,
          prefs.groupInclusionOverrides,
        );
        return {
          ...row,
          noteName: midiNoteName(row.note),
          padLabel: resolved.articulation.label,
          groupId: resolved.group.id,
          groupLabel: resolved.group.label,
          isIncluded: resolved.isIncluded,
          isOverride: resolved.isOverride,
        };
      })
      .sort((a, b) => a.channel - b.channel || a.note - b.note);
  }, [notesVersion, activeProfile, activeOverrides, prefs.groupInclusionOverrides]);

  const groupToggles = useMemo<readonly GroupToggleState[]>(
    () =>
      INSTRUMENT_GROUPS.map((group) => ({
        id: group.id,
        label: group.label,
        shortLabel: group.shortLabel,
        included: isGroupIncluded(group.id, prefs.groupInclusionOverrides),
      })),
    [prefs.groupInclusionOverrides],
  );

  const selectProfile = useCallback((profileId: string) => {
    setPrefs((prev) => ({ ...prev, activeProfileId: profileId }));
  }, []);

  const toggleGroupInclusion = useCallback((groupId: InstrumentGroupId) => {
    setPrefs((prev) => {
      const current = isGroupIncluded(groupId, prev.groupInclusionOverrides);
      return {
        ...prev,
        groupInclusionOverrides: {
          ...prev.groupInclusionOverrides,
          [groupId]: !current,
        },
      };
    });
  }, []);

  const startLearning = useCallback((target: PadArticulation) => {
    setLastLearnMessage(null);
    learnRef.current.startLearning(target);
  }, []);

  const cancelLearning = useCallback(() => {
    learnRef.current.cancel();
  }, []);

  const resetNoteOverride = useCallback((note: number) => {
    const profileId = activeProfileRef.current.id;
    setPrefs((prev) => {
      const currentMap = prev.noteOverrides[profileId];
      if (!currentMap || currentMap[note] === undefined) {
        return prev;
      }
      const nextMap: Record<number, PadArticulation> = { ...currentMap };
      delete nextMap[note];
      return {
        ...prev,
        noteOverrides: {
          ...prev.noteOverrides,
          [profileId]: nextMap,
        },
      };
    });
  }, []);

  const resetArticulationOverrides = useCallback((articulationId: string) => {
    const profileId = activeProfileRef.current.id;
    setPrefs((prev) => {
      const currentMap = prev.noteOverrides[profileId];
      if (!currentMap) return prev;
      const nextMap: Record<number, PadArticulation> = {};
      let changed = false;
      for (const [noteKey, art] of Object.entries(currentMap)) {
        if (art.id === articulationId) {
          changed = true;
        } else {
          nextMap[Number(noteKey)] = art;
        }
      }
      if (!changed) return prev;
      return {
        ...prev,
        noteOverrides: {
          ...prev.noteOverrides,
          [profileId]: nextMap,
        },
      };
    });
  }, []);

  const resetAllOverrides = useCallback(() => {
    const profileId = activeProfileRef.current.id;
    setLastLearnMessage(null);
    setPrefs((prev) => {
      const nextOverrides = { ...prev.noteOverrides };
      delete nextOverrides[profileId];
      return {
        ...prev,
        noteOverrides: nextOverrides,
      };
    });
  }, []);

  const getNotesForArticulation = useCallback(
    (articulationId: string) =>
      findNotesForArticulation(activeProfile, articulationId, activeOverrides),
    [activeProfile, activeOverrides],
  );

  const canSyncV51 = useMemo(() => readerRef.current.canRead(inputs, outputs), [inputs, outputs]);

  const syncFromV51 = useCallback(async () => {
    const transport = transportRef.current;
    if (!transport) return;

    setSyncStatus('syncing');
    setSyncMessage('Requesting SysEx access and reading active kit from V51...');

    try {
      if (!transport.isSysexEnabled()) {
        await transport.connect({ sysex: true });
      }
      if (!transport.isSysexEnabled()) {
        throw new Error(
          'Browser denied or does not support SysEx. Open in standalone Chrome/Edge/Brave and allow SysEx access.',
        );
      }
      const result = await readerRef.current.readCurrentKit(transport);
      setPrefs((prev) => ({
        ...prev,
        syncedHardwareProfile: result.profile,
        activeProfileId: result.profile.id,
      }));
      const mappedCount = Object.keys(result.profile.noteMap).length;
      setSyncStatus('success');
      setSyncMessage(
        `Synced ${result.profile.name} (${mappedCount} notes${
          result.kitTempoBpm !== null ? `, ${result.kitTempoBpm} BPM` : ''
        }${result.identity ? `, fw ${result.identity.firmwareLabel}` : ''}).`,
      );
    } catch (err) {
      setSyncStatus('error');
      setSyncMessage(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const reconnect = useCallback(() => {
    const transport = transportRef.current;
    if (transport) {
      void transport.connect({ sysex: transport.isSysexEnabled() });
    }
  }, []);

  const clear = useCallback(() => {
    rawNotesMapRef.current.clear();
    setNotesVersion((v) => v + 1);
    setRecentEvents([]);
    setRecentRawHits([]);
    setLastRawHit(null);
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
    if (!sample) return;
    simIndexRef.current += 1;
    const now = performance.now();
    const parser = simParserRef.current;

    const ccEv = parser.parse({
      portId: 'sim',
      portName: 'Simulated V51',
      timestampMs: now - 0.5,
      data: new Uint8Array([0xb9, 88, sample.lsb]),
    });
    if (ccEv) handleMidiEvent(ccEv);

    const hitEv = parser.parse({
      portId: 'sim',
      portName: 'Simulated V51',
      timestampMs: now,
      data: new Uint8Array([0x99, sample.note, sample.vel7]),
    });
    if (hitEv) handleMidiEvent(hitEv);
  }, [handleMidiEvent]);

  const subscribeNoteHits = useCallback((listener: (hit: LiveHitSummary) => void) => {
    hitListenersRef.current.add(listener);
    return () => {
      hitListenersRef.current.delete(listener);
    };
  }, []);

  const overrideCount = useMemo(() => Object.keys(activeOverrides).length, [activeOverrides]);

  return {
    transport: transportRef.current,
    connectionState,
    sysexEnabled,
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
    recentHits,
    recentEvents,
    availableProfiles,
    activeProfile,
    selectProfile,
    activeOverrides,
    overrideCount,
    groupInclusionOverrides: prefs.groupInclusionOverrides,
    groupToggles,
    toggleGroupInclusion,
    subscribeNoteHits,
    learningTarget,
    startLearning,
    cancelLearning,
    lastLearnMessage,
    resetNoteOverride,
    resetArticulationOverrides,
    resetAllOverrides,
    getNotesForArticulation,
    canSyncV51,
    syncStatus,
    syncMessage,
    syncFromV51,
    reconnect,
    clear,
    simulateSampleHit,
  };
}
