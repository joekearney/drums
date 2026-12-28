import { useState } from 'react';
import { useClock } from './app/useClock';
import { useMidiSession } from './app/useMidiSession';
import { usePracticeSession } from './app/usePracticeSession';
import { ClockControlBar } from './ui/ClockControlBar';
import { DebugDrawer } from './ui/DebugDrawer';
import { HelpDrawer } from './ui/HelpDrawer';
import { KitPracticeShell } from './ui/KitPracticeShell';
import { LivePracticePanel } from './ui/LivePracticePanel';
import { OptionsDrawer } from './ui/OptionsDrawer';

export function App() {
  const midi = useMidiSession();
  const clock = useClock();
  const practice = usePracticeSession(midi, clock);
  const [helpOpen, setHelpOpen] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [debugOpen, setDebugOpen] = useState(false);

  return (
    <KitPracticeShell
      midi={midi}
      wakeLockActive={practice.wakeLock.active}
      helpOpen={helpOpen}
      optionsOpen={optionsOpen}
      debugOpen={debugOpen}
      onToggleHelp={() => setHelpOpen((open) => !open)}
      onToggleOptions={() => setOptionsOpen((open) => !open)}
      onToggleDebug={() => setDebugOpen((open) => !open)}
      headerSlot={<ClockControlBar clock={clock} practice={practice} />}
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
          onClose={() => setDebugOpen(false)}
        />
      }
      practiceSlot={<LivePracticePanel clock={clock} practice={practice} />}
    />
  );
}
