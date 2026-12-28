import { useState } from 'react';
import { useClock } from './app/useClock';
import { useMidiSession } from './app/useMidiSession';
import { usePracticeSession } from './app/usePracticeSession';
import { ClockControlBar } from './ui/ClockControlBar';
import { DebugDrawer } from './ui/DebugDrawer';
import { KitPracticeShell } from './ui/KitPracticeShell';
import { LivePracticePanel } from './ui/LivePracticePanel';
import { OptionsDrawer } from './ui/OptionsDrawer';

export function App() {
  const midi = useMidiSession();
  const clock = useClock();
  const practice = usePracticeSession(midi, clock);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [debugOpen, setDebugOpen] = useState(false);

  return (
    <KitPracticeShell
      midi={midi}
      wakeLockActive={practice.wakeLock.active}
      optionsOpen={optionsOpen}
      debugOpen={debugOpen}
      onToggleOptions={() => setOptionsOpen((open) => !open)}
      onToggleDebug={() => setDebugOpen((open) => !open)}
      headerSlot={<ClockControlBar clock={clock} practice={practice} />}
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
          onClose={() => setDebugOpen(false)}
        />
      }
      practiceSlot={<LivePracticePanel clock={clock} practice={practice} />}
    />
  );
}
