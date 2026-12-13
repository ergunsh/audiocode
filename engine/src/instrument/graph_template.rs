//! Compile supported signal DAGs once, preserving shared nodes and ordering.
use super::super::voice::graph::{Op, Plan};
use super::*;
use crate::dsp::filter::Mode;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::OnceLock;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Capability {
    min_inputs: usize,
    max_inputs: Option<usize>,
    parameters: Vec<String>,
}
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Capabilities {
    max_graph_depth: usize,
    nodes: BTreeMap<String, Capability>,
}
fn capabilities() -> &'static Capabilities {
    static MANIFEST: OnceLock<Capabilities> = OnceLock::new();
    MANIFEST.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../../packages/sdk/src/voice-capabilities.json"
        ))
        .expect("bundled voice capability manifest")
    })
}

fn parameter(node: &NodeIr, key: &str, unit: &str) -> Result<VoiceConstant> {
    let raw = node
        .parameters
        .get(key)
        .ok_or_else(|| EngineError::new("INVALID_VOICE_TEMPLATE", format!("missing {key}")))?;
    if is_modulated(raw) {
        Ok(VoiceConstant::Control(parse_modulated(raw, unit, true)?))
    } else {
        let value = unit_value(&node.parameters, key, unit)?;
        if (matches!(unit, "hz" | "q") && value <= 0.0)
            || (unit == "bipolar" && !(-1.0..=1.0).contains(&value))
        {
            return Err(EngineError::new(
                "INVALID_UNIT_VALUE",
                format!("invalid voice graph {key}"),
            ));
        }
        Ok(VoiceConstant::Static(value))
    }
}

pub(super) fn compile(graph: &GraphIr, root: &str) -> Result<SubtractiveSpec> {
    struct Compiler<'a> {
        graph: &'a GraphIr,
        indices: BTreeMap<String, usize>,
        visiting: BTreeSet<String>,
        plan: Plan,
        spec: SubtractiveSpec,
    }
    impl Compiler<'_> {
        fn visit(&mut self, id: &str) -> Result<usize> {
            if let Some(index) = self.indices.get(id) {
                return Ok(*index);
            }
            if self.visiting.len() >= capabilities().max_graph_depth
                || !self.visiting.insert(id.to_owned())
            {
                return Err(EngineError::new(
                    "RESOURCE_LIMIT",
                    "voice graph cycle or depth exceeds 256",
                ));
            }
            let node = self
                .graph
                .nodes
                .get(id)
                .ok_or_else(|| EngineError::new("INVALID_IR", "voice graph input missing"))?;
            let capability = capabilities().nodes.get(&node.kind).ok_or_else(|| {
                EngineError::new(
                    "UNSUPPORTED_NODE",
                    format!("unsupported voice graph node: {}", node.kind),
                )
            })?;
            if node.inputs.len() < capability.min_inputs
                || capability
                    .max_inputs
                    .is_some_and(|max| node.inputs.len() > max)
            {
                return Err(EngineError::new(
                    "INVALID_VOICE_TEMPLATE",
                    "voice graph input count differs from capability",
                ));
            }
            if node.parameters.as_object().is_none_or(|params| {
                params
                    .keys()
                    .any(|key| !capability.parameters.contains(key))
            }) {
                return Err(EngineError::new(
                    "UNKNOWN_PARAM",
                    "unknown voice graph parameter",
                ));
            }
            let inputs = node
                .inputs
                .iter()
                .map(|input| self.visit(input))
                .collect::<Result<Vec<_>>>()?;
            let arity = |count: usize| -> Result<()> {
                if inputs.len() == count {
                    Ok(())
                } else {
                    Err(EngineError::new(
                        "INVALID_VOICE_TEMPLATE",
                        format!("{} requires {count} inputs", node.kind),
                    ))
                }
            };
            let op = match node.kind.as_str() {
                "oscillator" | "noise" | "impulse" => {
                    arity(0)?;
                    let mut leaf = match node.kind.as_str() {
                        "oscillator" => compile_oscillator(node)?,
                        "noise" => compile_noise(node)?,
                        _ => compile_impulse(node)?,
                    };
                    let index = self.spec.oscillators.len();
                    self.spec.oscillators.append(&mut leaf.oscillators);
                    let stream = node
                        .random_stream_id
                        .as_deref()
                        .unwrap_or(&node.structural_hash);
                    self.plan.seeds.push(super::super::voice::stable_voice_seed(
                        "voice-graph-source-v1",
                        stream,
                    ));
                    Op::Source(
                        index,
                        if node.kind == "oscillator" {
                            Some(parameter(node, "frequency", "hz")?)
                        } else {
                            None
                        },
                    )
                }
                "mix" => {
                    expect_exact_keys(&node.parameters, &[])?;
                    if inputs.is_empty() {
                        return Err(EngineError::new(
                            "INVALID_VOICE_TEMPLATE",
                            "mix needs an input",
                        ));
                    }
                    Op::Mix(inputs)
                }
                "multiply" => {
                    arity(2)?;
                    expect_exact_keys(&node.parameters, &[])?;
                    Op::Multiply(inputs[0], inputs[1])
                }
                "multiply-scalar" => {
                    arity(1)?;
                    expect_exact_keys(&node.parameters, &["value"])?;
                    let value = node
                        .parameters
                        .get("value")
                        .and_then(Value::as_f64)
                        .filter(|v| v.is_finite())
                        .ok_or_else(|| {
                            EngineError::new("INVALID_VOICE_TEMPLATE", "scalar must be finite")
                        })?;
                    Op::Scale(inputs[0], VoiceConstant::Static(value), false)
                }
                "gain" => {
                    arity(1)?;
                    expect_exact_keys(&node.parameters, &["amount"])?;
                    Op::Scale(inputs[0], parameter(node, "amount", "db-gain")?, true)
                }
                "multiply-control" => {
                    arity(1)?;
                    expect_exact_keys(&node.parameters, &["control"])?;
                    Op::Scale(inputs[0], parameter(node, "control", "norm")?, false)
                }
                "pan" => {
                    arity(1)?;
                    expect_exact_keys(&node.parameters, &["position", "law"])?;
                    let linear = match string_param(&node.parameters, "law")? {
                        "linear" => true,
                        "equal-power" => false,
                        _ => {
                            return Err(EngineError::new(
                                "INVALID_VOICE_TEMPLATE",
                                "unknown pan law",
                            ));
                        }
                    };
                    Op::Pan(inputs[0], parameter(node, "position", "bipolar")?, linear)
                }
                "svf12" => {
                    arity(1)?;
                    expect_exact_keys(&node.parameters, &["cutoff", "q", "mode"])?;
                    let mode = match string_param(&node.parameters, "mode")? {
                        "lowpass" => Mode::Lowpass,
                        "highpass" => Mode::Highpass,
                        "bandpass" => Mode::Bandpass,
                        "notch" => Mode::Notch,
                        _ => {
                            return Err(EngineError::new(
                                "INVALID_VOICE_TEMPLATE",
                                "unknown SVF mode",
                            ));
                        }
                    };
                    Op::Filter(
                        inputs[0],
                        mode,
                        parameter(node, "cutoff", "hz")?,
                        parameter(node, "q", "q")?,
                    )
                }
                "voice-envelope" => {
                    arity(1)?;
                    expect_exact_keys(&node.parameters, &["decay"])?;
                    let raw = node.parameters.get("decay").ok_or_else(|| {
                        EngineError::new("INVALID_VOICE_TEMPLATE", "missing decay")
                    })?;
                    let decay = voice_constant(raw, "ms", "voice graph decay")?;
                    if matches!(decay, VoiceConstant::Static(value) if value <= 0.0) {
                        return Err(EngineError::new(
                            "INVALID_VOICE_TEMPLATE",
                            "decay must be positive",
                        ));
                    }
                    Op::Decay(inputs[0], decay)
                }
                other => {
                    return Err(EngineError::new(
                        "UNSUPPORTED_NODE",
                        format!("unsupported voice graph node: {other}"),
                    ));
                }
            };
            let index = self.plan.ops.len();
            self.plan.ops.push(op);
            self.indices.insert(id.to_owned(), index);
            self.visiting.remove(id);
            Ok(index)
        }
    }
    let mut compiler = Compiler {
        graph,
        indices: BTreeMap::new(),
        visiting: BTreeSet::new(),
        plan: Plan {
            ops: Vec::new(),
            seeds: Vec::new(),
        },
        spec: empty_spec(),
    };
    compiler.visit(root)?;
    compiler.spec.graph = Some(compiler.plan);
    Ok(compiler.spec)
}
