//! Topological execution planning over a validated graph's node references.
//! This only reorders `NodeIr` records into dependency order; it holds no
//! DSP runtime state and performs no I/O, so both validation (reachability,
//! structural-hash chaining) and the DSP runtime (block execution order)
//! depend on it without either depending on the other.

use super::types::{GraphIr, NodeIr};
use crate::error::{EngineError, Result};
use std::collections::BTreeSet;

pub(crate) struct PlanNode {
    pub(crate) ir: NodeIr,
    pub(crate) input_indices: Vec<usize>,
}

pub(crate) struct ExecutionPlan {
    pub(crate) nodes: Vec<PlanNode>,
    pub(crate) root_index: usize,
}

pub(crate) fn compile_plan(graph: &GraphIr, root: &str) -> Result<ExecutionPlan> {
    let mut order = Vec::new();
    let mut permanent = BTreeSet::new();
    let mut temporary = BTreeSet::new();
    fn visit(
        id: &str,
        graph: &GraphIr,
        order: &mut Vec<String>,
        permanent: &mut BTreeSet<String>,
        temporary: &mut BTreeSet<String>,
    ) -> Result<()> {
        if permanent.contains(id) {
            return Ok(());
        }
        if !temporary.insert(id.to_owned()) {
            return Err(EngineError::new(
                "INVALID_ROUTE_CYCLE",
                format!("cycle at node {id}"),
            ));
        }
        let node = graph.nodes.get(id).ok_or_else(|| {
            EngineError::new("INVALID_IR", format!("missing node reference: {id}"))
        })?;
        for input in &node.inputs {
            visit(input, graph, order, permanent, temporary)?;
        }
        temporary.remove(id);
        permanent.insert(id.to_owned());
        order.push(id.to_owned());
        Ok(())
    }
    visit(root, graph, &mut order, &mut permanent, &mut temporary)?;
    let indices: std::collections::BTreeMap<String, usize> = order
        .iter()
        .enumerate()
        .map(|(index, id)| (id.clone(), index))
        .collect();
    let nodes = order
        .iter()
        .map(|id| {
            let ir = graph.nodes[id].clone();
            let input_indices = ir.inputs.iter().map(|input| indices[input]).collect();
            PlanNode { ir, input_indices }
        })
        .collect::<Vec<_>>();
    Ok(ExecutionPlan {
        root_index: nodes.len() - 1,
        nodes,
    })
}
