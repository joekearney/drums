import { useClock } from './app/useClock';
import { useMidiSession } from './app/useMidiSession';
import { ClockControlBar } from './ui/ClockControlBar';
import { KitPracticeShell } from './ui/KitPracticeShell';

export function App() {
  const midi = useMidiSession();
  const clock = useClock();
  return <KitPracticeShell midi={midi} headerSlot={<ClockControlBar clock={clock} />} />;
}
