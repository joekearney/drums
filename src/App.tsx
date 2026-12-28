import { useCallback, useRef, useState } from 'react';
import { useClock } from './app/useClock';
import { useMidiSession } from './app/useMidiSession';
import { usePracticeSession } from './app/usePracticeSession';
import { useSessionHistory } from './app/useSessionHistory';
import { useAppMidiTransport, useTakeSimulation } from './app/useTakeSimulation';
import type { StoredTake } from './core/storage';
import { ClockControlBar } from './ui/ClockControlBar';
import { DebugDrawer } from './ui/DebugDrawer';
import { HelpDrawer } from './ui/HelpDrawer';
import { KitPracticeShell } from './ui/KitPracticeShell';
import { LivePracticePanel } from './ui/LivePracticePanel';
import { OptionsDrawer } from './ui/OptionsDrawer';
import { SessionHistoryView } from './ui/SessionHistoryView';

export function App() {
  const [historyOpen, setHistoryOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [debugOpen, setDebugOpen] = useState(false);

  const { transport, replayTransport } = useAppMidiTransport();
  const midi = useMidiSession(transport);
  const clock = useClock({ transport: midi.transport, spacebarEnabled: !historyOpen });
  const history = useSessionHistory();

  const isTakeSimulatedRef = useRef<(takeId: string) => boolean>(() => false);
  const { saveTake } = history;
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
  const simulation = useTakeSimulation({ replayTransport, clock, practice, midi });
  isTakeSimulatedRef.current = simulation.isTakeSimulated;

  const handleToggleHistory = useCallback(() => {
    setHistoryOpen((prev) => {
      const next = !prev;
      if (next) {
        if (clock.isRunning) {
          clock.stop();
        }
        setHelpOpen(false);
        setOptionsOpen(false);
        setDebugOpen(false);
        if (!history.selectedTakeId && history.takes[0]) {
          void history.selectTake(history.takes[0].id);
        }
      }
      return next;
    });
  }, [clock, history]);

  const handleAnalyseCurrentTake = useCallback(() => {
    const snapshot = practice.buildStoredTakeSnapshot();
    if (!snapshot) return;
    void history.saveTake(snapshot).then(() => history.selectTake(snapshot.id));
    setHelpOpen(false);
    setOptionsOpen(false);
    setDebugOpen(false);
    setHistoryOpen(true);
  }, [history, practice]);

  const handleSimulateTakeFromHistory = useCallback(
    (take: StoredTake) => {
      setHistoryOpen(false);
      setHelpOpen(false);
      setOptionsOpen(false);
      setDebugOpen(false);
      void simulation.startSimulation(take);
    },
    [simulation],
  );

  const isCurrentTakeSaved = history.lastSavedTakeId === practice.currentTakeId;

  return (
    <KitPracticeShell
      midi={midi}
      wakeLockActive={practice.wakeLock.active}
      historyOpen={historyOpen}
      savedTakeCount={history.takes.length}
      helpOpen={helpOpen}
      optionsOpen={optionsOpen}
      debugOpen={debugOpen}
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
        />
      }
      historySlot={
        <SessionHistoryView
          history={history}
          midi={midi}
          terminology={practice.terminology}
          onBackToLive={() => setHistoryOpen(false)}
          onSimulateTake={handleSimulateTakeFromHistory}
          canSimulate={simulation.canSimulate}
          simulateDisabledReason={simulation.blockedReason}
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
          onClose={() => setDebugOpen(false)}
        />
      }
      practiceSlot={
        <LivePracticePanel clock={clock} practice={practice} isTakeSaved={isCurrentTakeSaved} />
      }
    />
  );
}
