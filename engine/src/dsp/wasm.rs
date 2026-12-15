//! Project DSP v1. Only compiled code is shared. Each occurrence gets its own
//! linear memory, stack pointer, parameter evaluators and instruction budget.
use crate::audio::buffer::DecodedAudio;
use crate::dsp::processor::HistoryStorage;
use crate::error::{EngineError, Result};
use crate::ir::effect_control::{EffectParameter, EffectUnit};
use crate::ir::types::WasmEffectIr;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeSet, VecDeque};
use std::sync::{Arc, Mutex};
use wasmi::{
    Config, EnforcedLimits, Engine, Global, Linker, Memory, Module, Store, TypedFunc, Val,
};
use wasmparser::{DataKind, ExternalKind, Parser, Payload, ValType};

const MAX_MODULE: usize = 64 * 1024;
const MAX_PAGES: u64 = 16;
pub(crate) const WORKSPACE: usize = 4 * 1024 * 1024;
const FUEL: u64 = 4096;
type Arguments = (f32, f32, f32, i64, f32, f32, f32, f32, f32, f32, f32, f32);
type Cache = VecDeque<(String, Arc<Module>)>;
static MODULES: Mutex<Cache> = Mutex::new(VecDeque::new());

fn invalid(reason: impl std::fmt::Display) -> EngineError {
    EngineError::new("INVALID_EFFECT", format!("project DSP: {reason}"))
}

fn decode(s: &str) -> Option<Vec<u8>> {
    if !s.len().is_multiple_of(2)
        || !s
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
    {
        return None;
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).ok())
        .collect()
}

fn encode(bytes: &[u8]) -> String {
    let digits = b"0123456789abcdef";
    let mut s = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        s.push(digits[(byte >> 4) as usize] as char);
        s.push(digits[(byte & 15) as usize] as char);
    }
    s
}

// Full checkpoints require all mutable guest state to be visible. Disallow
// passive segments and tables with mutable contents as well as host imports.
fn check_state(bytes: &[u8]) -> Result<()> {
    let mut stack = None;
    let mut exported = None;
    for section in Parser::new(0).parse_all(bytes) {
        match section.map_err(invalid)? {
            Payload::ImportSection(r) if r.count() != 0 => {
                return Err(invalid("imports are forbidden"));
            }
            Payload::StartSection { .. } => return Err(invalid("start functions are forbidden")),
            Payload::MemorySection(r) => {
                for m in r {
                    let m = m.map_err(invalid)?;
                    if m.initial == 0
                        || m.initial > MAX_PAGES
                        || m.maximum != Some(m.initial)
                        || m.memory64
                        || m.shared
                        || m.page_size_log2.is_some()
                    {
                        return Err(invalid("expected fixed memory of 1–16 pages"));
                    }
                }
            }
            Payload::TableSection(r) => {
                for t in r {
                    let t = t.map_err(invalid)?;
                    if t.ty.initial > 256 || t.ty.maximum != Some(t.ty.initial) {
                        return Err(invalid("expected a small fixed function table"));
                    }
                }
            }
            Payload::ElementSection(r) => {
                for segment in r {
                    if !matches!(
                        segment.map_err(invalid)?.kind,
                        wasmparser::ElementKind::Active { .. }
                    ) {
                        return Err(invalid("passive element segments are unsupported"));
                    }
                }
            }
            Payload::DataSection(r) => {
                for d in r {
                    if matches!(d.map_err(invalid)?.kind, DataKind::Passive) {
                        return Err(invalid("passive data is unsupported"));
                    }
                }
            }
            Payload::CodeSectionEntry(body) => {
                // LLVM may pad call_indirect's table index (reference types).
                // Keep those encodings, but reject all writes to the table.
                use wasmparser::Operator;
                for op in body.get_operators_reader().map_err(invalid)? {
                    if matches!(
                        op.map_err(invalid)?,
                        Operator::TableSet { .. }
                            | Operator::TableFill { .. }
                            | Operator::TableGrow { .. }
                            | Operator::TableCopy { .. }
                            | Operator::TableInit { .. }
                    ) {
                        return Err(invalid("mutable function tables are unsupported"));
                    }
                }
            }
            Payload::GlobalSection(r) => {
                for (i, g) in r.into_iter().enumerate() {
                    let g = g.map_err(invalid)?;
                    if g.ty.mutable
                        && (g.ty.content_type != ValType::I32 || stack.replace(i as u32).is_some())
                    {
                        return Err(invalid("only the exported stack pointer may be mutable"));
                    }
                }
            }
            Payload::ExportSection(r) => {
                for e in r {
                    let e = e.map_err(invalid)?;
                    if e.name == "__stack_pointer" && e.kind == ExternalKind::Global {
                        exported = Some(e.index);
                    }
                }
            }
            _ => {}
        }
    }
    if stack.is_none() || exported != stack {
        return Err(invalid("missing mutable __stack_pointer"));
    }
    Ok(())
}

fn compile(hex: &str) -> Result<Arc<Module>> {
    if hex.len() > MAX_MODULE * 2 {
        return Err(EngineError::new(
            "RESOURCE_LIMIT",
            "DSP module exceeds 64 KiB",
        ));
    }
    let mut cache = MODULES
        .lock()
        .map_err(|_| invalid("module cache unavailable"))?;
    if let Some((_, module)) = cache.iter().find(|(key, _)| key == hex) {
        return Ok(module.clone());
    }
    let bytes = decode(hex).ok_or_else(|| invalid("expected lowercase hexadecimal module"))?;
    check_state(&bytes)?;
    let mut config = Config::default();
    config
        .consume_fuel(true)
        .wasm_multi_memory(false)
        .wasm_memory64(false)
        .enforced_limits(EnforcedLimits::strict());
    let module = Arc::new(Module::new(&Engine::new(&config), &bytes).map_err(invalid)?);
    if cache.len() >= 8 {
        cache.pop_front();
    }
    cache.push_back((hex.into(), module.clone()));
    Ok(module)
}

pub(crate) fn tail_frames(spec: &WasmEffectIr, rate: u32) -> Result<usize> {
    let tail = &spec.max_tail;
    if tail.as_object().map(|m| m.len()) != Some(2) || tail["unit"] != "ms" {
        return Err(invalid("maxTail must be milliseconds"));
    }
    let ms = tail["value"]
        .as_f64()
        .filter(|v| (0.0..=60_000.0).contains(v))
        .ok_or_else(|| invalid("maxTail outside 0–60000 ms"))?;
    Ok(crate::value::round_ties_even(ms * rate as f64 / 1000.0)? as usize)
}

struct Parameter {
    value: EffectParameter,
    min: f64,
    max: f64,
}
struct Guest {
    store: Store<()>,
    memory: Memory,
    stack: Global,
    process: TypedFunc<Arguments, i64>,
}
impl Guest {
    fn new(module: &Module, name: &str) -> Result<Self> {
        let mut store = Store::new(module.engine(), ());
        store.set_fuel(FUEL).map_err(invalid)?;
        let instance = Linker::new(module.engine())
            .instantiate(&mut store, module)
            .map_err(invalid)?
            .ensure_no_start(&mut store)
            .map_err(invalid)?;
        let memory = instance
            .get_memory(&store, "memory")
            .ok_or_else(|| invalid("missing memory"))?;
        let stack = instance
            .get_global(&store, "__stack_pointer")
            .ok_or_else(|| invalid("missing stack pointer"))?;
        let process = instance
            .get_typed_func(&store, name)
            .map_err(|e| invalid(format!("{name}: {e}")))?;
        Ok(Self {
            store,
            memory,
            stack,
            process,
        })
    }
}
pub(crate) struct Processor {
    module: Arc<Module>,
    entry: String,
    identity: String,
    guest: Guest,
    parameters: Vec<Parameter>,
    used: bool,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Snapshot {
    identity: String,
    stack: i32,
    memory: String,
}

impl Processor {
    pub(crate) fn new(spec: &WasmEffectIr) -> Result<Self> {
        tail_frames(spec, 48000)?;
        if !(1..=8).contains(&spec.parameters.len()) {
            return Err(invalid("expected 1–8 parameters"));
        }
        let mut seen = BTreeSet::new();
        let mut parameters = Vec::new();
        let mut entry = String::from("audiocode_v1");
        for p in &spec.parameters {
            if !seen.insert(&p.key)
                || p.key.len() > 20
                || !p.key.starts_with(|c: char| c.is_ascii_alphabetic())
                || !p
                    .key
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'_')
            {
                return Err(invalid("invalid or duplicate parameter key"));
            }
            entry.push_str(&format!("_{}_{}", p.key.len(), p.key));
            let unit = match p.unit.as_str() {
                "norm" => EffectUnit::Normalized,
                "hz" => EffectUnit::Frequency,
                "ms" => EffectUnit::Milliseconds,
                "db-gain" => EffectUnit::Gain,
                _ => return Err(invalid("unsupported parameter unit")),
            };
            let min = p.min.as_f64().ok_or_else(|| invalid("expected minimum"))?;
            let max = p.max.as_f64().ok_or_else(|| invalid("expected maximum"))?;
            if !(-1e6..=1e6).contains(&min) || !(-1e6..=1e6).contains(&max) || min >= max {
                return Err(invalid("invalid parameter bounds"));
            }
            for n in [min, max] {
                EffectParameter::prepare(&json!({"unit":p.unit,"value":n}), unit)?;
            }
            let value = EffectParameter::prepare(&p.value, unit)?;
            if value
                .static_value()
                .is_some_and(|n| !(min..=max).contains(&n))
            {
                return Err(invalid("parameter outside bounds"));
            }
            parameters.push(Parameter { min, max, value });
        }
        let module = compile(&spec.wasm)?;
        let guest = Guest::new(&module, &entry)?;
        Ok(Self {
            module,
            entry,
            guest,
            parameters,
            identity: spec.structural_hash.clone(),
            used: false,
        })
    }

    // The complete project compatibility digest proves that only literals
    // differ. Keep the live memory, active stack and stochastic histories.
    pub(crate) fn adopt_parameters(&mut self, candidate: &mut Self) {
        for (old, new) in self.parameters.iter_mut().zip(&mut candidate.parameters) {
            if old.value.static_value().is_some() {
                std::mem::swap(&mut old.value, &mut new.value);
            }
        }
        std::mem::swap(&mut self.identity, &mut candidate.identity);
    }

    pub(crate) fn bind_seed(&mut self, seed: i64) -> Result<()> {
        for p in &mut self.parameters {
            p.value.bind_seed(seed)?;
        }
        Ok(())
    }
    pub(crate) fn initialize(&mut self) -> Result<()> {
        if self.used {
            self.guest = Guest::new(&self.module, &self.entry)?;
            self.used = false;
        }
        for p in &mut self.parameters {
            p.value.initialize()?;
        }
        Ok(())
    }
    pub(crate) fn state_bytes_bound(&self, storage: HistoryStorage) -> usize {
        // Only checkpoints hex-encode the guest's fixed-size linear memory.
        let bytes = self.guest.memory.data_size(&self.guest.store);
        512 + match storage {
            HistoryStorage::Live => bytes,
            HistoryStorage::Checkpoint => 2 * bytes,
        }
    }
    pub(crate) fn checkpoint(&self) -> Value {
        let g = &self.guest;
        super::prepared_control::checkpoint(
            json!({
                "identity": self.identity, "stack":g.stack.get(&g.store).i32(),
                "memory":encode(g.memory.data(&g.store))
            }),
            self.parameters.iter().map(|p| p.value.control()),
        )
    }
    pub(crate) fn restore(&mut self, value: &Value) -> Result<()> {
        let bad = || EngineError::new("INVALID_CHECKPOINT", "invalid project DSP checkpoint");
        let value = super::prepared_control::restore(
            value,
            self.parameters.iter_mut().map(|p| p.value.control_mut()),
        )?;
        let snapshot: Snapshot = serde_json::from_value(value).map_err(|_| bad())?;
        let g = &mut self.guest;
        if snapshot.identity != self.identity
            || snapshot.memory.len() != 2 * g.memory.data_size(&g.store)
        {
            return Err(bad());
        }
        let bytes = decode(&snapshot.memory).ok_or_else(bad)?;
        g.stack
            .set(&mut g.store, Val::I32(snapshot.stack))
            .map_err(|_| bad())?;
        g.memory.data_mut(&mut g.store).copy_from_slice(&bytes);
        self.used = true;
        Ok(())
    }

    pub(crate) fn process(
        &mut self,
        audio: &mut DecodedAudio,
        start: usize,
        latency: usize,
        end: usize,
    ) -> Result<()> {
        self.used = true;
        let g = &mut self.guest;
        let rate = audio.sample_rate;
        let mut args = [0.0f32; 8];
        let (left, right) = audio.data.split_at_mut(1);
        for (i, (l, r)) in left[0].iter_mut().zip(&mut right[0]).enumerate() {
            let physical = start + i;
            if physical < latency || physical >= end {
                *l = 0.;
                *r = 0.;
                continue;
            }
            let frame = physical - latency;
            for (p, slot) in self.parameters.iter().zip(&mut args) {
                let n = p.value.at(rate, frame)?;
                if !(p.min..=p.max).contains(&n) {
                    return Err(EngineError::new(
                        "INVALID_UNIT_VALUE",
                        format!("DSP automation outside bounds at frame {frame}"),
                    ));
                }
                *slot = n as f32;
            }
            let [a, b, c, d, e, f, h, j] = args;
            g.store.set_fuel(FUEL).map_err(invalid)?;
            let bits = g
                .process
                .call(
                    &mut g.store,
                    (*l, *r, rate as f32, frame as i64, a, b, c, d, e, f, h, j),
                )
                .map_err(|err| {
                    let code =
                        if matches!(err.as_trap_code(), Some(wasmi::core::TrapCode::OutOfFuel)) {
                            "RESOURCE_LIMIT"
                        } else {
                            "INVALID_EFFECT"
                        };
                    EngineError::new(code, format!("project DSP trapped at frame {frame}: {err}"))
                })? as u64;
            *l = f32::from_bits(bits as u32);
            *r = f32::from_bits((bits >> 32) as u32);
            if !l.is_finite() || !r.is_finite() {
                return Err(invalid(format!("non-finite output at frame {frame}")));
            }
        }
        Ok(())
    }
}
