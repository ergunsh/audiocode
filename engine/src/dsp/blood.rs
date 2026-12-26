//! Safe slice bindings generated from the Blood static library's own header.
use crate::error::{EngineError, Result};

include!(concat!(env!("OUT_DIR"), "/kernels.rs"));

fn check(kernel: &str, status: u32) -> Result<()> {
    match status {
        1 => Ok(()),
        2 => Err(EngineError::new(
            "INVALID_UNIT_VALUE",
            "convolution output became non-finite",
        )),
        _ => {
            unsafe extern "C" {
                fn blood_last_trap_code() -> i32;
            }
            // SAFETY: Reads the thread-local trap record immediately after the call.
            let trap = unsafe { blood_last_trap_code() };
            Err(EngineError::new(
                "DSP_ERROR",
                format!("Blood {kernel} failed (status {status}, trap {trap})"),
            ))
        }
    }
}

/// Resolve controls in frame order, including stochastic sources. Only pass
/// the active prefix of the stack buffer across the ABI.
pub(super) fn controls(
    frames: usize,
    mut value: impl FnMut(usize) -> Result<f64>,
) -> Result<[f32; crate::audio::buffer::BLOCK_SIZE]> {
    let mut values = [0.0; crate::audio::buffer::BLOCK_SIZE];
    for (i, slot) in values[..frames].iter_mut().enumerate() {
        *slot = value(i)? as f32;
    }
    Ok(values)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn short_input_traps_are_errors_and_do_not_poison_the_next_call() {
        let mut l = [0.0];
        let mut r = [0.0];
        assert_eq!(mix(&[], &[], &mut l, &mut r).unwrap_err().code, "DSP_ERROR");
        mix(&[0.5], &[-0.5], &mut l, &mut r).unwrap();
        assert_eq!((l, r), ([0.5], [-0.5]));
    }
}
