import type { MidiEvent } from '../midi';
import type { PadArticulation } from './types';

export interface MidiLearnCapture {
  readonly note: number;
  readonly channel: number;
  readonly articulation: PadArticulation;
}

export type MidiLearnListener = () => void;

export class MidiLearnController {
  private target: PadArticulation | null = null;
  private readonly listeners = new Set<MidiLearnListener>();

  startLearning(target: PadArticulation): void {
    this.target = target;
    this.notify();
  }

  cancel(): void {
    if (this.target === null) {
      return;
    }
    this.target = null;
    this.notify();
  }

  isLearning(): boolean {
    return this.target !== null;
  }

  getTarget(): PadArticulation | null {
    return this.target;
  }

  /**
   * Consumes the next `note-hit` event while learning.
   * Ignores Poly Aftertouch, CC, Note-Off, clock, transport, SysEx, and other events.
   */
  handleEvent(event: MidiEvent): MidiLearnCapture | null {
    if (this.target === null || event.type !== 'note-hit') {
      return null;
    }
    const capture: MidiLearnCapture = {
      note: event.note,
      channel: event.channel,
      articulation: this.target,
    };
    this.target = null;
    this.notify();
    return capture;
  }

  subscribe(listener: MidiLearnListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}
