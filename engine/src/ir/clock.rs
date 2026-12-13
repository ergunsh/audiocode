//! Native admission of authored musical clocks. Scheduling, ranges and control
//! consumers share these parsers; the SDK is never a validation boundary.
use super::canonical::canonical_json;
use super::types::ProjectIr;
use crate::error::{EngineError, Result};
use crate::scheduler::{
    BeatTime, MeterMap, MeterPoint, ScheduleError, Tempo, TempoMap, TempoPoint,
};
use serde_json::{Map, Value};

const MAX_CLOCK_POINTS: usize = 4096;
fn schedule(error: ScheduleError) -> EngineError {
    EngineError::new(error.code, error.message)
}
fn object<'a>(
    value: &'a Value,
    keys: &[&str],
    code: &'static str,
) -> Result<&'a Map<String, Value>> {
    value
        .as_object()
        .filter(|object| {
            object.len() == keys.len() && keys.iter().all(|key| object.contains_key(*key))
        })
        .ok_or_else(|| EngineError::new(code, "clock record has missing or unknown fields"))
}
fn points<'a>(value: &'a Value, code: &'static str) -> Result<&'a [Value]> {
    let record = object(value, &["points"], code)?;
    let points = record["points"]
        .as_array()
        .filter(|points| !points.is_empty())
        .ok_or_else(|| EngineError::new(code, "clock points must be a nonempty array"))?;
    if points.len() > MAX_CLOCK_POINTS {
        return Err(EngineError::new(
            "RESOURCE_LIMIT",
            "musical clocks support at most 4096 points",
        ));
    }
    Ok(points)
}
fn decimal(value: &Value, code: &'static str) -> Result<(u64, u64)> {
    if !value.is_number() {
        return Err(EngineError::new(code, "clock coordinate must be numeric"));
    }
    let text = canonical_json(value)?;
    if text.starts_with('-') {
        return Err(EngineError::new(
            code,
            "clock coordinate must be nonnegative",
        ));
    }
    let (mantissa, exponent) = match text.split_once('e') {
        Some((mantissa, exponent)) => (
            mantissa,
            exponent
                .parse::<i32>()
                .map_err(|_| EngineError::new(code, "clock exponent is malformed"))?,
        ),
        None => (text.as_str(), 0),
    };
    let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let mut numerator = format!("{whole}{fraction}").parse::<u128>().map_err(|_| {
        EngineError::new(
            "PATTERN_RESOURCE_LIMIT",
            "clock decimal numerator exceeds the rational range",
        )
    })?;
    let scale = fraction.len() as i32 - exponent;
    let power = 10_u128.checked_pow(scale.unsigned_abs()).ok_or_else(|| {
        EngineError::new(
            "PATTERN_RESOURCE_LIMIT",
            "clock decimal scale exceeds the rational range",
        )
    })?;
    let denominator = if scale >= 0 {
        power
    } else {
        numerator = numerator.checked_mul(power).ok_or_else(|| {
            EngineError::new(
                "PATTERN_RESOURCE_LIMIT",
                "clock decimal numerator exceeds the rational range",
            )
        })?;
        1
    };
    let (mut a, mut b) = (numerator, denominator);
    while b != 0 {
        (a, b) = (b, a % b);
    }
    let divisor = a.max(1);
    Ok((
        u64::try_from(numerator / divisor).map_err(|_| {
            EngineError::new("PATTERN_RESOURCE_LIMIT", "clock numerator exceeds u64")
        })?,
        u64::try_from(denominator / divisor).map_err(|_| {
            EngineError::new("PATTERN_RESOURCE_LIMIT", "clock denominator exceeds u64")
        })?,
    ))
}
pub(crate) fn beat(value: &Value, code: &'static str) -> Result<BeatTime> {
    let (n, d) = decimal(value, code)?;
    BeatTime::new(
        i64::try_from(n)
            .map_err(|_| EngineError::new("PATTERN_RESOURCE_LIMIT", "clock beat exceeds i64"))?,
        d,
    )
    .map_err(schedule)
}
pub(crate) fn compile_tempo_map(project: &ProjectIr) -> Result<TempoMap> {
    tempo_from_value(&project._tempo_map)
}
fn tempo_from_value(value: &Value) -> Result<TempoMap> {
    let mut compiled = Vec::new();
    for point in points(value, "INVALID_TEMPO_MAP")? {
        let point = object(point, &["atBeats", "bpm", "curve"], "INVALID_TEMPO_MAP")?;
        if point["curve"].as_str() != Some("step") {
            return Err(EngineError::new(
                "INVALID_TEMPO_MAP",
                "only step tempo is supported",
            ));
        }
        let bpm = object(&point["bpm"], &["unit", "value"], "INVALID_TEMPO")?;
        if bpm["unit"].as_str() != Some("bpm") {
            return Err(EngineError::new("INVALID_TEMPO", "tempo requires Bpm"));
        }
        let (n, d) = decimal(&bpm["value"], "INVALID_TEMPO")?;
        compiled.push(TempoPoint {
            at: beat(&point["atBeats"], "INVALID_TEMPO_MAP")?,
            tempo: Tempo::new(n, d).map_err(schedule)?,
        });
    }
    TempoMap::new(compiled).map_err(schedule)
}
pub(crate) fn compile_meter_map(project: &ProjectIr) -> Result<MeterMap> {
    meter_from_value(&project._meter_map)
}
fn meter_from_value(value: &Value) -> Result<MeterMap> {
    let mut compiled = Vec::new();
    for point in points(value, "INVALID_METER_MAP")? {
        let point = object(
            point,
            &["atBeats", "numerator", "denominator"],
            "INVALID_METER_MAP",
        )?;
        let numerator = point["numerator"]
            .as_u64()
            .and_then(|value| u32::try_from(value).ok())
            .ok_or_else(|| {
                EngineError::new(
                    "INVALID_METER_MAP",
                    "meter numerator must be a positive u32 integer",
                )
            })?;
        let denominator = point["denominator"]
            .as_u64()
            .and_then(|value| u8::try_from(value).ok())
            .ok_or_else(|| {
                EngineError::new(
                    "INVALID_METER_MAP",
                    "meter denominator must be 2, 4, 8 or 16",
                )
            })?;
        compiled.push(MeterPoint {
            at: beat(&point["atBeats"], "INVALID_METER_MAP")?,
            numerator,
            denominator,
        });
    }
    MeterMap::new(compiled).map_err(schedule)
}

/// Immutable continuous clock for control sampling. Segment boundaries come
/// from the same exact scheduler; evaluation allocates nothing and never
/// accumulates phase from the previous block or seek.
#[derive(Debug, Clone)]
pub(crate) struct MusicalClock {
    exact_tempo: TempoMap,
    tempo: Vec<(f64, f64, f64)>,
    meter: Vec<(f64, f64, f64)>,
}
impl MusicalClock {
    pub(crate) fn from_value(value: &Value) -> Result<Self> {
        let value = object(value, &["tempoMap", "meterMap"], "INVALID_CONTROL")?;
        let exact_tempo = tempo_from_value(&value["tempoMap"])?;
        Ok(Self {
            tempo: exact_tempo.continuous_segments().map_err(schedule)?,
            meter: meter_from_value(&value["meterMap"])?.continuous_segments(),
            exact_tempo,
        })
    }
    pub(crate) fn beat_at_seconds(&self, seconds: f64) -> f64 {
        let index = self
            .tempo
            .partition_point(|s| s.0 <= seconds)
            .saturating_sub(1);
        let (at, beat, slope) = self.tempo[index];
        beat + (seconds - at) * slope
    }
    pub(crate) fn seconds_at_beat(&self, beat: f64) -> f64 {
        let index = self
            .tempo
            .partition_point(|s| s.1 <= beat)
            .saturating_sub(1);
        let (seconds, at, slope) = self.tempo[index];
        seconds + (beat - at) / slope
    }
    pub(crate) fn maximum_beat_seconds(&self) -> f64 {
        self.tempo.iter().map(|s| 1.0 / s.2).fold(0.0, f64::max)
    }
    pub(crate) fn delayed_frames(&self, frame: usize, sample_rate: u32, beats: f64) -> f64 {
        let seconds = frame as f64 / f64::from(sample_rate);
        (seconds - self.seconds_at_beat(self.beat_at_seconds(seconds) - beats))
            * f64::from(sample_rate)
    }
    pub(crate) fn bar_at_beat(&self, beat: f64) -> f64 {
        let index = self
            .meter
            .partition_point(|s| s.0 <= beat)
            .saturating_sub(1);
        let (at, bar, slope) = self.meter[index];
        bar + (beat - at) * slope
    }
    pub(crate) fn coordinate(&self, frame: u64, sample_rate: u32, bars: bool) -> f64 {
        let beat = self.beat_at_seconds(frame as f64 / f64::from(sample_rate));
        if bars { self.bar_at_beat(beat) } else { beat }
    }
}

pub(crate) fn musical_point(value: &Value) -> Result<BeatTime> {
    let value = object(
        value,
        &["unit", "numerator", "denominator"],
        "INVALID_CONTROL",
    )?;
    if value["unit"] != "beats" {
        return Err(EngineError::new(
            "INVALID_CONTROL",
            "musical point requires beats",
        ));
    }
    let n = value["numerator"]
        .as_str()
        .ok_or_else(|| EngineError::new("INVALID_CONTROL", "musical numerator must be a string"))?;
    let d = value["denominator"].as_str().ok_or_else(|| {
        EngineError::new("INVALID_CONTROL", "musical denominator must be a string")
    })?;
    let beat = BeatTime::from_decimal_strings(n, d).map_err(schedule)?;
    if beat.is_negative()
        || beat.numerator().to_string() != n
        || beat.denominator().to_string() != d
    {
        return Err(EngineError::new(
            "INVALID_CONTROL",
            "musical point must be a canonical nonnegative rational",
        ));
    }
    Ok(beat)
}

#[derive(Debug, Clone)]
pub(crate) struct MusicalCurve {
    frames: [Vec<u64>; 3],
    values: Vec<f64>,
}
impl MusicalCurve {
    pub(crate) fn new(clock: &MusicalClock, parameters: &Value) -> Result<Self> {
        let points = parameters
            .get("points")
            .and_then(Value::as_array)
            .filter(|p| !p.is_empty() && p.len() <= 100_000)
            .ok_or_else(|| {
                EngineError::new(
                    "INVALID_CONTROL",
                    "musical curve requires 1 to 100000 points",
                )
            })?;
        let mut frames: [Vec<u64>; 3] = std::array::from_fn(|_| Vec::with_capacity(points.len()));
        let mut values = Vec::with_capacity(points.len());
        for point in points {
            let at = musical_point(&point["at"])?;
            values.push(
                crate::value::unit_or_number(&point["value"])
                    .filter(|value| value.is_finite())
                    .ok_or_else(|| {
                        EngineError::new("INVALID_CONTROL", "pattern value must be finite")
                    })?,
            );
            for (index, rate) in [44_100, 48_000, 96_000].iter().enumerate() {
                let frame = u64::try_from(clock.exact_tempo.frame_at(at, *rate).map_err(schedule)?)
                    .map_err(|_| {
                        EngineError::new(
                            "INVALID_CONTROL",
                            "musical point frame must be nonnegative",
                        )
                    })?;
                if frames[index]
                    .last()
                    .is_some_and(|previous| frame < *previous)
                {
                    return Err(EngineError::new(
                        "INVALID_CONTROL",
                        "musical point frames must be nondecreasing",
                    ));
                }
                frames[index].push(frame);
            }
        }
        Ok(Self { frames, values })
    }
    pub(crate) fn at(&self, frame: f64, sample_rate: u32, linear: bool) -> Result<f64> {
        let index = match sample_rate {
            44_100 => 0,
            48_000 => 1,
            96_000 => 2,
            _ => {
                return Err(EngineError::new(
                    "INVALID_SAMPLE_RATE",
                    "musical controls require a supported output rate",
                ));
            }
        };
        let points = &self.frames[index];
        let right = points.partition_point(|point| *point as f64 <= frame);
        if right == 0 {
            return Ok(self.values[0]);
        }
        let left = right - 1;
        if right == points.len() || !linear {
            return Ok(self.values[left]);
        }
        let fraction = (frame - points[left] as f64) / (points[right] - points[left]) as f64;
        Ok(self.values[left] + (self.values[right] - self.values[left]) * fraction)
    }
}

/// A synchronized control includes its clock dependency in its structural
/// hash. Rust also verifies that dependency is the enclosing project's clock.
pub(crate) fn validate_control_clocks(project: &ProjectIr) -> Result<()> {
    fn inspect(project: &ProjectIr, root: &Value) -> Result<()> {
        let mut pending = vec![root];
        while let Some(value) = pending.pop() {
            match value {
                Value::Object(object) => {
                    if matches!(
                        object.get("type").and_then(Value::as_str),
                        Some("lfo" | "lfo-rate" | "pattern-curve" | "sample-hold" | "random-walk")
                    ) && let Some(clock) = value.pointer("/parameters/clock")
                        && (clock.get("tempoMap") != Some(&project._tempo_map)
                            || clock.get("meterMap") != Some(&project._meter_map))
                    {
                        return Err(EngineError::new(
                            "INVALID_CONTROL",
                            "synchronized control clock differs from its project",
                        ));
                    }
                    pending.extend(object.values());
                }
                Value::Array(array) => pending.extend(array),
                _ => {}
            }
        }
        Ok(())
    }
    let route = |value: &super::route_control::RouteValue| -> Result<()> {
        if let super::route_control::RouteValue::Dynamic(value) = value {
            inspect(project, value)?;
        }
        Ok(())
    };
    for graph in project.dsp_graphs.values() {
        for node in graph.nodes.values() {
            inspect(project, &node.parameters)?;
        }
    }
    for effect in project.effects.values() {
        inspect(project, &serde_json::to_value(effect)?)?;
    }
    for bus in project.buses.values() {
        route(&bus.gain_db)?;
        route(&bus.pan)?;
        if let Some(width) = bus.width.as_ref() {
            route(&width.amount)?;
        }
        for input in &bus.inputs {
            if let super::types::BusInputIr::Send { level_db, .. } = input {
                route(level_db)?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn project() -> ProjectIr {
        serde_json::from_str(include_str!("../../tests/fixtures/playable-chord.ir.json")).unwrap()
    }
    #[test]
    fn native_clocks_reject_hidden_fields_and_non_boundary_meter_changes() {
        let mut p = project();
        p._tempo_map["hidden"] = json!(true);
        assert_eq!(compile_tempo_map(&p).unwrap_err().code, "INVALID_TEMPO_MAP");
        let mut p = project();
        p._meter_map["points"]
            .as_array_mut()
            .unwrap()
            .push(json!({"atBeats":7,"numerator":3,"denominator":4}));
        assert_eq!(compile_meter_map(&p).unwrap_err().code, "INVALID_METER_MAP");
        p._meter_map["points"][1]["atBeats"] = json!(8);
        let meter = compile_meter_map(&p).unwrap();
        assert_eq!(
            meter.beat_at_bar(BeatTime::new(3, 1).unwrap()).unwrap(),
            BeatTime::new(11, 1).unwrap()
        );
    }
    #[test]
    fn clock_decimal_coordinates_keep_canonical_integer_precision() {
        assert_eq!(
            decimal(&json!(9007199254740993_u64), "INVALID_TEMPO").unwrap(),
            (9007199254740993, 1)
        );
        assert_eq!(decimal(&json!(127.5), "INVALID_TEMPO").unwrap(), (255, 2));
        assert_eq!(
            decimal(&json!(0.000001), "INVALID_TEMPO").unwrap(),
            (1, 1000000)
        );
    }

    #[test]
    fn musical_curves_take_the_last_point_at_a_shared_rounded_frame() {
        let p = project();
        let clock =
            MusicalClock::from_value(&json!({"tempoMap":p._tempo_map,"meterMap":p._meter_map}))
                .unwrap();
        let point = |n: &str, d: &str, value: f64| {
            json!({
                "at":{"unit":"beats","numerator":n,"denominator":d},
                "value":{"unit":"norm","value":value}
            })
        };
        let curve = MusicalCurve::new(
            &clock,
            &json!({"points":[
                point("0","1",0.0),point("1","1000000",0.5),point("1","1",1.0)
            ]}),
        )
        .unwrap();
        for rate in [44100, 48000, 96000] {
            assert_eq!(curve.at(0.0, rate, false).unwrap(), 0.5);
            assert_eq!(curve.at(0.0, rate, true).unwrap(), 0.5);
            assert!(curve.at(1.0, rate, true).unwrap() > 0.5);
        }
    }

    #[test]
    fn native_clock_admission_covers_order_domains_and_resource_bounds() {
        let p = project();
        let tempo = p._tempo_map.clone();
        let meter = p._meter_map.clone();
        let mut failures = Vec::new();
        for bad in [
            json!([]),
            json!([tempo["points"][0].clone(), tempo["points"][0].clone()]),
        ] {
            failures.push(json!({"points":bad}));
        }
        for (field, bad) in [
            ("atBeats", json!(1)),
            ("atBeats", json!(-1)),
            ("curve", json!("linear")),
            ("bpm", json!({"unit":"hz","value":120})),
            ("bpm", json!({"unit":"bpm","value":0})),
        ] {
            let mut value = tempo.clone();
            value["points"][0][field] = bad;
            failures.push(value);
        }
        for bad in failures {
            assert!(tempo_from_value(&bad).is_err(), "{bad}");
        }
        let mut oversized = tempo.clone();
        oversized["points"] = json!(vec![tempo["points"][0].clone(); 4097]);
        assert_eq!(
            tempo_from_value(&oversized).unwrap_err().code,
            "RESOURCE_LIMIT"
        );
        for (field, bad) in [
            ("atBeats", json!(1)),
            ("numerator", json!(0)),
            ("numerator", json!(1.5)),
            ("denominator", json!(3)),
            ("denominator", json!(32)),
            ("hidden", json!(true)),
        ] {
            let mut value = meter.clone();
            value["points"][0][field] = bad;
            assert!(meter_from_value(&value).is_err(), "{value}");
        }
    }

    #[test]
    fn bound_clocks_are_admitted_and_independently_checked_in_every_owner() {
        let original: Value = serde_json::from_str(include_str!(
            "../../tests/fixtures/musical-clock-project.ir.json"
        ))
        .unwrap();
        let parsed: ProjectIr = serde_json::from_value(original.clone()).unwrap();
        crate::ir::validate::validate_project(&parsed).unwrap();
        fn paths(value: &Value, path: &str, output: &mut Vec<String>) {
            match value {
                Value::Object(object) => {
                    for (key, value) in object {
                        let next = format!("{path}/{}", key.replace('~', "~0").replace('/', "~1"));
                        if key == "clock" {
                            output.push(next);
                        } else {
                            paths(value, &next, output);
                        }
                    }
                }
                Value::Array(values) => {
                    for (index, value) in values.iter().enumerate() {
                        paths(value, &format!("{path}/{index}"), output);
                    }
                }
                _ => {}
            }
        }
        let mut bindings = Vec::new();
        paths(&original, "", &mut bindings);
        assert_eq!(
            bindings.len(),
            4,
            "voice, route pattern, effect mix and delay time clocks"
        );
        for path in bindings {
            let mut forged = original.clone();
            forged
                .pointer_mut(&format!("{path}/tempoMap/points/0/bpm/value"))
                .unwrap()
                .clone_from(&json!(130));
            let admission = serde_json::from_value::<ProjectIr>(forged);
            // Prepared controls can also refuse during deserialization.
            if let Ok(project) = admission {
                assert!(
                    crate::ir::validate::validate_project(&project).is_err(),
                    "{path}"
                );
            }
        }
        let mut missing = original;
        missing["effects"]["clock-delay"]
            .as_object_mut()
            .unwrap()
            .remove("clock");
        let project: ProjectIr = serde_json::from_value(missing).unwrap();
        assert!(
            crate::ir::validate::validate_project(&project).is_err(),
            "mapped beat delay requires its bound clock"
        );
    }
}
