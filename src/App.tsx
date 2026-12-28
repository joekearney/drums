import { useClock } from './app/useClock';
import { useMidiSession } from './app/useMidiSession';
import { usePracticeSession } from './app/usePracticeSession';
import { ClockControlBar } from './ui/ClockControlBar';
import { KitPracticeShell } from './ui/KitPracticeShell';
import { LivePracticePanel } from './ui/LivePracticePanel';

export function App() {
  const midi = useMidiSession();
  const clock = useClock();
  const practice = usePracticeSession(midi, clock);

  return (
    <KitPracticeShell
      midi={midi}
      headerSlot={
        <ClockControlBar
          clock={clock}
          displayBar={practice.displayBar}
          isCountingIn={practice.isCountingIn}
          countInEnabled={practice.countInEnabled}
          onToggleCountIn={() => practice.setCountInEnabled(!practice.countInEnabled)}
        />
      }
      practiceSlot={
        <LivePracticePanel
          practice={practice}
          clockIsRunning={clock.isRunning}
          onSimulateHit={midi.simulateSampleHit}
        />
      }
    />
  );
}
