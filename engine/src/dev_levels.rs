//! Interactive peak meters. Keep only the peaks needed for the current packet
//! and the downstream lookahead. No PCM or new rendering survives an advance.
use super::{AuditionGain, BTreeMap, DecodedAudio, MixKind};

const FLOOR: i16 = -60;
const MAX_ROWS: usize = 256;
pub(super) type Peaks = Vec<(MixKind, String, Vec<i16>)>;

pub(super) struct Meters {
    step: usize,
    start: usize,
    bin_count: usize,
    rows: BTreeMap<MixKind, BTreeMap<String, Box<[f32]>>>,
}

impl Meters {
    pub(super) fn new(rate: u32, lead: usize) -> Self {
        // One 100 ms packet plus the downstream lead. A seek or a short
        // advance can leave the first and last 20 ms bins partially filled.
        let step = rate as usize / 50;
        let bin_count = (rate as usize / 10 + lead).div_ceil(step) + 1;
        Self {
            step,
            bin_count,
            start: 0,
            rows: BTreeMap::new(),
        }
    }

    pub(super) fn bytes_per_row(&self) -> usize {
        self.bin_count * size_of::<f32>()
    }

    pub(super) fn reset_for_seek(&mut self, anchor: usize, target: usize) {
        // Only the partial 20 ms bin straddling the destination and downstream
        // lookahead can contribute to the first audible packet.
        self.start = anchor.max(target - target % self.step);
        self.rows.clear();
    }

    pub(super) fn needs_block(&self, end: usize, latency: usize) -> bool {
        end > self.start + latency
    }

    pub(super) fn record(
        &mut self,
        kind: MixKind,
        id: &str,
        audio: &DecodedAudio,
        start: usize,
        latency: usize,
        solo: AuditionGain,
    ) {
        if !self.needs_block(start + audio.frames(), latency) {
            return;
        }
        // The samples already include authored levels and listening trim/mute.
        // Source solo is applied on the way into the mix, after the source tap.
        let rows = self.rows.entry(kind).or_default();
        let bins = match rows.get_mut(id) {
            Some(bins) => bins,
            None => rows
                .entry(id.to_owned())
                .or_insert_with(|| vec![0.0; self.bin_count].into_boxed_slice()),
        };
        let neutral = solo.is_neutral(start);
        // A seek starts the processors at a nonzero anchor. Discard their
        // startup prefix just as the audio delivery path does at the origin.
        let mut offset = (self.start + latency).saturating_sub(start);
        while offset < audio.frames() {
            let frame = start + offset - latency;
            let bin = frame / self.step - self.start / self.step;
            let end = audio.frames().min(offset + self.step - frame % self.step);
            let mut peak = bins[bin];
            for i in offset..end {
                let sample = audio.data[0][i].abs().max(audio.data[1][i].abs());
                peak = peak.max(if neutral {
                    sample
                } else {
                    sample * solo.at(start + i)
                });
            }
            bins[bin] = peak;
            offset = end;
        }
    }

    pub(super) fn finish(&mut self, end: usize) -> Peaks {
        let count = end.div_ceil(self.step) - self.start / self.step;
        let completed = end / self.step - self.start / self.step;
        let mut peaks = Peaks::new();
        for (&kind, rows) in &mut self.rows {
            for (id, bins) in rows {
                if bins[..count].iter().any(|&peak| peak > 0.001) {
                    let db = bins[..count]
                        .iter()
                        .map(|&peak| ((20.0 * peak.log10()).round() as i16).max(FLOOR))
                        .collect();
                    peaks.push((kind, id.clone(), db));
                }
                // A source or bus can be ahead of the emitted master. Retain
                // that signal for the packet where it will actually play.
                bins.copy_within(completed.., 0);
                bins[self.bin_count - completed..].fill(0.0);
            }
        }
        self.start = end;
        // Even with 128-byte IDs and six bins, leave ample room in the 64 KiB
        // native header. Prefer the strongest signals on exceptionally wide mixes.
        if peaks.len() > MAX_ROWS {
            peaks.sort_by_key(|(_, _, db)| std::cmp::Reverse(db.iter().max().copied()));
            peaks.truncate(MAX_ROWS);
        }
        peaks
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn companion_levels_align_right_channel_hits_across_lookahead_and_reset_on_seek() {
        for rate in [44_100, 48_000, 96_000] {
            let mut meters = Meters::new(rate, rate as usize / 10);
            let step = meters.step;
            let mut audio = super::super::empty_block(rate, 5 * step);
            audio.data[1][4 * step] = -0.5;
            meters.record(
                MixKind::Bus,
                "return",
                &audio,
                0,
                step,
                AuditionGain::default(),
            );
            assert!(meters.finish(3 * step).is_empty());
            assert_eq!(
                meters.finish(4 * step),
                vec![(MixKind::Bus, "return".into(), vec![-6])]
            );
            meters.record(
                MixKind::Bus,
                "return",
                &audio,
                5 * step,
                step,
                AuditionGain::default(),
            );
            let anchor = 8 * step + step / 2;
            meters.reset_for_seek(anchor, anchor);
            audio.data[0][0] = 1.0; // Discard the prefix after the seek.
            meters.record(
                MixKind::Bus,
                "return",
                &audio,
                anchor,
                step,
                AuditionGain::default(),
            );
            assert!(meters.finish(9 * step).is_empty());
            assert_eq!(meters.finish(12 * step)[0].2, vec![-60, -60, -6]);
        }
    }
}
