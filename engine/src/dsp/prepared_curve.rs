//! Immutable decoding of ordinary project-time curves. The existing per-JSON
//! value configuration reservation (256 bytes/value) covers the header and two
//! f64 values per point; clones share this table. No checkpoint state is added.
use crate::ir::types::ControlIr;
use crate::value::unit_or_number;
use serde_json::Value;

pub(super) struct Curve {
    points: Vec<(f64, f64)>,
    mode: &'static str,
    rate: Option<f64>,
}

impl Curve {
    pub(super) fn prepare(control: &ControlIr) -> Option<Self> {
        if control.kind != "curve"
            || control.scope != "project"
            || control.musical_curve.is_some()
            || !control.inputs.is_empty()
        {
            return None;
        }
        let parameters = &control.parameters;
        let mode = match parameters
            .get("interpolation")
            .and_then(Value::as_str)
            .unwrap_or("linear")
        {
            "linear" => "linear",
            "step" => "step",
            "exponential" => "exponential",
            _ => return None,
        };
        let authored = parameters.get("points")?.as_array()?;
        if authored.is_empty() {
            return None;
        }
        let points = authored
            .iter()
            .map(|point| {
                let at = point.get("at")?.get("value")?.as_f64()?;
                let value = unit_or_number(point.get("value")?)?;
                (at.is_finite() && value.is_finite()).then_some((at, value))
            })
            .collect::<Option<Vec<_>>>()?;
        if points.windows(2).any(|pair| pair[0].0 > pair[1].0) {
            return None;
        }
        let rate = parameters.get("rateHz").and_then(Value::as_f64);
        if rate.is_some_and(|rate| !rate.is_finite() || rate <= 0.0) {
            return None;
        }
        Some(Self { points, mode, rate })
    }

    pub(super) fn at(&self, sample_rate: u32, frame: u64) -> f64 {
        // Keep the original operation order, including sampled-control time.
        let time_ms = if let Some(rate) = self.rate {
            (frame as f64 * rate / f64::from(sample_rate)).floor() / rate * 1000.0
        } else {
            (frame as f64 / f64::from(sample_rate)) * 1000.0
        };
        let index = 1 + self.points[1..].partition_point(|&(at, _)| {
            if self.mode == "step" {
                at <= time_ms
            } else {
                at < time_ms
            }
        });
        let (start, a) = self.points[index - 1];
        let Some(&(end, b)) = self.points.get(index) else {
            return a;
        };
        if self.mode == "step" {
            return a;
        }
        let fraction = if end == start {
            1.0
        } else {
            ((time_ms - start) / (end - start)).clamp(0.0, 1.0)
        };
        super::super::control::interpolation(a, b, fraction, self.mode)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn prepared_curves_preserve_boundaries_quantization_and_scalar_bits() {
        for mode in ["linear", "step", "exponential"] {
            for quantization in [None, Some(137.0)] {
                for values in [[0.1, 0.9, 0.7, 0.25], [-2.0, 0.0, 3.0, -1.0]] {
                    let mut parameters = json!({"interpolation":mode,"points": [
                        {"at":{"unit":"ms","value":0.0},"value":{"unit":"norm","value":values[0]}},
                        {"at":{"unit":"ms","value":13.5},"value":{"unit":"norm","value":values[1]}},
                        {"at":{"unit":"ms","value":13.5},"value":{"unit":"norm","value":values[2]}},
                        {"at":{"unit":"ms","value":127.0},"value":{"unit":"norm","value":values[3]}}
                    ]});
                    if let Some(rate) = quantization {
                        parameters["rateHz"] = json!(rate);
                    }
                    let control = ControlIr {
                        kind: "curve".into(),
                        unit: "norm".into(),
                        scope: "project".into(),
                        parameters,
                        inputs: vec![],
                        structural_hash: String::new(),
                        clock: None,
                        musical_curve: None,
                    };
                    let curve = Curve::prepare(&control).unwrap();
                    assert!(
                        std::mem::size_of::<Curve>() + curve.points.capacity() * 16
                            <= crate::render::preparation::value_bytes(&control.parameters)
                                .unwrap()
                    );
                    let prepared = super::super::PreparedControl::new(control.clone());
                    for rate in [44_100, 48_000, 96_000] {
                        for frame in (0..rate / 5).chain([rate, rate * 300]) {
                            let reference =
                                crate::dsp::control::evaluate(&control, rate, frame as u64, None)
                                    .unwrap();
                            assert_eq!(
                                prepared.at(rate, frame as usize).unwrap().to_bits(),
                                reference.to_bits()
                            );
                        }
                    }
                }
            }
        }
    }
}
