/// Discrete framed MIDI message emitted from a CoreMIDI packet stream.
#[derive(Debug, Clone, PartialEq)]
pub struct FramedMidiMessage {
    pub timestamp_ms: f64,
    pub bytes: Vec<u8>,
}

/// Per-port MIDI 1.0 byte-stream framer splitting packed CoreMIDI `MIDIPacket`s
/// into discrete messages, handling running status, immediate real-time interleaving,
/// and multi-packet SysEx reassembly.
#[derive(Debug, Default)]
pub struct MidiStreamFramer {
    running_status: Option<u8>,
    msg_buf: Vec<u8>,
    expected_len: usize,
    in_sysex: bool,
    sysex_buf: Vec<u8>,
    sysex_start_ms: f64,
}

impl MidiStreamFramer {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn reset(&mut self) {
        self.running_status = None;
        self.msg_buf.clear();
        self.expected_len = 0;
        self.in_sysex = false;
        self.sysex_buf.clear();
        self.sysex_start_ms = 0.0;
    }

    pub fn push_packet(&mut self, packet_bytes: &[u8], timestamp_ms: f64) -> Vec<FramedMidiMessage> {
        let mut out = Vec::new();

        for &b in packet_bytes {
            // Single-byte System Real-Time messages (0xF8..=0xFF) may interleave anywhere,
            // including mid-SysEx, without affecting running status or in-progress messages.
            if b >= 0xF8 {
                out.push(FramedMidiMessage {
                    timestamp_ms,
                    bytes: vec![b],
                });
                continue;
            }

            if self.in_sysex {
                if b == 0xF7 {
                    self.sysex_buf.push(0xF7);
                    out.push(FramedMidiMessage {
                        timestamp_ms: self.sysex_start_ms,
                        bytes: std::mem::take(&mut self.sysex_buf),
                    });
                    self.in_sysex = false;
                } else if b & 0x80 != 0 {
                    // Unterminated SysEx aborted by another status byte.
                    self.sysex_buf.clear();
                    self.in_sysex = false;
                    self.handle_status_byte(b, timestamp_ms, &mut out);
                } else {
                    self.sysex_buf.push(b);
                }
                continue;
            }

            if b & 0x80 != 0 {
                self.handle_status_byte(b, timestamp_ms, &mut out);
            } else {
                // Data byte
                if self.msg_buf.is_empty() {
                    if let Some(rs) = self.running_status {
                        self.msg_buf.push(rs);
                        self.expected_len = message_length(rs);
                    } else {
                        continue;
                    }
                }
                self.msg_buf.push(b);
                if self.msg_buf.len() >= self.expected_len {
                    out.push(FramedMidiMessage {
                        timestamp_ms,
                        bytes: std::mem::take(&mut self.msg_buf),
                    });
                }
            }
        }

        out
    }

    fn handle_status_byte(&mut self, b: u8, timestamp_ms: f64, out: &mut Vec<FramedMidiMessage>) {
        self.msg_buf.clear();
        self.expected_len = 0;

        if b == 0xF0 {
            self.running_status = None;
            self.in_sysex = true;
            self.sysex_start_ms = timestamp_ms;
            self.sysex_buf.clear();
            self.sysex_buf.push(0xF0);
            return;
        }
        if b == 0xF7 {
            self.running_status = None;
            return;
        }

        if b >= 0xF0 {
            // System Common clears running status.
            self.running_status = None;
        } else {
            // Channel Voice message updates running status.
            self.running_status = Some(b);
        }

        let len = message_length(b);
        if len == 1 {
            out.push(FramedMidiMessage {
                timestamp_ms,
                bytes: vec![b],
            });
        } else if len > 1 {
            self.msg_buf.push(b);
            self.expected_len = len;
        }
    }
}

fn message_length(status: u8) -> usize {
    match status & 0xF0 {
        0x80 | 0x90 | 0xA0 | 0xB0 | 0xE0 => 3,
        0xC0 | 0xD0 => 2,
        0xF0 => match status {
            0xF1 | 0xF3 => 2,
            0xF2 => 3,
            0xF6 => 1,
            _ => 0,
        },
        _ => 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_packed_v51_cc88_and_note_on_plus_running_status() {
        let mut framer = MidiStreamFramer::new();
        // CC#88 LSB=48 + Note-On Ch10 Kick vel=92 + running-status Snare vel=108
        let msgs = framer.push_packet(&[0xB9, 88, 48, 0x99, 36, 92, 38, 108], 100.5);
        assert_eq!(msgs.len(), 3);
        assert_eq!(msgs[0].bytes, vec![0xB9, 88, 48]);
        assert_eq!(msgs[1].bytes, vec![0x99, 36, 92]);
        assert_eq!(msgs[2].bytes, vec![0x99, 38, 108]);
        assert_eq!(msgs[2].timestamp_ms, 100.5);
    }

    #[test]
    fn reassembles_split_sysex_with_interleaved_realtime() {
        let mut framer = MidiStreamFramer::new();
        let m1 = framer.push_packet(&[0xF0, 0x41, 0x10, 0xF8, 0x01, 0x06], 10.0);
        assert_eq!(m1.len(), 1);
        assert_eq!(m1[0].bytes, vec![0xF8]);
        assert_eq!(m1[0].timestamp_ms, 10.0);

        let m2 = framer.push_packet(&[0x01, 0xFE, 0x12, 0xF7], 14.0);
        assert_eq!(m2.len(), 2);
        assert_eq!(m2[0].bytes, vec![0xFE]);
        assert_eq!(m2[0].timestamp_ms, 14.0);
        assert_eq!(m2[1].bytes, vec![0xF0, 0x41, 0x10, 0x01, 0x06, 0x01, 0x12, 0xF7]);
        assert_eq!(m2[1].timestamp_ms, 10.0); // Stamped with SysEx start time
    }

    #[test]
    fn handles_poly_aftertouch_and_note_off() {
        let mut framer = MidiStreamFramer::new();
        let msgs = framer.push_packet(&[0xA9, 46, 0x7F, 0x89, 38, 0x40], 25.0);
        assert_eq!(msgs.len(), 2);
        assert_eq!(msgs[0].bytes, vec![0xA9, 46, 0x7F]);
        assert_eq!(msgs[1].bytes, vec![0x89, 38, 0x40]);
    }
}
