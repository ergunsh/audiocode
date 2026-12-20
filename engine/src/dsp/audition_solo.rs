//! Audible edge selection. Detector dependencies retain processing without
//! selecting their separate audible outputs.
use std::collections::BTreeSet;

pub(crate) fn select_edges(
    inputs: &[Vec<Option<usize>>],
    detectors: &[Vec<usize>],
    solos: &BTreeSet<usize>,
) -> (Vec<Vec<bool>>, Vec<bool>) {
    if solos.is_empty() {
        return (
            inputs.iter().map(|row| vec![true; row.len()]).collect(),
            vec![true; inputs.len()],
        );
    }
    // Complete ancestors of a selected return/parent are part of that solo.
    let mut full = vec![false; inputs.len()];
    for &solo in solos {
        full[solo] = true;
    }
    for index in (0..inputs.len()).rev() {
        if full[index] {
            for source in inputs[index].iter().flatten() {
                full[*source] = true;
            }
        }
    }
    let mut downstream = vec![false; inputs.len()];
    let mut selected = Vec::with_capacity(inputs.len());
    for (index, row) in inputs.iter().enumerate() {
        let edges: Vec<bool> = row
            .iter()
            .map(|source| full[index] || source.is_some_and(|id| downstream[id]))
            .collect();
        downstream[index] = solos.contains(&index)
            || row
                .iter()
                .any(|source| source.is_some_and(|id| downstream[id]));
        selected.push(edges);
    }
    let audible: Vec<bool> = (0..inputs.len())
        .map(|id| full[id] || downstream[id])
        .collect();
    let mut needed = audible.clone();
    // Dependency order includes detectors. Never replace the already selected
    // processing of an audible bus with a hidden full-mix detector variant.
    for index in (0..inputs.len()).rev() {
        if !needed[index] {
            continue;
        }
        if !audible[index] {
            selected[index].fill(true);
        }
        for (edge, source) in selected[index].iter().zip(&inputs[index]) {
            if *edge && let Some(source) = source {
                needed[*source] = true;
            }
        }
        for &detector in &detectors[index] {
            needed[detector] = true;
        }
    }
    (selected, audible)
}

#[derive(Clone)]
pub(crate) struct SourceContribution {
    pub(crate) target: super::audition_source::MixTarget,
    pub(crate) gain: super::audition_gain::AuditionGain,
}

impl SourceContribution {
    pub(crate) fn tap<'a>(
        &self,
        source: &'a super::audition_route::RouteSourceBlock,
    ) -> Option<&'a crate::audio::buffer::DecodedAudio> {
        use super::audition_source::MixKind;
        match self.target.kind {
            MixKind::Pattern => source.playable_taps.get(&self.target.id),
            MixKind::Clip => source.clip_taps.get(&self.target.id),
            MixKind::Graph => Some(&source.sum),
            MixKind::Bus => None,
        }
    }
}

pub(crate) fn has_selection(sources: &[SourceContribution], frame: usize) -> bool {
    sources.iter().any(|source| !source.gain.is_neutral(frame))
}

/// Rebuild a selected input from actual native taps. Never subtract large
/// excluded signals from a rounded master sum. Neutral uses the original path.
pub(crate) fn mix_sources(
    output: &mut crate::audio::buffer::DecodedAudio,
    source: &super::audition_route::RouteSourceBlock,
    contributions: &[SourceContribution],
    frame: usize,
) -> crate::error::Result<()> {
    for channel in &mut output.data {
        channel.fill(0.0);
    }
    for contribution in contributions {
        let Some(tap) = contribution.tap(source) else {
            if source.sum.frames() > 0
                && !(source.sparse_patterns
                    && matches!(
                        contribution.target.kind,
                        super::audition_source::MixKind::Pattern
                    ))
            {
                return Err(crate::error::EngineError::new(
                    "SESSION_DISCONTINUITY",
                    "selected source tap is missing",
                ));
            }
            continue;
        };
        for offset in 0..output.frames().min(tap.frames()) {
            let gain = contribution.gain.at(frame + offset);
            for channel in 0..2 {
                output.data[channel][offset] += tap.data[channel][offset] * gain;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn companion_bus_solo_selects_source_return_union_and_detector_dependencies() {
        // A, B (ducked from A), shared R, parent P, main. P mixes A/B;
        // R mixes A/B independently and is also heard directly at main.
        let inputs = vec![
            vec![None],
            vec![None],
            vec![Some(0), Some(1)],
            vec![Some(0), Some(1)],
            vec![Some(3), Some(2)],
        ];
        let detectors = vec![vec![], vec![0], vec![], vec![], vec![]];
        let plan =
            |ids: &[usize]| select_edges(&inputs, &detectors, &ids.iter().copied().collect()).0;
        assert_eq!(
            plan(&[0]),
            vec![
                vec![true],
                vec![false],
                vec![true, false],
                vec![true, false],
                vec![true, true]
            ]
        );
        assert_eq!(
            plan(&[2]),
            vec![
                vec![true],
                vec![true],
                vec![true, true],
                vec![false, false],
                vec![false, true]
            ]
        );
        assert_eq!(
            plan(&[0, 2]),
            vec![
                vec![true],
                vec![true],
                vec![true, true],
                vec![true, false],
                vec![true, true]
            ]
        );
        assert_eq!(
            plan(&[3, 0]),
            vec![
                vec![true],
                vec![true],
                vec![true, false],
                vec![true, true],
                vec![true, true]
            ]
        );
        // Solo B preserves A only as detector processing, not its audible edges.
        assert_eq!(
            plan(&[1]),
            vec![
                vec![true],
                vec![true],
                vec![false, true],
                vec![false, true],
                vec![true, true]
            ]
        );
        assert_eq!(plan(&[4]), plan(&[]));
    }
}
