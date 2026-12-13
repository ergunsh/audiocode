//! Bounded native musical grid; frame coordinates use the scheduling clock.
use super::companion::RationalCoordinate;
use crate::error::{EngineError, Result};
use crate::ir::clock::{compile_meter_map, compile_tempo_map};
use crate::ir::types::ProjectIr;
use crate::scheduler::{BeatTime, ScheduleError};
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct GridQuery {
    pub version: String,
    pub project_hash: String,
    pub sample_rate: u32,
    pub start_frame: u64,
    pub end_frame: u64,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct GridBeat {
    beat: u32,
    frame: u64,
    quarter_beats: RationalCoordinate,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct GridBar {
    bar: u64,
    start_frame: u64,
    end_frame: u64,
    start_beats: RationalCoordinate,
    end_beats: RationalCoordinate,
    numerator: u32,
    denominator: u8,
    beats: Vec<GridBeat>,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GridPage {
    version: &'static str,
    project_hash: String,
    sample_rate: u32,
    start_frame: u64,
    end_frame: u64,
    bars: Vec<GridBar>,
}
fn schedule(error: ScheduleError) -> EngineError {
    EngineError::new(error.code, error.message)
}
fn bound() -> EngineError {
    EngineError::new(
        "RESOURCE_LIMIT",
        "musical grid exceeds its bar/beat bounds; narrow the viewport",
    )
}

pub(crate) fn grid(project: &ProjectIr, hash: &str, query: GridQuery) -> Result<GridPage> {
    if query.version != "companion-grid-v1"
        || ![44_100, 48_000, 96_000].contains(&query.sample_rate)
        || query.start_frame >= query.end_frame
        || query.end_frame > (1_u64 << 53) - 1
    {
        return Err(EngineError::new(
            "INVALID_COMPANION_QUERY",
            "invalid grid version, rate or viewport",
        ));
    }
    if query.project_hash != hash {
        return Err(EngineError::new(
            "STALE_COMPANION_QUERY",
            "grid belongs to another canonical project",
        ));
    }
    let tempo = compile_tempo_map(project)?;
    let meter = compile_meter_map(project)?;
    let bar_beat = |bar: u64| -> Result<BeatTime> {
        meter
            .beat_at_bar(BeatTime::new(bar as i64, 1).map_err(schedule)?)
            .map_err(schedule)
    };
    let frame = |beat| -> Result<u64> {
        let value = u64::try_from(tempo.frame_at(beat, query.sample_rate).map_err(schedule)?)
            .map_err(|_| {
                EngineError::new("INVALID_COMPANION_METADATA", "grid precedes project origin")
            })?;
        if value > (1_u64 << 53) - 1 {
            return Err(bound());
        }
        Ok(value)
    };
    // Locate a late viewport without enumerating all preceding bars.
    const MAX_BAR: u64 = 1 << 32;
    let mut low = 0;
    let mut high = 1;
    while frame(bar_beat(high)?)? <= query.start_frame {
        if high >= MAX_BAR {
            return Err(bound());
        }
        low = high;
        high *= 2;
    }
    while high - low > 1 {
        let middle = low + (high - low) / 2;
        if frame(bar_beat(middle)?)? <= query.start_frame {
            low = middle;
        } else {
            high = middle;
        }
    }
    let mut page = GridPage {
        version: "companion-grid-v1",
        project_hash: hash.into(),
        sample_rate: query.sample_rate,
        start_frame: query.start_frame,
        end_frame: query.end_frame,
        bars: Vec::new(),
    };
    let mut beat_count = 0_usize;
    loop {
        if low >= MAX_BAR || page.bars.len() >= 2048 {
            return Err(bound());
        }
        let start = bar_beat(low)?;
        let end = bar_beat(low + 1)?;
        let start_frame = frame(start)?;
        let end_frame = frame(end)?;
        if end_frame <= start_frame {
            return Err(bound());
        }
        let (numerator, denominator) =
            meter.signature_at_bar(BeatTime::new(low as i64, 1).map_err(schedule)?);
        beat_count = beat_count
            .checked_add(numerator as usize)
            .ok_or_else(bound)?;
        if beat_count > 16384 {
            return Err(bound());
        }
        let mut beats = Vec::with_capacity(numerator as usize);
        for index in 0..numerator {
            let at = start
                .checked_add(
                    BeatTime::new(i64::from(index) * 4, u64::from(denominator))
                        .map_err(schedule)?,
                )
                .map_err(schedule)?;
            beats.push(GridBeat {
                beat: index + 1,
                frame: frame(at)?,
                quarter_beats: at.into(),
            });
        }
        page.bars.push(GridBar {
            bar: low,
            start_frame,
            end_frame,
            start_beats: start.into(),
            end_beats: end.into(),
            numerator,
            denominator,
            beats,
        });
        if end_frame >= query.end_frame {
            break;
        }
        low += 1;
    }
    Ok(page)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> (ProjectIr, String) {
        let path = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/musical-clock-project.ir.json");
        let (project, _, hash) = crate::ir::load::load_prepared_project(&path).unwrap();
        (project, hash)
    }
    fn query(hash: &str, rate: u32, start: u64, end: u64) -> GridQuery {
        GridQuery {
            version: "companion-grid-v1".into(),
            project_hash: hash.into(),
            sample_rate: rate,
            start_frame: start,
            end_frame: end,
        }
    }
    #[test]
    fn companion_grid_uses_native_tempo_meter_and_enclosing_boundaries_at_all_rates() {
        let (project, hash) = fixture();
        for rate in [44100, 48000, 96000] {
            let r = u64::from(rate);
            let page = grid(&project, &hash, query(&hash, rate, 0, 4 * r)).unwrap();
            assert_eq!(
                page.bars
                    .iter()
                    .map(|b| (
                        b.bar,
                        b.start_frame,
                        b.end_frame,
                        b.numerator,
                        b.denominator
                    ))
                    .collect::<Vec<_>>(),
                vec![
                    (0, 0, 2 * r, 4, 4),
                    (1, 2 * r, 10 * r / 3, 4, 4),
                    (2, 10 * r / 3, 13 * r / 3, 3, 4)
                ]
            );
            assert_eq!(
                page.bars[0]
                    .beats
                    .iter()
                    .map(|b| b.frame)
                    .collect::<Vec<_>>(),
                vec![0, r / 2, r, 3 * r / 2]
            );
            assert_eq!(
                page.bars[2]
                    .beats
                    .iter()
                    .map(|b| b.frame)
                    .collect::<Vec<_>>(),
                vec![10 * r / 3, 11 * r / 3, 4 * r]
            );
            let late = grid(&project, &hash, query(&hash, rate, 10 * r / 3, 13 * r / 3)).unwrap();
            assert_eq!(late.bars.len(), 1);
            assert_eq!(late.bars[0].bar, 2);
            let inside = grid(
                &project,
                &hash,
                query(&hash, rate, 10 * r / 3 + 1, 10 * r / 3 + 2),
            )
            .unwrap();
            assert_eq!(inside.bars[0].start_frame, 10 * r / 3);
        }
    }
    #[test]
    fn companion_grid_rejects_stale_identity_and_bounds_before_unbounded_output() {
        let (project, hash) = fixture();
        assert_eq!(
            grid(&project, &hash, query("stale", 48000, 0, 1))
                .unwrap_err()
                .code,
            "STALE_COMPANION_QUERY"
        );
        assert_eq!(
            grid(&project, &hash, query(&hash, 48000, 1, 1))
                .unwrap_err()
                .code,
            "INVALID_COMPANION_QUERY"
        );
        assert_eq!(
            grid(&project, &hash, query(&hash, 48000, 0, 48000 * 3000))
                .unwrap_err()
                .code,
            "RESOURCE_LIMIT"
        );
        let late = grid(
            &project,
            &hash,
            query(&hash, 48000, 48000 * 1000000, 48000 * 1000000 + 1),
        )
        .unwrap();
        assert_eq!(late.bars.len(), 1);
        assert!(late.bars[0].bar > 999000);
    }

    #[test]
    fn companion_grid_preserves_eighth_note_meter_and_rounds_once() {
        let path = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/companion-grid-odd-meter.ir.json");
        let (project, _, hash) = crate::ir::load::load_prepared_project(&path).unwrap();
        // SDK: 97 BPM, 7/8; each notated beat lasts exactly 30/97 seconds.
        // Independent integer nearest-even reference, not another tempo map.
        let rounded = |n: u64| {
            let q = n / 97;
            let r = n % 97;
            q + u64::from(r * 2 > 97 || r * 2 == 97 && q % 2 == 1)
        };
        for rate in [44100, 48000, 96000] {
            let page = grid(&project, &hash, query(&hash, rate, 0, u64::from(rate) * 4)).unwrap();
            for bar in &page.bars {
                assert_eq!((bar.numerator, bar.denominator), (7, 8));
                assert_eq!(bar.start_frame, rounded(bar.bar * 7 * 30 * u64::from(rate)));
                assert_eq!(
                    bar.end_frame,
                    rounded((bar.bar + 1) * 7 * 30 * u64::from(rate))
                );
                for (index, beat) in bar.beats.iter().enumerate() {
                    assert_eq!(
                        beat.frame,
                        rounded((bar.bar * 7 + index as u64) * 30 * u64::from(rate))
                    );
                }
            }
        }
    }
}
