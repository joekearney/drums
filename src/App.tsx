import { useCallback, useEffect, useRef, useState } from 'react';
import { useAppRoute } from './app/useAppRoute';
import { useClock } from './app/useClock';
import { useMidiSession } from './app/useMidiSession';
import { usePlexCatalog } from './app/usePlexCatalog';
import { usePracticeSession } from './app/usePracticeSession';
import { useSessionHistory } from './app/useSessionHistory';
import { useAppMidiTransport, useTakeSimulation } from './app/useTakeSimulation';
import { useTrackLibrary } from './app/useTrackLibrary';
import { DEMO_TAKE, DEMO_TAKE_ID, type StoredTake } from './core/storage';
import { ClockControlBar } from './ui/ClockControlBar';
import { DebugDrawer } from './ui/DebugDrawer';
import { HelpDrawer } from './ui/HelpDrawer';
import { KitPracticeShell } from './ui/KitPracticeShell';
import { LivePracticePanel } from './ui/LivePracticePanel';
import { OptionsDrawer } from './ui/OptionsDrawer';
import { SessionHistoryView } from './ui/SessionHistoryView';
import { ClickApprovalView } from './ui/tracks/ClickApprovalView';
import { TrackLibraryView } from './ui/tracks/TrackLibraryView';

export function App() {
  const { route, navigate } = useAppRoute();
  const [helpOpen, setHelpOpen] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [debugOpen, setDebugOpen] = useState(false);

  const historyOpen = route.kind === 'history-index' || route.kind === 'history-take';
  const tracksOpen = route.kind === 'tracks' || route.kind === 'track-click';
  const isSimulateRoute = route.kind === 'simulate';

  const { transport, replayTransport } = useAppMidiTransport();
  const midi = useMidiSession(transport);
  const clock = useClock({
    transport: midi.transport,
    spacebarEnabled: !historyOpen && !isSimulateRoute && !tracksOpen,
  });
  const history = useSessionHistory();
  const trackLibrary = useTrackLibrary();
  const plexCatalog = usePlexCatalog({
    enabled: tracksOpen,
    onTrackImported: trackLibrary.refresh,
  });

  const [armedTake, setArmedTake] = useState<StoredTake | null>(null);
  const [armedTakeLoading, setArmedTakeLoading] = useState(false);
  const [armedTakeNotFoundId, setArmedTakeNotFoundId] = useState<string | null>(null);

  const isTakeSimulatedRef = useRef<(takeId: string) => boolean>(() => false);
  const { saveTake, getTake, selectTake, deleteTake } = history;
  const handleAutoSaveTake = useCallback(
    (take: Parameters<typeof saveTake>[0]) => {
      if (isTakeSimulatedRef.current(take.id)) {
        return;
      }
      void saveTake(take);
    },
    [saveTake],
  );

  const practice = usePracticeSession(midi, clock, { onAutoSaveTake: handleAutoSaveTake });

  const handleExitSimulation = useCallback(() => {
    navigate({ kind: 'live' });
  }, [navigate]);

  const simulation = useTakeSimulation({
    replayTransport,
    clock,
    practice,
    midi,
    armedTake,
    armedTakeLoading,
    armedTakeNotFoundId,
    onExitSimulation: handleExitSimulation,
  });
  isTakeSimulatedRef.current = simulation.isTakeSimulated;

  // Hydrate /simulate/:takeId without ever auto-starting playback.
  useEffect(() => {
    if (route.kind !== 'simulate') {
      setArmedTake(null);
      setArmedTakeLoading(false);
      setArmedTakeNotFoundId(null);
      return;
    }

    let cancelled = false;
    if (history.isLoading) {
      setArmedTakeLoading(true);
      setArmedTakeNotFoundId(null);
      return;
    }

    setArmedTakeLoading(true);
    setArmedTakeNotFoundId(null);
    void getTake(route.takeId)
      .then((found) => {
        if (cancelled) return;
        if (found) {
          setArmedTake(found);
          setArmedTakeNotFoundId(null);
        } else if (route.takeId === DEMO_TAKE_ID) {
          setArmedTake(DEMO_TAKE);
          setArmedTakeNotFoundId(null);
        } else {
          setArmedTake(null);
          setArmedTakeNotFoundId(route.takeId);
        }
        setArmedTakeLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        if (route.takeId === DEMO_TAKE_ID) {
          setArmedTake(DEMO_TAKE);
          setArmedTakeNotFoundId(null);
        } else {
          setArmedTake(null);
          setArmedTakeNotFoundId(route.takeId);
        }
        setArmedTakeLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [getTake, history.isLoading, route]);

  // Hydrate /history and /history/:takeId routes.
  useEffect(() => {
    if (history.isLoading) {
      return;
    }
    if (route.kind === 'history-index') {
      const firstTake = history.takes[0];
      if (firstTake) {
        navigate(
          { kind: 'history-take', takeId: firstTake.id, tab: 'timing', barIndex: null },
          { replace: true },
        );
      } else {
        void selectTake(null);
      }
      return;
    }
    if (route.kind === 'history-take') {
      void selectTake(route.takeId);
    }
  }, [history.isLoading, history.takes, navigate, route, selectTake]);

  // Stop any running clock or simulation cleanly when entering History or Track Library index.
  const clockRef = useRef(clock);
  clockRef.current = clock;
  useEffect(() => {
    if ((historyOpen || route.kind === 'tracks') && clockRef.current.isRunning) {
      clockRef.current.stop();
    }
  }, [historyOpen, route.kind]);

  const handleToggleTracks = useCallback(() => {
    if (tracksOpen) {
      navigate({ kind: 'live' });
      return;
    }
    if (clockRef.current.isRunning) {
      clockRef.current.stop();
    }
    setHelpOpen(false);
    setOptionsOpen(false);
    setDebugOpen(false);
    navigate({ kind: 'tracks' });
  }, [navigate, tracksOpen]);

  const handlePracticeTrack = useCallback(
    async (trackId: string) => {
      const [manifest, beatMap, stemPaths] = await Promise.all([
        trackLibrary.getTrack(trackId),
        trackLibrary.getBeatMap(trackId, 'latest'),
        trackLibrary.getLocalStemPaths(trackId),
      ]);
      if (!beatMap) {
        return;
      }
      setHelpOpen(false);
      setOptionsOpen(false);
      setDebugOpen(false);
      void clockRef.current.loadBackingTrack({
        trackId,
        trackTitle: manifest?.title ?? trackId,
        ...(manifest?.artist ? { trackArtist: manifest.artist } : {}),
        beatMap,
        ...(manifest?.activeContentHash ? { contentHash: manifest.activeContentHash } : {}),
        originalPath: stemPaths.sourcePath,
        noDrumsPath: stemPaths.noDrumsPath,
        drumsPath: stemPaths.drumsPath,
      });
      navigate({ kind: 'live' });
    },
    [navigate, trackLibrary],
  );

  const handleToggleHistory = useCallback(() => {
    if (historyOpen) {
      navigate({ kind: 'live' });
      return;
    }
    if (clockRef.current.isRunning) {
      clockRef.current.stop();
    }
    setHelpOpen(false);
    setOptionsOpen(false);
    setDebugOpen(false);
    const firstTake = history.takes[0];
    navigate(
      firstTake
        ? { kind: 'history-take', takeId: firstTake.id, tab: 'timing', barIndex: null }
        : { kind: 'history-index' },
    );
  }, [history.takes, historyOpen, navigate]);

  const handleAnalyseCurrentTake = useCallback(() => {
    const snapshot = practice.buildStoredTakeSnapshot();
    if (!snapshot) return;
    setHelpOpen(false);
    setOptionsOpen(false);
    setDebugOpen(false);
    void saveTake(snapshot).then(() => {
      navigate({ kind: 'history-take', takeId: snapshot.id, tab: 'timing', barIndex: null });
    });
  }, [navigate, practice, saveTake]);

  const handleOpenSimulateTake = useCallback(
    (takeId: string) => {
      setHelpOpen(false);
      setOptionsOpen(false);
      setDebugOpen(false);
      navigate({ kind: 'simulate', takeId });
    },
    [navigate],
  );

  const handleDeleteTake = useCallback(
    async (id: string) => {
      const nextId = await deleteTake(id);
      navigate(
        nextId
          ? { kind: 'history-take', takeId: nextId, tab: 'timing', barIndex: null }
          : { kind: 'history-index' },
        { replace: true },
      );
    },
    [deleteTake, navigate],
  );

  const isCurrentTakeSaved = history.lastSavedTakeId === practice.currentTakeId;

  return (
    <KitPracticeShell
      midi={midi}
      wakeLockActive={practice.wakeLock.active}
      tracksOpen={tracksOpen}
      trackCount={trackLibrary.tracks.length}
      historyOpen={historyOpen}
      savedTakeCount={history.takes.length}
      helpOpen={helpOpen}
      optionsOpen={optionsOpen}
      debugOpen={debugOpen}
      onToggleTracks={handleToggleTracks}
      onToggleHistory={handleToggleHistory}
      onToggleHelp={() => setHelpOpen((open) => !open)}
      onToggleOptions={() => setOptionsOpen((open) => !open)}
      onToggleDebug={() => setDebugOpen((open) => !open)}
      headerSlot={
        <ClockControlBar
          clock={clock}
          practice={practice}
          simulation={simulation}
          onAnalyseTake={handleAnalyseCurrentTake}
          onOpenDemoSimulation={() => handleOpenSimulateTake(DEMO_TAKE_ID)}
        />
      }
      tracksSlot={
        route.kind === 'track-click' ? (
          <ClickApprovalView
            trackId={route.trackId}
            library={trackLibrary}
            clock={clock}
            onBackToTracks={() => {
              clockRef.current.stop();
              navigate({ kind: 'tracks' });
            }}
            onApprovedAndPractice={() => navigate({ kind: 'live' })}
          />
        ) : (
          <TrackLibraryView
            library={trackLibrary}
            plex={plexCatalog}
            onBackToLive={() => navigate({ kind: 'live' })}
            onPracticeTrack={(trackId) => void handlePracticeTrack(trackId)}
            onVerifyClick={(trackId) => navigate({ kind: 'track-click', trackId })}
          />
        )
      }
      historySlot={
        <SessionHistoryView
          history={history}
          midi={midi}
          terminology={practice.terminology}
          targetPreset={practice.targetPreset}
          onChangeTargetPreset={practice.setTargetPreset}
          adaptivePlacement={practice.adaptivePlacement}
          onChangeAdaptivePlacement={practice.setAdaptivePlacement}
          minVelocity={practice.minVelocity}
          flamMaxGapMs={practice.flamMaxGapMs}
          requestedTakeId={route.kind === 'history-take' ? route.takeId : null}
          analysisTab={route.kind === 'history-take' ? route.tab : 'timing'}
          selectedBarIndex={route.kind === 'history-take' ? route.barIndex : null}
          onSelectTake={(id) =>
            navigate({ kind: 'history-take', takeId: id, tab: 'timing', barIndex: null })
          }
          onChangeAnalysisTab={(tab) => {
            if (route.kind === 'history-take') {
              navigate({ kind: 'history-take', takeId: route.takeId, tab, barIndex: null });
            }
          }}
          onSelectBarIndex={(barIndex) => {
            if (route.kind === 'history-take') {
              navigate(
                { kind: 'history-take', takeId: route.takeId, tab: 'timing', barIndex },
                { replace: true },
              );
            }
          }}
          onDeleteTake={handleDeleteTake}
          onImportSuccess={(firstTakeId) => {
            if (firstTakeId) {
              navigate({
                kind: 'history-take',
                takeId: firstTakeId,
                tab: 'timing',
                barIndex: null,
              });
            }
          }}
          onBackToLive={() => navigate({ kind: 'live' })}
          onSimulateTake={(take) => handleOpenSimulateTake(take.id)}
          canSimulate={simulation.canSimulate}
          simulateDisabledReason={simulation.blockedReason}
          resolveBeatMap={trackLibrary.getBeatMap}
        />
      }
      helpSlot={<HelpDrawer onClose={() => setHelpOpen(false)} />}
      optionsSlot={
        <OptionsDrawer
          clock={clock}
          practice={practice}
          midi={midi}
          onClose={() => setOptionsOpen(false)}
        />
      }
      debugSlot={
        <DebugDrawer
          clock={clock}
          midi={midi}
          practice={practice}
          simulation={simulation}
          onOpenDemoSimulation={() => handleOpenSimulateTake(DEMO_TAKE_ID)}
          onClose={() => setDebugOpen(false)}
        />
      }
      practiceSlot={
        <LivePracticePanel clock={clock} practice={practice} isTakeSaved={isCurrentTakeSaved} />
      }
    />
  );
}
