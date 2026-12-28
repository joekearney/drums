import { useMidiSession } from './app/useMidiSession';
import { KitPracticeShell } from './ui/KitPracticeShell';

export function App() {
  const midi = useMidiSession();
  return <KitPracticeShell midi={midi} />;
}
