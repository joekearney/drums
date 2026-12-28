import type { ClockMode } from './types';

/**
 * Optional vendor-neutral hook for drum modules that expose sync switching over SysEx.
 * Roland V51 MIDI Implementation v2.00 confirms Sync Mode and Click Switch are NOT exposed
 * over SysEx, so `NoopHardwareSyncAdapter` is the default.
 */
export interface HardwareSyncAdapter {
  readonly id: string;
  prepareClockMode(mode: ClockMode): Promise<void>;
  teardown(): Promise<void>;
}

export class NoopHardwareSyncAdapter implements HardwareSyncAdapter {
  readonly id = 'noop';

  async prepareClockMode(_mode: ClockMode): Promise<void> {
    void _mode;
  }

  async teardown(): Promise<void> {
    // No-op
  }
}
