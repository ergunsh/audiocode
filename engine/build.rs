use std::{env, fs, path::PathBuf, process::Command};

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    if env::var_os("CARGO_FEATURE_BLOOD").is_none() {
        return;
    }
    assert_eq!(
        env::var("HOST").unwrap(),
        env::var("TARGET").unwrap(),
        "the blood feature currently requires a native build"
    );
    println!("cargo:rerun-if-changed=blood");
    println!("cargo:rerun-if-env-changed=BLOOD_CPU");
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let header = out.join("audiocode.h");
    let status = Command::new("blood")
        .current_dir("blood")
        .args(["build", "audiocode", "--emit", "staticlib", "--emit-header"])
        .arg(&header)
        .arg("-o")
        .arg(out.join("libaudiocode.a"))
        .status()
        .expect("install Blood 0.0.23 and put blood on PATH (see engine/blood/README.md)");
    assert!(status.success(), "Blood DSP compilation failed");
    let api = fs::read_to_string(header).unwrap();
    let bindings: String = api
        .lines()
        .filter_map(|line| line.strip_prefix("extern uint32_t ac_"))
        .map(binding)
        .collect();
    fs::write(out.join("kernels.rs"), bindings).unwrap();
    println!("cargo:rustc-link-search=native={}", out.display());
    println!("cargo:rustc-link-lib=static=audiocode");
    println!("cargo:rustc-link-lib=m");
}

// Accept only the pinned compiler's scalar and (pointer, size_t) slice ABI.
// Generate both sides of each call together so lengths cannot be supplied
// independently of the borrows. Reject new argument shapes at build time.
fn binding(declaration: &str) -> String {
    let (name, args) = declaration
        .strip_suffix(");")
        .unwrap()
        .split_once('(')
        .unwrap();
    let mut args = args.split(", ");
    let mut params = String::new();
    let mut raw = String::new();
    let mut call = String::new();
    while let Some(arg) = args.next() {
        let (ty, id) = arg.rsplit_once(' ').unwrap();
        let ty = match ty {
            "float" | "const float" => "f32",
            "double" | "const double" => "f64",
            "uint32_t" => "u32",
            "uint64_t" => "u64",
            _ => panic!("unsupported Blood argument: {arg}"),
        };
        if let Some(ptr) = id.strip_prefix('*') {
            let id = ptr.strip_suffix("_ptr").unwrap();
            assert_eq!(args.next().unwrap(), format!("size_t {id}_len"));
            let (borrow, pointer, method) = if arg.starts_with("const ") {
                ("&", "*const", "as_ptr")
            } else {
                ("&mut ", "*mut", "as_mut_ptr")
            };
            params.push_str(&format!("{id}: {borrow}[{ty}],"));
            raw.push_str(&format!("{ptr}: {pointer} {ty}, {id}_len: usize,"));
            call.push_str(&format!("{id}.{method}(), {id}.len(),"));
        } else {
            assert!(!arg.starts_with("const "));
            params.push_str(&format!("{id}: {ty},"));
            raw.push_str(&format!("{id}: {ty},"));
            call.push_str(&format!("{id},"));
        }
    }
    // SAFETY: Each slice lives through the synchronous call. Blood only accesses
    // it during that call, and Rust enforces exclusive access to mutable slices.
    format!(
        "
        #[allow(clippy::too_many_arguments)]
        pub(super) fn {name}({params}) -> Result<()> {{
            unsafe extern \"C\" {{ fn ac_{name}({raw}) -> u32; }}
            check(\"{name}\", unsafe {{ ac_{name}({call}) }})
        }}
    "
    )
}
