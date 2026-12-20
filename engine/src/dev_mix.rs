//! Internal typed source/bus mix command and revision reconciliation.
//! Coordinator ownership follows in DC-3; unsupported operations are not accepted as a neutral facade.
use super::*;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct MixAdjustment {
    kind: MixKind,
    id: String,
    trim_db: f64,
    mute: bool,
    #[serde(default)]
    solo: bool,
}

pub(super) fn mix_records(values: &BTreeMap<MixTarget, (f64, bool, bool)>) -> Vec<Value> {
    values.iter().map(|(target,(trim,mute,solo))|json!({"kind":target.kind,"id":target.id,"trimDb":trim,"mute":mute,"solo":solo})).collect()
}

pub(super) fn mix_hash(
    project_hash: &str,
    values: &BTreeMap<MixTarget, (f64, bool, bool)>,
) -> Result<String> {
    Ok(sha256_prefixed(canonical_json(&json!({"kind":"audition-mix","version":"1","projectHash":project_hash,"adjustments":mix_records(values)}))?.as_bytes()))
}

impl SourceSession {
    pub(super) fn contains_mix_target(&self, target: &MixTarget) -> bool {
        if target.kind == MixKind::Bus {
            target.id == self.root_bus_id
                || self
                    .route
                    .as_ref()
                    .is_some_and(|route| route.contains_bus(&target.id))
        } else {
            self.source_targets.contains(target)
        }
    }

    pub(super) fn mix_state(&self) -> Value {
        json!({"generation":self.mix_generation,"hash":self.mix_hash,"adjustments":mix_records(&self.listening_mix),"graphIdentity":self.source_graph_identity})
    }

    /// Restore a bounded coordinator-owned snapshot into a fresh owner only.
    /// Validate every record even when its old target has disappeared.
    pub(super) fn restore_mix(
        &mut self,
        project_hash: &str,
        generation: u64,
        graph_identity: Option<String>,
        adjustments: Vec<MixAdjustment>,
    ) -> Result<Value> {
        if project_hash != self.project_hash
            || self.mix_generation != 0
            || self.cursor != 0
            || self.processing_cursor != 0
        {
            return Err(EngineError::new(
                "STALE_MIX",
                "restore requires a fresh owner of the selected project",
            ));
        }
        let valid_hash = |value: &str| {
            value.len() == 71
                && value.starts_with("sha256:")
                && value[7..]
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        };
        if generation == 0
            || generation > 9_007_199_254_740_991
            || adjustments.len() > 64
            || graph_identity
                .as_ref()
                .is_some_and(|value| !valid_hash(value))
        {
            return Err(EngineError::new(
                "INVALID_MIX",
                "restore snapshot exceeds identity bounds",
            ));
        }
        let mut seen = BTreeSet::new();
        let mut retained = Vec::new();
        let mut removed = Vec::new();
        for value in adjustments {
            let target = MixTarget {
                kind: value.kind,
                id: value.id.clone(),
            };
            let valid_id = !value.id.is_empty()
                && value.id.len() <= 128
                && value.id.as_bytes()[0].is_ascii_alphabetic()
                && value
                    .id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b));
            if !valid_id
                || !seen.insert(target.clone())
                || (value.trim_db == 0.0 && !value.mute && !value.solo)
            {
                return Err(EngineError::new(
                    "INVALID_MIX",
                    "restore requires unique normalized typed targets",
                ));
            }
            AuditionGain::default().prepare(
                value.trim_db,
                value.mute,
                self.sample_rate,
                0,
                true,
            )?;
            let reason = if !self.contains_mix_target(&target) {
                Some("missing")
            } else if target.kind == MixKind::Graph
                && (graph_identity.is_none() || graph_identity != self.source_graph_identity)
            {
                Some("incompatible")
            } else {
                None
            };
            if let Some(reason) = reason {
                removed.push(json!({"kind":target.kind,"id":target.id,"reason":reason}));
            } else {
                retained.push(value);
            }
        }
        let mut applied = self.apply_mix_snapshot(generation, retained)?;
        applied["removedMixTargets"] = Value::Array(removed);
        Ok(applied)
    }

    /// Prepare only the candidate. No active owner changes on refusal or seek failure.
    pub(super) fn reconcile_mix(&mut self, old: &Self, initialize: bool) -> Result<Vec<Value>> {
        let mut retained = BTreeMap::new();
        let mut removed = Vec::new();
        for (target, value) in &old.listening_mix {
            let reason = if !self.contains_mix_target(target) {
                Some("missing")
            } else if target.kind == MixKind::Graph
                && self.source_graph_identity != old.source_graph_identity
            {
                Some("incompatible")
            } else {
                None
            };
            if let Some(reason) = reason {
                removed.push(json!({"kind":target.kind,"id":target.id,"reason":reason}));
            } else {
                retained.insert(target.clone(), *value);
            }
        }
        if initialize && old.mix_generation > 0 {
            if self.cursor != 0 || self.processing_cursor != 0 {
                self.seek(0, "mix-reconciliation", &Mutex::new(BTreeSet::new()))?;
            }
            self.mix_generation = old.mix_generation - 1;
            let changes = retained
                .iter()
                .map(|(target, (trim, mute, solo))| MixAdjustment {
                    kind: target.kind,
                    id: target.id.clone(),
                    trim_db: *trim,
                    mute: *mute,
                    solo: *solo,
                })
                .collect();
            let hash = self.project_hash.clone();
            self.apply_mix(&hash, self.mix_generation, old.mix_generation, changes)?;
        } else {
            self.mix_hash = mix_hash(&self.project_hash, &retained)?;
            self.listening_mix = retained;
            self.mix_generation = old.mix_generation;
        }
        Ok(removed)
    }
}

impl SourceSession {
    pub(super) fn apply_mix(
        &mut self,
        project_hash: &str,
        expected: u64,
        generation: u64,
        adjustments: Vec<MixAdjustment>,
    ) -> Result<Value> {
        if project_hash != self.project_hash || expected != self.mix_generation {
            return Err(EngineError::new(
                "STALE_MIX",
                "temporary mix project or generation is stale",
            ));
        }
        if generation != expected.saturating_add(1) {
            return Err(EngineError::new(
                "INVALID_MIX",
                "mix generation must advance exactly once",
            ));
        }
        self.apply_mix_snapshot(generation, adjustments)
    }

    fn apply_mix_snapshot(
        &mut self,
        generation: u64,
        adjustments: Vec<MixAdjustment>,
    ) -> Result<Value> {
        if generation > 9_007_199_254_740_991 || adjustments.len() > 64 {
            return Err(EngineError::new(
                "INVALID_MIX",
                "mix generation or adjustment count exceeds bounds",
            ));
        }
        let mut values = BTreeMap::new();
        for value in adjustments {
            let target = MixTarget {
                kind: value.kind,
                id: value.id.clone(),
            };
            let exists = self.contains_mix_target(&target);
            if !exists {
                return Err(EngineError::new(
                    "UNKNOWN_MIX_TARGET",
                    "typed target is not in the prepared native route",
                ));
            }
            AuditionGain::default().prepare(
                value.trim_db,
                value.mute,
                self.sample_rate,
                self.processing_cursor,
                false,
            )?;
            if values
                .insert(target, (value.trim_db, value.mute, value.solo))
                .is_some()
            {
                return Err(EngineError::new(
                    "INVALID_MIX",
                    "duplicate typed mix adjustment",
                ));
            }
        }
        values.retain(|_, (trim, mute, solo)| *trim != 0.0 || *mute || *solo);
        let buses: BTreeMap<String, (f64, bool, bool)> = values
            .iter()
            .filter(|(target, _)| target.kind == MixKind::Bus)
            .map(|(target, value)| (target.id.clone(), *value))
            .collect();
        let immediate = self.cursor == 0 && self.processing_cursor == 0;
        let (trim, mute, _) = buses
            .get(&self.root_bus_id)
            .copied()
            .unwrap_or((0.0, false, false));
        let root = self.audition_gain.prepare(
            trim,
            mute,
            self.sample_rate,
            self.processing_cursor,
            immediate,
        )?;
        let route = self
            .route
            .as_ref()
            .map(|route| {
                route.prepare_audition_gains(
                    &buses,
                    self.sample_rate,
                    self.processing_cursor,
                    immediate,
                )
            })
            .transpose()?;
        let solo = self
            .route
            .as_ref()
            .map(|route| {
                route.prepare_solo_gains(
                    &values,
                    self.sample_rate,
                    self.processing_cursor,
                    immediate,
                )
            })
            .transpose()?;
        let any_solo = values.values().any(|value| value.2);
        let root_solo = values
            .get(&MixTarget {
                kind: MixKind::Bus,
                id: self.root_bus_id.clone(),
            })
            .is_some_and(|value| value.2);
        let direct_solo = self
            .direct_solo
            .iter()
            .map(|source| {
                let enabled = !any_solo
                    || root_solo
                    || values.get(&source.target).is_some_and(|value| value.2);
                Ok(SourceContribution {
                    target: source.target.clone(),
                    gain: source.gain.prepare(
                        0.0,
                        !enabled,
                        self.sample_rate,
                        self.processing_cursor,
                        immediate,
                    )?,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        let source_gains = self.source_gains.prepare(
            &values,
            self.sample_rate,
            self.processing_cursor,
            immediate,
        )?;
        let mix_hash = mix_hash(&self.project_hash, &values)?;
        let take=sha256_prefixed(canonical_json(&json!({"kind":"interactive-mix-take","version":"1","previousTakeId":self.take_id,"mixHash":mix_hash,"mixGeneration":generation,"processingFrame":self.processing_cursor,"outputFrame":self.cursor}))?.as_bytes());
        // All validation and allocation precede mutation of a live DSP owner.
        self.audition_gain = root;
        if let (Some(owner), Some(gains)) = (&mut self.route, route) {
            owner.adopt_audition_gains(gains);
        }
        if let (Some(owner), Some(gains)) = (&mut self.route, solo) {
            owner.adopt_solo_gains(gains);
        }
        self.source_gains = source_gains;
        self.direct_solo = direct_solo;
        self.listening_mix = values;
        self.mix_hash = mix_hash.clone();
        self.mix_generation = generation;
        self.take_id = take;
        Ok(
            json!({"projectHash":self.project_hash,"mixHash":mix_hash,"mixGeneration":generation,"applicationFrame":self.cursor,"processingFrame":self.processing_cursor,"transitionFrames":if immediate {0}else{(self.sample_rate as usize*3).div_ceil(1000)},"downstreamLatencyFrames":self.route_latency_frames(),"takeId":self.take_id,"mixState":self.mix_state()}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicUsize, Ordering};
    static NEXT: AtomicUsize = AtomicUsize::new(0);

    struct Fixture {
        session: SourceSession,
        root: PathBuf,
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }
    fn fixture(name: &str, rate: u32) -> Fixture {
        fixture_with_lookahead(name, rate, None)
    }
    fn fixture_with_lookahead(name: &str, rate: u32, lead_ms: Option<u32>) -> Fixture {
        let root = env::temp_dir().join(format!(
            "companion-native-mix-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&root).unwrap();
        let options = root.join("options.json");
        fs::write(&options,serde_json::to_vec(&json!({"range":"all","quality":"preview","intent":"preview","seed":0,"sampleRate":rate,"encoding":"wav-f32","tail":"auto"})).unwrap()).unwrap();
        let ir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures")
            .join(format!("{name}.ir.json"));
        let ir = if let Some(lead_ms) = lead_ms {
            // The same compressor occurs on the bus and master. Make both
            // transparent so a shifted sample would fail the PCM comparison.
            let mut value: Value = serde_json::from_slice(&fs::read(ir).unwrap()).unwrap();
            // Keep the fixture EQ on the input bus only. Any IIR tail after
            // the mute point would make the silence assertion ambiguous.
            value["masters"]["master"]["chain"] = json!(["drum-compressor"]);
            let effect = &mut value["effects"]["drum-compressor"];
            effect["lookahead"]["value"] = json!(lead_ms);
            effect["ratio"]["value"] = json!(1);
            effect["makeup"]["value"] = json!(0);
            let mut semantic = effect.clone();
            semantic.as_object_mut().unwrap().remove("structuralHash");
            semantic.as_object_mut().unwrap().remove("id");
            effect["structuralHash"] = json!(sha256_prefixed(
                canonical_json(&semantic).unwrap().as_bytes()
            ));
            let modified = root.join("lookahead.ir.json");
            fs::write(&modified, serde_json::to_vec(&value).unwrap()).unwrap();
            modified
        } else {
            ir
        };
        let args = BTreeMap::from([
            ("--ir".into(), ir.to_str().unwrap().into()),
            ("--target".into(), "master".into()),
            ("--project-root".into(), root.to_str().unwrap().into()),
            (
                "--artifact-root".into(),
                root.join(".audio").to_str().unwrap().into(),
            ),
            ("--options".into(), options.to_str().unwrap().into()),
            ("--playback-mode".into(), "interactive".into()),
            ("--playback-profile".into(), INTERACTIVE_PROFILE.into()),
        ]);
        let session = SourceSession::open_prepared(
            args,
            crate::audio::playback_cache::SharedPlaybackCache::default(),
            0,
            &|| Ok(()),
        )
        .unwrap();
        Fixture { session, root }
    }
    fn pcm(session: &mut SourceSession, frames: usize) -> Vec<f32> {
        let mut result = Vec::new();
        while session.cursor < frames {
            let start = session.cursor;
            let end = frames.min(start + session.max_advance());
            let block = session
                .advance(start, end, "test", &Mutex::new(BTreeSet::new()))
                .unwrap();
            result.extend(
                block.wav[44..]
                    .chunks_exact(4)
                    .map(|chunk| f32::from_le_bytes(chunk.try_into().unwrap())),
            );
        }
        assert!(result.iter().all(|sample| sample.is_finite()));
        result
    }
    #[test]
    fn seek_keeps_partial_meter_bins_and_lookahead_without_emitting_warmup() {
        let rate = 48_000;
        let mut reference = fixture_with_lookahead("arrangement-compressor", rate, Some(60));
        let mut sought = fixture_with_lookahead("arrangement-compressor", rate, Some(60));
        let cancelled = Mutex::new(BTreeSet::new());
        // The warmup starts at zero and spans three packets. Stop inside a
        // meter bin so an incorrectly cleared leading peak is observable.
        let target = rate as usize / 5 + 137;
        pcm(&mut reference.session, target);
        sought.session.seek(target, "seek", &cancelled).unwrap();
        let packet = |session: &mut SourceSession| {
            session
                .advance(target, target + 4800, "test", &cancelled)
                .unwrap()
        };
        let before = packet(&mut reference.session);
        let after = packet(&mut sought.session);
        assert_eq!(before.wav, after.wav);
        assert_eq!(before.channel_peaks, after.channel_peaks);
    }

    #[test]
    fn adaptive_lead_preserves_alignment_metering_seek_and_live_mute() {
        for rate in [44_100, 48_000, 96_000] {
            let open = |ms| fixture_with_lookahead("arrangement-compressor", rate, Some(ms));
            let mut neutral = open(0);
            let mut delayed = open(60);
            let session = &mut delayed.session;
            let lead = rate as usize * 60 / 1000;
            assert_eq!(
                session.route_latency_frames(),
                neutral.session.route_latency_frames() + 2 * lead
            );
            let end = rate as usize / 5 + 13;
            let expected = pcm(&mut neutral.session, end);
            assert!(expected.iter().any(|sample| sample.abs() > 0.001));
            assert_eq!(pcm(session, end), expected);
            let cancelled = Mutex::new(BTreeSet::new());
            let seek = rate as usize / 17;
            session.seek(seek, "seek", &cancelled).unwrap();
            assert_eq!(pcm(session, end), expected[2 * seek..]);
            let hash = session.project_hash.clone();
            let applied = session
                .apply_mix(&hash, 0, 1, vec![adjustment("compressor-main", 0.0, true)])
                .unwrap();
            assert_eq!(
                applied["processingFrame"],
                end + session.route_latency_frames()
            );
            let muted = pcm(session, end + rate as usize / 2);
            assert!(
                muted[2 * (lead + rate as usize / 100)..]
                    .iter()
                    .all(|sample| sample.abs() < 1e-6)
            );
        }
    }

    #[test]
    fn companion_bus_mix_restore_is_transactional_and_filters_vanished_targets() {
        let mut restored = fixture("companion-bus-mix", 48_000);
        let session = &mut restored.session;
        let hash = session.project_hash.clone();
        let original = session.mix_state();
        let take = session.take_id.clone();
        for (generation, identity, values) in [
            (0, None, vec![]),
            (9_007_199_254_740_992, None, vec![]),
            (2, Some("bad".into()), vec![]),
            (2, None, vec![adjustment("vanished", 13.0, false)]),
            (2, None, vec![adjustment("../bad", -6.0, false)]),
            (
                2,
                None,
                vec![
                    adjustment("vanished", -6.0, false),
                    adjustment("vanished", -3.0, false),
                ],
            ),
            (2, None, vec![adjustment("vanished", 0.0, false)]),
            (
                2,
                None,
                (0..65)
                    .map(|i| adjustment(&format!("old-{i}"), -6.0, false))
                    .collect(),
            ),
        ] {
            assert!(
                session
                    .restore_mix(&hash, generation, identity, values)
                    .is_err()
            );
            assert_eq!(session.mix_state(), original);
            assert_eq!(session.take_id, take);
        }
        assert_eq!(
            session
                .restore_mix("wrong", 2, None, vec![])
                .unwrap_err()
                .code,
            "STALE_MIX"
        );
        let result = session
            .restore_mix(
                &hash,
                7,
                None,
                vec![
                    adjustment("mix-dry", -6.0, false),
                    adjustment("vanished", -3.0, false),
                ],
            )
            .unwrap();
        assert_eq!(
            result["removedMixTargets"],
            json!([{"kind":"bus","id":"vanished","reason":"missing"}])
        );
        assert_eq!(session.mix_generation, 7);
        let mut reference = fixture("companion-bus-mix", 48_000);
        reference
            .session
            .apply_mix(&hash, 0, 1, vec![adjustment("mix-dry", -6.0, false)])
            .unwrap();
        assert_eq!(pcm(session, 9600), pcm(&mut reference.session, 9600));
        assert_eq!(
            session
                .restore_mix(&hash, 7, None, vec![])
                .unwrap_err()
                .code,
            "STALE_MIX"
        );
        session.apply_mix(&hash, 7, 8, vec![]).unwrap();
    }

    fn adjustment(id: &str, trim_db: f64, mute: bool) -> MixAdjustment {
        MixAdjustment {
            kind: MixKind::Bus,
            id: id.into(),
            trim_db,
            mute,
            solo: false,
        }
    }

    #[test]
    fn companion_levels_follow_trim_mute_pre_fader_sends_and_source_solo() {
        let levels = |name, changes: Vec<MixAdjustment>| {
            let mut owner = fixture(name, 48_000);
            let session = &mut owner.session;
            let hash = session.project_hash.clone();
            session.apply_mix(&hash, 0, 1, changes).unwrap();
            session
                .advance(0, 2880, "levels", &Mutex::new(BTreeSet::new()))
                .unwrap()
                .channel_peaks
                .unwrap()
                .into_iter()
                .map(|(kind, id, db)| (MixTarget { kind, id }, db))
                .collect::<BTreeMap<_, _>>()
        };
        let bus = |id: &str| MixTarget {
            kind: MixKind::Bus,
            id: id.into(),
        };
        let dry = bus("mix-dry");
        let base = levels("companion-bus-mix", vec![]);
        let quieter = levels("companion-bus-mix", vec![adjustment(&dry.id, -6.0, false)]);
        assert_eq!(base[&dry].len(), 3);
        for (before, after) in base[&dry].iter().zip(&quieter[&dry]) {
            assert_eq!(before - after, 6);
        }
        let muted = levels("companion-bus-mix", vec![adjustment(&dry.id, 0.0, true)]);
        assert!(!muted.contains_key(&dry));
        assert!(!muted.contains_key(&bus("mix-post")));
        assert_eq!(muted[&bus("mix-pre")], base[&bus("mix-pre")]);

        let solo = |id: &str| MixAdjustment {
            kind: MixKind::Pattern,
            id: id.into(),
            solo: true,
            mute: false,
            trim_db: 0.0,
        };
        let routed = levels("companion-solo-all", vec![solo("solo-b")]);
        assert!(routed.contains_key(&bus("solo-ducked")));
        assert!(routed.contains_key(&bus("solo-return")));
        assert!(
            !routed.contains_key(&bus("solo-dry")),
            "detector-only processing"
        );
        for name in ["companion-source-playable", "companion-source-arrangement"] {
            let selected = levels(name, vec![solo("source-a")]);
            assert!(selected.keys().any(|target| target.id == "source-a"));
            assert!(!selected.keys().any(|target| target.id == "source-b"));
        }
        let clips = levels("companion-source-clip", vec![]);
        assert!(clips.keys().any(|target| target.kind == MixKind::Clip));
    }

    #[test]
    fn companion_bus_mix_matches_authored_automation_send_nonlinear_and_detector_references() {
        for rate in [44_100, 48_000, 96_000] {
            let frames = rate as usize * 2 / 5;
            let mut neutral = fixture("companion-bus-mix", rate);
            let baseline = pcm(&mut neutral.session, frames);
            assert!(baseline.iter().any(|sample| sample.abs() > 0.01));
            for (reference, id, trim, mute) in [
                ("companion-bus-mix-trim", "mix-dry", -6.0, false),
                ("companion-bus-mix-mute", "mix-dry", 0.0, true),
                ("companion-bus-mix-return", "mix-post", -6.0, false),
            ] {
                let mut actual = fixture("companion-bus-mix", rate);
                let original_hash = actual.session.project_hash.clone();
                let old_take = actual.session.take_id.clone();
                let accepted = actual
                    .session
                    .apply_mix(&original_hash, 0, 1, vec![adjustment(id, trim, mute)])
                    .unwrap();
                assert_eq!(accepted["applicationFrame"], 0);
                assert_eq!(accepted["transitionFrames"], 0);
                assert_ne!(actual.session.take_id, old_take);
                let mut expected = fixture(reference, rate);
                let audio = pcm(&mut actual.session, frames);
                let reference = pcm(&mut expected.session, frames);
                let error = audio
                    .iter()
                    .zip(&reference)
                    .map(|(a, b)| (a - b).abs())
                    .fold(0.0_f32, f32::max);
                // Reference adds dB before exponentiation; audition multiplies
                // authored gain. Mute reference uses -144 dB, below tolerance.
                assert!(error < 2e-6, "{id} at {rate}: peak error {error}");
                assert!(
                    audio
                        .iter()
                        .zip(&baseline)
                        .any(|(a, b)| (a - b).abs() > 1e-4)
                );
                assert_eq!(actual.session.project_hash, original_hash);
                actual
                    .session
                    .apply_mix(&original_hash, 1, 2, vec![])
                    .unwrap();
                actual
                    .session
                    .seek(0, "reset", &Mutex::new(BTreeSet::new()))
                    .unwrap();
                assert_eq!(
                    pcm(&mut actual.session, frames),
                    baseline,
                    "reset plus deterministic seek restores neutral PCM"
                );
            }
        }
    }

    #[test]
    fn companion_bus_mix_solo_matches_independent_shared_return_and_detector_routes() {
        for rate in [44_100, 48_000, 96_000] {
            for (name, ids, mute) in [
                ("a", vec!["solo-dry"], false),
                ("b", vec!["solo-ducked"], false),
                ("return", vec!["solo-return"], false),
                ("a-return", vec!["solo-dry", "solo-return"], false),
                ("mute-a", vec!["solo-dry"], true),
                ("all", vec!["solo-main", "solo-dry"], false),
            ] {
                let mut actual = fixture("companion-solo-all", rate);
                let mut expected = fixture(&format!("companion-solo-{name}"), rate);
                let hash = actual.session.project_hash.clone();
                let changes = ids
                    .into_iter()
                    .map(|id| MixAdjustment {
                        kind: MixKind::Bus,
                        id: id.into(),
                        trim_db: 0.0,
                        mute,
                        solo: true,
                    })
                    .collect();
                actual.session.apply_mix(&hash, 0, 1, changes).unwrap();
                let count = rate as usize / 8;
                let a = pcm(&mut actual.session, count);
                let b = pcm(&mut expected.session, count);
                assert_eq!(a.len(), b.len());
                let peak = a
                    .iter()
                    .zip(&b)
                    .map(|(a, b)| (a - b).abs())
                    .fold(0.0_f32, f32::max);
                assert!(peak < 2e-6, "solo {name} at {rate}: peak error {peak}");
            }
        }
    }

    #[test]
    fn companion_source_mix_matches_authored_sources_and_keeps_neutral_reset_exact() {
        for rate in [44_100, 48_000, 96_000] {
            for (base, kind, source) in [
                ("companion-source-graph", MixKind::Graph, ""),
                ("companion-source-playable", MixKind::Pattern, "source-a"),
                ("companion-source-arrangement", MixKind::Pattern, "source-a"),
                ("companion-source-clip", MixKind::Clip, "source-clip"),
                ("companion-bus-mix", MixKind::Pattern, "mix-a"),
            ] {
                let frames = rate as usize / 10;
                let mut neutral = fixture(base, rate);
                let baseline = pcm(&mut neutral.session, frames);
                for (suffix, trim, mute) in [("trim", -6.0, false), ("mute", 0.0, true)] {
                    let mut actual = fixture(base, rate);
                    let id = if source.is_empty() {
                        actual
                            .session
                            .source_targets
                            .iter()
                            .find(|target| target.kind == kind)
                            .unwrap()
                            .id
                            .clone()
                    } else {
                        source.into()
                    };
                    let hash = actual.session.project_hash.clone();
                    actual
                        .session
                        .apply_mix(
                            &hash,
                            0,
                            1,
                            vec![MixAdjustment {
                                kind,
                                id,
                                trim_db: trim,
                                mute,
                                solo: false,
                            }],
                        )
                        .unwrap();
                    let reference = if base == "companion-bus-mix" {
                        format!("companion-source-routed-{suffix}")
                    } else {
                        format!("{base}-{suffix}")
                    };
                    let mut expected = fixture(&reference, rate);
                    let output = pcm(&mut actual.session, frames);
                    let reference = pcm(&mut expected.session, frames);
                    assert_eq!(output.len(), reference.len());
                    let peak = output
                        .iter()
                        .zip(&reference)
                        .map(|(a, b)| (a - b).abs())
                        .fold(0.0_f32, f32::max);
                    assert!(peak < 2e-6, "{base} {suffix} at {rate}: {peak}");
                    assert!(
                        output
                            .iter()
                            .zip(&baseline)
                            .any(|(a, b)| (a - b).abs() > 1e-4)
                    );
                    actual.session.apply_mix(&hash, 1, 2, vec![]).unwrap();
                    actual
                        .session
                        .seek(0, "reset", &Mutex::new(BTreeSet::new()))
                        .unwrap();
                    assert_eq!(pcm(&mut actual.session, frames), baseline);
                    assert_eq!(actual.session.project_hash, hash);
                }
            }
        }
    }

    #[test]
    fn companion_source_solo_preserves_native_contributions_returns_and_detectors() {
        for rate in [44_100, 48_000, 96_000] {
            for (base, reference, targets) in [
                (
                    "companion-source-graph",
                    "companion-source-graph",
                    vec![(MixKind::Graph, "")],
                ),
                (
                    "companion-source-playable",
                    "companion-source-playable-solo",
                    vec![(MixKind::Pattern, "source-a")],
                ),
                (
                    "companion-source-arrangement",
                    "companion-source-arrangement-solo",
                    vec![(MixKind::Pattern, "source-a")],
                ),
                (
                    "companion-source-arrangement-nonlinear",
                    "companion-source-arrangement-nonlinear-solo",
                    vec![(MixKind::Pattern, "source-a")],
                ),
                (
                    "companion-source-clip",
                    "companion-source-clip-solo",
                    vec![(MixKind::Clip, "source-clip")],
                ),
                (
                    "companion-source-clip",
                    "companion-source-clip-mute",
                    vec![(MixKind::Pattern, "source-b")],
                ),
                (
                    "companion-solo-all",
                    "companion-solo-a",
                    vec![(MixKind::Pattern, "solo-a")],
                ),
                (
                    "companion-solo-all",
                    "companion-solo-b",
                    vec![(MixKind::Pattern, "solo-b")],
                ),
                (
                    "companion-solo-all",
                    "companion-solo-a-return",
                    vec![(MixKind::Pattern, "solo-a"), (MixKind::Bus, "solo-return")],
                ),
                (
                    "companion-source-detector",
                    "companion-source-detector-solo",
                    vec![(MixKind::Pattern, "detector-a")],
                ),
            ] {
                let frames = rate as usize / 10;
                let mut actual = fixture(base, rate);
                let hash = actual.session.project_hash.clone();
                let changes = targets
                    .into_iter()
                    .map(|(kind, id)| MixAdjustment {
                        kind,
                        id: if id.is_empty() {
                            actual
                                .session
                                .source_targets
                                .iter()
                                .find(|target| target.kind == kind)
                                .unwrap()
                                .id
                                .clone()
                        } else {
                            id.into()
                        },
                        trim_db: 0.0,
                        mute: false,
                        solo: true,
                    })
                    .collect();
                actual.session.apply_mix(&hash, 0, 1, changes).unwrap();
                let audio = pcm(&mut actual.session, frames);
                let mut expected = fixture(reference, rate);
                let reference = pcm(&mut expected.session, frames);
                assert_eq!(audio.len(), reference.len());
                let peak = audio
                    .iter()
                    .zip(&reference)
                    .map(|(a, b)| (a - b).abs())
                    .fold(0.0_f32, f32::max);
                assert!(peak < 2e-6, "{base} source solo at {rate}: {peak}");
                assert!(audio.iter().any(|sample| sample.abs() > 0.001));
                actual.session.apply_mix(&hash, 1, 2, vec![]).unwrap();
                actual
                    .session
                    .seek(0, "reset", &Mutex::new(BTreeSet::new()))
                    .unwrap();
                let mut neutral = fixture(base, rate);
                assert_eq!(
                    pcm(&mut actual.session, frames),
                    pcm(&mut neutral.session, frames)
                );
            }
        }
    }

    #[test]
    fn companion_mix_revision_retains_native_controls_against_authored_reference_edits() {
        for rate in [44_100, 48_000, 96_000] {
            let mut actual = fixture("companion-bus-mix", rate);
            let mut reference = fixture("companion-mix-revision-before", rate);
            let hash = actual.session.project_hash.clone();
            actual
                .session
                .apply_mix(
                    &hash,
                    0,
                    1,
                    vec![
                        adjustment("mix-dry", -6.0, false),
                        MixAdjustment {
                            kind: MixKind::Pattern,
                            id: "mix-a".into(),
                            trim_db: -3.0,
                            mute: false,
                            solo: true,
                        },
                    ],
                )
                .unwrap();
            let before = rate as usize / 10;
            let compare = |a: Vec<f32>, b: Vec<f32>| {
                assert_eq!(a.len(), b.len());
                let peak = a
                    .iter()
                    .zip(b)
                    .map(|(a, b)| (a - b).abs())
                    .fold(0.0_f32, f32::max);
                assert!(peak < 2e-6, "revision at {rate}: {peak}");
            };
            compare(
                pcm(&mut actual.session, before),
                pcm(&mut reference.session, before),
            );
            let state = actual.session.mix_state();
            let mut candidate = fixture("companion-bus-mix-return", rate);
            let mut expected = fixture("companion-mix-revision-after", rate);
            let applied = actual
                .session
                .apply_candidate(
                    &mut candidate.session,
                    1,
                    None,
                    revision::EditMode::Source,
                    "revision",
                    &Mutex::new(BTreeSet::new()),
                )
                .unwrap();
            reference
                .session
                .apply_candidate(
                    &mut expected.session,
                    1,
                    None,
                    revision::EditMode::Source,
                    "reference",
                    &Mutex::new(BTreeSet::new()),
                )
                .unwrap();
            assert_eq!(applied["classification"], "fader");
            assert_eq!(applied["removedMixTargets"], json!([]));
            assert_eq!(applied["mixState"]["generation"], 1);
            assert_eq!(applied["mixState"]["adjustments"], state["adjustments"]);
            assert_ne!(applied["mixState"]["hash"], state["hash"]);
            compare(
                pcm(&mut actual.session, before * 2),
                pcm(&mut reference.session, before * 2),
            );
            assert_eq!(
                actual
                    .session
                    .apply_mix(&hash, 1, 2, vec![])
                    .unwrap_err()
                    .code,
                "STALE_MIX"
            );
        }
    }

    #[test]
    fn companion_mix_revision_preserves_live_gain_phases_and_rejects_failed_adoption_atomically() {
        let mut owner = fixture("companion-source-arrangement", 48_000);
        let session = &mut owner.session;
        let hash = session.project_hash.clone();
        session
            .apply_mix(
                &hash,
                0,
                1,
                vec![MixAdjustment {
                    kind: MixKind::Pattern,
                    id: "source-a".into(),
                    trim_db: 0.0,
                    mute: false,
                    solo: true,
                }],
            )
            .unwrap();
        pcm(session, 4800);
        session
            .apply_mix(
                &hash,
                1,
                2,
                vec![
                    adjustment("main", -9.0, false),
                    MixAdjustment {
                        kind: MixKind::Pattern,
                        id: "source-a".into(),
                        trim_db: -6.0,
                        mute: false,
                        solo: false,
                    },
                    MixAdjustment {
                        kind: MixKind::Pattern,
                        id: "source-b".into(),
                        trim_db: 0.0,
                        mute: false,
                        solo: true,
                    },
                ],
            )
            .unwrap();
        let frame = session.processing_cursor + 64;
        let root = session.audition_gain.at(frame);
        let source = session.source_gains.patterns["source-a"].at(frame);
        let solo: Vec<_> = session
            .direct_solo
            .iter()
            .map(|value| value.gain.at(frame))
            .collect();
        let state = session.mix_state();
        let take = session.take_id.clone();
        let cursor = session.cursor;
        let mut failed = fixture("companion-source-arrangement-root-trim", 48_000);
        assert_eq!(
            session
                .apply_candidate(
                    &mut failed.session,
                    1,
                    Some(usize::MAX),
                    revision::EditMode::Source,
                    "bad",
                    &Mutex::new(BTreeSet::new())
                )
                .unwrap_err()
                .code,
            "INVALID_TIME_RANGE"
        );
        assert_eq!(session.mix_state(), state);
        assert_eq!(session.take_id, take);
        assert_eq!(session.cursor, cursor);
        let applied = session
            .apply_candidate(
                &mut failed.session,
                2,
                None,
                revision::EditMode::Source,
                "good",
                &Mutex::new(BTreeSet::new()),
            )
            .unwrap();
        assert_eq!(applied["classification"], "fader");
        assert_eq!(session.audition_gain.at(frame), root);
        assert_eq!(session.source_gains.patterns["source-a"].at(frame), source);
        assert_eq!(
            session
                .direct_solo
                .iter()
                .map(|value| value.gain.at(frame))
                .collect::<Vec<_>>(),
            solo
        );
        assert_eq!(session.mix_generation, 2);
        let mut noop = fixture("companion-source-arrangement-root-trim", 48_000);
        let take = session.take_id.clone();
        let state = session.mix_state();
        let applied = session
            .apply_candidate(
                &mut noop.session,
                3,
                None,
                revision::EditMode::Source,
                "noop",
                &Mutex::new(BTreeSet::new()),
            )
            .unwrap();
        assert_eq!(applied["classification"], "no-op");
        assert_eq!(session.take_id, take);
        assert_eq!(session.mix_state(), state);
        assert!(pcm(session, 9600).iter().any(|sample| sample.abs() > 0.001));
    }

    #[test]
    fn companion_mix_revision_initializes_compatible_graphs_and_reports_replaced_or_missing_targets()
     {
        for rate in [44_100, 48_000, 96_000] {
            let mut actual = fixture("companion-source-graph", rate);
            let hash = actual.session.project_hash.clone();
            actual
                .session
                .apply_mix(
                    &hash,
                    0,
                    1,
                    vec![MixAdjustment {
                        kind: MixKind::Graph,
                        id: "main".into(),
                        trim_db: -6.0,
                        mute: false,
                        solo: true,
                    }],
                )
                .unwrap();
            let before = rate as usize / 10;
            pcm(&mut actual.session, before);
            let mut next = fixture("companion-source-graph-trim", rate);
            let applied = actual
                .session
                .apply_candidate(
                    &mut next.session,
                    1,
                    None,
                    revision::EditMode::Source,
                    "graph",
                    &Mutex::new(BTreeSet::new()),
                )
                .unwrap();
            assert_eq!(applied["classification"], "initialize-group");
            assert_eq!(applied["removedMixTargets"], json!([]));
            let mut expected = fixture("companion-source-graph-double-trim", rate);
            expected
                .session
                .seek(before, "reference", &Mutex::new(BTreeSet::new()))
                .unwrap();
            let a = pcm(&mut actual.session, before * 2);
            let b = pcm(&mut expected.session, before * 2);
            assert_eq!(a.len(), b.len());
            assert!(a.iter().zip(b).all(|(a, b)| (a - b).abs() < 2e-6));
            let mut replaced = fixture("tone-project", rate);
            let applied = actual
                .session
                .apply_candidate(
                    &mut replaced.session,
                    2,
                    None,
                    revision::EditMode::Source,
                    "replaced",
                    &Mutex::new(BTreeSet::new()),
                )
                .unwrap();
            assert_eq!(
                applied["removedMixTargets"],
                json!([{"kind":"graph","id":"main","reason":"incompatible"}])
            );
            assert!(actual.session.listening_mix.is_empty());
            let current = actual.session.project_hash.clone();
            actual
                .session
                .apply_mix(
                    &current,
                    1,
                    2,
                    vec![MixAdjustment {
                        kind: MixKind::Graph,
                        id: "main".into(),
                        trim_db: -3.0,
                        mute: false,
                        solo: false,
                    }],
                )
                .unwrap();
            let mut changed = fixture("companion-source-arrangement", rate);
            let applied = actual
                .session
                .apply_candidate(
                    &mut changed.session,
                    3,
                    None,
                    revision::EditMode::Source,
                    "missing",
                    &Mutex::new(BTreeSet::new()),
                )
                .unwrap();
            assert_eq!(
                applied["removedMixTargets"],
                json!([{"kind":"graph","id":"main","reason":"missing"}])
            );
            assert!(actual.session.source_targets.contains(&MixTarget {
                kind: MixKind::Pattern,
                id: "source-a".into()
            }));
            let current = actual.session.project_hash.clone();
            actual
                .session
                .apply_mix(
                    &current,
                    2,
                    3,
                    vec![MixAdjustment {
                        kind: MixKind::Pattern,
                        id: "source-a".into(),
                        trim_db: -6.0,
                        mute: false,
                        solo: false,
                    }],
                )
                .unwrap();
        }
    }

    #[test]
    fn companion_bus_mix_rejects_stale_invalid_and_partial_updates_atomically() {
        let mut owner = fixture("companion-bus-mix", 48_000);
        let session = &mut owner.session;
        let hash = session.project_hash.clone();
        let take = session.take_id.clone();
        for (project, expected, generation, changes, code) in [
            ("wrong".to_string(), 0, 1, vec![], "STALE_MIX"),
            (hash.clone(), 1, 2, vec![], "STALE_MIX"),
            (hash.clone(), 0, 0, vec![], "INVALID_MIX"),
            (
                hash.clone(),
                0,
                1,
                vec![
                    adjustment("mix-dry", -6.0, false),
                    adjustment("missing", 0.0, false),
                ],
                "UNKNOWN_MIX_TARGET",
            ),
            (
                hash.clone(),
                0,
                1,
                vec![
                    adjustment("mix-dry", -6.0, false),
                    adjustment("mix-dry", 0.0, false),
                ],
                "INVALID_MIX",
            ),
            (
                hash.clone(),
                0,
                1,
                vec![adjustment("mix-dry", f64::NAN, false)],
                "INVALID_MIX",
            ),
            (
                hash.clone(),
                0,
                1,
                vec![adjustment("mix-dry", 13.0, false)],
                "INVALID_MIX",
            ),
        ] {
            assert_eq!(
                session
                    .apply_mix(&project, expected, generation, changes)
                    .unwrap_err()
                    .code,
                code
            );
            assert_eq!(session.mix_generation, 0);
            assert!(session.listening_mix.is_empty());
            assert_eq!(session.take_id, take);
        }
        {
            let (kind, id, solo, code) = (MixKind::Clip, "mix-a", false, "UNKNOWN_MIX_TARGET");
            let changes = vec![
                adjustment("mix-dry", -6.0, false),
                MixAdjustment {
                    kind,
                    id: id.into(),
                    trim_db: 0.0,
                    mute: false,
                    solo,
                },
            ];
            assert_eq!(
                session.apply_mix(&hash, 0, 1, changes).unwrap_err().code,
                code
            );
            assert_eq!(session.mix_generation, 0);
            assert!(session.listening_mix.is_empty());
            assert!(session.source_gains.patterns.is_empty());
            assert_eq!(session.take_id, take);
        }
        let mut reference = fixture("companion-bus-mix", 48_000);
        assert_eq!(pcm(session, 9600), pcm(&mut reference.session, 9600));
        let before = session.cursor;
        let accepted = session
            .apply_mix(&hash, 0, 1, vec![adjustment("mix-dry", -6.0, false)])
            .unwrap();
        assert_eq!(accepted["applicationFrame"], before);
        assert_eq!(accepted["processingFrame"], session.processing_cursor);
        assert_eq!(accepted["transitionFrames"], 144);
        assert_eq!(
            session.apply_mix(&hash, 0, 1, vec![]).unwrap_err().code,
            "STALE_MIX"
        );
    }
}
