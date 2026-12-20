//! Internal companion read model. No processor, cache or audio asset is opened.
//! Activity describes effective note gates, not post-processing audio levels.
use super::*;
use crate::ir::clock::compile_meter_map;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct NoteQuery {
    pub version: String,
    pub project_hash: String,
    pub source_id: Option<String>,
    pub source_ids: Option<Vec<String>>,
    pub sample_rate: u32,
    pub start_frame: u64,
    pub end_frame: u64,
    pub offset: usize,
    pub limit: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RationalCoordinate {
    numerator: String,
    denominator: String,
}
impl From<BeatTime> for RationalCoordinate {
    fn from(value: BeatTime) -> Self {
        Self {
            numerator: value.numerator().to_string(),
            denominator: value.denominator().to_string(),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ActivityNote {
    source_id: String,
    occurrence_id: String,
    instrument_id: String,
    midi: i16,
    frequency_hz: f32,
    velocity: f32,
    onset_frame: u64,
    gate_end_frame: u64,
    section_cut_frame: Option<usize>,
    onset_beats: RationalCoordinate,
    gate_end_beats: RationalCoordinate,
    /// Continuous zero-based bar coordinate, including fractional bars.
    onset_bars: RationalCoordinate,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NotePage {
    version: &'static str,
    project_hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    source_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    source_ids: Option<Vec<String>>,
    sample_rate: u32,
    start_frame: u64,
    end_frame: u64,
    offset: usize,
    next_offset: Option<usize>,
    notes: Vec<ActivityNote>,
}

pub(crate) fn notes(project: &ProjectIr, hash: &str, query: NoteQuery) -> Result<NotePage> {
    if query.version != "companion-notes-v1"
        || ![44_100, 48_000, 96_000].contains(&query.sample_rate)
        || query.limit == 0
        || query.limit > 2048
        || query.offset > 65536
        || query.end_frame <= query.start_frame
        || query.end_frame - query.start_frame > u64::from(query.sample_rate) * 60
        || query.end_frame > (1_u64 << 53) - 1
    {
        return Err(EngineError::new(
            "INVALID_COMPANION_QUERY",
            "invalid version, rate, page or frame range",
        ));
    }
    if query.project_hash != hash {
        return Err(EngineError::new(
            "STALE_COMPANION_QUERY",
            "query belongs to another project revision",
        ));
    }
    let source_ids: Vec<&str> = match (&query.source_id, &query.source_ids) {
        (Some(id), None) => vec![id.as_str()],
        (None, Some(ids)) if !ids.is_empty() && ids.len() <= 64 => {
            ids.iter().map(String::as_str).collect()
        }
        _ => {
            return Err(EngineError::new(
                "INVALID_COMPANION_QUERY",
                "provide one sourceId or one to 64 sourceIds",
            ));
        }
    };
    let selected: BTreeSet<&str> = source_ids.iter().copied().collect();
    if selected.len() != source_ids.len()
        || source_ids.iter().any(|id| id.is_empty() || id.len() > 128)
    {
        return Err(EngineError::new(
            "INVALID_COMPANION_QUERY",
            "note source IDs must be distinct and bounded",
        ));
    }
    if source_ids
        .iter()
        .any(|id| !project.patterns.contains_key(*id))
    {
        return Err(EngineError::new(
            "NOTE_DATA_UNAVAILABLE",
            "source has no effective note pattern",
        ));
    }
    let tempo = compile_tempo_map(project)?;
    let meter = compile_meter_map(project)?;
    let mut budget = super::super::preparation::PlanReservation::default();
    let mut page = NotePage {
        version: "companion-notes-v1",
        project_hash: hash.to_owned(),
        source_id: query.source_id.clone(),
        source_ids: query.source_ids.clone(),
        sample_rate: query.sample_rate,
        start_frame: query.start_frame,
        end_frame: query.end_frame,
        offset: query.offset,
        next_offset: None,
        notes: Vec::new(),
    };
    let mut matching = 0_usize;
    let mut collect = |source: &crate::ir::types::PlayableSourceIr,
                       placement,
                       envelope: Option<SectionEnvelope>|
     -> Result<()> {
        if !selected.contains(source.pattern.as_str()) {
            return Ok(());
        }
        // Shared native expansion has a cumulative 64 MiB reservation across
        // every occurrence, rather than a fresh allowance for each section.
        let placed = place_playable_events(
            project,
            source,
            &tempo,
            query.sample_rate,
            placement,
            PlacementBudget::Notes(&mut budget),
        )?;
        for (event, onset, id) in placed {
            let Some((note, scheduled)) = schedule_placed_note(
                &source.pattern,
                event,
                onset,
                &id,
                &tempo,
                query.sample_rate,
            )?
            else {
                continue;
            };
            let Some(on) = scheduled.note_on.clip_to_project() else {
                continue;
            };
            let Some(off) = scheduled.note_off.clip_to_project() else {
                continue;
            };
            let cut = envelope.as_ref().and_then(|value| value.cut);
            let visible_end = cut.map_or(off.frame, |end| off.frame.min(end as u64));
            if on.frame >= query.end_frame
                || visible_end <= query.start_frame
                || visible_end <= on.frame
            {
                continue;
            }
            matching += 1;
            if matching > 65536 {
                return Err(EngineError::new(
                    "RESOURCE_LIMIT",
                    "note batch viewport exceeds 65536 occurrences",
                ));
            }
            if matching <= query.offset {
                continue;
            }
            if page.notes.len() == query.limit {
                page.next_offset = Some(query.offset + query.limit);
                continue;
            }
            page.notes.push(ActivityNote {
                source_id: source.pattern.clone(),
                occurrence_id: id,
                instrument_id: source.instrument.clone(),
                midi: event.pitch.midi,
                frequency_hz: event.pitch.frequency_hz,
                velocity: event.velocity,
                onset_frame: on.frame,
                gate_end_frame: off.frame,
                section_cut_frame: cut,
                onset_beats: onset.into(),
                gate_end_beats: note.note_off_beat().map_err(schedule_error)?.into(),
                onset_bars: meter
                    .bar_at(onset)
                    .map_err(|error| {
                        pattern_time_error(
                            &source.pattern,
                            event,
                            "bar position",
                            schedule_error(error),
                        )
                    })?
                    .into(),
            });
        }
        Ok(())
    };
    match project.standalone.source_kind.as_str() {
        "arrangement" => {
            visit_arrangement_timeline(project, query.sample_rate, &tempo, |placement| {
                if let ArrangementPlacement::Playable {
                    source,
                    placement,
                    envelope,
                } = placement
                {
                    collect(source, placement, envelope)?;
                }
                Ok(())
            })?
        }
        "playable" => {
            let playable = project
                .standalone
                .playable
                .as_ref()
                .ok_or_else(|| EngineError::new("INVALID_IR", "playable metadata missing"))?;
            for source in &playable.sources {
                collect(source, PlayablePlacement::OneShot, None)?;
            }
        }
        _ => {
            return Err(EngineError::new(
                "NOTE_DATA_UNAVAILABLE",
                "source does not expose note activity",
            ));
        }
    }
    Ok(page)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(name: &str) -> (ProjectIr, String) {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join(format!("tests/fixtures/{name}.ir.json"));
        let (project, _, hash) = crate::ir::load::load_prepared_project(&path).unwrap();
        (project, hash)
    }

    fn query(project: &ProjectIr, hash: &str, rate: u32) -> NoteQuery {
        NoteQuery {
            version: "companion-notes-v1".into(),
            project_hash: hash.into(),
            source_id: Some(project.patterns.keys().next().unwrap().clone()),
            source_ids: None,
            sample_rate: rate,
            start_frame: 0,
            end_frame: u64::from(rate) * 10,
            offset: 0,
            limit: 2048,
        }
    }

    #[test]
    fn companion_note_batches_match_single_sources_across_native_rates_and_pages() {
        let (project, hash) = fixture("section-transitions-project");
        let sources: Vec<String> = project.patterns.keys().cloned().collect();
        assert!(sources.len() > 1);
        for rate in [44_100, 48_000, 96_000] {
            let mut expected = Vec::new();
            for source in &sources {
                let mut request = query(&project, &hash, rate);
                request.source_id = Some(source.clone());
                expected.extend(
                    notes(&project, &hash, request)
                        .unwrap()
                        .notes
                        .into_iter()
                        .map(|note| serde_json::to_string(&note).unwrap()),
                );
            }
            assert!(!expected.is_empty());
            let mut actual = Vec::new();
            let mut offset = 0;
            loop {
                let mut request = query(&project, &hash, rate);
                request.source_id = None;
                request.source_ids = Some(sources.clone());
                request.limit = 1;
                request.offset = offset;
                let page = notes(&project, &hash, request).unwrap();
                assert_eq!(page.source_id, None);
                assert_eq!(page.source_ids.as_ref(), Some(&sources));
                actual.extend(
                    page.notes
                        .into_iter()
                        .map(|note| serde_json::to_string(&note).unwrap()),
                );
                match page.next_offset {
                    Some(next) => offset = next,
                    None => break,
                }
            }
            expected.sort();
            actual.sort();
            assert_eq!(actual, expected);
        }
        for ids in [
            vec![],
            vec![sources[0].clone(); 2],
            vec![String::new()],
            (0..65).map(|i| format!("source-{i}")).collect(),
        ] {
            let mut request = query(&project, &hash, 48_000);
            request.source_id = None;
            request.source_ids = Some(ids);
            assert_eq!(
                notes(&project, &hash, request).unwrap_err().code,
                "INVALID_COMPANION_QUERY"
            );
        }
        let mut request = query(&project, &hash, 48_000);
        request.source_ids = Some(sources.clone());
        assert_eq!(
            notes(&project, &hash, request).unwrap_err().code,
            "INVALID_COMPANION_QUERY"
        );
        let mut request = query(&project, &hash, 48_000);
        request.source_id = None;
        request.source_ids = Some(vec![sources[0].clone(), "missing".into()]);
        assert_eq!(
            notes(&project, &hash, request).unwrap_err().code,
            "NOTE_DATA_UNAVAILABLE"
        );
    }

    #[test]
    fn companion_notes_use_effective_tempo_meter_and_native_frame_rounding() {
        // SDK program: six triggers, 120 BPM until beat 4 then 180 BPM;
        // meter changes from 4/4 to 3/4 at beat 8. The late hits are at 8, 9.5.
        let (project, hash) = fixture("musical-clock-project");
        for rate in [44_100, 48_000, 96_000] {
            let page = notes(&project, &hash, query(&project, &hash, rate)).unwrap();
            let r = u64::from(rate);
            assert_eq!(
                page.notes.iter().map(|n| n.onset_frame).collect::<Vec<_>>(),
                vec![0, r, 2 * r, 8 * r / 3, 10 * r / 3, 23 * r / 6]
            );
            assert_eq!(
                page.notes
                    .iter()
                    .map(|n| n.gate_end_frame)
                    .collect::<Vec<_>>(),
                vec![r, 2 * r, 8 * r / 3, 10 * r / 3, 23 * r / 6, 13 * r / 3]
            );
            let bars = page
                .notes
                .iter()
                .map(|n| {
                    (
                        n.onset_bars.numerator.as_str(),
                        n.onset_bars.denominator.as_str(),
                    )
                })
                .collect::<Vec<_>>();
            assert_eq!(
                bars,
                vec![
                    ("0", "1"),
                    ("1", "2"),
                    ("1", "1"),
                    ("3", "2"),
                    ("2", "1"),
                    ("5", "2")
                ]
            );
            assert!(page.notes.iter().all(|n| n.midi == 60));
            assert_eq!(page.next_offset, None);
            assert_eq!(page.project_hash, hash);
        }
    }

    #[test]
    fn companion_notes_page_visible_occurrences_and_distinguish_empty_from_unavailable() {
        let (project, hash) = fixture("musical-clock-project");
        let mut request = query(&project, &hash, 48_000);
        request.start_frame = 144_000; // Gate at beat 6 crosses this viewport edge.
        request.limit = 2;
        let first = notes(&project, &hash, request).unwrap();
        assert_eq!(
            first
                .notes
                .iter()
                .map(|n| n.onset_frame)
                .collect::<Vec<_>>(),
            vec![128_000, 160_000]
        );
        assert_eq!(first.next_offset, Some(2));
        let mut request = query(&project, &hash, 48_000);
        request.start_frame = 144_000;
        request.offset = 2;
        request.limit = 2;
        let second = notes(&project, &hash, request).unwrap();
        assert_eq!(second.notes.len(), 1);
        assert_eq!(second.notes[0].onset_frame, 184_000);
        assert_eq!(second.next_offset, None);
        let mut request = query(&project, &hash, 48_000);
        request.start_frame = 208_000; // The last gate ends exactly here.
        assert!(notes(&project, &hash, request).unwrap().notes.is_empty());
        let mut request = query(&project, &hash, 48_000);
        request.source_id = Some("not-a-note-source".into());
        assert_eq!(
            notes(&project, &hash, request).unwrap_err().code,
            "NOTE_DATA_UNAVAILABLE"
        );
    }

    #[test]
    fn companion_notes_keep_gate_and_section_cut_distinct_without_loading_frozen_clip() {
        let (project, hash) = fixture("section-transition-state-project");
        let page = notes(&project, &hash, query(&project, &hash, 48_000)).unwrap();
        assert_eq!(page.notes.len(), 2);
        assert_ne!(page.notes[0].occurrence_id, page.notes[1].occurrence_id);
        assert_eq!(page.notes[0].onset_frame, 0);
        assert_eq!(page.notes[1].onset_frame, 96_000);
        assert_eq!(page.notes[1].gate_end_frame, 288_000);
        assert_eq!(page.notes[1].section_cut_frame, Some(192_000));
    }

    #[test]
    fn companion_notes_reject_stale_identity_and_out_of_bounds_requests() {
        let (project, hash) = fixture("musical-clock-project");
        let mut stale = query(&project, &hash, 48_000);
        stale.project_hash = "another-project".into();
        assert_eq!(
            notes(&project, &hash, stale).unwrap_err().code,
            "STALE_COMPANION_QUERY"
        );
        for change in 0..7 {
            let mut request = query(&project, &hash, 48_000);
            match change {
                0 => request.version = "future".into(),
                1 => request.sample_rate = 1,
                2 => request.limit = 0,
                3 => request.limit = 2049,
                4 => request.offset = 65537,
                5 => request.end_frame = 0,
                _ => request.end_frame = 48_000 * 61,
            }
            assert_eq!(
                notes(&project, &hash, request).unwrap_err().code,
                "INVALID_COMPANION_QUERY"
            );
        }
    }
}
