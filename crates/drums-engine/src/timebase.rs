/// Shared monotonic hardware timebase anchored on macOS `mach_absolute_time`.
///
/// Both CoreMIDI incoming packet timestamps and CoreAudio HAL output buffer
/// `mHostTime` values share this exact epoch so `errorMs` is independent of IPC latency.
#[derive(Debug, Clone, Copy)]
pub struct MachTimebase {
    pub epoch_host_time: u64,
    pub numer: u32,
    pub denom: u32,
}

impl MachTimebase {
    pub fn new(epoch_host_time: u64, numer: u32, denom: u32) -> Self {
        Self {
            epoch_host_time,
            numer: numer.max(1),
            denom: denom.max(1),
        }
    }

    /// Converts a raw `mach_absolute_time` tick value into signed milliseconds since `epoch_host_time`.
    /// Uses `i128` delta so pre-epoch timestamps never underflow.
    pub fn host_time_to_engine_ms(&self, host_time: u64) -> f64 {
        let delta_ticks = (host_time as i128) - (self.epoch_host_time as i128);
        let ns = (delta_ticks * (self.numer as i128)) as f64 / (self.denom as f64);
        ns / 1_000_000.0
    }

    /// Converts milliseconds since `epoch_host_time` back into a `mach_absolute_time` tick value.
    /// Negative results are clamped to `0`.
    pub fn engine_ms_to_host_time(&self, engine_ms: f64) -> u64 {
        if !engine_ms.is_finite() {
            return self.epoch_host_time;
        }
        let ns = engine_ms * 1_000_000.0;
        let delta_ticks = (ns * (self.denom as f64) / (self.numer as f64)).round();
        let host = (self.epoch_host_time as i128) + (delta_ticks as i128);
        if host <= 0 {
            0
        } else if host > u64::MAX as i128 {
            u64::MAX
        } else {
            host as u64
        }
    }

    /// Returns the current engine clock time in milliseconds.
    pub fn now_engine_ms(&self) -> f64 {
        self.host_time_to_engine_ms(crate::macos::mach_absolute_time())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn apple_silicon_timebase_round_trip() {
        // Apple Silicon mach_timebase_info is typically 125/3 (41.666... ns per tick).
        let tb = MachTimebase::new(100_000_000, 125, 3);
        let target_ms = 1234.5678;
        let host = tb.engine_ms_to_host_time(target_ms);
        let round_tripped = tb.host_time_to_engine_ms(host);
        assert!((round_tripped - target_ms).abs() < 0.0001);
    }

    #[test]
    fn intel_timebase_1_to_1() {
        let tb = MachTimebase::new(5_000_000_000, 1, 1);
        assert!((tb.host_time_to_engine_ms(5_001_500_000) - 1.5).abs() < 1e-9);
        assert_eq!(tb.engine_ms_to_host_time(250.0), 5_250_000_000);
    }

    #[test]
    fn negative_pre_epoch_delta_does_not_underflow() {
        let tb = MachTimebase::new(1_000_000, 125, 3);
        let pre_epoch = 1_000_000 - 24_000; // -1_000_000 ns = -1.0 ms
        let ms = tb.host_time_to_engine_ms(pre_epoch);
        assert!((ms - (-1.0)).abs() < 1e-6);
        let host = tb.engine_ms_to_host_time(-1.0);
        assert_eq!(host, pre_epoch);
    }
}
