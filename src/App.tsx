import { useMidiMonitor } from './app/useMidiMonitor';
import { MidiMonitorView } from './ui/MidiMonitorView';

export function App() {
  const midiMonitor = useMidiMonitor();
  return <MidiMonitorView state={midiMonitor} />;
}
