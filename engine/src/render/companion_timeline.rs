//! Paged native arrangement geometry. Section spans are authored regions,
//! not measurements of audio energy or inferred note activity.
use super::companion::RationalCoordinate;
use super::*;
use crate::ir::clock::compile_meter_map;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct TimelineQuery {
    pub version: String,
    pub project_hash: String,
    pub sample_rate: u32,
    pub start_frame: u64,
    pub end_frame: u64,
    pub offset: usize,
    pub limit: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Span {
    ordinal: usize,
    kind: &'static str,
    id: String,
    instance_id: Option<String>,
    section_id: Option<String>,
    start_frame: u64,
    end_frame: u64,
    start_beats: RationalCoordinate,
    end_beats: RationalCoordinate,
    start_bars: RationalCoordinate,
    end_bars: RationalCoordinate,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TimelinePage {
    version: &'static str,
    project_hash: String,
    sample_rate: u32,
    start_frame: u64,
    end_frame: u64,
    offset: usize,
    next_offset: Option<usize>,
    /// Non-musical graph sources use the existing native prepared render plan.
    graph_extent_from_prepared_plan: bool,
    spans: Vec<Span>,
}

pub(crate) fn timeline(
    project: &ProjectIr,
    hash: &str,
    query: TimelineQuery,
) -> Result<TimelinePage> {
    if query.version != "companion-timeline-v1"
        || ![44_100, 48_000, 96_000].contains(&query.sample_rate)
        || query.limit == 0
        || query.limit > 2048
        || query.offset > 65536
        || query.start_frame >= query.end_frame
        || query.end_frame > (1_u64 << 53) - 1
    {
        return Err(EngineError::new(
            "INVALID_COMPANION_QUERY",
            "invalid timeline version, rate, page or viewport",
        ));
    }
    if hash != query.project_hash {
        return Err(EngineError::new(
            "STALE_COMPANION_QUERY",
            "timeline belongs to another canonical project",
        ));
    }
    let tempo = compile_tempo_map(project)?;
    let meter = compile_meter_map(project)?;
    let mut page = TimelinePage {
        version: "companion-timeline-v1",
        project_hash: hash.to_owned(),
        sample_rate: query.sample_rate,
        start_frame: query.start_frame,
        end_frame: query.end_frame,
        offset: query.offset,
        next_offset: None,
        graph_extent_from_prepared_plan: !matches!(
            project.standalone.source_kind.as_str(),
            "arrangement" | "playable"
        ),
        spans: Vec::new(),
    };
    let mut seen = 0;
    let mut ordinal = 0;
    let mut push = |kind,
                    id: &str,
                    instance: Option<&str>,
                    section: Option<&str>,
                    start: BeatTime,
                    end: BeatTime|
     -> Result<()> {
        let frame = |beat| -> Result<u64> {
            u64::try_from(
                tempo
                    .frame_at(beat, query.sample_rate)
                    .map_err(schedule_error)?,
            )
            .map_err(|_| {
                EngineError::new(
                    "INVALID_COMPANION_METADATA",
                    "timeline span precedes project origin",
                )
            })
        };
        let occurrence = ordinal;
        ordinal += 1;
        let start_frame = frame(start)?;
        let end_frame = frame(end)?;
        if start_frame >= query.end_frame
            || end_frame <= query.start_frame
            || end_frame <= start_frame
        {
            return Ok(());
        }
        seen += 1;
        if seen > 65536 {
            return Err(EngineError::new(
                "RESOURCE_LIMIT",
                "timeline viewport exceeds 65536 spans",
            ));
        }
        if seen <= query.offset {
            return Ok(());
        }
        if page.spans.len() == query.limit {
            page.next_offset = Some(query.offset + query.limit);
            return Ok(());
        }
        page.spans.push(Span {
            ordinal: occurrence,
            kind,
            id: id.to_owned(),
            instance_id: instance.map(str::to_owned),
            section_id: section.map(str::to_owned),
            start_frame,
            end_frame,
            start_beats: start.into(),
            end_beats: end.into(),
            start_bars: meter.bar_at(start).map_err(schedule_error)?.into(),
            end_bars: meter.bar_at(end).map_err(schedule_error)?.into(),
        });
        Ok(())
    };
    match project.standalone.source_kind.as_str() {
        "arrangement" => {
            let layout = crate::ir::arrangement::layout(project)?;
            let arrangement = &project.arrangements[&project.roots.arrangement];
            let mut sections = BTreeMap::new();
            for item in &arrangement.items {
                if let crate::ir::types::ArrangementItemIr::Section {
                    instance_id,
                    section,
                    local_overrides,
                    ..
                } = item
                {
                    let effective = local_overrides
                        .first()
                        .map(|value| value.replacement_section.as_str())
                        .unwrap_or(section);
                    sections.insert(instance_id.as_str(), section.as_str());
                    let placement = &layout[instance_id];
                    push(
                        "section",
                        effective,
                        Some(instance_id),
                        Some(section),
                        placement.start,
                        placement.end,
                    )?;
                }
            }
            visit_arrangement_timeline(project, query.sample_rate, &tempo, |placement| {
                match placement {
                    ArrangementPlacement::Playable {
                        source,
                        placement:
                            PlayablePlacement::Section {
                                instance_id,
                                offset,
                                length,
                                ..
                            },
                        ..
                    } => {
                        push(
                            "pattern",
                            &source.pattern,
                            Some(instance_id),
                            sections.get(instance_id).copied(),
                            offset,
                            offset.checked_add(length).map_err(schedule_error)?,
                        )?;
                    }
                    ArrangementPlacement::Clip { clip, start, end } => {
                        push("clip", &clip.clip_id, None, None, start, end)?;
                    }
                    _ => {
                        return Err(EngineError::new(
                            "INVALID_COMPANION_METADATA",
                            "unexpected arrangement source placement",
                        ));
                    }
                }
                Ok(())
            })?;
        }
        "playable" => {
            let playable = project
                .standalone
                .playable
                .as_ref()
                .ok_or_else(|| EngineError::new("INVALID_IR", "playable metadata missing"))?;
            for source in &playable.sources {
                let end = parse_beat(
                    &source.duration_beats.numerator,
                    &source.duration_beats.denominator,
                )?;
                push("pattern", &source.pattern, None, None, BeatTime::ZERO, end)?;
            }
        }
        _ => {}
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
    fn request(hash: &str, rate: u32) -> TimelineQuery {
        TimelineQuery {
            version: "companion-timeline-v1".into(),
            project_hash: hash.into(),
            sample_rate: rate,
            start_frame: 0,
            end_frame: u64::from(rate) * 60,
            offset: 0,
            limit: 2048,
        }
    }
    #[test]
    fn companion_timeline_keeps_declared_sections_long_and_clips_exact_without_audio_preparation() {
        let (project, hash) = fixture("section-transition-state-project");
        for rate in [44_100, 48_000, 96_000] {
            let page = timeline(&project, &hash, request(&hash, rate)).unwrap();
            let r = u64::from(rate);
            assert_eq!(
                page.spans
                    .iter()
                    .map(|span| (span.kind, span.start_frame, span.end_frame))
                    .collect::<Vec<_>>(),
                vec![
                    ("section", 0, 2 * r),
                    ("section", 2 * r, 4 * r),
                    ("pattern", 0, 2 * r),
                    ("clip", 0, 2 * r),
                    ("pattern", 2 * r, 4 * r)
                ]
            );
            assert_eq!(page.spans[0].id, "fade");
            assert_eq!(page.spans[1].id, "cut");
            assert_eq!(page.spans[3].id, "state-clip");
            assert!(!page.graph_extent_from_prepared_plan);
            assert_eq!(page.next_offset, None);
        }
    }
    #[test]
    fn companion_timeline_preserves_overlap_and_mapped_musical_coordinates() {
        let (project, hash) = fixture("section-transitions-project");
        let page = timeline(&project, &hash, request(&hash, 48_000)).unwrap();
        assert_eq!(
            (page.spans[1].start_frame, page.spans[1].end_frame),
            (72_000, 168_000)
        );
        let (project, hash) = fixture("musical-clock-project");
        let page = timeline(&project, &hash, request(&hash, 48_000)).unwrap();
        assert_eq!(page.spans[0].end_frame, 208_000);
        let json = serde_json::to_value(&page.spans[0]).unwrap();
        assert_eq!(
            json["endBeats"],
            serde_json::json!({"numerator":"11","denominator":"1"})
        );
        assert_eq!(
            json["endBars"],
            serde_json::json!({"numerator":"3","denominator":"1"})
        );
    }
    #[test]
    fn companion_timeline_paging_and_viewports_keep_stable_occurrence_ordinals() {
        let (project, hash) = fixture("section-transition-state-project");
        let mut query = request(&hash, 48_000);
        query.limit = 2;
        let first = timeline(&project, &hash, query).unwrap();
        assert_eq!(first.next_offset, Some(2));
        let mut query = request(&hash, 48_000);
        query.offset = 2;
        let second = timeline(&project, &hash, query).unwrap();
        assert_eq!(
            second
                .spans
                .iter()
                .map(|span| span.ordinal)
                .collect::<Vec<_>>(),
            vec![2, 3, 4]
        );
        let mut query = request(&hash, 48_000);
        query.start_frame = 96_000;
        let late = timeline(&project, &hash, query).unwrap();
        assert_eq!(
            late.spans
                .iter()
                .map(|span| span.ordinal)
                .collect::<Vec<_>>(),
            vec![1, 4]
        );
    }
    #[test]
    fn companion_timeline_uses_prepared_graph_extent_and_rejects_invalid_requests() {
        let (project, hash) = fixture("tone-project");
        let page = timeline(&project, &hash, request(&hash, 48_000)).unwrap();
        assert!(page.spans.is_empty());
        assert!(page.graph_extent_from_prepared_plan);
        let mut query = request(&hash, 48_000);
        query.project_hash = "stale".into();
        assert_eq!(
            timeline(&project, &hash, query).unwrap_err().code,
            "STALE_COMPANION_QUERY"
        );
        for mode in 0..5 {
            let mut query = request(&hash, 48_000);
            match mode {
                0 => query.limit = 2049,
                1 => query.offset = 65537,
                2 => query.end_frame = 0,
                3 => query.sample_rate = 1,
                _ => query.version = "future".into(),
            }
            assert_eq!(
                timeline(&project, &hash, query).unwrap_err().code,
                "INVALID_COMPANION_QUERY"
            );
        }
    }
}
